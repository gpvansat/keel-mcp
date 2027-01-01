// Offline receipt verification: Ed25519 over Python-style canonical JSON of receipt.payload
// (keys sorted by code point, separators "," ":", UTF-8, non-ASCII left as-is).
//
// Number formatting matters: Python writes the float 1.0 as "1.0" but JavaScript writes "1".
// Score receipts contain floats (success_rate, consistency, score...), so we parse the raw JSON
// text ourselves and keep each number exactly as keel wrote it.
import crypto from "node:crypto";

class RawNum { constructor(public raw: string) {} }

/** Minimal JSON parser that keeps number literals verbatim. */
export function parsePreserveNumbers(text: string): any {
  let i = 0;
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i])) i++; };
  function value(): any {
    ws();
    const c = text[i];
    if (c === "{") {
      i++; const o: any = {}; ws();
      if (text[i] === "}") { i++; return o; }
      for (;;) {
        ws(); const k = str(); ws();
        if (text[i] !== ":") throw new Error("bad json"); i++;
        o[k] = value(); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return o; }
        throw new Error("bad json");
      }
    }
    if (c === "[") {
      i++; const a: any[] = []; ws();
      if (text[i] === "]") { i++; return a; }
      for (;;) {
        a.push(value()); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return a; }
        throw new Error("bad json");
      }
    }
    if (c === '"') return str();
    for (const [lit, v] of [["true", true], ["false", false], ["null", null]] as const)
      if (text.startsWith(lit, i)) { i += lit.length; return v; }
    const m = /-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y; m.lastIndex = i;
    const n = m.exec(text);
    if (n) { i += n[0].length; return new RawNum(n[0]); }
    throw new Error("bad json at " + i);
  }
  function str(): string {
    if (text[i] !== '"') throw new Error("bad json string");
    let j = i + 1;
    while (j < text.length && text[j] !== '"') { if (text[j] === "\\") j++; j++; }
    const s = JSON.parse(text.slice(i, j + 1));
    i = j + 1;
    return s;
  }
  const v = value(); ws();
  if (i !== text.length) throw new Error("trailing data");
  return v;
}

function pyString(s: string): string {
  // JSON.stringify matches Python's json.dumps(ensure_ascii=False) escaping, except that
  // JavaScript also escapes U+2028 and U+2029, which Python leaves as-is.
  return JSON.stringify(s).replace(/\u2028/g, "\u2028").replace(/\u2029/g, "\u2029");
}

function cmpCodePoints(a: string, b: string): number {
  const ai = Array.from(a), bi = Array.from(b);
  const n = Math.min(ai.length, bi.length);
  for (let k = 0; k < n; k++) {
    const d = ai[k].codePointAt(0)! - bi[k].codePointAt(0)!;
    if (d) return d;
  }
  return ai.length - bi.length;
}

export function canonical(v: unknown): string {
  if (v instanceof RawNum) return v.raw;
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("non-finite number");
    return JSON.stringify(v);
  }
  if (typeof v === "string") return pyString(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return "{" + Object.keys(o).sort(cmpCodePoints).map(k => pyString(k) + ":" + canonical(o[k])).join(",") + "}";
  }
  throw new Error("unsupported type");
}

/** Convert RawNum wrappers back to plain JS numbers (for returning to callers). */
export function plain(v: any): any {
  if (v instanceof RawNum) return Number(v.raw);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") { const o: any = {}; for (const k of Object.keys(v)) o[k] = plain(v[k]); return o; }
  return v;
}

const b64u = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface Jwk { kty: string; crv: string; kid: string; x: string }

/** receipt may be a parsed object or, better, the raw JSON text as received from keel. */
export function verifyReceipt(receipt: any, keys: Jwk[]): { valid: boolean; reason?: string; kid?: string } {
  try {
    const r = typeof receipt === "string" ? parsePreserveNumbers(receipt) : receipt;
    if (!r?.payload || !r?.sig) return { valid: false, reason: "not a keel receipt" };
    const kid = r.payload.kid instanceof RawNum ? r.payload.kid.raw : r.payload.kid;
    const key = keys.find(k => k.kid === kid && k.crv === "Ed25519");
    if (!key) return { valid: false, reason: "signing key " + kid + " not in keel's published keys", kid };
    const pub = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, b64u(key.x)]), format: "der", type: "spki" });
    const sig = typeof r.sig === "string" ? r.sig : String(r.sig);
    const ok = crypto.verify(null, Buffer.from(canonical(r.payload), "utf8"), pub, b64u(sig));
    return ok ? { valid: true, kid } : { valid: false, reason: "signature mismatch", kid };
  } catch (e: any) {
    return { valid: false, reason: "verification error: " + (e?.message ?? "unknown") };
  }
}
