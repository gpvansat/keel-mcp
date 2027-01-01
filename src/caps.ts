// Spending caps for NWC auto-pay. Reservations are persisted to a small JSON file so the daily cap
// survives restarts of the MCP server. The file holds only amounts, timestamps and payment hashes.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface SpendEntry { ts: number; sats: number; payment_hash: string; status: "reserved" | "paid" | "failed"; product: string; }

export class SpendLedger {
  file: string;
  constructor(file?: string) {
    this.file = file || process.env.KEEL_SPEND_FILE || path.join(os.homedir(), ".keel-mcp", "spend.json");
  }
  private read(): SpendEntry[] {
    try { return JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return []; }
  }
  private write(entries: SpendEntry[]) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  /** Sats spent (or reserved) in the UTC day containing now. Failed payments don't count. */
  spentToday(now = Date.now()): number {
    const day = new Date(now).toISOString().slice(0, 10);
    return this.read().filter(e => e.status !== "failed" && new Date(e.ts).toISOString().slice(0, 10) === day)
      .reduce((a, e) => a + e.sats, 0);
  }
  /** If this payment hash was already paid, return the entry (a retry must not be charged twice). */
  find(paymentHash: string): SpendEntry | undefined {
    return this.read().find(e => e.payment_hash === paymentHash && e.status !== "failed");
  }
  reserve(e: Omit<SpendEntry, "status">) {
    const all = this.read().filter(x => x.ts > Date.now() - 3 * 86400_000); // keep 3 days
    all.push({ ...e, status: "reserved" });
    this.write(all);
  }
  mark(paymentHash: string, status: "paid" | "failed") {
    const all = this.read();
    for (const e of all) if (e.payment_hash === paymentHash && e.status === "reserved") e.status = status;
    this.write(all);
  }
}

export interface Caps { perCallSats: number; dailySats: number; }

export function loadCaps(env = process.env): Caps {
  const num = (v: string | undefined, d: number) => {
    if (v === undefined || v === "") return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error("caps must be non-negative numbers");
    return n;
  };
  return { perCallSats: num(env.KEEL_MAX_SATS_PER_CALL, 10), dailySats: num(env.KEEL_MAX_SATS_PER_DAY, 200) };
}
