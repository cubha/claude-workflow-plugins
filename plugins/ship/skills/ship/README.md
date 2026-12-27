# ship

Commits, pushes, opens a PR, merges it, and cleans up the branch in one run.

## Usage

```
/ship                      # feature -> develop, or -> main when there is no develop
/ship --main fix login     # release to main with a commit message
/ship --yes                # skip the single confirmation
```

You are asked once, right before the first write to the remote. The plan lists the branches, changed files, check results, and merge method. `--yes` skips that question, but a detected secret, a failed or missing functional check, or a critical security finding still stops the run.

## Requirements

- `git` with an `origin` remote, and the GitHub CLI (`gh`) signed in
- Node.js 18+ for the secret scan. Without it the scan is reported as not run

## Secret scan on its own

```bash
node scripts/secret-scan.mjs                     # uncommitted changes
node scripts/secret-scan.mjs --base origin/main  # plus unpushed commits
```

Exit codes: `0` none found, `1` found, `2` could not scan. Values are masked. It matches known key formats, so it does not replace a dedicated scanner. Details: `references/secret-scan.md`.
