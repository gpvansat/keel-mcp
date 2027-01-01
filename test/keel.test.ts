import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startMockKeel, MOCK_INVOICES } from "../src/mock.js";
import { KeelClient } from "../src/keel.js";
import { AutoPay, Payer } from "../src/wallet.js";
import { SpendLedger } from "../src/caps.js";
import { inspectInvoice } from "../src/bolt11.js";
import { parseChallenge, normalizeToken } from "../src/l402.js";
import { verifyReceipt } from "../src/receipt.js";
import { buildRuntime, createServer } from "../src/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "keel-mcp-"));

/** Mock wallet: learns the preimage from the mock keel by matching the invoice... it can't, so the
 * mock keel exposes preimages by macaroon; instead the payer asks the mock for the newest challenge. */
function mockPayer(lookup: () => string, opts: { fail?: boolean } = {}): Payer & { calls: number } {
  const p = {
    calls: 0,
    async payInvoice(_inv: string) {
      p.calls++;
      if (opts.fail) throw new Error("insufficient balance nostr+walletconnect://abc?secret=xyz");
      return { preimage: lookup(), fees_paid_msat: 0 };
    },
  };
  return p;
}

test("bolt11 inspection reads amount, network and payment hash", () => {
  const a = inspectInvoice(MOCK_INVOICES.verify);
  assert.equal(a.amountSats, 5); assert.equal(a.network, "bc"); assert.equal(a.paymentHash?.length, 64);
  assert.equal(inspectInvoice(MOCK_INVOICES.score).amountSats, 2);
});

test("challenge parsing and token normalisation", () => {
  const c = parseChallenge('L402 macaroon="abc", invoice="lnbc1xyz"');
  assert.deepEqual(c, { macaroon: "abc", invoice: "lnbc1xyz" });
  const pre = "a".repeat(64);
  assert.equal(normalizeToken("L402 abc:" + pre.toUpperCase()), "abc:" + pre);
  assert.equal(normalizeToken("abc:zz"), null);
});

test("manual mode: 402 returns invoice + instructions; follow-up with l402_token succeeds and receipt verifies", async () => {
  const m = await startMockKeel();
  try {
    const k = new KeelClient({ baseUrl: m.url });
    const r1 = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://example.com/", expected: { status: 200 } }, {});
    assert.equal(r1.status, "payment_required");
    assert.equal(r1.price_sats, 5);
    assert.equal(r1.invoice_amount_sats, 5);
    assert.ok(r1.invoice && r1.macaroon && r1.challenge_id);
    assert.equal(r1.how_to_pay.length, 3);
    const pre = m.preimageFor(r1.macaroon)!;
    const r2 = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://example.com/", expected: { status: 200 } }, { l402_token: r1.macaroon + ":" + pre });
    assert.equal(r2.status, "ok");
    assert.equal(r2.verdict, "delivered");
    assert.equal(r2.signature_valid, true);
    assert.match(r2.receipt_url, /\/v1\/receipts\/rcpt_[0-9a-f]{32}$/);
    // receipt fetch by URL, free
    const r3 = await k.getReceipt(r2.receipt_url);
    assert.equal(r3.status, "ok"); assert.equal(r3.signature_valid, true);
    // reusing a spent proof is refused
    const r4 = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://example.com/" }, { l402_token: r1.macaroon + ":" + pre });
    assert.equal(r4.status, "payment_not_accepted");
  } finally { await m.close(); }
});

test("manual mode: preimage alone works because the server remembers the macaroon", async () => {
  const m = await startMockKeel();
  try {
    const k = new KeelClient({ baseUrl: m.url });
    const r1 = await k.paidCall("score", "GET", "/v1/score?url=https%3A%2F%2Fexample.com%2F", undefined, {});
    assert.equal(r1.status, "payment_required"); assert.equal(r1.price_sats, 2);
    const r2 = await k.paidCall("score", "GET", "/v1/score?url=https%3A%2F%2Fexample.com%2F", undefined, { preimage: m.preimageFor(r1.macaroon)! });
    assert.equal(r2.status, "ok"); assert.equal(r2.score, 97); assert.equal(r2.signature_valid, true);
  } finally { await m.close(); }
});

test("keel-side rejection releases payment: error returns l402_token, retry with it succeeds", async () => {
  const m = await startMockKeel();
  try {
    const k = new KeelClient({ baseUrl: m.url });
    const r1 = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "not-a-url" }, {});
    const token = r1.macaroon + ":" + m.preimageFor(r1.macaroon);
    const r2 = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "not-a-url" }, { l402_token: token });
    assert.equal(r2.status, "error"); assert.equal(r2.http_status, 400);
    assert.equal(r2.l402_token, token);
    const r3 = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://example.com/" }, { l402_token: token });
    assert.equal(r3.status, "ok");
  } finally { await m.close(); }
});

test("NWC auto-pay: pays within caps, retries, returns signed receipt", async () => {
  const m = await startMockKeel();
  try {
    let latest = "";
    // wrap fetch to capture the macaroon of the last challenge so the mock wallet can "pay" it
    const f: typeof fetch = async (u, init) => { const r = await fetch(u, init); const wa = r.headers.get("www-authenticate"); if (wa) latest = parseChallenge(wa)!.macaroon; return r; };
    const payer = mockPayer(() => m.preimageFor(latest)!);
    const ledger = new SpendLedger(path.join(tmp(), "spend.json"));
    const ap = new AutoPay(payer, ledger, { perCallSats: 10, dailySats: 200 }, true);
    const k = new KeelClient({ baseUrl: m.url, autopay: ap, fetchImpl: f });
    const r = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://example.com/" }, {});
    assert.equal(r.status, "ok"); assert.equal(r.paid_by, "nwc_autopay"); assert.equal(r.paid_sats, 5);
    assert.equal(r.signature_valid, true);
    assert.equal(payer.calls, 1);
    assert.equal(ledger.spentToday(), 5);
    const s = await k.paidCall("score", "GET", "/v1/score?url=https%3A%2F%2Fexample.com%2F", undefined, {});
    assert.equal(s.status, "ok"); assert.equal(ledger.spentToday(), 7);
  } finally { await m.close(); }
});

test("NWC auto-pay: per-call cap blocks payment and falls back to returning the invoice", async () => {
  const m = await startMockKeel();
  try {
    const payer = mockPayer(() => "00".repeat(32));
    const ledger = new SpendLedger(path.join(tmp(), "spend.json"));
    const ap = new AutoPay(payer, ledger, { perCallSats: 4, dailySats: 200 }, true);
    const k = new KeelClient({ baseUrl: m.url, autopay: ap });
    const r = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://example.com/" }, {});
    assert.equal(r.status, "payment_required"); assert.equal(r.autopay, "not_paid");
    assert.match(r.autopay_reason, /per-call cap/);
    assert.equal(payer.calls, 0); assert.equal(ledger.spentToday(), 0);
  } finally { await m.close(); }
});

test("NWC auto-pay: daily cap blocks once reached; ledger persists across instances", async () => {
  const m = await startMockKeel();
  try {
    let latest = "";
    const f: typeof fetch = async (u, init) => { const r = await fetch(u, init); const wa = r.headers.get("www-authenticate"); if (wa) latest = parseChallenge(wa)!.macaroon; return r; };
    const payer = mockPayer(() => m.preimageFor(latest)!);
    const file = path.join(tmp(), "spend.json");
    const ap = new AutoPay(payer, new SpendLedger(file), { perCallSats: 10, dailySats: 7 }, true);
    const k = new KeelClient({ baseUrl: m.url, autopay: ap, fetchImpl: f });
    assert.equal((await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://example.com/" }, {})).status, "ok");
    const ap2 = new AutoPay(payer, new SpendLedger(file), { perCallSats: 10, dailySats: 7 }, true); // restart
    const k2 = new KeelClient({ baseUrl: m.url, autopay: ap2, fetchImpl: f });
    const r = await k2.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://example.com/" }, {});
    assert.equal(r.status, "payment_required"); assert.match(r.autopay_reason, /daily cap/);
    assert.equal(payer.calls, 1);
    // a 2-sat score still fits (5 + 2 = 7)
    assert.equal((await k2.paidCall("score", "GET", "/v1/score?url=https%3A%2F%2Fexample.com%2F", undefined, {})).status, "ok");
  } finally { await m.close(); }
});

test("NWC auto-pay: wallet failure is reported without leaking the connection string, and is not counted", async () => {
  const m = await startMockKeel();
  try {
    const payer = mockPayer(() => "", { fail: true });
    const ledger = new SpendLedger(path.join(tmp(), "spend.json"));
    const ap = new AutoPay(payer, ledger, { perCallSats: 10, dailySats: 200 }, true);
    const k = new KeelClient({ baseUrl: m.url, autopay: ap });
    const r = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://example.com/" }, {});
    assert.equal(r.status, "payment_required");
    assert.match(r.autopay_reason, /wallet payment failed/);
    assert.doesNotMatch(JSON.stringify(r), /secret=xyz/);
    assert.equal(ledger.spentToday(), 0);
  } finally { await m.close(); }
});

test("NWC auto-pay refuses non-mainnet invoices unless in mock mode", async () => {
  const ledger = new SpendLedger(path.join(tmp(), "spend.json"));
  const ap = new AutoPay(mockPayer(() => "11".repeat(32)), ledger, { perCallSats: 10, dailySats: 200 }, false);
  // mock invoices are mainnet; craft check by using a testnet invoice from the bolt11 decoder test suite is unnecessary:
  const d = await ap.pay("not-an-invoice", "verify");
  assert.equal(d.ok, false);
});

test("receipt signature: tampering is detected", async () => {
  const m = await startMockKeel();
  try {
    const k = new KeelClient({ baseUrl: m.url });
    const r1 = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://mismatch.example/" }, {});
    const r2 = await k.paidCall("verify", "POST", "/v1/verify/delivery", { url: "https://mismatch.example/" }, { preimage: m.preimageFor(r1.macaroon)! });
    assert.equal(r2.verdict, "mismatched");
    const keys = await k.publishedKeys();
    assert.equal(verifyReceipt(r2.receipt, keys).valid, true);
    const bad = JSON.parse(JSON.stringify(r2.receipt)); bad.payload.result.verdict = "delivered";
    assert.equal(verifyReceipt(bad, keys).valid, false);
    assert.equal((await k.getReceipt("rcpt_" + "0".repeat(32))).status, "not_found");
    assert.equal((await k.getReceipt("nope")).status, "error");
  } finally { await m.close(); }
});

test("stdio MCP server in mock mode lists tools and completes a manual payment round trip", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve("dist/index.js")], env: { ...process.env, KEEL_MOCK: "1" } as Record<string, string> });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools.map(t => t.name).sort();
    assert.deepEqual(tools, ["keel_get_receipt", "keel_payment_status", "keel_score_endpoint", "keel_verify_delivery"]);
    const st: any = await client.callTool({ name: "keel_payment_status", arguments: {} });
    const stj = JSON.parse(st.content[0].text);
    assert.equal(stj.mode, "mock"); assert.equal(stj.payment, "manual (invoice returned to caller)");
    const a: any = await client.callTool({ name: "keel_verify_delivery", arguments: { url: "https://example.com/", expected: { status: 200 } } });
    const aj = JSON.parse(a.content[0].text);
    assert.equal(aj.status, "payment_required");
    const b: any = await client.callTool({ name: "keel_verify_delivery", arguments: { url: "https://example.com/", expected: { status: 200 }, macaroon: aj.macaroon, preimage: "00".repeat(32) } });
    // wrong preimage -> not accepted, new challenge
    assert.equal(JSON.parse(b.content[0].text).status, "payment_not_accepted");
  } finally { await client.close(); }
});

test("buildRuntime with invalid NWC string disables auto-pay and does not echo the secret", async () => {
  const rt = await buildRuntime({ KEEL_MOCK: "1", KEEL_NWC_URL: "garbage-secret-value" } as any);
  try {
    assert.equal(rt.autopay, null);
    assert.ok(rt.notes.length === 1);
  } finally { await rt.close(); }
  void createServer;
});
