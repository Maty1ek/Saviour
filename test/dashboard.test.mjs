import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Throwaway homes and bench dir: never touch the real ones.
const root = mkdtempSync(join(tmpdir(), "wl-dash-"));
process.env.SAVIOUR_HOME = join(root, "wl");
process.env.SAVIOUR_CLAUDE_HOME = join(root, "claude");
process.env.SAVIOUR_BENCH = join(root, "bench");
mkdirSync(join(root, "bench", "results", "r1"), { recursive: true });
mkdirSync(process.env.SAVIOUR_HOME, { recursive: true });
writeFileSync(join(root, "bench", "meta.json"), JSON.stringify({ title: "t", prompts: [{ kind: "q", expect: "router" }], checks: {} }));
const evil = "</script><script>alert(1)</script>";
writeFileSync(join(root, "bench", "results", "r1", "v45.jsonl"), JSON.stringify({ mode: "v45", turn: 1, prompt: "p", usd: { total: 0.01 }, answer: evil, routes: [] }) + "\n");
writeFileSync(join(root, "bench", "results", "r1", "opus.jsonl"), JSON.stringify({ mode: "opus", turn: 1, prompt: "p", usd: { total: 0.08 }, answer: "a" }) + "\nnot json\n");
writeFileSync(join(root, "bench", "results", "r1", "title.txt"), "Run one\n");
writeFileSync(join(process.env.SAVIOUR_HOME, "turns.jsonl"), [
  { kind: "v45-session", cwd: "/a", at: "2026-12-05T10:00:00Z", session: "planner", usd: 0.1 },
  { kind: "v45-session", cwd: "/b", at: "2026-12-05T11:00:00Z", session: "builder_sonnet", usd: 0.2 },
  { kind: "turn", cwd: "/a" },
].map((r) => JSON.stringify(r)).join("\n") + "\n");

test("bench data: runs with both sides, bad lines skipped", async () => {
  const { benchData } = await import("../dashboard/server.mjs");
  const d = benchData();
  assert.equal(d.meta.title, "t");
  assert.equal(d.runs.length, 1);
  assert.equal(d.runs[0].title, "Run one");
  assert.equal(d.runs[0].v45.length, 1);
  assert.equal(d.runs[0].opus.length, 1);
  assert.equal(d.runs[0].checkV45, null);
});

test("sessions data: routed turns grouped by folder, newest folder first", async () => {
  const { sessionsData } = await import("../dashboard/server.mjs");
  const d = await sessionsData();
  assert.deepEqual(d.projects.map((p) => [p.cwd, p.rows.length]), [["/b", 1], ["/a", 1]]);
});

test("export: one file, data inside, an answer can't close the script tag", async () => {
  const { exportHTML } = await import("../dashboard/server.mjs");
  const f = join(root, "out.html");
  await exportHTML(f);
  const html = readFileSync(f, "utf8");
  assert.match(html, /window\.WL_DATA = \{/);
  assert.ok(!html.includes(evil), "raw </script> must not appear");
  assert.equal(html.match(/<\/script>/g).length, 2); // the data block and the app script only
});

test("/wl-dashboard starts the server detached; export reports the file", async () => {
  const { dashboard } = await import("../hooks/prompt.mjs");
  const calls = [];
  const fakeRun = (cmd, args, opts) => { calls.push({ args, opts }); return { unref() {} }; };
  assert.match(dashboard("", "/proj", { run: fakeRun }), /127\.0\.0\.1:4747/);
  assert.ok(calls[0].args.includes("--open") && calls[0].args.includes("/proj"));
  assert.equal(calls[0].opts.detached, true);
  const msg = dashboard("export", "/proj", { runSync: () => ({ status: 0 }) });
  assert.match(msg, /dashboard-export\.html[\s\S]*contains your prompts/);
});

// --- settings through the dashboard: token, host check, validation --------------------------

test("settings endpoint: needs the page's token, a local Host and JSON; saves validated settings", async () => {
  const { serve } = await import("../dashboard/server.mjs");
  const { settingsFile } = await import("../mcp/settings.mjs");
  const lines = [];
  const server = serve({ port: 0, token: "t".repeat(48), quiet: true, applyStatusLine: (on) => lines.push(on), statusLineOn: () => false });
  await new Promise((r) => server.once("listening", r));
  const port = server.address().port, base = `http://127.0.0.1:${port}`;
  const post = (body, headers = {}) => fetch(`${base}/api/settings`, { method: "POST", headers: { "content-type": "application/json", "x-wl-token": "t".repeat(48), ...headers }, body: JSON.stringify(body) });
  try {
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, new RegExp(`<meta name="wl-token" content="${"t".repeat(48)}">`));
    assert.equal((await post({ settings: { quality: 10 } }, { "x-wl-token": "nope" })).status, 403);
    assert.equal((await post({ settings: { quality: 10 } }, { "x-wl-token": "" })).status, 403);
    assert.equal((await post({ settings: { quality: 10 } }, { origin: "http://evil.example" })).status, 403);
    assert.equal((await post({ settings: { quality: 10 } }, { "content-type": "text/plain" })).status, 415);
    // Another site pointing its own name at 127.0.0.1 (DNS rebinding): refused, page and API alike.
    const { request } = await import("node:http");
    const status = (path) => new Promise((ok) => request({ host: "127.0.0.1", port, path, headers: { host: `evil.example:${port}` } }, (res) => { res.resume(); ok(res.statusCode); }).end());
    assert.equal(await status("/"), 403);
    assert.equal(await status("/api/usage"), 403);
    const bad = await fetch(`${base}/api/settings`, { method: "POST", headers: { "content-type": "application/json", "x-wl-token": "t".repeat(48) }, body: "{oops" });
    assert.equal(bad.status, 400);
    const ok = await post({ settings: { quality: 90, kinds: { build: { model: "haiku", effort: "warp" } }, evil: "<script>" }, statusline: true });
    assert.equal(ok.status, 200);
    const d = await ok.json();
    assert.equal(d.settings.quality, 90);
    assert.deepEqual(d.settings.kinds, { build: { model: "haiku" } });
    assert.deepEqual(lines, [true]);
    assert.equal(JSON.parse(readFileSync(settingsFile(), "utf8")).evil, undefined);
    const got = await (await fetch(`${base}/api/settings`)).json();
    assert.equal(got.settings.quality, 90);
    assert.equal(got.presets.length, 5);
  } finally {
    server.close();
  }
});

test("usage data: slim rows with the model split and check result, no prompts or answers", async () => {
  const { usageData } = await import("../dashboard/server.mjs");
  writeFileSync(join(process.env.SAVIOUR_HOME, "turns.jsonl"), [
    { kind: "v45-session", cwd: "/a", at: "2026-12-08T10:00:00Z", session: "opus-1", usd: 0.3, opusUSD: 0.4, need: "build", prompt: "secret", answer: "secret",
      usageByModel: { "claude-opus-5-5": { costUSD: 0.3 } }, check: { cmd: "npm test", ok: true, tries: 1, out: "long" } },
    { kind: "v45-session", cwd: "/a", at: "2026-12-08T10:05:00Z", session: "sonnet-1", usd: 0.1, model: ["claude-sonnet-5-5"], handoff: true },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const { rows } = await usageData();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].byModel, { "claude-opus-5-5": 0.3 });
  assert.deepEqual(rows[0].check, { ok: true, tries: 1, before: false, timedOut: false });
  assert.equal(rows[0].prompt, undefined);
  assert.equal(rows[0].answer, undefined);
  assert.deepEqual(rows[1].byModel, { "claude-sonnet-5-5": 0.1 });
});
