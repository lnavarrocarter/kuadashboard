# Unreleased changes

Each pull request describes its user-facing change here, in a file of its own, instead of editing
`docs/changelog.md`. Two pull requests never touch the same lines, so they never conflict.

Name the file after the issue and the change, for example `356-cache-logs-on-attach.md`:

```markdown
---
type: added            # added | changed | fixed | removed | security
---

- **What changed (#356):** what it means for the user, in English.

<!-- es -->

- **Qué cambió (#356):** qué significa para el usuario, en español.
```

A change of two kinds (something added and something fixed) is two files.

- The documentation site shows these files under "Unreleased" in the changelog.
- `node scripts/changelog.js check` validates them (it also runs in `npm test`).
- `node scripts/changelog.js preview [en|es]` prints the section as the site will show it.
- At release time, `node scripts/changelog.js release 2.2.0` writes `## v2.2.0 (date)` in both changelogs
  and deletes the files.
