// The routing decision. Pure function, no network, no model call.
// Every signal is named and weighted so the choice can be explained and tested.

export const TIERS = ["haiku", "sonnet", "opus"];

// A signal is a reason to move up or down. Negative = cheaper tier.
export const SIGNALS = [
  // --- things that cost real money if a small model gets them wrong ---
  { name: "security / concurrency words", weight: 3,
    test: p => /\b(security|vulnerab\w*|race condition|deadlock|concurren\w*|memory leak|data loss|migrat\w*)\b/i.test(p) },
  { name: "stack trace pasted", weight: 3,
    test: p => /(\n\s+at\s+\S+\s*\(|Traceback|^\w*Error:|Exception in|\bpanic:)/m.test(p) },
  { name: "architecture / refactor", weight: 2,
    test: p => /\b(architect\w*|refactor\w*|restructur\w*|trade-?offs?|design a|scale|strategy)\b/i.test(p) },
  { name: "debugging a failure", weight: 2,
    test: p => /\b(why (does|is|do|did)|debug\w*|not working|doesn'?t work|fails?|failing|broken|bug)\b/i.test(p) },
  { name: "code block present", weight: 2, test: p => /```/.test(p) },
  { name: "file paths named", weight: 2,
    test: p => /\b[\w./-]+\.(tsx?|jsx?|mjs|cjs|py|rb|go|rs|java|kt|swift|sql|json|ya?ml|toml|css|html)\b/i.test(p) },

  // --- size as a proxy for how much has to be held in mind at once ---
  { name: "long prompt", weight: 2, test: p => p.length > 900 },
  { name: "medium prompt", weight: 1, test: p => p.length > 300 },
  { name: "multi-step request", weight: 1,
    test: p => /\b(then\b|after that|and also|step \d|\n\s*\d+[.)]\s)/i.test(p) },

  // --- things a cheap model does perfectly well ---
  { name: "short prompt", weight: -2, test: p => p.length < 120 },
  { name: "pure definition question", weight: -2,
    test: p => /^(what|who|when|where) (is|are|was|were)\b/i.test(p.trim()) },
  { name: "mechanical edit", weight: -2,
    test: p => /\b(rename|typo|indent|reformat|lint|capitaliz)\w*\b/i.test(p) },
  { name: "explain briefly", weight: -1,
    test: p => /\b(explicate|explain|define|what does .* mean|in one (line|sentence)|tl;?dr|summar\w+)\b/i.test(p) },
];

export function classify(prompt) {
  const hits = SIGNALS.filter(s => {
    try { return s.test(prompt); } catch { return false; }
  });
  const score = hits.reduce((n, s) => n + s.weight, 0);

  let tier;
  if (score >= 5)      tier = "opus";
  else if (score >= 2) tier = "sonnet";
  else                 tier = "haiku";

  return {
    tier,
    score,
    reasons: hits.map(s => ({ name: s.name, weight: s.weight })),
  };
}

// One line, for the status output.
export function explain(result) {
  if (!result.reasons.length) return "no signals fired";
  return result.reasons
    .map(r => `${r.weight > 0 ? "+" : ""}${r.weight} ${r.name}`)
    .join(", ");
}

// Rough question/task split for the offline fallback.
export function guessKind(prompt) {
  return /\b(fix|add|implement|create|write|edit|change|update|refactor|rename|remove|delete|run|test|build|install|move|make|debug|migrate)\b/i.test(prompt)
    ? "task" : "question";
}
