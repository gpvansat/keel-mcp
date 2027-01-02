import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { KeelClient, Proof } from "./keel.js";
import { AutoPay, nwcPayerFromEnv, Payer } from "./wallet.js";
import { SpendLedger, loadCaps } from "./caps.js";
import { startMockKeel } from "./mock.js";

export const VERSION = "0.1.1";

export interface Runtime { client: KeelClient; autopay: AutoPay | null; mode: string; close: () => Promise<void>; notes: string[] }

export async function buildRuntime(env = process.env, payerOverride?: Payer): Promise<Runtime> {
  const notes: string[] = [];
  let mockClose: (() => Promise<void>) | null = null;
  let baseUrl = env.KEEL_URL || "https://api.keel.bot";
  const mock = env.KEEL_MOCK === "1" || env.KEEL_MOCK === "true";
  if (mock) {
    const m = await startMockKeel();
    baseUrl = m.url;
    mockClose = m.close;
  }
  let autopay: AutoPay | null = null;
  const caps = loadCaps(env);
  const ledger = new SpendLedger(env.KEEL_SPEND_FILE);
  if (payerOverride) {
    autopay = new AutoPay(payerOverride, ledger, caps, mock);
  } else if (env.KEEL_NWC_URL && mock) {
    notes.push("NWC auto-pay is disabled in mock mode so a mock run can never spend real sats.");
  } else if (env.KEEL_NWC_URL) {
    try {
      autopay = new AutoPay(await nwcPayerFromEnv(env.KEEL_NWC_URL), ledger, caps, mock);
    } catch (e: any) {
      notes.push("NWC auto-pay disabled: " + String(e?.message ?? e).replace(/nostr\+walletconnect:\/\/\S+/gi, "[redacted]"));
    }
  }
  const client = new KeelClient({ baseUrl, autopay, partnerToken: env.KEEL_PARTNER_TOKEN || undefined });
  return {
    client, autopay, mode: mock ? "mock" : "live", notes,
    close: async () => { if (mockClose) await mockClose(); },
  };
}

const proofShape = {
  l402_token: z.string().optional().describe("Proof of payment from an earlier call: '<macaroon>:<preimage>'. Use after paying the invoice yourself."),
  macaroon: z.string().optional().describe("Macaroon from the earlier payment_required response (optional if this server still remembers it)."),
  preimage: z.string().optional().describe("Payment preimage (64 hex chars) from your wallet after paying the invoice."),
};

const expectedShape = z.object({
  status: z.number().int().nullable().optional().describe("Expected HTTP status, default 200."),
  content_type: z.string().nullable().optional().describe("Expected Content-Type prefix, e.g. 'application/json'."),
  json_keys: z.array(z.string()).nullable().optional().describe("Top-level JSON keys that must be present."),
  sha256: z.string().nullable().optional().describe("Exact SHA-256 hex of the response body."),
  contains: z.array(z.string()).nullable().optional().describe("Substrings that must appear in the body."),
  min_bytes: z.number().int().nullable().optional(),
  max_bytes: z.number().int().nullable().optional(),
  max_latency_ms: z.number().int().nullable().optional(),
}).optional().describe("What the endpoint promised to deliver.");

function out(obj: any) {
  return { content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }], structuredContent: obj && typeof obj === "object" ? obj : undefined };
}

export function createServer(rt: Runtime): McpServer {
  const server = new McpServer({ name: "keel", version: VERSION }, {
    instructions: "keel.bot independently checks whether a public API delivered what it promised and scores endpoint reliability. Checks cost a few sats over Lightning. Without a wallet configured, paid tools return a Lightning invoice; pay it and call again with l402_token. Receipts are free to fetch and share.",
  });

  server.registerTool("keel_verify_delivery", {
    title: "Verify delivery with keel.bot (5 sats)",
    description: "Ask keel.bot to independently re-call a public URL and check it delivered what was expected. Returns verdict delivered | mismatched | failed plus an Ed25519-signed receipt and a public receipt link. Costs 5 sats over Lightning. Use before paying or relying on another agent/API, or to prove what an API returned. If payment is needed and no wallet is configured, returns status 'payment_required' with the invoice and instructions; pay it and call again with l402_token (or preimage).",
    inputSchema: {
      url: z.string().describe("Public http(s) URL to check."),
      method: z.string().optional().describe("HTTP method keel should use, default GET."),
      headers: z.record(z.string(), z.string()).optional().describe("Headers keel should send to the target. Do not include secrets you would not share."),
      body: z.any().optional().describe("Request body keel should send to the target."),
      expected: expectedShape,
      delivered_sha256: z.string().optional().describe("SHA-256 of the response you actually received, if you want it compared."),
      payment_ref: z.string().optional().describe("Your payment reference to the checked service, echoed into the receipt."),
      ...proofShape,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async (a) => {
    const body: any = { url: a.url };
    for (const k of ["method", "headers", "body", "expected", "delivered_sha256", "payment_ref"] as const)
      if ((a as any)[k] !== undefined) body[k] = (a as any)[k];
    const proof: Proof = { l402_token: a.l402_token, macaroon: a.macaroon, preimage: a.preimage };
    return out(await rt.client.paidCall("verify", "POST", "/v1/verify/delivery", body, proof));
  });

  server.registerTool("keel_score_endpoint", {
    title: "Score endpoint reliability with keel.bot (2 sats)",
    description: "Get keel.bot's reliability score (0-100) for a public endpoint: success rate, latency p50/p95, consistency, over a window of up to 30 days, with a signed receipt. Costs 2 sats over Lightning. Use before paying or depending on an API. If payment is needed and no wallet is configured, returns status 'payment_required' with the invoice; pay it and call again with l402_token (or preimage).",
    inputSchema: {
      url: z.string().describe("Public endpoint URL to score."),
      window_days: z.number().int().min(1).max(30).optional().describe("Days of history, default 30."),
      ...proofShape,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async (a) => {
    const q = new URLSearchParams({ url: a.url });
    if (a.window_days) q.set("window_days", String(a.window_days));
    return out(await rt.client.paidCall("score", "GET", "/v1/score?" + q.toString(), undefined, { l402_token: a.l402_token, macaroon: a.macaroon, preimage: a.preimage }));
  });

  server.registerTool("keel_get_receipt", {
    title: "Fetch and check a keel.bot receipt (free)",
    description: "Fetch a keel.bot receipt by id (rcpt_...) or receipt URL, free. Checks its Ed25519 signature against keel.bot's published keys and returns the receipt plus shareable links.",
    inputSchema: { receipt: z.string().describe("Receipt id like rcpt_... or a receipt URL.") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (a) => out(await rt.client.getReceipt(a.receipt)));

  server.registerTool("keel_payment_status", {
    title: "keel payment mode and spending caps",
    description: "Show whether this keel server pays automatically (NWC) or returns invoices for manual payment, and the auto-pay caps and sats spent today. Never reveals wallet secrets.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => out({
    mode: rt.mode, keel_url: rt.client.base,
    payment: rt.autopay ? "nwc_autopay" : "manual (invoice returned to caller)",
    caps: rt.autopay ? rt.autopay.limits : null,
    prices_sats: { verify_delivery: 5, score: 2, get_receipt: 0 },
    notes: rt.notes,
  }));

  return server;
}
