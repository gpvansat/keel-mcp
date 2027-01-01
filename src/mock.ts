// Local mock of keel.bot for KEEL_MOCK=1 and tests. Never touches Lightning.
// Invoices are sample mainnet invoices issued by keel.bot (5 and 2 sats), so the
// amount/network checks in auto-pay run exactly as in production. Nothing can be paid to them usefully,
// and the mock payer used in tests never contacts the Lightning network.
import http from "node:http";
import crypto from "node:crypto";
import { AddressInfo } from "node:net";
import { canonical } from "./receipt.js";

export const MOCK_INVOICES = {
  verify: "lnbc50n1p4n0fn8pp5a5k6dgl42q9t3344knly8lxs6rv47sgyyace3dumqxftvg62844sdqcddjk2mpwvfhhggrkv4exjenecqzpuxqrwzqsp5kmr0nmyxm5fpyqxu2wf86yqavfd07narawy7ul6s6qq7hslwuves9qxpqysgqyw30g598rdccrm4e32c0jt97yfu08j4yd2nx259tgz3p7akv7murzud6xp48zjznrzxgmr3j2v84ksqat0gqtmgpkvws8hhgyh7exwsqw2txye",
  score: "lnbc20n1p4n0fnfpp5ucx7v3l6qf7xm8m59n29ateapnrdgdr5zw09cel4qqvdwdlkw7gsdqhddjk2mpwvfhhggrnvdhhyegcqzpuxqrwzqsp57s7d3ckejhjn9yvqnyt5ffe3pn9l9sruce933ymkdxafj472w5nq9qxpqysgq0fg3aeamlm8pvqls8e8vyy7sdz759ese2umprxyckgyw6uc75sc5ve0ccdhqt8yuhgdccvl43m6fw30dppk6jess9mfyzf8zd5us30cpnxm9hv",
};

const b64u = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export interface MockKeel { url: string; close: () => Promise<void>; stats: { paid: number; released: number }; preimageFor: (mac: string) => string | undefined; failNext: { value: boolean } }

export async function startMockKeel(): Promise<MockKeel> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const kid = "ed25519:" + crypto.createHash("sha256").update(pubRaw).digest("hex").slice(0, 16);
  const sign = (payload: any) => {
    payload = { ...payload, receipt_id: payload.receipt_id ?? "rcpt_" + crypto.randomBytes(16).toString("hex"), issued_at: Math.floor(Date.now() / 1000), issuer: "keel.bot", kid };
    return { payload, alg: "Ed25519", sig: b64u(crypto.sign(null, Buffer.from(canonical(payload), "utf8"), privateKey)) };
  };
  const challenges = new Map<string, { product: string; preimage: string }>();
  const used = new Set<string>();
  const receipts = new Map<string, any>();
  const stats = { paid: 0, released: 0 };
  const failNext = { value: false };

  const challenge = (res: http.ServerResponse, product: "verify" | "score") => {
    const mac = "mockmac_" + crypto.randomBytes(12).toString("hex");
    const preimage = crypto.randomBytes(32).toString("hex");
    challenges.set(mac, { product, preimage });
    res.writeHead(402, { "content-type": "application/json", "www-authenticate": `L402 macaroon="${mac}", invoice="${MOCK_INVOICES[product]}"` });
    res.end(JSON.stringify({ error: "payment_required", product, price: { sats: product === "verify" ? 5 : 2 }, rails: ["l402"], test_mode: true, mock: true }));
  };

  const checkPaid = (req: http.IncomingMessage, product: string): string | null => {
    const a = String(req.headers.authorization ?? "");
    const m = /^L402\s+([^:]+):([0-9a-fA-F]{64})$/.exec(a.trim());
    if (!m) return null;
    const c = challenges.get(m[1]);
    if (!c || c.product !== product || c.preimage !== m[2].toLowerCase() || used.has(m[1])) return null;
    return m[1];
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const json = (code: number, body: any) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/.well-known/keel-keys.json") return json(200, { keys: [{ kty: "OKP", crv: "Ed25519", kid, x: b64u(pubRaw), use: "sig" }] });
    const rm = /^\/v1\/receipts\/(rcpt_[0-9a-f]{32})$/.exec(u.pathname);
    if (rm) { const r = receipts.get(rm[1]); return r ? json(200, r) : json(404, { error: "not_found" }); }

    let product: "verify" | "score" | null = null;
    let body: any = {};
    if (req.method === "POST" && u.pathname === "/v1/verify/delivery") {
      product = "verify";
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { body = {}; }
    } else if (req.method === "GET" && u.pathname === "/v1/score") product = "score";
    if (!product) return json(404, { error: "not_found" });

    if (!req.headers.authorization) return challenge(res, product);
    const mac = checkPaid(req, product);
    if (!mac) return challenge(res, product);
    used.add(mac);

    if (failNext.value || (product === "verify" && typeof body.url === "string" && !/^https?:\/\//.test(body.url))) {
      // keel-side failure or bad target: release the payment so the same proof can be retried
      failNext.value = false;
      used.delete(mac); stats.released++;
      return json(400, { detail: { error: "bad_target", detail: "mock: target rejected; payment released" } });
    }
    stats.paid++;
    let receipt;
    if (product === "verify") {
      const verdict = String(body.url).includes("mismatch") ? "mismatched" : "delivered";
      receipt = sign({ type: "delivery_verification", target: { url: body.url, method: (body.method ?? "GET").toUpperCase(), endpoint: body.url }, expected: body.expected ?? { status: 200 }, caller_payment_ref: body.payment_ref ?? null, result: { verdict, status: 200, latency_ms: 42, bytes: 100, checks: [] }, paid_via: { rail: "l402", ref: "mock", test_mode: true }, mock: true });
      receipts.set(receipt.payload.receipt_id, receipt);
      return json(200, { verdict, cached: false, receipt });
    }
    const url = u.searchParams.get("url");
    receipt = sign({ type: "endpoint_score", score: { url, score: 97, success_rate: 0.99 }, paid_via: { rail: "l402", test_mode: true }, mock: true });
    receipts.set(receipt.payload.receipt_id, receipt);
    return json(200, { url, score: 97, success_rate: 0.99, receipt });
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`, stats, failNext,
    preimageFor: (mac) => challenges.get(mac)?.preimage,
    close: () => new Promise<void>(r => server.close(() => r())),
  };
}
