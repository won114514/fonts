import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishCnb } from '../publish-cnb.mjs';

const token = 'test-only-cnb-token';
const repo = 'example/fonts';
const tag = 'v1.0.0';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'glide-fonts-cnb-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'assets'));

  const fontZip = Buffer.from('PK-font-zip-fixture');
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
  let release = options.existing
    ? { id: 'release-id', tag_name: tag, draft: false, assets: [...files].map(([name, bytes]) => ({ name, size: bytes.length, hash_algo: 'sha256', hash_value: hash(bytes) })) }
    : null;
  const commitAssets = [];

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, ...init });
    if (url.hostname === 'objects.example.test') {
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(init.method, 'PUT');
      const name = decodeURIComponent(url.pathname.slice(1));
      assert.deepEqual(Buffer.from(init.body), files.get(name));
      return new Response('', { status: options.failUpload ? 503 : 200 });
    }
    assert.equal(url.origin, 'https://api.cnb.cool');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    if (options.forbidden) return json({ errmsg: 'Missing required scopes: repo-release:rw' }, 403);
    if (url.pathname === '/' + repo) return json({ path: repo });
    if (url.pathname.endsWith('/releases/tags/' + tag)) return release ? json(release) : json({ errmsg: 'Not found' }, 404);
    if (url.pathname === '/' + repo + '/-/releases') {
      release = { id: 'release-id', tag_name: tag, draft: true, assets: [] };
      return json(release, 201);
    }
    if (url.pathname.endsWith('/asset-upload-url')) {
      const body = JSON.parse(init.body);
      return json({
        upload_url: 'https://objects.example.test/' + encodeURIComponent(body.asset_name) + '?sig=1',
        verify_url: options.untrusted ? 'https://evil.example/confirm' : 'https://api.cnb.cool' + url.pathname.replace('/asset-upload-url', '') + '/asset-upload-confirmation/tok/' + encodeURIComponent(body.asset_name),
      }, 201);
    }
    if (url.pathname.includes('/asset-upload-confirmation/')) {
      const name = decodeURIComponent(url.pathname.split('/').at(-1));
      release.assets.push({ name, size: files.get(name).length, hash_algo: 'sha256', hash_value: hash(files.get(name)) });
      return json({});
    }
    if (url.pathname === '/' + repo + '/-/releases/release-id') {
      if (init.method === 'PATCH') release = { ...release, ...JSON.parse(init.body) };
      return json(release);
    }
    throw new Error('Unexpected request: ' + url.pathname);
  };

  const gitCalls = [];
  const runGit = args => {
    gitCalls.push(args);
    if (args[0] === 'rev-parse') return 'commit-123';
    return '';
  };

  const config = { repository: repo, tag, token, assetsDirectory: 'assets', cwd: directory, fetchImpl, runGit, log() {} };
  return { config, calls, gitCalls, directory, getRelease: () => release, commitAssets };
}

test('uploads catalog.json, checksum, manifest, and font archives then publishes release', async t => {
  const f = await fixture(t);
  const res = await publishCnb(f.config);
  assert.equal(res.publication, 'release');
  assert.equal(f.calls.filter(c => c.method === 'PUT').length, 4);
  assert.equal(f.getRelease().draft, false);
  assert.equal(f.getRelease().assets.length, 4);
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

test('retry verifies matching existing assets without re-uploading', async t => {
  const f = await fixture(t, { existing: true });
  await publishCnb(f.config);
  assert.equal(f.calls.some(c => c.method === 'PUT'), false);
});

test('rejects off-domain confirmation URL', async t => {
  const f = await fixture(t, { untrusted: true });
  await assert.rejects(publishCnb(f.config), /untrusted/);
  assert.equal(f.calls.some(c => c.method === 'PUT'), false);
});
