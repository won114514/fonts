import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishCnb } from '../publish-cnb.mjs';

const token = 'test-only-cnb-token';
const repo = 'example/fonts';
const tag = 'latest';
const commit = 'deadbeef1234567890';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'glide-fonts-cnb-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'assets'));

  const fontZip = Buffer.from(options.zipBytes ?? 'PK-font-zip-fixture');
  const fontEntry = {
    id: 'smiley-sans',
    name: '得意黑 (Smiley Sans)',
    family: 'Smiley Sans',
    language: 'zh',
    dir: 'SmileySans',
    files: ['SmileySans-Oblique.ttf'],
    license: 'SIL OFL 1.1',
    bundled: true,
    archive: 'Glide-Dock-font-smiley-sans.zip',
    archive_bytes: fontZip.length,
    sha256: hash(fontZip),
  };
  const catalog = Buffer.from(JSON.stringify({
    version: 2, tag, generated_at: '2026-12-06T00:00:00Z', fonts: [fontEntry],
  }));
  const catalogSha = Buffer.from(hash(catalog) + '  catalog.json\n');
  const manifest = Buffer.from(JSON.stringify({
    version: 1, tag,
    fonts: [{ id: 'smiley-sans', dir: 'SmileySans', archive: fontEntry.archive, archive_bytes: fontZip.length, sha256: fontEntry.sha256 }],
  }));

  await writeFile(path.join(directory, 'assets', 'catalog.json'), catalog);
  await writeFile(path.join(directory, 'assets', 'catalog.json.sha256'), catalogSha);
  await writeFile(path.join(directory, 'assets', 'Glide-Dock-fonts-manifest.json'), manifest);
  await writeFile(path.join(directory, 'assets', fontEntry.archive), fontZip);

  const files = new Map([
    ['catalog.json', catalog],
    ['catalog.json.sha256', catalogSha],
    ['Glide-Dock-fonts-manifest.json', manifest],
    [fontEntry.archive, fontZip],
  ]);

  const calls = [];
  const uploadedOrder = [];
  const deletedAssetIds = [];
  const deletedReleaseIds = [];

  let existingAssets = [];
  if (options.existing) {
    existingAssets = [...files].map(([name, bytes], idx) => ({
      id: 'asset-' + idx,
      name,
      size: options.changedZip && name === fontEntry.archive ? 999 : bytes.length,
      hash_algo: 'sha256',
      hash_value: options.changedZip && name === fontEntry.archive ? '0'.repeat(64) : hash(bytes),
    }));
    if (options.staleAsset) {
      existingAssets.push({
        id: 'stale-asset-id',
        name: 'Glide-Dock-font-removed.zip',
        size: 123,
        hash_algo: 'sha256',
        hash_value: 'f'.repeat(64),
      });
    }
  }

  let release = options.existing
    ? { id: 'release-latest', tag_name: tag, draft: false, assets: existingAssets }
    : null;
  let allReleases = options.extraRelease
    ? [{ id: 'release-old', tag_name: 'v0.9.0' }]
    : [];

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, ...init });
    if (url.hostname === 'objects.example.test') {
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(method, 'PUT');
      const name = decodeURIComponent(url.pathname.slice(1));
      assert.deepEqual(Buffer.from(init.body), files.get(name));
      uploadedOrder.push(name);
      return new Response('', { status: options.failUpload ? 503 : 200 });
    }
    assert.equal(url.origin, 'https://api.cnb.cool');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    if (options.forbidden) return json({ errmsg: 'Missing required scopes: repo-release:rw' }, 403);
    if (url.pathname === '/' + repo) return json({ path: repo });
    if (url.pathname === '/' + repo + '/-/releases' && method === 'GET') {
      return json(release ? [release, ...allReleases] : allReleases);
    }
    if (url.pathname.endsWith('/releases/tags/' + tag)) return release ? json(release) : json({ errmsg: 'Not found' }, 404);
    if (url.pathname === '/' + repo + '/-/releases' && method === 'POST') {
      release = { id: 'release-latest', tag_name: tag, draft: true, assets: [] };
      return json(release, 201);
    }
    if (url.pathname.endsWith('/asset-upload-url')) {
      const body = JSON.parse(init.body);
      assert.equal(body.overwrite, true);
      return json({
        upload_url: 'https://objects.example.test/' + encodeURIComponent(body.asset_name) + '?sig=1',
        verify_url: options.untrusted ? 'https://evil.example/confirm' : 'https://api.cnb.cool' + url.pathname.replace('/asset-upload-url', '') + '/asset-upload-confirmation/tok/' + encodeURIComponent(body.asset_name),
      }, 201);
    }
    if (url.pathname.includes('/asset-upload-confirmation/')) {
      const name = decodeURIComponent(url.pathname.split('/').at(-1));
      release.assets = release.assets.filter(a => a.name !== name);
      release.assets.push({ id: 'id-' + name, name, size: files.get(name).length, hash_algo: 'sha256', hash_value: hash(files.get(name)) });
      return json({});
    }
    if (url.pathname.startsWith('/' + repo + '/-/releases/release-latest/assets/') && method === 'DELETE') {
      const assetId = decodeURIComponent(url.pathname.split('/').at(-1));
      deletedAssetIds.push(assetId);
      release.assets = release.assets.filter(a => a.id !== assetId);
      return json({});
    }
    if (url.pathname === '/' + repo + '/-/releases/release-latest') {
      if (method === 'PATCH') release = { ...release, ...JSON.parse(init.body) };
      return json(release);
    }
    if (url.pathname.startsWith('/' + repo + '/-/releases/') && method === 'DELETE') {
      const relId = decodeURIComponent(url.pathname.split('/').at(-1));
      deletedReleaseIds.push(relId);
      allReleases = allReleases.filter(r => r.id !== relId);
      return json({});
    }
    throw new Error('Unexpected request: ' + method + ' ' + url.pathname);
  };

  const gitCalls = [];
  const runGit = args => {
    gitCalls.push(args);
    if (args[0] === 'rev-parse') return commit;
    return '';
  };

  const config = { repository: repo, tag, token, assetsDirectory: 'assets', cwd: directory, fetchImpl, runGit, log() {} };
  return { config, calls, gitCalls, directory, uploadedOrder, deletedAssetIds, deletedReleaseIds, getRelease: () => release, getAllReleases: () => allReleases };
}

test('uploads zip archives before catalog.json and publishes rolling latest release', async t => {
  const f = await fixture(t);
  const res = await publishCnb(f.config);
  assert.equal(res.publication, 'release');
  assert.equal(res.tag, 'latest');
  assert.equal(f.uploadedOrder.length, 4);
  assert.equal(f.uploadedOrder[0], 'Glide-Dock-font-smiley-sans.zip');
  assert.equal(f.uploadedOrder.at(-1), 'catalog.json');
  assert.equal(f.getRelease().draft, false);
  assert.equal(f.getRelease().assets.length, 4);
  assert.deepEqual(
    f.gitCalls.find(args => args[0] === 'push'),
    ['push', '--atomic', 'https://cnb.cool/example/fonts.git', 'HEAD:refs/heads/main', '+HEAD:refs/tags/latest'],
  );
});

test('overwrites changed archive in place while skipping unchanged assets', async t => {
  const f = await fixture(t, { existing: true, changedZip: true });
  await publishCnb(f.config);
  assert.deepEqual(f.uploadedOrder, ['Glide-Dock-font-smiley-sans.zip']);
});

test('prunes stale assets and deletes older releases so only one release remains', async t => {
  const f = await fixture(t, { existing: true, staleAsset: true, extraRelease: true });
  await publishCnb(f.config);
  assert.deepEqual(f.deletedAssetIds, ['stale-asset-id']);
  assert.deepEqual(f.deletedReleaseIds, ['release-old']);
  assert.equal(f.getRelease().assets.some(a => a.name === 'Glide-Dock-font-removed.zip'), false);
  assert.equal(f.getAllReleases().length, 0);
});

test('rejects non-latest version tags', async t => {
  const f = await fixture(t);
  await assert.rejects(publishCnb({ ...f.config, tag: 'v1.0.0' }), /single rolling "latest"/);
  assert.equal(f.calls.length, 0);
});

test('rejects tampered font archive before any network call', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.directory, 'assets', 'Glide-Dock-font-smiley-sans.zip'), 'tampered');
  await assert.rejects(publishCnb(f.config), /checksum does not match catalog\.json/);
  assert.equal(f.calls.length, 0);
});

test('rejects tampered catalog.json checksum before any network call', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.directory, 'assets', 'catalog.json'), '{"version":2,"fonts":[]}');
  await assert.rejects(publishCnb(f.config), /catalog\.json SHA-256/);
  assert.equal(f.calls.length, 0);
});

test('retry skips re-uploading when all existing assets already match', async t => {
  const f = await fixture(t, { existing: true });
  await publishCnb(f.config);
  assert.equal(f.uploadedOrder.length, 0);
});

test('rejects off-domain confirmation URL', async t => {
  const f = await fixture(t, { untrusted: true });
  await assert.rejects(publishCnb(f.config), /untrusted/);
  assert.equal(f.uploadedOrder.length, 0);
});
