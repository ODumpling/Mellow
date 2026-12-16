// Builds, signs, notarizes and publishes a desktop release from this machine:
// `npm run release:mac`. Installed apps update from the release it publishes (desktop/updates.cjs).
//
// Bump the version first (`npm version patch`), then run it from a clean, pushed commit. It tags
// the commit v<version>, uploads to a draft GitHub release and publishes the draft once every file
// is up. `--draft` leaves it as a draft, so installed apps do not see it yet.
//
// Needs: a "Developer ID Application" certificate in the keychain, notarization credentials
// (APPLE_KEYCHAIN_PROFILE from `xcrun notarytool store-credentials`, or APPLE_ID,
// APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID, or APPLE_API_KEY, APPLE_API_KEY_ID and
// APPLE_API_ISSUER) and a GitHub token (GH_TOKEN, or a `gh` login).
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const platform = args.find((a) => !a.startsWith('--')) ?? 'mac'
const draft = args.includes('--draft')

function fail(message) {
  console.error('release: ' + message)
  process.exit(1)
}
const out = (cmd, cmdArgs) =>
  execFileSync(cmd, cmdArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const tryOut = (cmd, cmdArgs) => {
  try {
    return out(cmd, cmdArgs)
  } catch {
    return undefined
  }
}
function run(cmd, cmdArgs, env = process.env) {
  const { status } = spawnSync(cmd, cmdArgs, { stdio: 'inherit', env, shell: false })
  if (status !== 0) fail(cmd + ' ' + cmdArgs.join(' ') + ' failed')
}

if (platform !== 'mac') fail('only mac releases are set up so far: npm run release:mac')
if (process.platform !== 'darwin') fail('mac releases are built on macOS')

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const tag = 'v' + version

if (out('git', ['status', '--porcelain'])) fail('commit or discard your changes first')
const head = out('git', ['rev-parse', 'HEAD'])
run('git', ['fetch', '--quiet', '--tags', 'origin'])
if (!out('git', ['branch', '-r', '--contains', head]))
  fail('push ' + head.slice(0, 7) + ' to origin first')
const tagged = tryOut('git', ['rev-parse', tag + '^{commit}'])
if (tagged && tagged !== head)
  fail(tag + ' already tags ' + tagged.slice(0, 7) + '; bump the version (npm version patch)')

if (!/Developer ID Application/.test(out('security', ['find-identity', '-v', '-p', 'codesigning'])))
  fail('no "Developer ID Application" certificate in the keychain')
const env = { ...process.env }
const notarize =
  env.APPLE_KEYCHAIN_PROFILE ||
  (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID) ||
  (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER)
if (!notarize)
  fail(
    'set notarization credentials, e.g. APPLE_KEYCHAIN_PROFILE after ' +
      '`xcrun notarytool store-credentials <profile>`',
  )
env.GH_TOKEN ||= tryOut('gh', ['auth', 'token'])
if (!env.GH_TOKEN) fail('set GH_TOKEN or log in with `gh auth login`')

const release = tryOut('gh', ['release', 'view', tag, '--json', 'isDraft', '--jq', '.isDraft'])
if (release === 'false') fail(tag + ' is already published; bump the version (npm version patch)')

if (!tagged) run('git', ['tag', tag, head])
run('git', ['push', 'origin', 'refs/tags/' + tag])
// electron-builder uploads each target in parallel, and each creates the release when none
// exists, which leaves the files split across two releases. Create the draft up front instead.
if (!release)
  run(
    'gh',
    ['release', 'create', tag, '--draft', '--verify-tag', '--title', version, '--notes', ''],
    env,
  )
run('npm', ['run', 'build'])
run('npx', ['electron-builder', '--mac', '--publish', 'always'], env)
if (draft) console.log('release: ' + tag + ' uploaded as a draft; publish it on GitHub when ready')
else {
  run('gh', ['release', 'edit', tag, '--draft=false', '--latest'], env)
  console.log('release: published ' + tag + '; installed apps pick it up within a few hours')
}
