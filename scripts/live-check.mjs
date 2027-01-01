// Live check against api.keel.bot through the stdio MCP server.
// Stops at the 402 invoice: it never pays, and refuses to run with KEEL_NWC_URL set.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";

if (process.env.KEEL_NWC_URL) { console.error("Refusing: KEEL_NWC_URL is set; live check must not pay."); process.exit(2); }
const env = { ...process.env }; delete env.KEEL_MOCK; delete env.KEEL_PARTNER_TOKEN;
const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve("dist/index.js")], env });
const client = new Client({ name: "keel-mcp-live-check", version: "0" });
await client.connect(transport);
const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
let fails = 0;
const check = (label, cond, extra = "") => { console.log((cond ? "PASS " : "FAIL ") + label + (extra ? " :: " + extra : "")); if (!cond) fails++; };
try {
  const tools = (await client.listTools()).tools.map(t => t.name).sort();
  check("tools listed", JSON.stringify(tools) === JSON.stringify(["keel_get_receipt", "keel_payment_status", "keel_score_endpoint", "keel_verify_delivery"]), tools.join(","));
  const st = await call("keel_payment_status", {});
  check("live mode, manual payment", st.mode === "live" && st.payment.startsWith("manual"), st.keel_url);

  const v = await call("keel_verify_delivery", { url: "https://example.com/", expected: { status: 200, contains: ["Example Domain"] } });
  check("verify: unpaid call stops at payment_required", v.status === "payment_required", v.status);
  check("verify: price 5 sats", v.price_sats === 5 && v.invoice_amount_sats === 5, `price ${v.price_sats}, invoice ${v.invoice_amount_sats}`);
  check("verify: mainnet Lightning invoice", /^lnbc/.test(v.invoice || ""), (v.invoice || "").slice(0, 8) + "...");
  check("verify: macaroon present", !!v.macaroon);
  check("verify: pay instructions present", Array.isArray(v.how_to_pay) && v.how_to_pay.length === 3);

  const s = await call("keel_score_endpoint", { url: "https://example.com/" });
  check("score: unpaid call stops at payment_required", s.status === "payment_required", s.status);
  check("score: price 2 sats", s.price_sats === 2 && s.invoice_amount_sats === 2, `price ${s.price_sats}, invoice ${s.invoice_amount_sats}`);

  const e = await call("keel_verify_delivery", { url: "" });
  check("verify with empty url still asks for payment first", e.status === "payment_required", e.status);

  const bad = await call("keel_verify_delivery", { url: "https://example.com/", l402_token: v.macaroon + ":" + "00".repeat(32) });
  check("bogus proof is not accepted (and nothing paid)", bad.status === "payment_not_accepted", bad.status);

  // A public sample receipt published in keel's docs.
  const rc = await call("keel_get_receipt", { receipt: "https://api.keel.bot/v1/receipts/rcpt_5022f80b48cf479dbaa946cb22c6d898" });
  check("get_receipt: free fetch + signature valid", rc.status === "ok" && rc.signature_valid === true, `${rc.status}, signature_valid=${rc.signature_valid} ${rc.signature_note ?? ""}`);
  const nf = await call("keel_get_receipt", { receipt: "rcpt_" + "0".repeat(32) });
  check("get_receipt: unknown id -> not_found", nf.status === "not_found", nf.status);
} finally { await client.close(); }
console.log(fails ? `${fails} FAILED` : "ALL LIVE CHECKS PASSED (no payments made)");
process.exit(fails ? 1 : 0);
