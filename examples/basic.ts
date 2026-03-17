/**
 * Basic usage example for @rankigi/sdk
 *
 * Run with:
 *   npx tsx examples/basic.ts
 *
 * Environment variables:
 *   RANKIGI_API_KEY  — from /dashboard/keys
 *   RANKIGI_AGENT_ID — from /dashboard/agents
 */

import { Rankigi } from "@rankigi/sdk";

const rankigi = new Rankigi({
  apiKey: process.env.RANKIGI_API_KEY!,
  agentId: process.env.RANKIGI_AGENT_ID!,
  onError: (err) => console.error("[rankigi error]", err.message),
});

async function main() {
  // 1. Track a tool call
  const searchInput = { query: "Q4 revenue figures" };
  const searchOutput = { results: ["Revenue was $12M in Q4 2025"] };

  await rankigi.trackToolCall("web_search", searchInput, searchOutput);
  console.log("Tracked tool call: web_search");

  // 2. Track with intent reasoning
  await rankigi.trackWithIntent(
    "database_query",
    { sql: "SELECT * FROM revenue WHERE quarter = 'Q4'" },
    { rows: 42 },
    "User asked about revenue, querying the financial database for Q4 data"
  );
  console.log("Tracked tool call with intent: database_query");

  // 3. Track agent output
  await rankigi.trackAgentOutput("Based on the data, Q4 revenue was $12M, up 15% YoY.");
  console.log("Tracked agent output");

  // 4. Track an error
  await rankigi.trackError(new Error("Rate limit exceeded"), { severity: "warn" });
  console.log("Tracked error");

  // 5. Track custom event
  await rankigi.trackCustomEvent("policy_check", {
    rule: "pii_filter",
    passed: true,
    scanned_fields: 12,
  });
  console.log("Tracked custom event: policy_check");

  console.log("\nAll events tracked successfully!");
}

main().catch(console.error);
