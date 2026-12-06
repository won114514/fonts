import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const apiOrigin = 'https://api.cnb.cool';
const ROLLING_TAG = 'latest';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function git(args, token, cwd) {
  const helper = '!f() { if test "$1" = get; then printf "%s\\n" "username=cnb" "password=$CNB_TOKEN"; fi; }; f';
  return execFileSync('git', ['-c', 'credential.helper=', '-c', 'credential.helper=' + helper, ...args], {
    cwd, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, CNB_TOKEN: token, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export async function publishCnb({
  repository = 'won114514/fonts', tag = ROLLING_TAG, assetsDirectory, notesFile, token, branch = 'main',
  cwd = process.cwd(), fetchImpl = fetch, runGit = args => git(args, token, cwd),
  log = console.log, syncSource = true, publication = 'auto',
}) {
  if (!token) throw new Error('CNB_TOKEN is required; configure it as a repository Actions secret.');
  if (!['auto', 'release', 'commit'].includes(publication)) throw new Error('CNB publication must be auto, release, or commit.');
  if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(repository ?? '')) throw new Error('CNB repository must be an organization/repository path.');
  if (tag !== ROLLING_TAG) throw new Error('Fonts repository maintains only a single rolling "' + ROLLING_TAG + '" release.');
  if (!/^[A-Za-z0-9_.\/-]+$/.test(branch) || branch.includes('..')) throw new Error('Invalid release branch.');

  const catalogName = 'catalog.json';
  const catalogChecksumName = 'catalog.json.sha256';
  const manifestName = 'Glide-Dock-fonts-manifest.json';

  const catalogBytes = await readFile(path.resolve(cwd, assetsDirectory, catalogName));
  const catalogChecksum = await readFile(path.resolve(cwd, assetsDirectory, catalogChecksumName));
  const manifestBytes = await readFile(path.resolve(cwd, assetsDirectory, manifestName));

  const catalogHash = sha256(catalogBytes);
  const checksumMatch = catalogChecksum.toString('utf8').trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
  if (!checksumMatch || checksumMatch[1].toLowerCase() !== catalogHash || checksumMatch[2] !== catalogName) {
    throw new Error('catalog.json SHA-256 does not match its checksum file.');
  }

  let catalog;
  try { catalog = JSON.parse(catalogBytes.toString('utf8')); }
  catch { throw new Error('catalog.json JSON is invalid.'); }
  if (catalog?.version !== 2 || !Array.isArray(catalog?.fonts) || catalog.fonts.length === 0) {
    throw new Error('catalog.json format is invalid (expected schema version 2 with non-empty fonts array).');
  }

  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); }
  catch { throw new Error('Font manifest JSON is invalid.'); }
  if (manifest?.version !== 1 || !Array.isArray(manifest?.fonts) || manifest.fonts.length !== catalog.fonts.length) {
    throw new Error('Font manifest format or font count does not match catalog.json.');
  }

  // Upload zip archives before catalog/manifest metadata so mid-publish clients
  // never observe a new catalog referencing an archive that is not yet attached.
  const files = [];
  let totalArchiveBytes = 0;
  for (const font of catalog.fonts) {
    if (!font?.id || !font?.dir || !/^Glide-Dock-font-[a-z0-9-]+\.zip$/.test(font?.archive ?? '') || !/^[a-fA-F0-9]{64}$/.test(font?.sha256 ?? '')) {
      throw new Error('catalog.json contains an invalid font archive entry.');
    }
    const manifestEntry = manifest.fonts.find(item => item.id === font.id);
    if (!manifestEntry || manifestEntry.archive !== font.archive || Number(manifestEntry.archive_bytes) !== Number(font.archive_bytes) || manifestEntry.sha256?.toLowerCase() !== font.sha256.toLowerCase()) {
      throw new Error('Glide-Dock-fonts-manifest.json disagrees with catalog.json for: ' + font.id);
    }
    const archiveBytes = await readFile(path.resolve(cwd, assetsDirectory, font.archive));
    if (archiveBytes.length !== Number(font.archive_bytes) || sha256(archiveBytes) !== font.sha256.toLowerCase()) {
      throw new Error('Font archive checksum does not match catalog.json: ' + font.archive);
    }
    totalArchiveBytes += archiveBytes.length;
    files.push({ name: font.archive, bytes: archiveBytes });
  }
  files.push(
    { name: manifestName, bytes: manifestBytes },
    { name: catalogChecksumName, bytes: catalogChecksum },
    { name: catalogName, bytes: catalogBytes },
  );

  const commit = runGit(['rev-parse', 'HEAD']);
  runGit(['diff', '--quiet', 'HEAD']);

  let notes;
  if (notesFile) {
    notes = await readFile(path.resolve(cwd, notesFile), 'utf8');
  } else {
    const totalMb = (totalArchiveBytes / (1024 * 1024)).toFixed(1);
    const updatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    notes = `# Glide-Dock Fonts\n\n- Included font packs: **${catalog.fonts.length}** (SIL Open Font License 1.1)\n- Total archive size: **${totalMb} MB**\n- Updated at: \`${updatedAt}\` (\`${commit.slice(0, 7)}\`)\n- Release catalog: \`catalog.json\` (schema v2) & \`catalog.json.sha256\`\n`;
  }
  if (!notes.trim()) throw new Error('Release notes must not be empty.');

  const repoPath = '/' + repository.split('/').map(encodeURIComponent).join('/');
  function safeMessage(value) { return String(value).replaceAll(token, '[redacted]').replace(/https?:\/\/\S+/g, '[URL]'); }
  async function request(route, { method = 'GET', body, allowMissing = false } = {}) {
    let response;
    try {
      response = await fetchImpl(apiOrigin + route, {
        method, redirect: 'error', signal: AbortSignal.timeout(60000),
        headers: { Accept: 'application/vnd.cnb.api+json', Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch { throw new Error('CNB API request could not complete: ' + method + ' ' + route); }
    if (allowMissing && response.status === 404) return null;
    const text = await response.text();
    let result;
    try { result = text ? JSON.parse(text) : null; }
    catch { throw new Error('CNB API returned an invalid response (HTTP ' + response.status + ').'); }
    if (!response.ok) {
      const detail = result?.errmsg ?? result?.message ?? 'Request rejected';
      const error = new Error('CNB API HTTP ' + response.status + ': ' + safeMessage(detail));
      error.httpStatus = response.status;
      throw error;
    }
    return result;
  }

  await request(repoPath);
  const cnbRemote = 'https://cnb.cool/' + repository + '.git';
  if (syncSource) {
    log('Synchronizing ' + branch + ' and rolling "' + ROLLING_TAG + '" tag to CNB...');
    runGit(['push', '--atomic', cnbRemote, 'HEAD:refs/heads/' + branch, '+HEAD:refs/tags/' + ROLLING_TAG]);
  } else {
    log('Updating rolling "' + ROLLING_TAG + '" tag on CNB...');
    runGit(['push', cnbRemote, '+HEAD:refs/tags/' + ROLLING_TAG]);
  }

  function verifyAssets(assets) {
    for (const file of files) {
      const asset = assets?.find(asset => asset.name === file.name);
      if (!asset || Number(asset.size) !== file.bytes.length) throw new Error('CNB attachment verification failed: ' + file.name);
      if (asset.hash_algo?.toLowerCase() === 'sha256' && asset.hash_value?.toLowerCase() !== sha256(file.bytes)) {
        throw new Error('CNB attachment hash differs from the local file: ' + file.name);
      }
    }
  }

  async function uploadFiles(assetRoot, existingAssets, commitAssets = false) {
    for (const file of files) {
      const existing = existingAssets?.find(asset => asset.name === file.name);
      const localHash = sha256(file.bytes);
      const unchanged = existing
        && Number(existing.size) === file.bytes.length
        && existing.hash_algo?.toLowerCase() === 'sha256'
        && existing.hash_value?.toLowerCase() === localHash;
      if (unchanged) {
        log('Unchanged asset skipped: ' + file.name);
        continue;
      }
      const upload = await request(assetRoot + '/asset-upload-url', { method: 'POST', body: {
        asset_name: file.name, size: file.bytes.length, ttl: 0, ...(commitAssets ? {} : { overwrite: true }),
      } });
      let uploadUrl, verifyUrl;
      try { uploadUrl = new URL(upload.upload_url); verifyUrl = new URL(upload.verify_url, apiOrigin); }
      catch { throw new Error('CNB returned an invalid upload URL.'); }
      if (uploadUrl.protocol !== 'https:' || uploadUrl.username || uploadUrl.password
        || verifyUrl.origin !== apiOrigin || !verifyUrl.pathname.startsWith(assetRoot + '/asset-upload-confirmation/')) {
        throw new Error('CNB returned an untrusted upload or confirmation URL.');
      }
      let uploaded;
      try {
        uploaded = await fetchImpl(uploadUrl.href, {
          method: 'PUT', body: file.bytes, redirect: 'error', signal: AbortSignal.timeout(120000),
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.bytes.length) },
        });
      } catch { throw new Error('CNB asset upload could not complete: ' + file.name); }
      if (!uploaded.ok) throw new Error('CNB asset upload failed (HTTP ' + uploaded.status + '): ' + file.name);
      if (commitAssets) verifyUrl.searchParams.set('ttl', '0');
      await request(verifyUrl.pathname + verifyUrl.search, { method: 'POST' });
      log((existing ? 'Updated and confirmed: ' : 'Uploaded and confirmed: ') + file.name);
    }
  }

  async function publishCommitAssets() {
    const assetRoot = repoPath + '/-/git/commit-assets/' + encodeURIComponent(commit);
    const listAssets = async () => (await request(assetRoot)).map(asset => ({ ...asset, size: asset.size_in_byte ?? asset.size }));
    await uploadFiles(assetRoot, await listAssets(), true);
    const assets = await listAssets();
    verifyAssets(assets);
    const url = 'https://cnb.cool/' + repository + '/-/commit/' + commit + '?tab=attachments';
    log('CNB font files published as permanent commit attachments: ' + url);
    return { url, tag: ROLLING_TAG, commit, sha256: catalogHash, publication: 'commit', assets };
  }

  if (publication === 'commit') return publishCommitAssets();
  try {
    let release = await request(repoPath + '/-/releases/tags/' + encodeURIComponent(ROLLING_TAG), { allowMissing: true });
    if (!release) {
      release = await request(repoPath + '/-/releases', { method: 'POST', body: {
        tag_name: ROLLING_TAG, target_commitish: commit, name: 'Glide-Dock Fonts', body: notes,
        draft: true, prerelease: false, make_latest: 'false',
      } });
    }
    if (!release?.id || release.tag_name !== ROLLING_TAG) throw new Error('CNB returned an unexpected release identity.');
    const releasePath = repoPath + '/-/releases/' + encodeURIComponent(release.id);
    await uploadFiles(releasePath, release.assets);
    release = await request(releasePath);

    // Prune stale assets whose font entries were removed from catalog.json.
    const expectedNames = new Set(files.map(file => file.name));
    let pruned = false;
    for (const asset of release.assets ?? []) {
      if (!expectedNames.has(asset.name) && asset.id) {
        await request(releasePath + '/assets/' + encodeURIComponent(asset.id), { method: 'DELETE' });
        log('Removed stale asset: ' + asset.name);
        pruned = true;
      }
    }
    if (pruned) {
      release = await request(releasePath);
    }

    verifyAssets(release.assets);
    release = await request(releasePath, { method: 'PATCH', body: {
      name: 'Glide-Dock Fonts', body: notes, draft: false, prerelease: false, make_latest: 'true',
    } });
    if (release?.draft) throw new Error('CNB release is still a draft.');

    // Enforce a single rolling release by removing any older releases.
    const listed = await request(repoPath + '/-/releases?page=1&page_size=100');
    const allReleases = Array.isArray(listed) ? listed : (Array.isArray(listed?.releases) ? listed.releases : []);
    for (const other of allReleases) {
      if (other?.id && other.id !== release.id) {
        await request(repoPath + '/-/releases/' + encodeURIComponent(other.id), { method: 'DELETE' });
        log('Removed old CNB release: ' + (other.tag_name ?? other.id));
      }
    }

    const url = 'https://cnb.cool/' + repository + '/-/releases/tag/' + encodeURIComponent(ROLLING_TAG);
    log('CNB rolling release updated: ' + url);
    return { url, tag: ROLLING_TAG, commit, sha256: catalogHash, publication: 'release' };
  } catch (error) {
    if (publication !== 'auto' || error.httpStatus !== 403 || !error.message.includes('repo-release:rw')) throw error;
    log('CNB credential has no Release write permission; publishing permanent commit attachments.');
    return publishCommitAssets();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    repository: { type: 'string', default: process.env.CNB_REPOSITORY || 'won114514/fonts' },
    tag: { type: 'string', default: ROLLING_TAG },
    assets: { type: 'string', default: 'release-assets' },
    notes: { type: 'string' },
    branch: { type: 'string', default: 'main' },
    publication: { type: 'string', default: 'auto' },
  } });
  try {
    await publishCnb({
      repository: values.repository, tag: values.tag || ROLLING_TAG, assetsDirectory: values.assets,
      notesFile: values.notes, branch: values.branch, publication: values.publication,
      token: process.env.CNB_TOKEN,
    });
  } catch (error) {
    const token = process.env.CNB_TOKEN;
    const message = error instanceof Error ? error.message : String(error);
    console.error(token ? message.replaceAll(token, '[redacted]') : message);
    process.exitCode = 1;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
