// Parse the WWW-Authenticate: L402 macaroon="...", invoice="..." challenge.
export interface Challenge { macaroon: string; invoice: string; }

export function parseChallenge(header: string | null): Challenge | null {
  if (!header) return null;
  const mac = /macaroon="([^"]+)"/i.exec(header)?.[1];
  const inv = /invoice="([^"]+)"/i.exec(header)?.[1];
  if (!mac || !inv) return null;
  return { macaroon: mac, invoice: inv };
}

/** Normalise user-supplied proof into "macaroon:preimage". Accepts "L402 m:p", "m:p". */
export function normalizeToken(token: string): string | null {
  let t = token.trim();
  t = t.replace(/^(L402|LSAT)\s+/i, "");
  const i = t.indexOf(":");
  if (i <= 0 || i === t.length - 1) return null;
  const mac = t.slice(0, i).trim();
  const pre = t.slice(i + 1).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pre)) return null;
  return mac + ":" + pre;
}

export function isPreimage(s: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(s.trim());
}
