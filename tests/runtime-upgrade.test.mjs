// All installations and contents in these tests are synthetic temporary fixtures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { upgradeRuntime } from '../scripts/upgrade-runtime.mjs';

const PROTOCOL = 'integrations/AGENTS.memory-protocol.md';
const SOURCE = ['src/cli/mem.mjs', 'src/core/task.mjs', 'package.json', PROTOCOL];

function write(root, entry, content) {
  const file = path.join(root, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'runtime-upgrade-test-'));
  const source = path.join(root, 'source');
  const install = path.join(root, 'installed');
  for (const entry of SOURCE) {
    write(source, entry, `new synthetic ${entry}`);
    write(install, entry, `old synthetic ${entry}`);
  }
  write(source, 'release-files.txt', `${SOURCE.join('\n')}\n`);
  write(source, 'ignored-private-fixture.txt', 'Do not copy this unrelated fixture');
  write(install, 'hooks/local.sh', 'local hook fixture');
  write(install, 'bin/mem', 'local executable fixture');
  write(install, 'runtime-node-path', 'local runtime fixture');
  write(install, 'integrations/local-config.json', '{"synthetic":true}');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, sourceRoot: source, installDir: install };
}

function snapshot(root) {
  const result = {};
  const visit = relative => {
    for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
      const entry = relative ? `${relative}/${name}` : name;
      const full = path.join(root, entry);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) visit(entry);
      else if (stat.isSymbolicLink()) result[entry] = `link:${fs.readlinkSync(full)}`;
      else result[entry] = fs.readFileSync(full, 'utf8');
    }
  };
  visit('');
  return result;
}

test('runtime upgrade replaces only allowlisted code and preserves a private original backup', t => {
  const options = fixture(t);
  const before = snapshot(options.installDir);
  const result = upgradeRuntime(options);
  assert.equal(result.changed, true);
  assert.equal(result.fileCount, SOURCE.length);
  const backup = path.join(options.installDir, result.backup);
  assert.equal(fs.statSync(path.dirname(backup)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(backup).mode & 0o777, 0o700);
  assert.deepEqual(snapshot(path.join(backup, 'old')), Object.fromEntries(SOURCE.map(entry => [entry, before[entry]])));
  for (const [entry, contents] of Object.entries(before)) {
    assert.equal(fs.readFileSync(path.join(options.installDir, entry), 'utf8'),
      SOURCE.includes(entry) ? `new synthetic ${entry}` : contents);
  }
  assert.equal(fs.existsSync(path.join(options.installDir, 'ignored-private-fixture.txt')), false);
  assert.equal(fs.existsSync(path.join(options.installDir, '.runtime-upgrade.lock')), false);
});

test('runtime --check validates the complete plan without writing files', t => {
  const options = fixture(t);
  const before = snapshot(options.root);
  assert.deepEqual(upgradeRuntime({ ...options, checkOnly: true }), { checked: true, changed: false, fileCount: SOURCE.length });
  assert.deepEqual(snapshot(options.root), before);
});

test('runtime activation failure restores original code and retains the backup', t => {
  const options = fixture(t);
  const before = snapshot(options.installDir);
  let renames = 0;
  assert.throws(() => upgradeRuntime(options, {
    rename(from, to) {
      renames += 1;
      // Fail after src was replaced and package.json was moved to backup.
      if (renames === 4) throw new Error('Synthetic activation failure');
      fs.renameSync(from, to);
    },
  }), /original code was preserved or restored/);
  for (const [entry, content] of Object.entries(before)) {
    assert.equal(fs.readFileSync(path.join(options.installDir, entry), 'utf8'), content);
  }
  const backups = fs.readdirSync(path.join(options.installDir, '.runtime-upgrades'));
  assert.equal(backups.length, 1);
  const backup = path.join(options.installDir, '.runtime-upgrades', backups[0], 'old');
  assert.equal(fs.readFileSync(path.join(backup, 'src/cli/mem.mjs'), 'utf8'), before['src/cli/mem.mjs']);
  assert.equal(fs.readFileSync(path.join(backup, 'package.json'), 'utf8'), before['package.json']);
  assert.equal(fs.existsSync(path.join(options.installDir, '.runtime-upgrade.lock')), false);
});

test('runtime upgrade refuses symbolic links and unexpected installed source before writing', t => {
  const options = fixture(t);
  write(options.installDir, 'src/unlisted-private-fixture.txt', 'must remain untouched');
  const before = snapshot(options.installDir);
  assert.throws(() => upgradeRuntime(options), /unexpected file/);
  assert.deepEqual(snapshot(options.installDir), before);
  fs.unlinkSync(path.join(options.installDir, 'src/unlisted-private-fixture.txt'));

  const target = path.join(options.root, 'outside');
  write(target, 'synthetic.txt', 'outside fixture');
  for (const entry of ['src/core', PROTOCOL, 'integrations']) {
    const file = path.join(options.installDir, entry);
    const saved = `${file}.saved`;
    fs.renameSync(file, saved);
    fs.symlinkSync(target, file);
    assert.throws(() => upgradeRuntime(options), /symbolic links/);
    fs.unlinkSync(file);
    fs.renameSync(saved, file);
  }
  const alias = path.join(options.root, 'alias');
  fs.symlinkSync(options.installDir, alias);
  assert.throws(() => upgradeRuntime({ ...options, installDir: alias }), /real directories/);
  assert.equal(fs.existsSync(path.join(options.installDir, '.runtime-upgrades')), false);
});

test('runtime update rejects unsafe release entries, source links, and overlapping roots', t => {
  const options = fixture(t);
  const original = fs.readFileSync(path.join(options.sourceRoot, 'release-files.txt'), 'utf8');
  write(options.sourceRoot, 'release-files.txt', `${original}../outside.mjs\n`);
  assert.throws(() => upgradeRuntime(options), /Unsafe release/);
  write(options.sourceRoot, 'release-files.txt', original);
  const sourceFile = path.join(options.sourceRoot, 'src/core/task.mjs');
  fs.unlinkSync(sourceFile);
  fs.symlinkSync(path.join(options.installDir, 'src/core/task.mjs'), sourceFile);
  assert.throws(() => upgradeRuntime(options), /symbolic links/);
  assert.throws(() => upgradeRuntime({ ...options, installDir: options.sourceRoot }), /overlap/);
  assert.equal(fs.existsSync(path.join(options.installDir, '.runtime-upgrades')), false);
});
