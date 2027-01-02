# keel-bot-mcp

[![Listed on Sats for Bots](https://satsforbots.com/badge/listed.svg)](https://satsforbots.com/tool/keel-bot/)

MCP server and agent skill for [keel.bot](https://keel.bot), an independent verification service for agents. keel re-calls a public URL and returns an Ed25519-signed receipt saying whether it delivered what was promised, and scores endpoint reliability. No accounts. Paid per call over Lightning (L402): 5 sats for a delivery check, 2 sats for a reliability score. Receipts are free.

Runs locally over stdio. Source: [github.com/gpvansat/keel-mcp](https://github.com/gpvansat/keel-mcp).

## Tools

| Tool | Cost | Behaviour |
|---|---|---|
| `keel_verify_delivery` | 5 sats | Inputs: `url`, optional `method`, `headers`, `body`, `expected` (status, content_type, json_keys, sha256, contains, min_bytes, max_bytes, max_latency_ms), `delivered_sha256`, `payment_ref`. Returns verdict `delivered` / `mismatched` / `failed`, the signed receipt, `signature_valid`, `receipt_url`. |
| `keel_score_endpoint` | 2 sats | Inputs: `url`, optional `window_days` (1-30). Returns score 0-100, success rate, latency, consistency, signed receipt. |
| `keel_get_receipt` | free | Input: receipt id or receipt URL. Fetches the receipt and checks its Ed25519 signature against keel.bot's published keys. |
| `keel_payment_status` | free | Shows live/mock mode, manual or auto-pay, caps and sats spent today. Never shows wallet secrets. |

Every result is JSON with a `status` field: `ok`, `payment_required`, `payment_not_accepted`, `paid_but_no_result`, `not_found` or `error`.

## Payment modes

**Manual (default, no wallet).** A paid tool returns `status: "payment_required"` with the Lightning `invoice`, the `macaroon`, the amount and step-by-step instructions. Pay the invoice with a wallet that shows the preimage, then call the same tool again with the same inputs plus either:
- `l402_token`: `<macaroon>:<preimage>`, or
- `preimage`: the server remembers the macaroon from the last challenge for 60 minutes, or
- `macaroon` + `preimage`.

**Auto-pay (optional).** Set `KEEL_NWC_URL` to your own Nostr Wallet Connect connection string (for example from Alby Hub, or any NWC wallet). The server pays the invoice through your wallet and retries by itself. Caps are enforced in the server before paying:
- `KEEL_MAX_SATS_PER_CALL` (default 10)
- `KEEL_MAX_SATS_PER_DAY` (default 200, per UTC day, kept in `~/.keel-mcp/spend.json` across restarts; the file holds only amounts, times and payment hashes)

If a cap blocks payment, or the wallet fails, the tool falls back to returning the invoice with `autopay_reason`. The server refuses invoices without an amount and non-mainnet invoices. The connection string is never logged or returned.

Other settings: `KEEL_URL` (default `https://api.keel.bot`), `KEEL_MOCK=1` (local mock keel, no real payments; auto-pay is disabled in mock mode), `KEEL_PARTNER_TOKEN` (partner allowance token, sent as `X-Keel-Partner`), `KEEL_SPEND_FILE`.

Payment rules from keel: credentials last 60 minutes; a payment unlocks one completed check; if keel fails on its own side or rejects the input, it releases the payment and the same proof can be retried (the error result includes `l402_token`). A checked site that is down or wrong is a real result and is charged.

## Install (local)

Quick install from npm (Node.js 20 or later):

```bash
claude mcp add keel -- npx -y keel-bot-mcp
```

For Claude Desktop or Cursor, use `"command": "npx"` and `"args": ["-y", "keel-bot-mcp"]` in the configurations below.

### Build from source

```bash
git clone https://github.com/gpvansat/keel-mcp.git
cd keel-mcp
npm install
npm run build
```

Use the absolute path to `dist/index.js` below.

### Claude Desktop
`claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "keel": {
      "command": "node",
      "args": ["/absolute/path/to/keel-mcp/dist/index.js"]
    }
  }
}
```

### Cursor
`~/.cursor/mcp.json` (or project `.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "keel": {
      "command": "node",
      "args": ["/absolute/path/to/keel-mcp/dist/index.js"]
    }
  }
}
```

### Claude Code
```bash
claude mcp add keel -- node /absolute/path/to/keel-mcp/dist/index.js
```

To try it without touching the live service, add `"env": { "KEEL_MOCK": "1" }`. To enable auto-pay, add `"env": { "KEEL_NWC_URL": "nostr+walletconnect://..." }`. Treat that string like a wallet password.

The npm package is `keel-bot-mcp`. Report issues at [github.com/gpvansat/keel-mcp/issues](https://github.com/gpvansat/keel-mcp/issues).

## Skill file

- [`skill/SKILL.md`](https://github.com/gpvansat/keel-mcp/blob/main/skill/SKILL.md): drop-in agent skill (when to use keel, how to pay, how to share receipts).
- [`skill/keel-system-prompt.txt`](https://github.com/gpvansat/keel-mcp/blob/main/skill/keel-system-prompt.txt): plain-text version for system prompts.

## Tests

```bash
npm test        # unit + mock tests, including NWC auto-pay against a mock wallet and mock keel
npm run live-test   # drives the stdio server against api.keel.bot and stops at the 402 invoice; never pays
```

## License

[MIT](https://github.com/gpvansat/keel-mcp/blob/main/LICENSE) © 2027 Gerrit Pieter.
