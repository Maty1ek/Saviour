# Saviour

**Get more out of your Claude Pro or Max plan in Claude Code, without giving up quality.**

Most of us open one Opus session and stay in it for hours, never quite sure when to start fresh or compact. By then even a one-line question costs a lot, because it drags the whole conversation along with it.

Saviour is a **session manager and model router** for Claude Code, built on Anthropic's own advice for saving usage. For every prompt it picks the model and effort, decides whether to reuse a session or start a clean one, and writes handoff notes before a session gets too big. It does what you'd do yourself if you had the time and knew exactly what each choice costs. You still chat in one normal conversation, and under every answer you see which model ran and what it cost. In our benchmarks it used **11–36% less** than plain Claude Code on Opus, and passed as many hidden quality checks or more.

**Install:** one command in your terminal, `npx github:Maty1ek/Saviour` ([details](#install)).

---

## How it works

```mermaid
flowchart TD
    you(["You type a prompt"]) --> router
    router["<b>Your Claude Code chat</b><br/>runs as a small Haiku router<br/>labels the prompt, passes it on word for word"]
    router -->|"send(prompt, kind, task)"| mgr
    mgr["<b>Saviour</b> (local)<br/>picks the session and effort<br/>that cost least while meeting the bar"]
    mgr --> o1["Opus session<br/>task: login page"]
    mgr --> o2["Opus session<br/>fresh reviewer"]
    mgr --> s1["Sonnet session<br/>questions, research"]
    o1 & o2 & s1 -.->|"answer + footer"| router
```

### 1. Your chat becomes a router

When Saviour is on, your Claude Code chat runs on Haiku and only has one tool: *send this prompt to Saviour*. Haiku doesn't write any code. Its whole job is to read your prompt and label it:

- **What kind of prompt is it?** A question, a small edit, a bug fix, a feature, a plan, a review, research, or something risky like payments, auth or a migration.
- **Which task does it belong to?** The same one, a new one, or one you're coming back to.
- **Does it build on the last answer**, like "ok do that"? Or is it **a correction**, like "still broken"?

Then it hands the prompt over word for word, and shows you the answer word for word when it comes back.

### 2. Picking a session

Saviour keeps up to five real Claude Code sessions running in the background, each on a single model. For every prompt it looks at two things.

**The bar.** Every kind of prompt has a lowest model it's allowed to use and an effort level:

| Prompt | Lowest model | Effort |
|---|---|---|
| questions about the code, status | Sonnet | low |
| small edits (renames, typos) | Opus | low |
| features, fixes, tests | Opus | medium |
| plans, reviews | Opus | medium |
| risky work | Opus | **high** |
| research (needs the web) | Sonnet | medium |

**The price.** For every open session that meets the bar, plus the option of starting a fresh one, Saviour estimates what this prompt would cost there. The estimate covers how much context the session would re-read, whether its cache is still warm, and what it would need to catch up on. Then it takes the cheapest. It won't hop between sessions to save a few cents: switching has to save at least 10%, and opening a new session at least 15%.

A few rules sit on top of that:

- **A new task gets a clean session.** Context left over from unrelated work makes answers worse, so Saviour counts it as a cost.
- **Reviews go to fresh eyes.** A review never goes to the session that wrote the code.
- **Effort changes inside the session.** One Opus session can do a low-effort rename and then a high-effort refactor, and keep its cache the whole time.

### 3. Keeping sessions small

The bigger a session's context, the more every prompt costs and the worse the answers get. So:

- When a session grows past about **80k tokens**, it writes handoff notes (goal, decisions, what's done, what's next, anything you told it not to do), and a fresh session carries on from them. You don't notice; it's still one conversation.
- A big session that's been idle for 50 minutes writes its notes *before* its cache expires, while that's still cheap.
- Long test and build output is cut to the last 120 lines. The full log is saved to a file the session can open if it needs to.

### 4. Keeping everyone in sync

Several sessions working in one folder need to know what the others did. Before a prompt reaches a session, Saviour adds short notes: which files other sessions changed, the current plan if this session hasn't seen it yet, and the previous answer if you're following up on one. Changed files are found by checking the disk before and after each turn, so edits made through shell commands are caught too.

### 5. When something goes wrong

- **You say "that's wrong."** Saviour rewinds the session to just before the failed attempt, so the bad answer is out of its context, and it retries with what you said. Your files stay as they are, and the session is told to re-read them.
- **It's wrong twice in a row.** A fresh Opus session starts at high effort, with a short summary of what went wrong but without the failed attempts steering it.
- **After coding, it runs your tests.** Saviour detects your test command (`npm test`, `cargo test`, `pytest`…) and runs it before the session is allowed to answer. If the tests fail, the session has to fix them first, up to two tries. A failure that was already there before isn't blamed on the change.

### 6. What you see

Every answer ends with one short line: which model ran, at what effort, the kind of prompt, what it cost, and whether your tests passed.

```
◆ Opus·medium · build · $0.11 · tests ✓
```

When something out of the ordinary happens, the line says so in a few words:

```
◆ Opus·medium · fix · $0.07 · tests ✓ · retried without the failed attempt
◆ Opus #2·medium · review · $0.21 · fresh reviewer
↻ Opus handed off to a fresh session (88k) · $0.08
```

Running totals and the comparison with plain Opus are in `/wl-status`, the status line and the dashboard, where they're measured over the whole session. On a single prompt that comparison is mostly noise.

### Why not just switch models?

Switching models mid-conversation is the obvious approach, and it's where this project started. On a subscription, it backfires.

```
switching one conversation:   Opus ──▶ Sonnet ──▶ Opus
                                        ▲          ▲
                              re-read everything   re-read everything
                              (cold cache)         (cold cache)

Saviour:                      Opus session    ──── stays warm ────▶
                              Sonnet session  ──── stays warm ────▶
```

Each model has its own prompt cache. If you move a conversation from Opus to Sonnet, Sonnet has to read the whole history uncached, and that one-off cost usually eats whatever the cheaper model saves. We measured it: switching per prompt cost about the same as just staying on Opus. So Saviour never changes a session's model. It keeps one warm session per model, changes the effort inside them, and starts small, focused sessions instead of growing one huge one.

---

## Results

Each benchmark is a scripted series of real coding prompts. We ran each one twice, once through Saviour and once through plain Claude Code pinned to Opus, then scored both projects with a hidden test suite neither run ever saw.

```
splitcash · 20 prompts, expense-splitting app
  Saviour  ███████████████████░░░░░   $5.82   23% less   all checks pass
  Opus     ████████████████████████   $7.55              all checks pass

tixly · 15 prompts, ticketing backend with planted bugs
  Saviour  █████████████████████░░░   $2.57   11% less   17/17
  Opus     ████████████████████████   $2.87              14/17

time tracker · 12 prompts, built from an empty folder
  Saviour  ████████████████████░░░░   $7.54   18% less   16/16
  Opus     ████████████████████████   $9.21              16/16

tixly · 20 mixed prompts (older version)
  Saviour  ███████████████░░░░░░░░░   $3.18   36% less   22/22
  Opus     ████████████████████████   $5.01              21/22
```

Read these with some care:

- **Dollars are API list prices** for the exact tokens used, as Claude Code reports them. Your subscription doesn't charge you this; it's a way to measure how hard each prompt hits your usage limits.
- **Each row is one run.** Model output varies, so treat the numbers as a direction, not a guarantee.
- **The savings come mostly from lean sessions, fresh reviewers and cheap questions.** On a plain "build this feature" prompt, Saviour costs about the same as Opus, sometimes a bit more.

Prompts, hidden checks and raw logs are all in [`runs/`](runs/).

---

## Install

You need **Claude Code** (signed in with your subscription) and **Node.js 20+**. Then run this in your terminal:

```
npx github:Maty1ek/Saviour
```

That one command adds the plugin, installs it and turns it on. Then **start Claude Code**: run `claude` in a terminal, or open a new chat in VS Code or Cursor. When a Saviour banner (`◆ Saviour …`) shows at the top, it's working. Run the same command again any time to update.

<details>
<summary>Or install from inside Claude Code</summary>

In Claude Code in a terminal (the VS Code/Cursor panel has no `/plugin`), send these **one at a time**. Wait for each one to finish before you send the next; pasting all three at once doesn't work.

1. `/plugin marketplace add Maty1ek/Saviour`
2. `/plugin install saviour@saviour` (pick "Install for you")
3. `/wl-on`

Then start a new session.
</details>

## Commands

These are handled locally, so they're instant and cost nothing.

| Command | What it does |
|---|---|
| `/wl-on`, `/wl-off` | Turn Saviour on or off (start a new session after) |
| `/wl-status` | Your open sessions, their tasks, context size, cost, and the saving vs all-Opus |
| `/wl-force opus\|sonnet\|haiku` | Send every prompt to one model (the session managing keeps running) |
| `/wl-auto` | Back to automatic routing |
| `/wl-dashboard` | Open the dashboard (`/wl-dashboard export` saves it as one HTML file) |
| `/wl-help` | The command list and a short explanation of how routing works |

### Forcing a model doesn't switch off the managing

Want Opus on everything? `/wl-force opus` gives you that, and you still get the rest of Saviour. Only the model choice is fixed. Effort is still set per prompt, a new task still gets a clean session, a session that grows past ~80k still hands off to a fresh one, failed attempts are still taken out of the context, and your tests still run after coding. So you can stay on Opus all day without worrying that the session is getting heavy or quietly burning through your usage.

## Dashboard and settings

`/wl-dashboard` opens a page at `http://127.0.0.1:4747`. It only runs on your machine.

- **Overview:** what you've spent next to the all-Opus estimate, by day, model and kind of prompt, plus quality signals: checks passed, corrections, restarts, handoffs.
- **Projects:** every folder you've used Saviour in, its sessions, and every answer word for word.
- **Routing:** a **Quality ↔ Price** slider with five presets, from *Max saving* (Sonnet writes the code, low effort) to *Max quality* (Opus, high effort everywhere). You can also set the model and effort for each kind of prompt by hand. The default, *Balanced*, is the one we benchmarked.
- **Settings:** test checks on or off, when sessions hand off (auto, or 60k–120k tokens), which models are allowed, and how answers are relayed.

Settings live in `~/.saviour/v45/settings.json` and are read on every prompt, so changes apply right away. `/wl-force` beats all of them.

## Good to know

- **Sessions act without asking you.** The background sessions run in Claude Code's *auto* permission mode, where a safety check approves or blocks each action instead of prompting you. `sudo`, `git push`, `git reset --hard`, `rm -rf` and piping into a shell are always blocked. Still, use it in projects under git.
- **No proxy, no server.** Saviour drives the official `claude` program on your own machine. Your login and your code never pass through anything else.
- **Your data stays local.** Logs, including prompts and answers, are kept in `~/.saviour/`. Each project gets a `.saviour/` folder for task notes, which git ignores by default. A dashboard export contains your prompts and answers, so check it before you share it.
- **Haiku relays every answer.** If it ever rewords one, the footer warns you and the dashboard has the original.
- **Tested on macOS in the terminal.** Linux should be fine. Windows and the VS Code/Cursor panel haven't had much testing yet.
- **Undoing a failed attempt relies on an undocumented Claude Code flag** (`--resume-session-at`). A Claude Code update could break that one feature.

## Uninstall

From your terminal:

```
npx github:Maty1ek/Saviour off         # back to normal Claude Code (same as /wl-off)
npx github:Maty1ek/Saviour uninstall   # turn off and remove the plugin
```

Removing it from inside Claude Code instead? Run `/wl-off` **first**, then `/plugin uninstall saviour@saviour`. If you uninstall while Saviour is on, your settings still point at its router and status line. To fix that, delete the `"agent"` and `"statusLine"` entries from `~/.claude/settings.json`. Your logs stay in `~/.saviour/` until you delete the folder.

## Troubleshooting

| Problem | Fix |
|---|---|
| Installing from inside Claude Code did nothing, or only half of it | The `/plugin` commands were probably pasted together. Send them one at a time, or use the terminal command instead. |
| `/wl-*` says the hook didn't run | Check that the plugin is enabled (`/plugin`) and that `node --version` works in a terminal (20 or newer). |
| Setup or `/wl-on` can't find `claude` | Install Claude Code's command-line tool, or set `SAVIOUR_CLAUDE_BIN` to your `claude` binary. |
| The footer says the session isn't routed | That session started before `/wl-on`. Open a new one. |
| `/wl-on` says your settings already pick an agent | Remove `"agent"` from `~/.claude/settings.json` and try again. |

## Development

```
git clone https://github.com/Maty1ek/Saviour && cd Saviour
npm test                                   # unit tests, no API calls
claude plugin marketplace add "$PWD"       # install from your clone; edits apply live
```

| Folder | What's in it |
|---|---|
| `agents/` | the router's instructions |
| `hooks/` | banner, `/wl-*` commands, cost footer, test checks, output trimming |
| `mcp/` | the session manager: picking sessions, tasks, handoffs, settings |
| `src/` | running `claude` sessions, prices, the cost model |
| `dashboard/` | the local dashboard |
| `runs/` | benchmarks and their raw logs |

## License

MIT. Not affiliated with Anthropic. The idea of weighing a switch's one-time cache cost over several turns comes from Weave's open-source router ([weave-os/router](https://github.com/weave-os/router), Apache-2.0).
