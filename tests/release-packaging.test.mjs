import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stageRelease } from '../scripts/stage-release.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-release-test-'));
  const source = path.join(root, 'source');
  const destination = path.join(root, 'output');
  fs.mkdirSync(source);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, source, destination };
}

test('release packaging copies only allowlisted bytes with fresh metadata', (t) => {
  const { source, destination } = fixture(t);
  fs.writeFileSync(path.join(source, 'release-files.txt'), 'README.md\n');
  fs.writeFileSync(path.join(source, 'README.md'), 'Synthetic public documentation');
  fs.writeFileSync(path.join(source, '.env'), 'SYNTHETIC_PRIVATE_VALUE=example');
  fs.writeFileSync(path.join(source, 'memory.sqlite'), 'Synthetic private database');
  fs.utimesSync(path.join(source, 'README.md'), new Date(0), new Date(0));
  assert.equal(stageRelease(source, destination), 1);
  assert.deepEqual(fs.readdirSync(destination), ['README.md']);
  assert.equal(fs.readFileSync(path.join(destination, 'README.md'), 'utf8'), 'Synthetic public documentation');
  assert.ok(fs.statSync(path.join(destination, 'README.md')).mtimeMs > 0);
});

test('release packaging rejects secret paths, traversal and symlinks before writing files', (t) => {
  const { root, source, destination } = fixture(t);
  fs.writeFileSync(path.join(source, 'README.md'), 'public');
  fs.writeFileSync(path.join(root, 'outside.md'), 'outside');
  fs.symlinkSync(path.join(root, 'outside.md'), path.join(source, 'link.md'));
  for (const entry of ['../outside.md', '.env', 'memory.sqlite', 'link.md']) {
    fs.writeFileSync(path.join(source, 'release-files.txt'), `README.md\n${entry}\n`);
    assert.throws(() => stageRelease(source, destination));
    assert.equal(fs.existsSync(destination), false);
  }
});
