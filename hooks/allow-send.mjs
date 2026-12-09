#!/usr/bin/env node
// PreToolUse hook: pre-approve Saviour's own `send` tool (the router's only tool),
// so the user isn't asked for permission on every prompt. Nothing else is touched.
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "saviour's own session tool" },
  }));
});
