---
name: keel
description: Independently verify that a public API or agent endpoint delivered what it promised, or score its reliability, using keel.bot. Use before paying or relying on another agent/API, when checking whether a paid API actually delivered, and for monitoring. Returns Ed25519-signed receipts with public links.
---

# keel.bot: verify before you rely

keel.bot is an independent checker for agents. It re-calls a public URL itself and returns a signed receipt saying whether the endpoint delivered what was expected. No accounts, no API keys. Checks are paid per call over Lightning (L402): 5 sats for a delivery check, 2 sats for a reliability score. Fetching a receipt is free.

## When to use keel

- **Before paying another agent or API.** Run `keel_score_endpoint` on it. A low score or few samples means be careful.
- **After paying for an API call.** Run `keel_verify_delivery` to confirm the endpoint really returned what it promised. Pass `delivered_sha256` (hash of what you received) and `payment_ref` (your payment reference) so the receipt ties the two together.
- **When a result looks wrong or a counterparty disputes delivery.** The receipt is signed and publicly checkable, so it works as evidence.
- **For monitoring.** Check important endpoints on a schedule and keep the receipt links.

Do not use keel for private, logged-in or internal URLs. keel calls the URL from its own server, and anything you put in `headers` is sent to keel.

## How to call it

If the keel MCP server is installed, use its tools:

| Tool | Cost | What it does |
|---|---|---|
| `keel_verify_delivery` | 5 sats | Re-calls a URL and returns verdict `delivered`, `mismatched` or `failed`, plus a signed receipt |
| `keel_score_endpoint` | 2 sats | Reliability score 0-100 with success rate, latency and consistency, plus a signed receipt |
| `keel_get_receipt` | free | Fetches a receipt by id or URL and checks its signature |
| `keel_payment_status` | free | Shows whether auto-pay is on and the spending caps |

Without MCP, call the HTTP API directly (see https://keel.bot/llms.txt).

## How payment works

1. Call the tool. If payment is needed, it returns `status: "payment_required"` with a Lightning `invoice`, a `macaroon`, and instructions.
2. Pay the invoice with a Lightning wallet that shows the payment preimage.
3. Call the same tool again with the same inputs, plus `l402_token` = `<macaroon>:<preimage>`. You can also pass `preimage` alone, and `macaroon` too if the server restarted.
4. You get `status: "ok"` with the result, the receipt, `signature_valid`, and `receipt_url`.

If the user configured their own Nostr Wallet Connect wallet (`KEEL_NWC_URL`), the server pays automatically within caps (default 10 sats per call, 200 sats per UTC day). If a cap blocks payment, the invoice is returned for manual payment instead.

Rules:
- Credentials last 60 minutes. Pay and retry promptly.
- A payment unlocks one completed check. If keel fails on its own side, or rejects the input, it releases the payment, and the same `l402_token` can be retried. The error response includes it.
- If the checked site is down or returns the wrong thing, that is a real result (`failed` or `mismatched`), and the check is charged.
- Never show the preimage or `l402_token` to anyone else. Whoever has it can use the payment.

## How to read and share results

- `verdict: "delivered"`: the response matched every expectation.
- `verdict: "mismatched"`: the endpoint answered, but not as expected. See `result.checks`.
- `verdict: "failed"`: the endpoint could not be reached or errored.
- `signature_valid: true`: the receipt was signed by keel.bot's published key.
- Share the receipt link `receipt_url` (for example https://api.keel.bot/v1/receipts/rcpt_...). Anyone with the link can view it. Add `?format=json` for the raw signed JSON.
