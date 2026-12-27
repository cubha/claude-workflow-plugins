# design-lint

Checks rendered HTML against your design tokens and a fixed list of anti-patterns. No LLM is involved, so the same input always gives the same result.

## Usage

```
/design-lint docs/design/prototype/*.html
/design-lint http://localhost:3000 --token-source src/app/globals.css
```

## In CI

```bash
node scripts/design-lint.mjs page.html --token-source tokens.css --gate
```

With `--gate`, errors exit non-zero. Without it the script only reports and exits `0`. Warnings never block. Requires Node.js 18+, no npm packages.

## Try it

```bash
node scripts/design-lint.mjs assets/example-pass.html --token-source assets/example-tokens.css --gate   # PASS
node scripts/design-lint.mjs assets/example-fail.html --token-source assets/example-tokens.css --gate   # FAIL
```

Every detector is described in `references/detectors.md`. Pipeline integration is in `references/integration-spec.md`.
