import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mirrorGithubRelease } from '../mirror-github-release.mjs';

const tag = 'latest';
const repository = 'example/fonts';
const token = 'temp-cnb-token';
const commit = 'a'.repeat(40);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'glide-fonts-mirror-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const fontZip = Buffer.from('PK-font-zip-fixture');
  const catalog = Buffer.from(JSON.stringify({
    version: 2, tag,
    fonts: [{ id: 'smiley-sans', dir: 'SmileySans', archive: 'Glide-Dock-font-smiley-sans.zip', archive_bytes: fontZip.length, sha256: options.badFontHash ? '0'.repeat(64) : hash(fontZip) }],
  }));
  const catalogSha = Buffer.from((options.badCatalogSha ? '0'.repeat(64) : hash(catalog)) + '  catalog.json\n');
  const manifest = Buffer.from(JSON.stringify({
    version: 1, tag,
    fonts: [{ id: 'smiley-sans', dir: 'SmileySans', archive: 'Glide-Dock-font-smiley-sans.zip', archive_bytes: fontZip.length, sha256: hash(fontZip) }],
  }));

  const files = new Map([
    ['catalog.json', catalog],
    ['catalog.json.sha256', catalogSha],
    ['Glide-Dock-fonts-manifest.json', manifest],
    ['Glide-Dock-font-smiley-sans.zip', fontZip],
  ]);

  const release = {
    tag_name: tag, draft: false,
    assets: [...files].map(([name, bytes]) => ({
      name, size: bytes.length, digest: 'sha256:' + hash(bytes),
      browser_download_url: (options.badUrl ? 'https://evil.example' : 'https://github.com') + '/' + repository + '/releases/download/' + tag + '/' + name,
    })),
  };

  let publication;
  const gitCalls = [];
  const fetchImpl = async input => {
    const url = new URL(input);
    if (url.hostname === 'github.com') {
      const bytes = files.get(url.pathname.split('/').at(-1));
      assert.ok(bytes);
      return new Response(bytes);
    }
    if (url.pathname.endsWith('/releases/tags/' + tag)) return json(release);
    if (url.pathname.endsWith('/git/ref/tags/' + tag)) return json({ object: { type: 'commit', sha: commit } });
    throw new Error('Unexpected GitHub request: ' + url.pathname);
  };
  const runGit = args => {
    gitCalls.push(args);
    if (args[0] === 'rev-parse') return options.differentCommit ? 'b'.repeat(40) : commit;
    return '';
  };
  const config = {
    tag, repository, githubRepository: repository, token, cwd: directory, temporaryRoot: directory,
    fetchImpl, runGit, attempts: 1, sleep: async () => {}, log() {},
    publish: async value => { publication = value; return { tag, commit }; },
  };
  return { config, files, getPublication: () => publication, gitCalls };
}

test('mirrors verified rolling catalog.json and font archives to CNB', async t => {
  const f = await fixture(t);
  await mirrorGithubRelease(f.config);
  const pub = f.getPublication();
  assert.equal(pub.syncSource, false);
  assert.equal(pub.tag, 'latest');
  assert.deepEqual(
    f.gitCalls[0],
    ['fetch', '--force', 'https://github.com/example/fonts.git', 'refs/tags/latest:refs/tags/latest'],
  );
  for (const [name, bytes] of f.files) {
    assert.deepEqual(await readFile(path.join(pub.assetsDirectory, name)), bytes);
  }
});

test('rejects non-latest version tags', async t => {
  const f = await fixture(t);
  await assert.rejects(mirrorGithubRelease({ ...f.config, tag: 'v1.0.0' }), /single rolling "latest"/);
  assert.equal(f.getPublication(), undefined);
});

test('rejects mismatched catalog.json checksum', async t => {
  const f = await fixture(t, { badCatalogSha: true });
  await assert.rejects(mirrorGithubRelease(f.config), /does not match its SHA-256/);
  assert.equal(f.getPublication(), undefined);
});

test('rejects font archive hash mismatch', async t => {
  const f = await fixture(t, { badFontHash: true });
  await assert.rejects(mirrorGithubRelease(f.config), /checksum mismatch/i);
  assert.equal(f.getPublication(), undefined);
});

test('rejects untrusted asset URL', async t => {
  const f = await fixture(t, { badUrl: true });
  await assert.rejects(mirrorGithubRelease(f.config), /unexpected download URL/);
  assert.equal(f.getPublication(), undefined);
});
