---
summary: "How Recall tags and publishes matching npm, macOS, and Windows releases."
read_when:
  - Cutting a Recall release.
  - Changing version numbers or release workflows.
  - Signing or notarizing Recall.app.
---

# Releasing Recall

For the Mac App Store runtime proof and required installer changes, see
[mac-app-store.md](mac-app-store.md).

Release artifacts are produced from tags named `vX.Y.Z`.

## Prerequisites

- GitHub Pages enabled for the repository.
- `edihasaj/homebrew-tap` and `edihasaj/homebrew-recall` taps created before the first Homebrew publish (the workflow keeps both in sync).
- `HOMEBREW_TAP_GITHUB_TOKEN` secret with write access to both taps if Homebrew publishing should run.
- npm trusted publishing configured for `@edihasaj/recall`, trusting the `edihasaj/recall` repository and the `release.yml` workflow with no environment. The npm job authenticates through GitHub OIDC, so it needs no `NPM_TOKEN` secret. To set it up from a logged-in npm CLI (11.20.0 or later; older CLIs get an unexplained 400 because the registry now requires an allowed action), run `npm trust github @edihasaj/recall --repo edihasaj/recall --file release.yml --allow-publish`, or use the package's Settings page on npmjs.com.
- XcodeGen available in CI through `brew install xcodegen` (handled by the release workflow).
- Local `Recall.app` builds need the standalone Node 24.22.1 (current LTS) pinned in `.nvmrc`.
  The build script rejects another patch version before producing an app. It uses
  the matching Node from `PATH`, `~/.nvm/versions/node/` or
  `~/.local/share/node/`; set `RECALL_NODE_PATH` to
  select another installation. The signed app's bundled Node cannot load a
  newly rebuilt unsigned SQLite addon during a local build.
- `OP_SERVICE_ACCOUNT_TOKEN` repository secret with read access to the
  `Apple Developer ID Application` certificate and `Apple Admin API Key` in
  the `applifyer` 1Password vault. The macOS release job uses the shared
  `apple-codesign` helper pinned to a reviewed commit.

## Explicit production release

Mac-capable release/prebuild workflows and the old automatic release trigger
are paused. Main pushes no longer create tags or dispatch native builds.
`Auto Release` can only prepare a tag through an explicit production request
with `publish=true`; it never dispatches release workflows.

Promote the reviewed release workflow to production, then explicitly select an
existing tag matching the exact production and dispatch SHA. `release.yml`
requires `publish=true`; Apple packaging additionally requires `run_native=true`.
Both flags default off. Native ABI prebuilds require a separate `run_native=true`
production request and default to dry-run. Keep supported ABI combinations; do
not launch the matrix for unrelated changes. See [CI cost policy](ci-cost-policy.md).

The prebuild selection defaults to one Linux x64 Node 24 job. Request exactly
the required OS, architecture and comma-separated `node_versions`; the planner
validates them on Linux before allocating a build runner. An Apple arm64 Node
24 request selects one Mac, not all six Darwin ABI combinations. All supported
Node 20/22/24 and x64/arm64 targets remain available through explicit selectors.

All workflow actions remain pinned. Signing is still native Apple work, while
Windows builds remain on Windows and npm publication runs on Linux.

## Checklist

1. Run `npm version X.Y.Z --no-git-tag-version` to update `package.json` and
   `package-lock.json` together.
2. Give the release its own `## X.Y.Z` section in `CHANGELOG.md`.
3. Run the local gate:

```bash
npm ci
npm run docs:check
npm run typecheck
npm test
npm run build
node dist/cli.js reliability --canary
node dist/cli.js reliability --canary --real-embeddings
node scripts/check-release-package.mjs "$(npm pack --ignore-scripts --silent)"
```

   The last line is the package check of the release job. Run it on the day of the release and before the
   tag: a dependency that published a new version since the lock was written stops the job, and a tag that
   is already public is not moved.

4. Promote the reviewed release commit to `production` and create its matching version tag. Only enable and dispatch the paused workflows after an explicit release request.

## What CI Publishes

The release workflows publish the npm package, build `Recall.app`, sign its
bundled native code and outer app with Developer ID, notarize and staple it,
package it as `Recall.app.zip`, write `Recall.app.zip.sha256`, build both Windows
tray architectures, create a GitHub Release if needed, and upload all platform
assets. The macOS job checks `codesign`, `stapler`, and Gatekeeper before upload.
After downloading both macOS assets into one directory, verify the zip with
`shasum -a 256 -c Recall.app.zip.sha256`.

The daemon's `/update` endpoint waits until these seven release assets are all
uploaded before either desktop app offers an update: the npm package and
checksum, the macOS app and checksum, both Windows tray architectures, and a
checksummed `Recall-Install.ps1` asset. The Windows tray verifies that script
before launching it. The published npm package also includes the same
PowerShell installer for manual use.

The `X.Y.Z` in the tag must match the npm package, macOS app short version,
bundled runtime, and both Windows tray binaries. Release jobs check these values
before uploading assets. The Windows workflow reads its Go toolchain version
from `windows/tray/go.mod`. The macOS and Windows UIs both display `vX.Y.Z`;
the macOS build number stays in `CFBundleVersion` for diagnostics.

### macOS runtime identity

The release signing step signs `Recall.app/Contents/Resources/Runtime/bin/node`
with the stable identifier `com.edihasaj.recall.runtime.node`, hardened runtime,
and the existing `allow-jit` entitlement. The nested signing script verifies the
identifier after signing and fails the release if it differs. Do not replace this
with an ad-hoc identifier: launchd association and runtime diagnostics depend on
the stable value.

For an already-installed LaunchAgent, writing its app association changes only
the on-disk plist. It becomes active after a normal `bootout`/`bootstrap` reload,
not after a KeepAlive respawn; macOS can request first approval after that
identity migration.

The package job uploads `edihasaj-recall-X.Y.Z.tgz` and its `.sha256` file before
attempting npm publication. The Windows installer verifies that checksum and
uses the same release tag for the CLI and tray. A registry authentication
failure therefore does not prevent installation from the GitHub release.

Direct runtime dependencies use exact versions from `package-lock.json`.
Zod has a security floor of `^4.6.6` for GHSA-mrhx-c7xc-m3w5; both npm and
pnpm locks resolve the same patched version. The existing MCP SDK accepts Zod 4
without an override. The gate exercises SDK tool discovery and input validation,
maintenance results, and string-keyed policy and evaluation records.
Both package managers also retain the body-parser 2.4.0 security override for
GHSA-27r3-jxmh-p828, covering the MCP SDK's Express transport dependency.
The bundled UI uses patched Vite 6.4.5 for the launch-editor and development
server advisories affecting Vite through 6.4.3; its separate npm lock is audited
and its production assets are rebuilt with the CLI.
Transformers 4.3.1 and its required ONNX Runtime 1.30.0 accept patched sharp and
adm-zip in consumer installs. The earlier Transformers 4.2.0 dependency ranges
selected vulnerable versions when installing the published package, because
npm ignores overrides inside dependencies. Model names, cache paths, vector
storage and backend selection remain unchanged. Native quantized inference can
differ numerically between runtime versions, so check retrieval against
previously stored vectors before releasing an embedding-runtime update.
`scripts/check-release-package.mjs` installs the archive into a temporary global
prefix without running package scripts, then checks every direct dependency and
ONNX against that lock. It also verifies every installed copy of sharp, adm-zip,
body-parser and Zod and submits the actual installed runtime graph to the public
npm advisory service. The gate fails on dependency drift, any returned advisory,
or an unavailable audit service. This catches dependency drift that `npm ci`
source tests cannot expose. Transitive dependencies with their own ranges are
not all frozen; the package check verifies the published runtime and embedding
stack and audits every installed transitive package.

If `HOMEBREW_TAP_GITHUB_TOKEN` is configured, the workflow renders `Casks/recall.rb` with the real release SHA and pushes it to every tap listed in the workflow's `HOMEBREW_TAP_REPOS` env var (currently `edihasaj/homebrew-tap` and `edihasaj/homebrew-recall`). Inaccessible taps are skipped with a warning so a missing repo never fails the release. The cask source template lives in [packaging/homebrew/Casks/recall.rb.template](../packaging/homebrew/Casks/recall.rb.template), and the renderer is [scripts/render-homebrew-cask.mjs](../scripts/render-homebrew-cask.mjs).

## Website

The landing page is static HTML/CSS in [docs/](../docs/). `.github/workflows/pages.yml` deploys that directory to GitHub Pages on pushes to `main`.

The page `<head>` carries a single JSON-LD block (`WebSite` + `SoftwareSourceCode`) that identifies the site and links it to the canonical `https://github.com/edihasaj/recall` repository through `codeRepository` and `sameAs`. Keep its `description`, `license`, and `programmingLanguage` grounded in `README.md`, `LICENSE`, and `package.json`, and add no ratings, download counts, prices, or guarantees.

Run the local docs check before changing the page:

```bash
npm run docs:check
```

The landing page links directly to the latest release's `Recall.app.zip`, both
Windows tray EXEs, and `Recall-Install.ps1`. Keep those asset names stable.
`docs/downloads.js` selects the hero link by platform; all downloads remain
available without JavaScript. Windows browsers cannot reliably report CPU
architecture, so the hero labels its x64 default and the panel offers ARM64.
The Windows EXEs require Node.js and the CLI. After Node.js 22+ is installed,
the PowerShell installer sets up the CLI and tray.
