# Releasing PostgREST Sync

## Repository flow

- **GitLab (private — source of truth):**
  `gitlab.service.local.mbazaraa.com/home-lab-group/obsidian-postgrest-sync`
  — all development happens here; push to `origin` (`main`).
- **GitHub (public — release channel):**
  `https://github.com/factor1778/obsidian-postgrest-sync`
  — fed exclusively by GitLab's push mirror. **Never push directly to GitHub.**

The Obsidian community store requires public source + a GitHub release — that
is what the GitHub repo provides.

## Cutting a release

1. Bump `version` in **both** `manifest.json` and `package.json`.
2. User-facing changes? Update the README (and document any new
   `sql/NNN_*.sql` migration in the README's setup section).
3. `npm run build && npx vitest run` — keep it green (the release workflow
   re-runs both).
4. Commit + `git push origin main` (GitLab) → verify the commit lands on
   GitHub (mirror).
5. Tag + push: `git tag vX.Y.Z && git push origin vX.Y.Z` — the tag
   propagates via the mirror.
6. The GitHub **Release** workflow (`.github/workflows/release.yml`) runs
   tests + build and attaches `main.js` + `manifest.json` as individual
   assets to the GitHub release `vX.Y.Z`. **Verify the assets exist** — the
   store bot requires individual files, not a zip.
7. Sanity: download the release's `manifest.json` — its `version` must match
   the tag.

## One-time community store submission

See the Phase 9 checklist in `TODO.md` (verified against the official docs):
fork `obsidianmd/obsidian-releases` → add the entry to `community-plugins.json`
→ open the PR (only that file may be modified) → the automated review scans
manifest / releases / source / build. The plugin is submitted
**mobile-capable** (`isDesktopOnly: false` — iOS device-verified, Aug 2026).

## Updates after acceptance

Only the initial submission goes through review; later releases are picked up
automatically: bump versions → tag → CI attaches the new assets. If
`minAppVersion` ever changes, the `community-plugins.json` entry needs a PR.