import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PrecisionRouter } from '../src/core/router.mjs';
import {
  commitMemoryChanges,
  ensureMemoryGitRepo,
  getRecentMemoryCommits,
  getWorkspaceDiffFingerprint,
} from '../src/utils/git.mjs';

function gitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return { ...env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
}

function git(dir, ...args) {
  return execFileSync('git', [
    '-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false',
    '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: dir, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-privacy-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  ensureMemoryGitRepo(dir);
  fs.mkdirSync(path.join(dir, 'facts'));
  fs.writeFileSync(path.join(dir, 'facts', 'demo.md'), 'Synthetic public example\n');
  return dir;
}

test('session protocol reads only the bundled template, never global agent files', (t) => {
  const expected = fileURLToPath(new URL('../integrations/AGENTS.memory-protocol.md', import.meta.url));
  const probes = [];
  const reads = [];
  t.mock.method(fs, 'existsSync', (file) => { probes.push(String(file)); return true; });
  t.mock.method(fs, 'readFileSync', (file) => {
    reads.push(String(file));
    return String(file) === expected ? 'SYNTHETIC_BUNDLED_PROTOCOL' : 'SYNTHETIC_PRIVATE_GLOBAL_PROTOCOL';
  });
  const router = new PrecisionRouter({ readBranchIndex: () => '' }, {});
  const result = router.buildSessionStartContext({ repoRoot: 'global', includeProtocol: true });
  assert.deepEqual(probes, [expected]);
  assert.deepEqual(reads, [expected]);
  assert.match(result.xmlContext, /SYNTHETIC_BUNDLED_PROTOCOL/);
  assert.doesNotMatch(result.xmlContext, /SYNTHETIC_PRIVATE_GLOBAL_PROTOCOL/);
});

test('missing bundled protocol falls back without inspecting global files', (t) => {
  const expected = fileURLToPath(new URL('../integrations/AGENTS.memory-protocol.md', import.meta.url));
  const probes = [];
  t.mock.method(fs, 'existsSync', (file) => { probes.push(String(file)); return false; });
  t.mock.method(fs, 'readFileSync', () => { assert.fail('No file contents may be read in the fallback case'); });
  const router = new PrecisionRouter({ readBranchIndex: () => '' }, {});
  const result = router.buildSessionStartContext({ repoRoot: 'global', includeProtocol: true });
  assert.deepEqual(probes, [expected]);
  assert.equal(result.hasProtocol, true);
  assert.match(result.xmlContext, /agent_memory_protocol/);
});

test('memory Git disables hooks, fsmonitor, signing, inherited author identity, and tracing', (t) => {
  const dir = tempRepo(t);
  const hookDir = path.join(dir, 'test-hooks');
  fs.mkdirSync(hookDir);
  for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']) {
    fs.writeFileSync(path.join(hookDir, hook), '#!/bin/sh\n: > hook-ran\n', { mode: 0o700 });
  }
  const monitor = path.join(dir, 'test-fsmonitor');
  fs.writeFileSync(monitor, '#!/bin/sh\n: > fsmonitor-ran\n', { mode: 0o700 });
  const signer = path.join(dir, 'test-signer');
  fs.writeFileSync(signer, '#!/bin/sh\n: > signer-ran\nexit 1\n', { mode: 0o700 });
  git(dir, 'config', 'core.hooksPath', hookDir);
  git(dir, 'config', 'core.fsmonitor', monitor);
  git(dir, 'config', 'commit.gpgsign', 'true');
  git(dir, 'config', 'gpg.program', signer);
  const overrides = {
    GIT_AUTHOR_NAME: 'synthetic-private-author',
    GIT_AUTHOR_EMAIL: 'synthetic-private@example.invalid',
    GIT_COMMITTER_NAME: 'synthetic-private-author',
    GIT_COMMITTER_EMAIL: 'synthetic-private@example.invalid',
    GIT_TRACE: path.join(dir, 'trace-ran'),
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    assert.equal(commitMemoryChanges(dir, 'Synthetic privacy regression'), true);
    assert.ok(getWorkspaceDiffFingerprint(dir));
    assert.equal(getRecentMemoryCommits(dir).length, 1);
    const author = git(dir, 'show', '-s', '--format=%an|%ae|%cn|%ce', 'HEAD');
    assert.doesNotMatch(author, /synthetic-private/);
    assert.match(author, /^agent-memory\|/);
    for (const marker of ['hook-ran', 'fsmonitor-ran', 'signer-ran', 'trace-ran']) {
      assert.equal(fs.existsSync(path.join(dir, marker)), false, `${marker} must remain absent`);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('memory commits exclude unrelated files that were already staged', (t) => {
  const dir = tempRepo(t);
  fs.writeFileSync(path.join(dir, 'config.json'), '{"example":"synthetic-private-setting"}\n');
  git(dir, 'add', 'config.json');
  assert.equal(commitMemoryChanges(dir, 'Synthetic allowlist regression'), true);
  const tree = git(dir, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');
  assert.ok(tree.includes('facts/demo.md'));
  assert.equal(tree.includes('config.json'), false);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), 'config.json');
});

test('status, diff, and memory commits never execute repository clean/process filters', (t) => {
  const dir = tempRepo(t);
  assert.equal(commitMemoryChanges(dir, 'Synthetic initial snapshot'), true);
  fs.writeFileSync(path.join(dir, '.gitattributes'), 'facts/*.md filter=privacytest\n');
  fs.writeFileSync(path.join(dir, 'test-clean'), '#!/bin/sh\ncat\n: > clean-ran\n', { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'test-process'), '#!/bin/sh\n: > process-ran\nexit 1\n', { mode: 0o700 });
  git(dir, 'config', 'filter.privacytest.clean', 'sh test-clean');
  git(dir, 'config', 'filter.privacytest.required', 'true');
  fs.appendFileSync(path.join(dir, 'facts', 'demo.md'), 'Synthetic clean filter update\n');
  assert.ok(getWorkspaceDiffFingerprint(dir));
  assert.equal(commitMemoryChanges(dir, 'Synthetic clean filter regression'), true);
  assert.equal(fs.existsSync(path.join(dir, 'clean-ran')), false);
  git(dir, 'config', 'filter.privacytest.process', 'sh test-process');
  fs.appendFileSync(path.join(dir, 'facts', 'demo.md'), 'Synthetic process filter update\n');
  assert.ok(getWorkspaceDiffFingerprint(dir));
  assert.equal(commitMemoryChanges(dir, 'Synthetic process filter regression'), true);
  assert.equal(fs.existsSync(path.join(dir, 'process-ran')), false);
  assert.equal(fs.existsSync(path.join(dir, 'clean-ran')), false);
});
