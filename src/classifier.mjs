// Classifier: one fresh, stateless Haiku call per prompt. It sees the new
// prompt plus the last few turns, so follow-ups like "ok do it" make sense.
// If the call fails, we fall back to offline regex rules and say so.

import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { classify as heuristic, guessKind } from "./heuristic.mjs";
import { aliasOf } from "./prices.mjs";

export const SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["question", "task"] },
    tier: { type: "string", enum: ["haiku", "sonnet", "opus"] },
    about_current_work: { type: "boolean" },
    planning: { type: "boolean" },
    why: { type: "string" },
  },
  required: ["kind", "tier", "about_current_work", "planning", "why"],
  additionalProperties: false,
};

export const SYSTEM = `You route prompts for a coding agent that can run on Claude Haiku, Sonnet or Opus. Decide what the NEW prompt needs. Do not answer it.

You are an economist: Opus costs about 2x Sonnet per token, Haiku far less. Spend Opus where a weak answer gets expensive later (bugs that ship, rework, a shaky foundation everything is built on), and nowhere else.

kind:
- "task": the agent must read, search, edit, create or run files or commands in the project to do it.
- "question": it can be answered from knowledge and the conversation alone, without touching the project.

tier for a task (only "sonnet" or "opus"):
- "sonnet": normal coding work. Features, ordinary bugs, tests, small refactors, mechanical edits, renames, typos. Also building something whose design is already decided: the prompt or an agreed plan spells out what to make (names, rules, behaviour), even for a new project or module.
- "opus": hard work where a wrong change is costly. Subtle or intermittent bugs, concurrency, race conditions, security, money or data loss, migrations, large or risky refactors, reviewing a whole codebase for bugs.
- "opus" also for foundations, when the design is still open: planning a project or a feature, choosing architecture, data model, project structure, APIs or tech, writing or reviewing a plan or spec, deciding how to approach something big. Everything later is built on these decisions.
Judge by what the request asks, not by what the project is about. "Fix the failing tests" or an ordinary bug is "sonnet" even in payment code, unless the prompt itself describes a subtle or risky problem.

tier for a question (any tier):
- "haiku": general knowledge, definitions, quick how-to, short factual explanations.
- "sonnet": deeper reasoning. Comparing approaches, design tradeoffs, explaining tricky behavior.
- "opus": a foundation decision for this project: which architecture, data model, stack or overall approach to choose, or judging a plan. Not general comparisons ("X vs Y in general" is sonnet).

planning: true if the prompt asks to plan, design or decide the foundation (architecture, structure, approach, a plan or spec), as a task or a question. False for building, fixing, explaining or running things.

about_current_work: true if the prompt is about the ongoing work in the recent conversation: why the agent did something, whether a change is safe, what it might break, or a short follow-up like "ok do it", "yes", "now also add tests". False for unrelated or general prompts.

Short follow-ups ("ok do it", "go ahead", "yes") inherit the kind and difficulty of what they approve.

Pick the lowest tier that will do the job well.
why: one short phrase, at most 8 words, saying why.`;

export const clip = (s, n) => (s.length > n ? s.slice(0, n) + "…" : s);

/** Build the classifier input from the new prompt and recent history. */
export function buildInput({ prompt, history = [], current = null }) {
  const lines = [];
  lines.push(`Current model: ${current ?? "none yet"}`);
  if (history.length) {
    lines.push("", "Recent conversation (oldest first):");
    for (const h of history.slice(-3)) {
      lines.push(`[user] ${clip(h.prompt, 400)}`);
      if (h.reply) lines.push(`[agent · ${h.model} · ${h.kind}] ${clip(h.reply.replace(/\s+/g, " "), 400)}`);
    }
  }
  lines.push("", "NEW PROMPT:", clip(prompt, 4000));
  return lines.join("\n");
}

/** Clamp a classifier result to the pools: tasks -> sonnet|opus, questions -> any tier. */
export function applyPools({ kind, tier }) {
  if (kind === "task") return tier === "opus" ? "opus" : "sonnet";
  return ["haiku", "sonnet", "opus"].includes(tier) ? tier : "sonnet";
}

export function runClaude(args, { timeoutMs = 45_000, bin = "claude" } = {}) {
  return new Promise((resolve, reject) => {
    // stdin closed (claude -p reads stdin otherwise); cwd in tmp so no project CLAUDE.md is loaded.
    const p = spawn(bin, args, { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", d => (out += d));
    p.stderr.on("data", d => (err += d));
    const timer = setTimeout(() => { p.kill("SIGTERM"); reject(new Error(`classifier timed out after ${timeoutMs / 1000}s`)); }, timeoutMs);
    p.on("error", e => { clearTimeout(timer); reject(e); });
    p.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`classifier exited ${code}: ${err.trim().slice(-300)}`));
      resolve(out);
    });
  });
}

/**
 * @returns {Promise<{kind:string, tier:string, need:string, aboutCurrentWork:boolean, why:string,
 *   costUSD:number, ms:number, model:string|null, source:"haiku"|"rules", error?:string}>}
 */
export async function classify({ prompt, history = [], current = null, bin }) {
  const t0 = Date.now();
  try {
    const out = await runClaude([
      "-p", buildInput({ prompt, history, current }),
      "--model", "haiku",
      "--tools", "",
      "--system-prompt", SYSTEM,
      "--json-schema", JSON.stringify(SCHEMA),
      "--output-format", "json",
      "--no-session-persistence",
      "--setting-sources", "",
      "--strict-mcp-config",
    ], { bin });
    const j = JSON.parse(out);
    const s = j.structured_output;
    if (!s?.kind || !s?.tier) throw new Error("classifier returned no structured output");
    const ran = Object.keys(j.modelUsage ?? {}).map(aliasOf);
    return {
      kind: s.kind, tier: s.tier, need: applyPools(s), aboutCurrentWork: !!s.about_current_work, planning: !!s.planning,
      why: s.why, costUSD: j.total_cost_usd ?? 0, ms: Date.now() - t0,
      model: ran.includes("haiku") ? "haiku" : ran[0] ?? null, source: "haiku",
    };
  } catch (e) {
    const h = heuristic(prompt);
    const kind = guessKind(prompt);
    return {
      kind, tier: h.tier, need: applyPools({ kind, tier: h.tier }), aboutCurrentWork: false, planning: false,
      why: "offline rules: " + (h.reasons.map(r => r.name).join(", ") || "no signals"),
      costUSD: 0, ms: Date.now() - t0, model: null, source: "rules", error: e.message,
    };
  }
}
