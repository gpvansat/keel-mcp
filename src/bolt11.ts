// Minimal BOLT11 inspection: amount, network, payment hash, expiry. No signature verification needed:
// we only use it to enforce spending caps before asking the user's wallet to pay.
import { decode } from "light-bolt11-decoder";

export interface InvoiceInfo {
  amountMsat: number | null;
  amountSats: number | null; // rounded up
  network: string | null; // "bc" mainnet, "tb" testnet, "bcrt" regtest, "tbs" signet
  paymentHash: string | null;
  timestamp: number | null;
  expiryS: number;
}

export function inspectInvoice(invoice: string): InvoiceInfo {
  const d = decode(invoice.trim().toLowerCase());
  const sec = (n: string) => d.sections.find((s: any) => s.name === n) as any;
  const amt = sec("amount")?.value;
  const amountMsat = amt === undefined || amt === null || amt === "" ? null : Number(amt);
  const ts = sec("timestamp")?.value ?? null;
  const expiry = sec("expiry")?.value ?? 3600;
  return {
    amountMsat: Number.isFinite(amountMsat as number) ? amountMsat : null,
    amountSats: amountMsat === null || !Number.isFinite(amountMsat) ? null : Math.ceil(amountMsat / 1000),
    network: sec("coin_network")?.value?.bech32 ?? null,
    paymentHash: sec("payment_hash")?.value ?? null,
    timestamp: ts,
    expiryS: Number(expiry),
  };
}
