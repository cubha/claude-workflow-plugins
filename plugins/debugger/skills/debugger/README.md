# debugger

Finds the root cause of a bug by inserting logs, fixes it, verifies the fix, and removes the logs.

## Usage

```
/debugger login button does nothing
/debugger --pw checkout fails on http://localhost:3000/cart
```

Without `--pw` you run the code and paste the output. With `--pw` the bundled Playwright MCP reproduces the bug in a browser. Project verification commands are shown to you before their first run.

## Cleanup script

```bash
node scripts/debug-logs.mjs preview   # list what would be removed
node scripts/debug-logs.mjs clean     # remove it
node scripts/debug-logs.mjs check     # exit 0 when no marker is left
```

It removes a `[DEBUG-INSERTED]` marker and the single log line below it. Anything it cannot prove to be a one-line log call stays in place and is listed for manual review. Your own logs are not touched. Requires Node.js 18+. Details: `references/cleanup.md`.
