---
name: local-release
description: Bumps the app version, builds the macOS desktop release on this machine, signs and notarizes it when credentials allow, and publishes it as a GitHub release. Use when the user says "create a local release", "local release", "cut a release" or "ship a new version".
---

# Local release

Wraps [scripts/release.mjs](../../../scripts/release.mjs) (`npm run release:mac`), which tags, builds, signs, notarizes and publishes. This skill adds the version bump, the preflight and an unsigned fallback.

Bump level: `patch` unless the user names `minor`, `major` or an exact version.

## 1. Start from origin/main

The working tree must be clean; stop and ask otherwise. Detach instead of checking out `main`, so it works in any worktree:

```sh
git fetch origin --tags
git switch --detach origin/main
```

## 2. Preflight signing

- Developer ID: `security find-identity -v -p codesigning | grep "Developer ID Application"`
- Notarization: `APPLE_KEYCHAIN_PROFILE`, or `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`, or `APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`. None set → try the stored profile: `xcrun notarytool history --keychain-profile mellow >/dev/null 2>&1 && export APPLE_KEYCHAIN_PROFILE=mellow`.
- GitHub: `gh auth status`. Missing → stop; nothing can be uploaded.

Both signing checks pass → **signed path**. Either fails → tell the user which and use the **unsigned path**.

## 3. Bump and push

```sh
npm version <level> --no-git-tag-version
v=$(node -p "require('./package.json').version")
git commit -am "Bump version to $v"   # plus the session's commit attribution lines
git push origin HEAD:main
```

Push rejected (main moved) → `git reset --hard origin/main` after fetching, then redo this step. No tag here: the release script tags the pushed commit.

## 4a. Signed path

```sh
npm run release:mac
```

Run it with Bash `run_in_background: true` (notarization takes several minutes) and wait for it. It tags `v<version>`, uploads to a draft, then publishes it as latest; installed apps update to it within hours. User asked for a draft → `npm run release:mac -- --draft`.

## 4b. Unsigned path

Installed apps must not update to this build (macOS rejects updates not signed by the running app's certificate), so publish it as a **prerelease**, which the updater ignores:

```sh
git tag v$v && git push origin refs/tags/v$v
npm run dist:mac
gh release create v$v --verify-tag --prerelease --title $v --notes "Unsigned/unnotarized local build." \
  release/*-$v-arm64.dmg release/*-$v-arm64-mac.zip
```

Check the file names in `release/` before uploading; electron-builder names them from `productName`.

## 5. Release notes and report

Fill notes from merged PRs since the previous tag:

```sh
prev=$(git describe --tags --abbrev=0 v$v^)
notes=$(mktemp)
git log --merges --format='- %b' $prev..v$v | grep -v '^- $' > "$notes"
gh release edit v$v --notes-file "$notes"   # unsigned: prepend the unsigned warning
```

Report: version, release URL (`gh release view v$v --json url -q .url`), signed + notarized or not, latest or prerelease/draft. Then `git switch -` back to the previous branch.

## Failures

- `release:mac` fails after tagging → the tag and draft stay. Fix the cause and rerun `npm run release:mac`; it reuses both. Never bump again for a retry.
- `vX is already published` → version not bumped; redo step 3.
