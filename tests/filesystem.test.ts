import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, link, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectFilesystem, createFilesystemTools, MAX_FILE_BYTES } from '../tools/filesystem.js';
import type { Approve } from '../utils/approval.js';

async function fixture(approve: Approve = async () => true, readOnly = false) {
  const parent = await mkdtemp(path.join(tmpdir(), 'devteam-files-'));
  const root = path.join(parent, 'game');
  await mkdir(path.join(root, 'Assets', 'Scripts'), { recursive: true });
  await mkdir(path.join(root, 'Library'));
  await writeFile(path.join(root, 'Assets', 'Scripts', 'Player.cs'), 'class Player {}\n');
  await writeFile(path.join(parent, 'outside.txt'), 'outside secret');
  await writeFile(path.join(root, '.env'), 'sensitive');
  const fs = await ProjectFilesystem.create(root, { approve, readOnly });
  return { parent, root, fs, cleanup: () => rm(parent, { recursive: true, force: true }) };
}
test('filesystem tools read, search, list and approve writes inside Assets', async t => {
  const requests: string[] = [];
  const f = await fixture(async request => { requests.push(request.operation); return true; });
  t.after(f.cleanup);
  assert.equal((await f.fs.readFile('Assets/Scripts/Player.cs')).ok, true);
  const listing = await f.fs.listProjectFiles('');
  assert.equal(listing.ok, true);
  if (listing.ok) assert.deepEqual(listing.data.entries.map(e => e.name), ['Assets']);
  const search = await f.fs.searchProjectFiles('', 'class Player');
  assert.equal(search.ok, true);
  if (search.ok) assert.equal(search.data.matches[0]?.path, 'Assets/Scripts/Player.cs');
  assert.equal((await f.fs.writeFile('Assets/Scripts/Player.cs', 'class Player { int score; }')).ok, true);
  assert.equal((await f.fs.createDirectory('Assets/Features')).ok, true);
  assert.equal((await f.fs.writeFile('Assets/Features/New.cs', 'class New {}')).ok, true);
  assert.deepEqual(requests, ['Overwrite file', 'Create directory', 'Create file']);
});
test('absolute paths, traversal, secrets and generated/config files are denied', async t => {
  const f = await fixture(); t.after(f.cleanup);
  for (const relative of ['../outside.txt', 'Assets/../../outside.txt', '/etc/passwd', 'C:\\private.txt', 'Assets\\..\\.env', '.env', 'Library/data.txt', 'Assets/.git/config', 'Assets/Credentials.json', 'Assets/Sub/../Scripts/Player.cs', 'Assets/\0bad.cs']) {
    assert.equal((await f.fs.readFile(relative)).ok, false, relative);
    assert.equal((await f.fs.writeFile(relative, 'bad')).ok, false, relative);
  }
  for (const relative of ['Packages/manifest.json', 'ProjectSettings/ProjectSettings.asset', 'Assets/Scene.unity', 'Assets/Player.prefab', 'Assets/Player.cs.meta', 'Assets/key.pem']) {
    assert.equal((await f.fs.writeFile(relative, 'bad')).ok, false, relative);
  }
  assert.equal(await readFile(path.join(f.parent, 'outside.txt'), 'utf8'), 'outside secret');
});
test('symlink ancestors, final symlinks, internal links and hardlinks are denied', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await symlink(f.parent, path.join(f.root, 'Assets', 'Escape'));
  await symlink(path.join(f.parent, 'outside.txt'), path.join(f.root, 'Assets', 'Outside.txt'));
  await symlink(path.join(f.root, 'Assets', 'Scripts'), path.join(f.root, 'Assets', 'Internal'));
  await link(path.join(f.parent, 'outside.txt'), path.join(f.root, 'Assets', 'Hardlink.txt'));
  for (const relative of ['Assets/Escape/outside.txt', 'Assets/Outside.txt', 'Assets/Internal/Player.cs', 'Assets/Hardlink.txt']) {
    assert.equal((await f.fs.readFile(relative)).ok, false);
    assert.equal((await f.fs.writeFile(relative, 'overwrite')).ok, false);
  }
  assert.equal((await f.fs.writeFile('Assets/Escape/new.cs', 'class Escape {}')).ok, false);
  assert.equal((await f.fs.createDirectory('Assets/Escape/New')).ok, false);
  assert.equal(await readFile(path.join(f.parent, 'outside.txt'), 'utf8'), 'outside secret');
});
test('denied approval and read-only mode cannot create or overwrite files', async t => {
  const f = await fixture(async () => false); t.after(f.cleanup);
  assert.equal((await f.fs.writeFile('Assets/Scripts/Player.cs', 'bad')).ok, false);
  assert.equal((await f.fs.writeFile('Assets/Scripts/New.cs', 'bad')).ok, false);
  assert.equal((await f.fs.createDirectory('Assets/New')).ok, false);
  assert.equal(await readFile(path.join(f.root, 'Assets/Scripts/Player.cs'), 'utf8'), 'class Player {}\n');
  const readonly = await ProjectFilesystem.create(f.root, { readOnly: true, approve: async () => true });
  assert.equal((await readonly.writeFile('Assets/Scripts/New.cs', 'bad')).ok, false);
  assert.equal((await readonly.createDirectory('Assets/New')).ok, false);
  assert.equal(createFilesystemTools(readonly, false).write.length, 0);
});
test('a file changed during approval cannot be silently overwritten', async t => {
  let root = '';
  const f = await fixture(async () => { await writeFile(path.join(root, 'Assets/Scripts/Player.cs'), 'human change'); return true; });
  root = f.root; t.after(f.cleanup);
  const result = await f.fs.writeFile('Assets/Scripts/Player.cs', 'agent change');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'CHANGED_DURING_APPROVAL');
  assert.equal(await readFile(path.join(root, 'Assets/Scripts/Player.cs'), 'utf8'), 'human change');
});
test('file size and search limits are enforced', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await writeFile(path.join(f.root, 'Assets', 'Large.txt'), 'x'.repeat(MAX_FILE_BYTES + 1));
  await writeFile(path.join(f.root, 'Assets', 'Matches.txt'), 'match\n'.repeat(150));
  assert.equal((await f.fs.readFile('Assets/Large.txt')).ok, false);
  assert.equal((await f.fs.writeFile('Assets/Large.txt', 'x'.repeat(MAX_FILE_BYTES + 1))).ok, false);
  const search = await f.fs.searchProjectFiles('Assets', 'match');
  assert.equal(search.ok, true);
  if (search.ok) { assert.equal(search.data.matches.length, 100); assert.equal(search.data.truncated, true); }
});

test('large prefab metadata, byte range and bounded search remain accessible after TOO_LARGE', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'devteam-range-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'Assets'));const file='Assets/Large.prefab';
  await writeFile(path.join(root,file),'x'.repeat(MAX_FILE_BYTES)+'Needle');
  const fs=await ProjectFilesystem.create(root);
  assert.equal((await fs.readFile(file)).ok,false);
  const info=await fs.inspectFile(file,'get_file_info');assert.ok(info.ok && info.data.bytes===MAX_FILE_BYTES+6);
  const range=await fs.inspectFile(file,'read_file_range',MAX_FILE_BYTES,6);assert.ok(range.ok && range.data.content==='Needle');
  const found=await fs.inspectFile(file,'search_file_content',MAX_FILE_BYTES,6,'Needle');assert.ok(found.ok && found.data.byteOffsets?.[0]===MAX_FILE_BYTES);
  assert.equal((await fs.inspectFile('../outside.cs','read_file_range')).ok,false);
});
