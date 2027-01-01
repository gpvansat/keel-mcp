#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildRuntime, createServer } from "./server.js";

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stderr.write("keel-mcp: MCP server (stdio) for keel.bot\nEnv: KEEL_NWC_URL (optional auto-pay), KEEL_MAX_SATS_PER_CALL (10), KEEL_MAX_SATS_PER_DAY (200), KEEL_MOCK=1 (local mock, no payments), KEEL_URL (default https://api.keel.bot)\n");
    return;
  }
  const rt = await buildRuntime();
  for (const n of rt.notes) process.stderr.write("[keel-mcp] " + n + "\n");
  const server = createServer(rt);
  await server.connect(new StdioServerTransport());
  const stop = async () => { await rt.close(); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}
main().catch((e) => { process.stderr.write("[keel-mcp] fatal: " + String(e?.message ?? e) + "\n"); process.exit(1); });
