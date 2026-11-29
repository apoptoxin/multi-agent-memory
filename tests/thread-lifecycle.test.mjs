import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MemoryStore } from '../src/storage/store.mjs';
import { ShortTermProcessor } from '../src/core/short_term.mjs';
import { ConsolidationEngine } from '../src/core/consolidation.mjs';
import { buildWorkTimeline } from '../src/core/timeline.mjs';
import { parseFrontmatter, stringifyFrontmatter } from '../src/utils/frontmatter.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-lifecycle-'));
  const store = new MemoryStore(path.join(root, 'memory'));
  store.init({ initGit: false });
  store.config.gitAutoCommit = false;
  const session = { commits: 0, recordCommit() { this.commits += 1; }, getSessionContext() { return null; } };
  const shortTerm = new ShortTermProcessor(store, session);
  const consolidation = new ConsolidationEngine(store, { sync() {} });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store, shortTerm, consolidation, session };
}

function seed(store, { repo = 'global', branch = 'default', id = 'example-task', ...data } = {}) {
  return store.saveThread(repo, branch, {
    thread_id: id,
    summary_1line: '修复示例订单重复提交的幂等校验',
    domain: 'work',
    confirmed: ['原有已验证结论'],
    ruled_out: ['原有排除方向'],
    open_next: ['原有待办'],
    touched_files: ['src/example-order.mjs'],
    spec_sections: { 背景与目标: '原始目标', 最新完整方案: '原始方案', 关键规则与参数契约: '原始参数' },
    ...data,
  });
}

function patchMetadata(file, patch) {
  const { data, body } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, stringifyFrontmatter({ ...data, ...patch }, body));
}

function archive(store, repo = 'global', branch = 'default', id = 'example-task', options) {
  const { ctx } = store.getBranchDir(repo, branch);
  return store.archiveThread(ctx.repoKey, ctx.branchSlug, id, { expectedBranch: branch, ...options });
}

test('48h only hides active entries: 72h and 30-day unfinished threads remain readable and unarchived', (t) => {
  const { store, consolidation } = fixture(t);
  for (const [id, hours, status] of [['three-days', 72, 'working'], ['thirty-days', 30 * 24, 'working'], ['stale-task', 72, 'stale']]) {
    const saved = seed(store, { id, status });
    patchMetadata(saved.filePath, { updated_at: new Date(Date.now() - hours * 3600_000).toISOString() });
  }
  assert.deepEqual(store.listActiveThreads('global', 'default'), []);
  assert.equal(store.readBranchIndex('global', 'default'), '');
  const report = consolidation.runConsolidation();
  assert.equal(report.threads.archived.length, 0);
  assert.equal(report.threads.distilledLessons.length, 0);
  assert.equal(store.listAllWorkspaceThreads().length, 3);
  for (const id of ['three-days', 'thirty-days', 'stale-task']) {
    const saved = store.readThreadIncludingArchived('global', 'default', id);
    assert.equal(saved.source, 'workspace');
    assert.equal(saved.spec_sections['关键规则与参数契约'], '原始参数');
  }
});

test('only explicitly completed threads are consolidated and archived', (t) => {
  const { store, consolidation } = fixture(t);
  seed(store, { status: 'completed' });
  seed(store, { id: 'unfinished', status: 'working' });
  const report = consolidation.runConsolidation();
  assert.equal(report.threads.archived.length, 1);
  assert.equal(store.readThread('global', 'default', 'example-task'), null);
  assert.equal(store.readThreadIncludingArchived('global', 'default', 'example-task').source, 'archived');
  assert.ok(store.readThread('global', 'default', 'unfinished'));
  assert.match(consolidation.prepareHostPrompt(), /已明确结项线程数：0/);
});

test('archive reads are passive and resuming preserves original identity, creation, spec, progress and locked domain', (t) => {
  const { store, shortTerm } = fixture(t);
  const created = '2026-01-01T00:00:00.000Z';
  seed(store, { created_at: created, domain: 'learning', domain_locked: true, status: 'completed' });
  const archivedPath = archive(store);
  const originalArchive = fs.readFileSync(archivedPath, 'utf8');
  const archived = store.readThreadIncludingArchived('global', 'default', 'example-task');
  assert.equal(archived.source, 'archived');
  assert.equal(store.readThread('global', 'default', 'example-task'), null);
  assert.equal(store.listAllWorkspaceThreads().length, 0);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = shortTerm.commitTurnMemory({
      repo_root: 'global', thread_id: 'example-task', domain: 'work',
      spec_sections: { 最新完整方案: '续接后的方案', 新章节: '新增约束' },
      progress_delta: { confirmed: ['新增验证结论'] },
      touched_files: ['tests/example-order.test.mjs'],
    });
    assert.equal(result.ok, true);
  }
  const resumed = store.readThreadIncludingArchived('global', 'default', 'example-task');
  assert.equal(resumed.source, 'workspace');
  assert.equal(resumed.thread_id, 'example-task');
  assert.equal(resumed.status, 'working');
  assert.equal(resumed.created_at, created);
  assert.equal(resumed.domain, 'learning');
  assert.equal(resumed.domain_locked, true);
  assert.equal(resumed.spec_sections['背景与目标'], '原始目标');
  assert.equal(resumed.spec_sections['关键规则与参数契约'], '原始参数');
  assert.equal(resumed.spec_sections['最新完整方案'], '续接后的方案');
  assert.deepEqual(resumed.confirmed, ['原有已验证结论', '新增验证结论']);
  assert.deepEqual(resumed.ruled_out, ['原有排除方向']);
  assert.deepEqual(resumed.open_next, ['原有待办']);
  assert.deepEqual(resumed.touched_files, ['src/example-order.mjs', 'tests/example-order.test.mjs']);
  assert.equal(fs.readFileSync(archivedPath, 'utf8'), originalArchive);
  assert.equal(store.listActiveThreads('global', 'default').length, 1);
});

test('read, resume and complete stay within the exact repository and branch', (t) => {
  const { root, store, shortTerm } = fixture(t);
  const repoA = path.join(root, 'synthetic-repo-a');
  const repoB = path.join(root, 'synthetic-repo-b');
  for (const [repo, branch, marker] of [[repoA, 'main', 'A-main'], [repoA, 'feature', 'A-feature'], [repoB, 'main', 'B-main']]) {
    seed(store, { repo, branch, spec_sections: { scope: marker }, status: 'completed' });
    archive(store, repo, branch);
    assert.equal(store.readThreadIncludingArchived(repo, branch, 'example-task').spec_sections.scope, marker);
  }
  assert.equal(store.readThreadIncludingArchived(repoB, 'feature', 'example-task'), null);
  shortTerm.commitTurnMemory({ repo_root: repoA, git_branch: 'main', thread_id: 'example-task', spec_sections: { update: 'A-only' } });
  assert.equal(store.readThreadIncludingArchived(repoA, 'main', 'example-task').source, 'workspace');
  assert.equal(store.readThreadIncludingArchived(repoA, 'feature', 'example-task').source, 'archived');
  assert.equal(store.readThreadIncludingArchived(repoB, 'main', 'example-task').source, 'archived');
  assert.equal(shortTerm.markThreadDone({ thread_id: 'example-task' }).ok, false);
  assert.equal(shortTerm.markThreadDone({ repo_root: repoB, git_branch: 'feature', thread_id: 'example-task' }).ok, false);
  assert.equal(store.readThread(repoA, 'main', 'example-task').status, 'working');
});

test('repeated archives in the same millisecond preserve every original snapshot', (t) => {
  const { store, shortTerm } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-01T00:00:00.000Z') });
  const paths = [];
  for (let version = 0; version < 3; version += 1) {
    shortTerm.commitTurnMemory({ repo_root: 'global', thread_id: 'example-task', thread_status: 'completed', spec_sections: { version: String(version) } });
    paths.push(archive(store));
  }
  assert.equal(new Set(paths).size, 3);
  paths.forEach((file, version) => assert.equal(parseFrontmatter(fs.readFileSync(file, 'utf8')).data.spec_sections.version, String(version)));
  assert.equal(store.listArchivedThreads().length, 3);
});

test('colliding branch slugs never overwrite or reveal another branch record', (t) => {
  const { store, shortTerm } = fixture(t);
  const first = seed(store, { branch: 'feat/catalog', summary_1line: 'branch slash original' });
  const original = fs.readFileSync(first.filePath, 'utf8');
  assert.equal(store.readThread('global', 'feat-catalog', 'example-task'), null);
  assert.equal(store.readThreadIncludingArchived('global', 'feat-catalog', 'example-task'), null);
  assert.deepEqual(store.listActiveThreads('global', 'feat-catalog'), []);
  assert.equal(store.readBranchIndex('global', 'feat-catalog'), '');
  assert.throws(() => seed(store, { branch: 'feat-catalog' }), /Branch storage collision/);
  assert.throws(() => shortTerm.commitTurnMemory({ repo_root: 'global', git_branch: 'feat-catalog', thread_id: 'example-task', new_thread: true }), /Branch storage collision/);
  assert.equal(fs.readFileSync(first.filePath, 'utf8'), original);
  archive(store, 'global', 'feat/catalog');
  assert.equal(store.readThreadIncludingArchived('global', 'feat-catalog', 'example-task'), null);
  seed(store, { branch: 'feat-catalog', summary_1line: 'branch hyphen distinct' });
  archive(store, 'global', 'feat-catalog');
  assert.equal(store.readThreadIncludingArchived('global', 'feat/catalog', 'example-task').summary_1line, 'branch slash original');
  assert.equal(store.readThreadIncludingArchived('global', 'feat-catalog', 'example-task').summary_1line, 'branch hyphen distinct');
  assert.equal(buildWorkTimeline(store, { days: 60, includeTemp: true }).stats.workItemCount, 2);
});

test('legacy records without branch metadata do not impersonate the normalized branch', (t) => {
  const { store } = fixture(t);
  const saved = seed(store, { branch: 'feature' });
  const parsed = parseFrontmatter(fs.readFileSync(saved.filePath, 'utf8'));
  delete parsed.data.git_branch;
  fs.writeFileSync(saved.filePath, stringifyFrontmatter(parsed.data, parsed.body));
  assert.equal(store.listAllWorkspaceThreads()[0].git_branch, null);
  assert.equal(store.readThread('global', 'feature', 'example-task'), null);
  assert.equal(store.readBranchIndex('global', 'feature'), '');
  assert.throws(() => seed(store, { branch: 'feature' }), /Branch storage collision/);
  archive(store, 'global', 'feature', 'example-task', { expectedBranch: undefined });
  assert.equal(store.listArchivedThreads()[0].git_branch, null);
  assert.equal(store.readThreadIncludingArchived('global', 'feature', 'example-task'), null);
});

test('consolidation cannot archive a completed snapshot that was concurrently resumed', (t) => {
  const { store, shortTerm, consolidation } = fixture(t);
  seed(store, { status: 'completed' });
  const realArchive = store.archiveThread.bind(store);
  store.archiveThread = (...args) => {
    shortTerm.commitTurnMemory({ repo_root: 'global', thread_id: 'example-task', spec_sections: { resumed: '旧结论已被推翻，需要重新验证' } });
    return realArchive(...args);
  };
  const report = consolidation.runConsolidation();
  assert.equal(report.threads.archived.length, 0);
  assert.equal(store.listArchivedThreads().length, 0);
  assert.equal(store.listLessons().length, 0);
  assert.equal(store.readThread('global', 'default', 'example-task').status, 'working');
});

test('same-millisecond changes cannot pass an outdated archive snapshot guard', (t) => {
  const { store, shortTerm } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-01T00:00:00.000Z') });
  seed(store, { status: 'completed' });
  const snapshot = store.listAllWorkspaceThreads()[0];
  shortTerm.commitTurnMemory({ repo_root: 'global', thread_id: 'example-task', thread_status: 'completed', spec_sections: { correction: 'same-millisecond corrected conclusion' } });
  const updated = store.readThread('global', 'default', 'example-task');
  assert.equal(updated.updated_at, snapshot.updated_at);
  assert.notEqual(updated.snapshot_hash, snapshot.snapshot_hash);
  assert.equal(archive(store, 'global', 'default', 'example-task', { requireCompleted: true, expectedUpdatedAt: snapshot.updated_at, expectedSnapshotHash: snapshot.snapshot_hash }), null);
  assert.equal(store.listArchivedThreads().length, 0);
  assert.equal(store.readThread('global', 'default', 'example-task').spec_sections.correction, 'same-millisecond corrected conclusion');
});

test('a lesson write failure preserves the archived source for recovery', (t) => {
  const { store, consolidation } = fixture(t);
  seed(store, { status: 'completed' });
  store.saveLesson = () => { throw new Error('Synthetic lesson write failure'); };
  assert.throws(() => consolidation.runConsolidation(), /Synthetic lesson write failure/);
  assert.equal(store.listArchivedThreads().length, 1);
  assert.equal(store.readThreadIncludingArchived('global', 'default', 'example-task').spec_sections['背景与目标'], '原始目标');
});

test('timeline deduplicates within selected dates without mixing repository or branch', (t) => {
  const { root, store, shortTerm } = fixture(t);
  const created = '2026-01-01T00:00:00.000Z';
  for (const [day, summary] of [['01', 'older snapshot'], ['02', 'latest historical snapshot']]) {
    const saved = seed(store, { created_at: created, summary_1line: summary, status: 'completed' });
    patchMetadata(saved.filePath, { updated_at: `2026-01-${day}T01:00:00.000Z` });
    archive(store);
  }
  shortTerm.commitTurnMemory({ repo_root: 'global', thread_id: 'example-task', summary_1line: 'current workspace' });
  patchMetadata(store.readThread('global', 'default', 'example-task').filePath, { updated_at: '2026-01-03T01:00:00.000Z' });
  const history = buildWorkTimeline(store, { startDate: '2026-01-01', endDate: '2026-01-02', includeTemp: true });
  assert.equal(history.stats.workItemCount, 1);
  assert.equal(history.projects[0].items[0].summary_1line, 'latest historical snapshot');
  const full = buildWorkTimeline(store, { startDate: '2026-01-01', endDate: '2026-01-03', includeTemp: true });
  assert.equal(full.stats.workItemCount, 1);
  assert.equal(full.projects[0].items[0].summary_1line, 'current workspace');
  for (const [repo, branch] of [['global', 'other'], [path.join(root, 'other-repo'), 'default']]) {
    const saved = seed(store, { repo, branch, summary_1line: 'separate scope' });
    patchMetadata(saved.filePath, { updated_at: '2026-01-02T01:00:00.000Z' });
  }
  assert.equal(buildWorkTimeline(store, { startDate: '2026-01-01', endDate: '2026-01-03', includeTemp: true }).stats.workItemCount, 3);
  assert.equal(store.listArchivedThreads().length, 2);
});

test('timeline uses the latest classification instead of resurrecting an old domain', (t) => {
  const { store } = fixture(t);
  const old = seed(store, { domain: 'work' });
  patchMetadata(old.filePath, { updated_at: '2026-01-01T01:00:00.000Z' });
  archive(store);
  const current = seed(store, { domain: 'learning' });
  patchMetadata(current.filePath, { updated_at: '2026-01-02T01:00:00.000Z' });
  assert.equal(buildWorkTimeline(store, { startDate: '2026-01-01', endDate: '2026-01-03', domain: 'work', includeTemp: true }).stats.workItemCount, 0);
});

test('a strongly matching new ID requires resolution before any fact or session commit', (t) => {
  const { store, shortTerm, session } = fixture(t);
  seed(store);
  archive(store);
  const result = shortTerm.commitTurnMemory({
    repo_root: 'global', thread_id: 'accidental-new-id', summary_1line: '修复示例订单重复提交的幂等校验',
    candidate_facts: [{ entity: 'SyntheticFact', statement: 'synthetic value', evidence_type: 'user_confirmed' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'thread_resolution_required');
  assert.ok(result.candidates.some((candidate) => candidate.thread_id === 'example-task'));
  assert.equal(store.listAllWorkspaceThreads().length, 0);
  assert.equal(store.readCandidateFacts().length, 0);
  assert.equal(session.commits, 0);
  const confirmed = shortTerm.commitTurnMemory({ repo_root: 'global', thread_id: 'independent-task', summary_1line: '修复示例订单重复提交的幂等校验', new_thread: true });
  assert.equal(confirmed.ok, true);
  assert.equal(store.listAllWorkspaceThreads().length, 1);
});

test('sharing a source file alone does not block an independent task', (t) => {
  const { store, shortTerm } = fixture(t);
  seed(store);
  const result = shortTerm.commitTurnMemory({ repo_root: 'global', thread_id: 'accessibility-task', summary_1line: '补充结算页面读屏标签与键盘导航', touched_files: ['src/example-order.mjs'] });
  assert.equal(result.ok, true);
  assert.equal(store.listAllWorkspaceThreads().length, 2);
});

test('explicit new tasks cannot reuse an existing workspace or archived ID', (t) => {
  const { store, shortTerm, session } = fixture(t);
  const seeded = seed(store);
  const original = fs.readFileSync(seeded.filePath, 'utf8');
  for (const source of ['workspace', 'archived']) {
    if (source === 'archived') archive(store);
    const existing = store.readThreadIncludingArchived('global', 'default', 'example-task');
    const before = fs.readFileSync(existing.filePath, 'utf8');
    const result = shortTerm.commitTurnMemory({
      repo_root: 'global', thread_id: 'example-task', new_thread: true,
      summary_1line: '完全独立的新工作', spec_sections: { 新任务: '不应覆盖原任务' },
      candidate_facts: [{ entity: 'SyntheticFact', statement: 'synthetic value', evidence_type: 'user_confirmed' }],
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'thread_id_exists');
    assert.equal(fs.readFileSync(existing.filePath, 'utf8'), before);
    assert.equal(store.readCandidateFacts().length, 0);
    assert.equal(session.commits, 0);
  }
  assert.equal(fs.readFileSync(store.readThreadIncludingArchived('global', 'default', 'example-task').filePath, 'utf8'), original);
  assert.equal(store.listAllWorkspaceThreads().length, 0);
});

test('two processes resume the same archive without losing either set of merged sections', async (t) => {
  const { store } = fixture(t);
  seed(store, { status: 'completed' });
  archive(store);
  const storeModule = pathToFileURL(fileURLToPath(new URL('../src/storage/store.mjs', import.meta.url))).href;
  const processorModule = pathToFileURL(fileURLToPath(new URL('../src/core/short_term.mjs', import.meta.url))).href;
  const worker = `
    const { MemoryStore } = await import(process.argv[1]);
    const { ShortTermProcessor } = await import(process.argv[2]);
    const store = new MemoryStore(process.argv[3]);
    const originalRead = store.readThreadIncludingArchived.bind(store);
    store.readThreadIncludingArchived = (...args) => {
      const result = originalRead(...args);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      return result;
    };
    const processor = new ShortTermProcessor(store);
    for (let i = 0; i < 8; i += 1) {
      const result = processor.commitTurnMemory({ repo_root: 'global', thread_id: 'example-task', spec_sections: { [process.argv[4] + i]: 'preserved' } });
      if (!result.ok) throw new Error('Concurrent update was rejected');
    }
  `;
  const run = (label) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', worker, storeModule, processorModule, store.paths.homeDir, label], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `Worker failed: ${code}`)));
  });
  await Promise.all([run('agent-a-'), run('agent-b-')]);
  const resumed = store.readThreadIncludingArchived('global', 'default', 'example-task');
  for (const prefix of ['agent-a-', 'agent-b-']) for (let i = 0; i < 8; i += 1) assert.equal(resumed.spec_sections[prefix + i], 'preserved');
  assert.equal(resumed.spec_sections['背景与目标'], '原始目标');
  assert.equal(store.listAllWorkspaceThreads().length, 1);
  assert.equal(store.listArchivedThreads().length, 1);
});

test('thread transaction rejects asynchronous updaters without rewriting the existing record', (t) => {
  const { store } = fixture(t);
  const saved = seed(store);
  const original = fs.readFileSync(saved.filePath, 'utf8');
  assert.throws(() => store.updateThread('global', 'default', 'example-task', async () => ({ summary_1line: 'bad update' })), /must be synchronous/);
  assert.equal(fs.readFileSync(saved.filePath, 'utf8'), original);
});
