# Glide-Dock Fonts

Standalone optional **SIL Open Font License 1.1** font distribution repository for [Glide-Dock](https://github.com/won114514/Glide-Dock), dual-published to **GitHub Releases** and **CNB Releases** (`https://cnb.cool/won114514/fonts`).

## Repository Layout

- `catalog.json`: Source font catalog defining the 19 SIL OFL 1.1 Chinese & English typefaces.
- `scripts/fetch-fonts.ps1`: Downloads and verifies upstream font files and `LICENSE.txt` into `fonts/<dir>/` with source fingerprint tracking (`fonts/fetch-state.json`).
- `scripts/package-fonts.ps1`: Compresses each font pack into `Glide-Dock-font-<id>.zip` (parallel RunspacePool + cross-build cache) and generates:
  - Enriched release `catalog.json` (schema `version: 2`, including `tag`, `generated_at`, `archive`, `archive_bytes`, `sha256`)
  - `catalog.json.sha256`
  - Backwards-compatible `Glide-Dock-fonts-manifest.json` (`version: 1`)
- `scripts/publish-cnb.mjs` & `scripts/mirror-github-release.mjs`: Verified dual-release publisher and GitHub-to-CNB mirror recovery tool.
- `.github/workflows/release.yml` & `.github/workflows/publish-cnb.yml`: Automated packaging & dual-platform release workflows.

## Release Asset Schema (`catalog.json` v2)

```json
{
  "version": 2,
  "tag": "v1.0.0",
  "generated_at": "2026-12-06T01:30:00Z",
  "fonts": [
    {
      "id": "noto-sans-sc",
      "name": "思源黑体 (Noto Sans SC)",
      "family": "Noto Sans SC",
      "language": "zh",
      "dir": "NotoSansSC",
      "files": ["NotoSansSC-VF.ttf"],
      "license": "SIL OFL 1.1",
      "bundled": true,
      "archive": "Glide-Dock-font-noto-sans-sc.zip",
      "archive_bytes": 8412345,
      "sha256": "..."
    }
  ]
}
```

## Local Usage

```powershell
# Fetch upstream fonts into fonts/
.\scripts\fetch-fonts.ps1

# Package all font zips and generate release catalog.json + manifest
.\scripts\package-fonts.ps1 -OutputDirectory .\dist\release -Tag v1.0.0

# Run release script unit tests
node --test scripts/tests/publish-cnb.test.mjs scripts/tests/mirror-github-release.test.mjs
```

## CI Secret Configuration

Before pushing a release tag (e.g., `v1.0.0`), configure `CNB_TOKEN` (with repo read/write and `repo-release:rw` permissions) in GitHub repository **Settings -> Secrets and variables -> Actions**.

## Licenses

- Font packs distributed in Releases are licensed under **SIL Open Font License 1.1** (each archive contains its upstream `LICENSE.txt`).
- Packaging scripts and workflow definitions in this repository are dual-licensed under `MIT OR Apache-2.0`.
