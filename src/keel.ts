// Core keel.bot client logic used by the MCP tools. Payment flow:
//  1. call the endpoint; unpaid -> 402 with an L402 challenge (macaroon + invoice)
//  2a. no wallet: return the invoice + instructions; the caller pays and calls again with l402_token
//  2b. NWC configured: pay within caps, retry with Authorization: L402 <macaroon>:<preimage>
//  3. 200 -> result + signed receipt (signature checked against keel's published keys)
import { parseChallenge, normalizeToken, isPreimage } from "./l402.js";
import { inspectInvoice } from "./bolt11.js";
import { verifyReceipt, parsePreserveNumbers, Jwk } from "./receipt.js";
import { AutoPay } from "./wallet.js";

export const PRICES = { verify: 5, score: 2 } as const;
export type Product = keyof typeof PRICES;

export interface KeelOptions {
  baseUrl: string;
  autopay?: AutoPay | null;
  partnerToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  userAgent?: string;
}

export interface Proof { l402_token?: string; macaroon?: string; preimage?: string; }

interface Pending { macaroon: string; product: Product; created: number; }

export class KeelClient {
  base: string;
  private pending = new Map<string, Pending>(); // challenge_id -> macaroon (in memory only)
  private keys: { at: number; keys: Jwk[] } | null = null;
  private f: typeof fetch;
  constructor(public opts: KeelOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.f = opts.fetchImpl ?? fetch;
  }

  private async req(method: string, path: string, init: { headers?: Record<string, string>; body?: unknown } = {}) {
    const headers: Record<string, string> = {
      "user-agent": this.opts.userAgent ?? "keel-mcp/0.1.0",
      accept: "application/json",
      ...(init.headers ?? {}),
    };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? 45_000);
    try {
      const r = await this.f(this.base + path, {
        method, headers, body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        redirect: "manual", signal: ctl.signal,
      });
      const text = await r.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* non-json */ }
      let raw: any = null;
      try { raw = parsePreserveNumbers(text); } catch { /* non-json */ }
      return { status: r.status, headers: r.headers, json, raw, text };
    } finally { clearTimeout(t); }
  }

  async publishedKeys(): Promise<Jwk[]> {
    if (this.keys && Date.now() - this.keys.at < 3600_000) return this.keys.keys;
    const r = await this.req("GET", "/.well-known/keel-keys.json");
    const keys = Array.isArray(r.json?.keys) ? r.json.keys : [];
    this.keys = { at: Date.now(), keys };
    return keys;
  }

  private remember(macaroon: string, product: Product): string {
    const id = "ch_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    this.pending.set(id, { macaroon, product, created: Date.now() });
    for (const [k, v] of this.pending) if (Date.now() - v.created > 3600_000) this.pending.delete(k);
    return id;
  }

  /** Resolve a proof supplied on a follow-up call. */
  private resolveProof(p: Proof): { token?: string; error?: string } {
    if (p.l402_token) {
      const t = normalizeToken(p.l402_token);
      return t ? { token: t } : { error: "l402_token must be '<macaroon>:<preimage>' (the preimage is 64 hex characters)" };
    }
    if (p.preimage) {
      if (!isPreimage(p.preimage)) return { error: "preimage must be 64 hex characters" };
      let mac = p.macaroon;
      if (!mac) {
        // use the most recent pending challenge
        const last = [...this.pending.values()].sort((a, b) => b.created - a.created)[0];
        mac = last?.macaroon;
      }
      if (!mac) return { error: "no macaroon given and no earlier challenge remembered; pass l402_token as '<macaroon>:<preimage>'" };
      return { token: mac + ":" + p.preimage.trim().toLowerCase() };
    }
    if (p.macaroon) return { error: "macaroon given without preimage" };
    return {};
  }

  receiptLinks(rid: string) {
    return { receipt_url: `${this.base}/v1/receipts/${rid}`, receipt_json_url: `${this.base}/v1/receipts/${rid}?format=json` };
  }

  private async withSignature(body: any, rawBody?: any) {
    if (body?.receipt) {
      const v = verifyReceipt(rawBody?.receipt ?? body.receipt, await this.publishedKeys().catch(() => []));
      body.signature_valid = v.valid;
      if (!v.valid) body.signature_note = v.reason;
      const rid = body.receipt?.payload?.receipt_id;
      if (rid) Object.assign(body, this.receiptLinks(rid));
    }
    return body;
  }

  async paidCall(product: Product, method: string, path: string, body: unknown, proof: Proof): Promise<any> {
    const price = PRICES[product];
    const headers: Record<string, string> = {};
    if (this.opts.partnerToken) headers["x-keel-partner"] = this.opts.partnerToken;
    const rp = this.resolveProof(proof);
    if (rp.error) return { status: "error", error: "bad_proof", detail: rp.error };
    if (rp.token) headers.authorization = "L402 " + rp.token;

    let r;
    try { r = await this.req(method, path, { headers, body }); }
    catch (e: any) { return { status: "error", error: "network_error", detail: String(e?.message ?? e) }; }

    if (r.status === 200) return { status: "ok", paid_by: rp.token ? "provided_proof" : (this.opts.partnerToken ? "partner_allowance" : "none"), ...(await this.withSignature(r.json, r.raw)) };

    if (r.status !== 402) return this.errorResult(r, rp.token);

    // 402
    const ch = parseChallenge(r.headers.get("www-authenticate"));
    if (rp.token) {
      return {
        status: "payment_not_accepted",
        detail: "keel did not accept this proof. It may be wrong, already used by a completed check, for the other product, or older than 60 minutes.",
        ...(ch ? this.challengeOut(ch, product) : {}),
      };
    }
    if (!ch) return { status: "error", error: "no_challenge", detail: "402 without an L402 challenge", body: r.json };

    if (this.opts.autopay) {
      const d = await this.opts.autopay.pay(ch.invoice, product, ch.macaroon);
      if (d.ok) {
        const token = ch.macaroon + ":" + d.preimage;
        let r2;
        try { r2 = await this.req(method, path, { headers: { ...headers, authorization: "L402 " + token }, body }); }
        catch (e: any) {
          return { status: "paid_but_no_result", detail: "paid, but the retry failed to reach keel: " + String(e?.message ?? e) + ". Retry with l402_token.", l402_token: token, paid_sats: d.sats };
        }
        if (r2.status === 200) return { status: "ok", paid_by: "nwc_autopay", paid_sats: d.sats, ...(await this.withSignature(r2.json, r2.raw)) };
        const err = this.errorResult(r2, token);
        return { ...err, paid_sats: d.sats, l402_token: token, retry_hint: "The payment was already made. If keel failed on its side it releases the payment, so retry the same call with this l402_token instead of paying again. Keep it private." };
      }
      return { ...this.challengeOut(ch, product), status: "payment_required", autopay: "not_paid", autopay_reason: d.reason };
    }
    return { ...this.challengeOut(ch, product), status: "payment_required" };
  }

  private challengeOut(ch: { macaroon: string; invoice: string }, product: Product) {
    let amount: number | null = null, expires: string | null = null;
    try {
      const i = inspectInvoice(ch.invoice);
      amount = i.amountSats;
      if (i.timestamp) expires = new Date((i.timestamp + i.expiryS) * 1000).toISOString();
    } catch { /* mock or unparsable invoice */ }
    const challenge_id = this.remember(ch.macaroon, product);
    return {
      product, price_sats: PRICES[product], invoice_amount_sats: amount,
      invoice: ch.invoice, macaroon: ch.macaroon, challenge_id,
      invoice_expires_at: expires,
      how_to_pay: [
        "1. Pay the Lightning invoice in 'invoice' with a wallet that shows the payment preimage.",
        "2. Call this same tool again with the same inputs plus l402_token = '<macaroon>:<preimage>' (both values from this response and your wallet). Alternatively pass just preimage; this server remembers the macaroon for 60 minutes.",
        "3. The credential is valid for 60 minutes. If keel fails on its own side, the payment is released and the same l402_token can be retried.",
      ],
    };
  }

  private errorResult(r: { status: number; json: any; headers: Headers }, token?: string) {
    const detail = r.json?.detail ?? r.json ?? null;
    const out: any = { status: "error", http_status: r.status, error: (detail && detail.error) || "http_" + r.status, detail };
    if (r.status === 429) out.retry_after_s = Number(r.headers.get("retry-after")) || undefined;
    if (token && r.status >= 400) {
      out.l402_token = token;
      out.retry_hint = "If this was a keel-side failure or a rejected input, keel releases the payment: fix the input if needed and retry with this l402_token. Keep it private.";
    }
    return out;
  }

  async getReceipt(idOrUrl: string): Promise<any> {
    let rid = idOrUrl.trim();
    const m = /(rcpt_[0-9a-f]{32})/.exec(rid);
    if (m) rid = m[1];
    if (!/^rcpt_[0-9a-f]{32}$/.test(rid)) return { status: "error", error: "bad_receipt_id", detail: "expected rcpt_ followed by 32 hex characters, or a keel receipt URL" };
    const r = await this.req("GET", `/v1/receipts/${rid}?format=json`);
    if (r.status === 404) return { status: "not_found", receipt_id: rid };
    if (r.status !== 200) return this.errorResult(r);
    const v = verifyReceipt(r.raw ?? r.json, await this.publishedKeys().catch(() => []));
    return { status: "ok", receipt_id: rid, signature_valid: v.valid, ...(v.valid ? {} : { signature_note: v.reason }), ...this.receiptLinks(rid), receipt: r.json };
  }
}
