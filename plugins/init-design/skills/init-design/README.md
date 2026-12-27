# init-design

Documents the design system an existing project already uses, as `docs/design/DESIGN-TOKENS.md` and `docs/design/UX-BRIEF.md`.

## Usage

```
/init-design                 # scan src/ and write both files
/init-design app --dry-run   # preview only
/init-design --deep          # also replace hardcoded values, asking before each step
```

Source code is left unchanged unless you pass `--deep`. It also offers to add a short token section to your root `CLAUDE.md`, and asks first.

## Extraction script

```bash
node scripts/extract-tokens.mjs src > tokens.json
```

Read-only. Reports CSS custom properties per scope, hardcoded values with usage counts, utility classes, and keyframes. It does not interpret Tailwind config, Tailwind utility classes, or Sass variables. Exit codes: `0` success, `2` error. Requires Node.js 18+.

The output layout lives in `assets/`. Edit those templates to change the generated documents.
