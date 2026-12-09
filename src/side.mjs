// Side answers: a one-off Haiku call outside the main session, for general
// questions. No tools, no project access, a small system prompt, so it costs
// a fraction of a cent and never touches the main session's cache.

import { aliasOf } from "./prices.mjs";
import { clip, runClaude } from "./classifier.mjs";

export const SIDE_SYSTEM = `You answer a developer's side question while they work with a coding agent. You can't see their project files. Answer directly and concisely, with a short code example when it helps. If the question really needs their code, say so in one line.`;

export function sideInput({ prompt, history = [] }) {
  const lines = [];
  if (history.length) {
    lines.push("Recent conversation with the coding agent, for context (oldest first):");
    for (const h of history.slice(-3)) {
      lines.push(`[user] ${clip(h.prompt, 400)}`);
      if (h.reply) lines.push(`[agent] ${clip(h.reply.replace(/\s+/g, " "), 400)}`);
    }
    lines.push("");
  }
  lines.push("QUESTION:", prompt);
  return lines.join("\n");
}

/**
 * @returns {Promise<{text:string, costUSD:number, ms:number, model:string|null, usage:object}>}
 */
export async function sideAnswer({ prompt, history = [], bin }) {
  const t0 = Date.now();
  const out = await runClaude([
    "-p", sideInput({ prompt, history }),
    "--model", "haiku",
    "--tools", "",
    "--system-prompt", SIDE_SYSTEM,
    "--output-format", "json",
    "--no-session-persistence",
    "--setting-sources", "",
    "--strict-mcp-config",
  ], { bin, timeoutMs: 90_000 });
  const j = JSON.parse(out);
  const ids = Object.keys(j.modelUsage ?? {});
  const u = j.usage ?? {};
  return {
    text: j.result ?? "", isError: !!j.is_error, costUSD: j.total_cost_usd ?? 0, ms: Date.now() - t0,
    model: ids.find(id => aliasOf(id) === "haiku") ?? ids[0] ?? null,
    tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
    outTokens: u.output_tokens || 0,
  };
}
