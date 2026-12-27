# unit-test

Checks a feature the way a user would: writes scenarios, runs them in a browser through Playwright MCP, and reports PASS, FAIL, or WARN. It complements vitest or jest and does not replace them.

## Usage

```
/unit-test                      # test what changed
/unit-test login --happy-only   # normal flow only
/unit-test --auto --fix         # no approval step, retry after fixing
```

Start your development server first. Use a test database, not production data.

## Preflight script

```bash
node scripts/preflight.mjs
node scripts/preflight.mjs --url http://localhost:3000/login
```

Prints changed files, the dev command and port, and whether the server responds. It does not start anything. Exit codes: `0` responding, `1` not responding or address unknown, `2` error. Requires Node.js 18+.

The report layout is in `assets/report-template.md`. Visual review rules are in `references/interface-polish-rules.md`.
