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

Releases are **tag-driven**. The `gbumptag` shell function (maintainer's shell
profile; full source in the appendix below) bumps the patch version from the
latest tag, syncs `manifest.json`, commits the sync, and tags **that commit** —
so the tag and the manifest can never disagree (the store bot requires
`manifest.version` == the release tag). **This repo's tags are v-less**
(`0.1.1`, not `v0.1.1`): the store looks for a release tagged *identically* to
`manifest.version`, and CI rejects `v`-prefixed tags loudly.

1. **Keep the tree green:** `npm run build && npx vitest run`.
   User-facing changes? Update the README first (and document any new
   `sql/NNN_*.sql` migration in the README's setup section).
2. **Bump + tag (one command):** `gbumptag manifest.json version` — it
   - computes the next version (patch bump from the latest tag, following
     that tag's `v`-prefix convention — this repo is v-less: `0.1.1` →
     `0.1.2`),
   - writes it into `manifest.json` and commits it
     (`bump manifest.json to X.Y.Z`),
   - creates the annotated tag `X.Y.Z` (**no `v`** — the store requires the
     tag to equal `manifest.version` exactly) **on that commit**,
   - prints the exact push command.

   Generic form: `gbumptag <file> <field> [value]` — `.json` / `.yaml` /
   `.yml`; the optional third argument overrides the written value (default:
   the new tag's version). Called with no arguments it only creates the tag
   (original behavior). Refuses to run on a dirty working tree.
3. **Push branch + tag:** `git push origin main vX.Y.Z` (GitLab). The mirror
   propagates both to GitHub.
4. **Wait ~1–2 min.** The GitHub **Release** workflow
   (`.github/workflows/release.yml`) fires on the tag: runs tests + build and
   attaches `main.js` + `manifest.json` + `styles.css` as **individual** assets to the GitHub
   release `vX.Y.Z`. The store bot requires individual files, not a zip.
5. **Verify the release:**
   - Release exists with both assets:
     <https://github.com/factor1778/obsidian-postgrest-sync/releases>
   - Released manifest matches the tag:
     ```sh
     curl -sL https://github.com/factor1778/obsidian-postgrest-sync/releases/download/vX.Y.Z/manifest.json | grep version
     ```

## Rules & hard-won gotchas

- **Never push to GitHub directly.** The mirror is one-way (GitLab → GitHub);
  a direct GitHub commit diverges `main` and silently breaks *all* future
  mirror syncs (happened once: a web-UI README edit blocked the mirror until
  the histories were reconciled).
- **A tag must never point at a commit whose manifest disagrees with it.**
  `gbumptag manifest.json version` guarantees this. If a mismatch ever shows
  up, fix it at the source (new commit + new tag) — don't rewrite pushed tags.
- **Deleting a bad tag:** delete on GitLab first
  (`git push origin :refs/tags/vX.Y.Z`) + locally (`git tag -d vX.Y.Z`),
  *then* the GitHub release and tag via the UI — otherwise the mirror
  resurrects the GitLab tag.
- **If Actions didn't fire**, check the tag actually reached GitHub:
  ```sh
  git ls-remote https://github.com/factor1778/obsidian-postgrest-sync.git "refs/tags/vX.Y.Z"
  ```

## Community directory submission — LIVE (Dec 2026, v0.1.2)

Submitted through the **Obsidian Community directory** at
[community.obsidian.md](https://community.obsidian.md): sign in with an
Obsidian account → link the GitHub account → add the plugin. The directory
runs an automated review over the manifest (at the default branch HEAD), the
matching GitHub release, and the source/build.

**The old fork+PR flow is retired:** `obsidianmd/obsidian-releases` is now a
read-only hourly mirror of the directory (PRs disabled) — submissions never
touch it. The in-app browser list (`community-plugins.json` asset) regenerates
on Obsidian's schedule after publication.

Submitted **mobile-capable** (`isDesktopOnly: false` — iOS device-verified;
no Node/Electron APIs, so mobile is legitimate per the submission
requirements).

## Updates after acceptance

Releases are picked up automatically: `gbumptag manifest.json version` →
push → CI attaches the new assets → users get the update in-app. Review
feedback is addressed by updating the repo + publishing a new incremented
release. Listing description/entry edits happen on community.obsidian.md;
`minAppVersion` changes go in the repo manifest (the directory reads it from
HEAD).

## Appendix: the `gbumptag` function

Paste into your shell profile (zsh/bash; macOS `sed`):

```zsh
gbumptag() {
    local latest new_tag version major minor patch prefix file field value branch
    # newest tag BY VERSION, v-prefix ignored (so 0.3.0 outranks v0.2.3)
    latest=$(git tag | awk '{v=$0; sub(/^v/,"",v); print v "\t" $0}' | sort -V | tail -1 | cut -f2)
    if [[ -z "$latest" ]]; then
      new_tag="v1.0.0"
    else
      prefix=""
      [[ "$latest" == v* ]] && prefix="v"    # follow that tag's convention
      version="${latest#$prefix}"
      IFS='.' read -r major minor patch <<< "$version"
      patch=$((patch + 1))
      new_tag="${prefix}${major}.${minor}.${patch}"
    fi
    file="${1:-}"
    field="${2:-}"
    value="${3:-${new_tag#v}}"   # default: the new tag's version

    if [[ -n "$file" && -z "$field" ]]; then
      echo "usage: gbumptag [file field [value]]   e.g. gbumptag manifest.json version" >&2
      return 1
    fi
    if [[ -n "$file" && ! -f "$file" ]]; then
      echo "gbumptag: $file not found" >&2
      return 1
    fi
    if ! git diff --quiet || ! git diff --cached --quiet; then
      echo "gbumptag: working tree not clean — commit or stash first" >&2
      return 1
    fi

    if [[ -n "$file" ]]; then
      case "$file" in
        *.json)
          local esc_value="${value//&/\\&}"
          sed -i '' -E "s/(\"${field}\"[[:space:]]*:[[:space:]]*\")[^\"]*/\1${esc_value}/" "$file"
          ;;
        *.yaml|*.yml)
          sed -i '' -E "s/^(${field}:[[:space:]]*).*/\1${value}/" "$file"
          ;;
        *)
          echo "gbumptag: unsupported file type '$file' (expected .json/.yaml/.yml)" >&2
          return 1
          ;;
      esac
      if git diff --quiet -- "$file"; then
        echo "gbumptag: field '$field' not found in $file — nothing updated" >&2
        return 1
      fi
      git add "$file"
      git commit -q -m "bump ${file} to ${new_tag}"
      echo "Updated $file ($field -> $value), committed."
    fi

    git tag -a "$new_tag" -m "$new_tag"
    branch=$(git branch --show-current)
    echo "Latest: $latest -> New: $new_tag"
    [[ -n "$branch" ]] && echo "Push with: git push origin ${branch} ${new_tag}"
}
```