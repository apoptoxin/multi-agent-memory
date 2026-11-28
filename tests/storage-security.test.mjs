import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryStore } from '../src/storage/store.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-storage-security-'));
  const store = new MemoryStore(path.join(root, 'memory'));
  store.init({ initGit: false });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store };
}

test('thread edits reject sibling directory prefixes and non-thread files', (t) => {
  const { root, store } = fixture(t);
  const sibling = path.join(root, 'memory-private', 'outside.md');
  fs.mkdirSync(path.dirname(sibling));
  fs.writeFileSync(sibling, 'unchanged');
  assert.throws(() => store.updateItemDomain({ itemType: 'thread', filePath: sibling, domain: 'work' }), /permitted memory directory/);
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'unchanged');
  assert.throws(() => store.updateItemDomain({ itemType: 'thread', filePath: store.paths.configFile, domain: 'work' }), /permitted memory directory/);
});

test('storage rejects symbolic links in both parent directories and final files', (t) => {
  const { root, store } = fixture(t);
  const outside = path.join(root, 'outside.md');
  fs.writeFileSync(outside, 'unchanged');
  const linkedFile = path.join(store.paths.workspacesDir, 'linked.md');
  fs.symlinkSync(outside, linkedFile);
  assert.throws(() => store.updateItemDomain({ itemType: 'thread', filePath: linkedFile, domain: 'work' }), /Symbolic links/);
  const linkedDirectory = path.join(store.paths.workspacesDir, 'linked-dir');
  fs.symlinkSync(root, linkedDirectory);
  assert.throws(() => store.updateItemDomain({ itemType: 'thread', filePath: path.join(linkedDirectory, 'outside.md'), domain: 'work' }), /Symbolic links/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
});

test('fact, lesson and review writes reject paths outside their own category', (t) => {
  const { root, store } = fixture(t);
  const outside = path.join(root, 'outside.md');
  assert.throws(() => store.saveFact({ entity: 'Example', filePath: outside }), /permitted memory directory/);
  assert.throws(() => store.saveLesson({ title: 'Example', filePath: outside }), /permitted memory directory/);
  assert.throws(() => store.createPendingReview({ id: '../outside', entity: 'Example' }), /Invalid memory directory name/);
  assert.equal(fs.existsSync(outside), false);
});

test('precomputed repository contexts cannot traverse directories', (t) => {
  const { store } = fixture(t);
  for (const context of [{ repoKey: '..', branchSlug: 'main' }, { repoKey: 'repo', branchSlug: '../outside' }, { repoKey: 'repo', branchSlug: '..' }]) {
    assert.throws(() => store.getBranchDir(context), /Invalid memory directory name/);
  }
  assert.throws(() => store.archiveThread('..', 'main', 'example'), /Invalid memory directory name/);
});

test('valid thread edits and facts still work and memory home is private', (t) => {
  const { store } = fixture(t);
  const thread = store.saveThread('global', 'default', { thread_id: 'example', summary_1line: 'Synthetic example', confirmed: [], ruled_out: [], open_next: [] });
  assert.equal(store.updateItemDomain({ itemType: 'thread', filePath: thread.filePath, domain: 'learning' }).ok, true);
  assert.equal(store.readThread('global', 'default', 'example').domain, 'learning');
  assert.equal(store.saveFact({ entity: 'Example', body: 'Synthetic value' }).body, 'Synthetic value');
  assert.equal(fs.statSync(store.paths.homeDir).mode & 0o777, 0o700);
});

test('private runtime symlinks cannot redirect candidate writes', (t) => {
  const { root, store } = fixture(t);
  const outside = path.join(root, 'outside-data');
  fs.writeFileSync(outside, 'unchanged');
  fs.unlinkSync(store.paths.candidateFactsFile);
  fs.symlinkSync(outside, store.paths.candidateFactsFile);
  assert.throws(() => store.appendCandidateFact({ entity: 'Example' }), /Symbolic links/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
});
