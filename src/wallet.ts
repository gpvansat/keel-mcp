// Optional auto-pay through the user's own Nostr Wallet Connect (NWC) wallet.
// The connection string is read from env and never logged or returned.
import { SpendLedger, Caps } from "./caps.js";
import { inspectInvoice } from "./bolt11.js";

export interface Payer {
  payInvoice(invoice: string): Promise<{ preimage: string; fees_paid_msat?: number }>;
  close?(): void;
}

export type PayDecision =
  | { ok: true; preimage: string; sats: number; alreadyPaid?: boolean }
  | { ok: false; reason: string };

export class AutoPay {
  constructor(private payer: Payer, private ledger: SpendLedger, private caps: Caps, private allowTestNetworks = false) {}

  get limits() { return { ...this.caps, spent_today_sats: this.ledger.spentToday() }; }

  async pay(invoice: string, product: string, macaroon = ""): Promise<PayDecision> {
    let info;
    try { info = inspectInvoice(invoice); } catch { return { ok: false, reason: "could not read the Lightning invoice" }; }
    if (info.network !== "bc" && !this.allowTestNetworks)
      return { ok: false, reason: "invoice is not a mainnet Lightning invoice; refusing to pay" };
    if (info.amountSats === null) return { ok: false, reason: "invoice has no amount; refusing to pay" };
    if (macaroon) {
      const prev = this.ledger.find(ph0(info.paymentHash, macaroon));
      if (prev) return { ok: false, reason: "this invoice was already paid by this server; not paying twice" };
    }
    if (info.amountSats > this.caps.perCallSats)
      return { ok: false, reason: `invoice is ${info.amountSats} sats, above the per-call cap of ${this.caps.perCallSats} sats` };
    const today = this.ledger.spentToday();
    if (today + info.amountSats > this.caps.dailySats)
      return { ok: false, reason: `daily cap reached: ${today} of ${this.caps.dailySats} sats used today (UTC), this call needs ${info.amountSats}` };
    // Key on invoice payment hash + macaroon: each keel challenge has its own macaroon.
    const ph = ph0(info.paymentHash, macaroon);
    this.ledger.reserve({ ts: Date.now(), sats: info.amountSats, payment_hash: ph, product });
    try {
      const res = await withTimeout(this.payer.payInvoice(invoice), 60_000);
      if (!res?.preimage || !/^[0-9a-fA-F]{64}$/.test(res.preimage)) {
        this.ledger.mark(ph, "failed");
        return { ok: false, reason: "wallet did not return a preimage" };
      }
      this.ledger.mark(ph, "paid");
      return { ok: true, preimage: res.preimage.toLowerCase(), sats: info.amountSats };
    } catch (e: any) {
      this.ledger.mark(ph, "failed");
      return { ok: false, reason: "wallet payment failed: " + safeErr(e) };
    }
  }
}

function safeErr(e: any): string {
  const m = String(e?.message ?? e ?? "unknown error");
  return m.replace(/nostr\+walletconnect:\/\/\S+/gi, "[redacted]").slice(0, 200);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("wallet timed out")), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

/** Build a real NWC payer from KEEL_NWC_URL. Imported lazily so the SDK only loads when needed. */
export async function nwcPayerFromEnv(url: string): Promise<Payer> {
  if (!/^nostr\+walletconnect:\/\//i.test(url.trim())) throw new Error("KEEL_NWC_URL is not a Nostr Wallet Connect connection string");
  const { NWCClient } = await import("@getalby/sdk/nwc");
  const client = new NWCClient({ nostrWalletConnectUrl: url.trim() });
  return {
    async payInvoice(invoice: string) {
      const r = await client.payInvoice({ invoice });
      return { preimage: r.preimage, fees_paid_msat: r.fees_paid };
    },
    close() { client.close(); },
  };
}

function ph0(paymentHash: string | null, macaroon: string) { return (paymentHash ?? "unknown") + ":" + macaroon; }
