// API list prices, $ per million tokens. Pro doesn't bill these; we use them as
// a relative measure of how hard each turn hits the usage limits.
// Source: Anthropic pricing (2026-11). Verified against the CLI's own costUSD.

export const MODELS = {
  haiku: {
    alias: "haiku", id: "claude-haiku-5-5", name: "Haiku 5.5", rank: 0,
    in: 0.10, out: 0.50, read: 0.01, write5m: 0.125, write1h: 0.20,
    // Haiku 5.5 costs 5x more on requests over 100k input tokens.
    long: { over: 100_000, in: 0.50, out: 2.50, read: 0.05, write5m: 0.625, write1h: 1.00 },
  },
  sonnet: {
    alias: "sonnet", id: "claude-sonnet-5-5", name: "Sonnet 5.5", rank: 1,
    in: 2, out: 10, read: 0.10, write5m: 2.5, write1h: 4,
  },
  opus: {
    alias: "opus", id: "claude-opus-5-5", name: "Opus 5.5", rank: 2,
    in: 4, out: 20, read: 0.20, write5m: 5, write1h: 8,
  },
};

export const TIERS = ["haiku", "sonnet", "opus"];

/** "claude-sonnet-5-5" or "sonnet" -> "sonnet". Unknown -> null. */
export function aliasOf(model) {
  if (!model) return null;
  if (MODELS[model]) return model;
  for (const m of Object.values(MODELS)) if (model === m.id || model.startsWith(m.id)) return m.alias;
  for (const a of TIERS) if (model.includes(a)) return a;
  return null;
}

export const rank = alias => MODELS[alias]?.rank ?? -1;
export const nameOf = model => MODELS[aliasOf(model)]?.name ?? model;

/** Per-token rates ($/token) for a model at a given prompt size. */
export function rates(alias, promptTokens = 0) {
  const m = MODELS[alias];
  if (!m) throw new Error(`unknown model ${alias}`);
  const r = m.long && promptTokens > m.long.over ? m.long : m;
  const M = 1e6;
  return { in: r.in / M, out: r.out / M, read: r.read / M, write5m: r.write5m / M, write1h: r.write1h / M };
}

/** Total prompt tokens of one API call (what the model actually read). */
export const promptTokensOf = u =>
  (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);

/** Cost of one API call, from its `usage` block. */
export function callCost(alias, u) {
  const r = rates(alias, promptTokensOf(u));
  const cw = u.cache_creation_input_tokens || 0;
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? cw;
  const w5m = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  const wOther = Math.max(0, cw - w1h - w5m);
  return (u.input_tokens || 0) * r.in
    + (u.cache_read_input_tokens || 0) * r.read
    + w1h * r.write1h + (w5m + wOther) * r.write5m
    + (u.output_tokens || 0) * r.out;
}
