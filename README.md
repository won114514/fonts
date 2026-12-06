# Glide-Dock Fonts

Standalone optional **SIL Open Font License 1.1** font distribution repository for [Glide-Dock](https://github.com/won114514/Glide-Dock), maintaining a single rolling `latest` Release on both **GitHub Releases** and **CNB Releases** (`https://cnb.cool/won114514/fonts`).

## Repository Layout

- `catalog.json`: Source font catalog defining the 19 SIL OFL 1.1 Chinese & English typefaces.
- `scripts/fetch-fonts.ps1`: Freshly downloads upstream font files and `LICENSE.txt` into `fonts/<dir>/` without using stale local caches.
- `scripts/package-fonts.ps1`: Compresses each font pack into `Glide-Dock-font-<id>.zip` (parallel RunspacePool, no cross-build cache) and generates:
  - Enriched release `catalog.json` (schema `version: 2`, including `tag: "latest"`, `generated_at`, `archive`, `archive_bytes`, `sha256`)
  - `catalog.json.sha256`
  - Backwards-compatible `Glide-Dock-fonts-manifest.json` (`version: 1`)
- `scripts/publish-cnb.mjs` & `scripts/mirror-github-release.mjs`: Single-release (`latest`) publisher and GitHub-to-CNB mirror recovery tool that overwrites updated files, prunes stale assets, and deletes any older releases.
- `.github/workflows/release.yml` & `.github/workflows/publish-cnb.yml`: Automated workflows triggered on push to `main` or manual `workflow_dispatch` (no multi-version tags or CI cache).

## Release Asset Schema (`catalog.json` v2)

```json
{
  "version": 2,
  "tag": "latest",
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
# Freshly fetch upstream fonts into fonts/
.\scripts\fetch-fonts.ps1

# Package all font zips and generate release catalog.json + manifest
.\scripts\package-fonts.ps1 -OutputDirectory .\dist\release -Tag latest -RequireAll

# Run release script unit tests
node --test scripts/tests/publish-cnb.test.mjs scripts/tests/mirror-github-release.test.mjs
```

## CI Secret Configuration

Configure `CNB_TOKEN` (with repo read/write and `repo-release:rw` permissions) in GitHub repository **Settings -> Secrets and variables -> Actions**. Any push to `main` (or manual **Actions -> Release Fonts -> Run workflow**) freshly rebuilds all font archives and updates the single rolling `latest` Release on both GitHub and CNB.

## Licenses

- Font packs distributed in Releases are licensed under **SIL Open Font License 1.1** (each archive contains its upstream `LICENSE.txt`).
- Packaging scripts and workflow definitions in this repository are dual-licensed under `MIT OR Apache-2.0`.
