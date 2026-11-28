import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scanner = fileURLToPath(new URL('../scripts/audit-release.py', import.meta.url));
const cleanEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Demo Publisher',
  GIT_AUTHOR_EMAIL: 'publisher@example.invalid',
  GIT_COMMITTER_NAME: 'Demo Publisher',
  GIT_COMMITTER_EMAIL: 'publisher@example.invalid',
};

function fixture(t, files = { 'README.md': '# Synthetic publication fixture\n' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-publication-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  fs.writeFileSync(path.join(dir, 'release-files.txt'), [...Object.keys(files), 'release-files.txt'].sort().join('\n') + '\n');
  return dir;
}

function audit(dir, mode = 'tree', envOverrides = {}) {
  const run = spawnSync('python3', [scanner, '--root', dir, `--${mode}`], { env: { ...cleanEnv, ...envOverrides }, encoding: 'utf8' });
  assert.equal(run.error, undefined, 'scanner must start');
  assert.equal(run.stderr, '', 'audit errors must be redacted JSON, not raw stderr');
  const report = JSON.parse(run.stdout);
  assert.equal(run.status, report.ok ? 0 : 1);
  return { ...report, stdout: run.stdout, categories: new Set(report.findings.map(x => x.category)) };
}

function git(dir, ...args) {
  const result = spawnSync('git', ['-C', dir, ...args], { env: cleanEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, 'synthetic Git operation must succeed');
  return result.stdout;
}

function initialize(dir) {
  git(dir, 'init', '-q');
  git(dir, 'add', '--all');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Synthetic fixture');
}

test('publication audit accepts clean allowlisted text and neutral email', t => {
  const dir = fixture(t, { 'README.md': 'Contact: publisher@example.invalid\n' });
  const result = audit(dir);
  assert.equal(result.ok, true);
  assert.equal(result.scanned_items, 2);
});

test('publication audit rejects missing manifest and unlisted files', t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'extra.txt'), 'synthetic');
  assert.ok(audit(dir).categories.has('not_allowlisted'));
  fs.unlinkSync(path.join(dir, 'release-files.txt'));
  assert.equal(audit(dir).ok, false);
});

test('publication audit rejects traversal, symlinks and forbidden runtime artifacts', t => {
  const dir = fixture(t);
  fs.appendFileSync(path.join(dir, 'release-files.txt'), '../outside.txt\n');
  assert.ok(audit(dir).categories.has('invalid_manifest_entry'));
  fs.symlinkSync('README.md', path.join(dir, 'linked.md'));
  fs.appendFileSync(path.join(dir, 'release-files.txt'), 'linked.md\n');
  assert.ok(audit(dir).categories.has('symlink'));
  fs.mkdirSync(path.join(dir, 'runtime'));
  fs.writeFileSync(path.join(dir, 'runtime', 'memory.sqlite'), 'synthetic');
  assert.ok(audit(dir).categories.has('forbidden_directory'));
});

test('publication audit rejects binary and oversized text', t => {
  const dir = fixture(t, { 'payload.txt': Buffer.from([0, 1, 2, 3]) });
  assert.ok(audit(dir).categories.has('binary_file'));
  fs.writeFileSync(path.join(dir, 'payload.txt'), 'x'.repeat(2 * 1024 * 1024 + 1));
  assert.ok(audit(dir).categories.has('oversized_file'));
});

test('publication audit reports secrets and private paths without printing their values', t => {
  const secret = 'gh' + 'p_' + 'A'.repeat(40);
  const privatePath = ['', 'Users', 'synthetic-private-user', 'workspace'].join('/');
  const email = ['synthetic-person', 'private.invalid'].join('@');
  const dir = fixture(t, { 'payload.txt': [secret, privatePath, email].join('\n') });
  const result = audit(dir);
  assert.ok(result.categories.has('credential_signature'));
  assert.ok(result.categories.has('personal_home_path'));
  assert.ok(result.categories.has('personal_email'));
  for (const value of [secret, privatePath, email]) assert.ok(!result.stdout.includes(value));
});

test('publication audit detects high entropy while allowing ordinary identifiers and hashes', t => {
  const alphabet = 'ABCDEFGHIJKLMNOP' + 'QRSTUVWXYZabcdef' + 'ghijklmnopqrstuv' + 'wxyz0123456789';
  const token = Array.from({ length: 48 }, (_, i) => alphabet[(i * 17 + 3) % alphabet.length]).join('');
  const dir = fixture(t, { 'payload.txt': JSON.stringify({ value: token }) });
  assert.ok(audit(dir).categories.has('high_entropy_review_required'));
  fs.writeFileSync(path.join(dir, 'payload.txt'), JSON.stringify({ value: 'abcdef0123456789'.repeat(4), ordinaryIdentifier: 'readCurrentMemoryState' }));
  assert.equal(audit(dir).ok, true);
});

test('staged audit reads the index bytes and rejects unsafe Git modes', t => {
  const secret = 'gh' + 'p_' + 'B'.repeat(40);
  const dir = fixture(t, { 'payload.txt': secret });
  git(dir, 'init', '-q');
  git(dir, 'add', '--all');
  fs.writeFileSync(path.join(dir, 'payload.txt'), 'clean working tree');
  assert.ok(audit(dir, 'staged').categories.has('credential_signature'));
  fs.unlinkSync(path.join(dir, 'payload.txt'));
  fs.symlinkSync('release-files.txt', path.join(dir, 'payload.txt'));
  git(dir, 'add', '--all');
  assert.ok(audit(dir, 'staged').categories.has('symlink_or_submodule_mode'));
});

test('history audit finds removed secrets and annotated-tag metadata across refs', t => {
  const secret = 'gh' + 'p_' + 'C'.repeat(40);
  const dir = fixture(t, { 'payload.txt': secret });
  initialize(dir);
  fs.writeFileSync(path.join(dir, 'payload.txt'), 'clean current file');
  git(dir, 'add', '--all');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Clean current fixture');
  git(dir, '-c', 'tag.gpgsign=false', 'tag', '-a', 'synthetic-tag', '-m', secret);
  const result = audit(dir, 'history');
  assert.ok(result.categories.has('credential_signature'));
  assert.ok(result.findings.some(x => x.path === '<tag-metadata>'));
  assert.ok(!result.stdout.includes(secret));
});

test('clean staged bytes and reachable history pass with neutral commit identities', t => {
  const dir = fixture(t);
  initialize(dir);
  assert.equal(audit(dir, 'staged').ok, true);
  assert.equal(audit(dir, 'history').ok, true);
});


test('history audit accepts legitimate allowlist changes in different commits', t => {
  const dir = fixture(t);
  initialize(dir);
  fs.writeFileSync(path.join(dir, 'new-source.txt'), 'synthetic added source');
  fs.appendFileSync(path.join(dir, 'release-files.txt'), 'new-source.txt\n');
  git(dir, 'add', '--all');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Add synthetic source');
  fs.unlinkSync(path.join(dir, 'README.md'));
  fs.writeFileSync(path.join(dir, 'release-files.txt'), 'new-source.txt\nrelease-files.txt\n');
  git(dir, 'add', '--all');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Remove synthetic source');
  assert.equal(audit(dir, 'history').ok, true);
});

test('audit ignores Git environment variables that redirect the intended repository', t => {
  const secret = 'gh' + 'p_' + 'D'.repeat(40);
  const intended = fixture(t, { 'payload.txt': secret });
  const decoy = fixture(t);
  initialize(intended);
  initialize(decoy);
  const result = audit(intended, 'staged', {
    GIT_DIR: path.join(decoy, '.git'),
    GIT_WORK_TREE: decoy,
    GIT_INDEX_FILE: path.join(decoy, '.git', 'index'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'true',
  });
  assert.ok(result.categories.has('credential_signature'));
});

test('history audit rejects direct tree refs without their own manifest', t => {
  const dir = fixture(t);
  initialize(dir);
  const made = spawnSync('git', ['-C', dir, 'mktree'], { env: cleanEnv, input: '', encoding: 'utf8' });
  assert.equal(made.status, 0);
  git(dir, 'update-ref', 'refs/archive/synthetic-tree', made.stdout.trim());
  assert.ok(audit(dir, 'history').categories.has('historical_manifest_unreadable'));
});
