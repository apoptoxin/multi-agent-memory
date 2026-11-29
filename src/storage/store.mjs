import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getPaths, loadConfig } from '../config.mjs';
import { inferDomain, normalizeDomain } from '../utils/domain.mjs';
import { parseFrontmatter, stringifyFrontmatter } from '../utils/frontmatter.mjs';
import { commitMemoryChanges, ensureMemoryGitRepo, resolveRepoContext } from '../utils/git.mjs';
import { atomicWriteFile, withFileLock } from '../utils/lock.mjs';
import { slugify } from '../utils/text.mjs';

const CATEGORY_DIR_MAP = {
  table_mapping: 'tables',
  metric_definition: 'metrics',
  domain_rule: 'domain_rules',
  system_constraint: 'domain_rules',
  general: 'domain_rules',
};

export const STANDARD_SPEC_SECTIONS = [
  '背景与目标',
  '最新完整方案',
  '关键规则与参数契约',
  '核心文件与产物地图',
];

export function normalizeSpecSections(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const cleaned = new Map();
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    if (!key || v === null || v === undefined) continue;
    const text = String(v).trim();
    if (!text) continue;
    cleaned.set(key, text);
  }
  const ordered = {};
  for (const stdKey of STANDARD_SPEC_SECTIONS) {
    if (cleaned.has(stdKey)) {
      ordered[stdKey] = cleaned.get(stdKey);
      cleaned.delete(stdKey);
    }
  }
  for (const [k, v] of cleaned.entries()) {
    ordered[k] = v;
  }
  return ordered;
}

function walkMarkdownFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results;
}

export class MemoryStore {
  constructor(overrideHome) {
    this.config = loadConfig(overrideHome);
    this.paths = getPaths(this.config.homeDir);
  }

  _safePath(targetPath, baseDir = this.paths.homeDir, { markdown = false } = {}) {
    if (typeof targetPath !== 'string' || targetPath.includes('\0')) throw new Error('Invalid memory path');
    const home = path.resolve(this.paths.homeDir);
    const base = path.resolve(baseDir);
    const resolved = path.resolve(targetPath);
    const isWithin = (root, item) => {
      const relative = path.relative(root, item);
      return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
    };
    if (!isWithin(home, base) || !isWithin(base, resolved) || (markdown && (resolved === base || path.extname(resolved) !== '.md'))) {
      throw new Error('Refusing path outside the permitted memory directory');
    }
    // Reject symlinks at every component, including parent directories and the final file.
    let current = home;
    for (const part of ['', ...path.relative(home, resolved).split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isSymbolicLink()) throw new Error('Symbolic links are not permitted in memory paths');
      if (current !== resolved && !stat.isDirectory()) throw new Error('Invalid memory parent directory');
      if (current === resolved && markdown && !stat.isFile()) throw new Error('Expected a Markdown file');
      if (fs.existsSync(home) && !isWithin(fs.realpathSync(home), fs.realpathSync(current))) {
        throw new Error('Refusing path outside the real memory directory');
      }
    }
    return resolved;
  }

  _safeSegment(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9\u4e00-\u9fa5._-]+$/.test(value) || value === '.' || value === '..') {
      throw new Error('Invalid memory directory name');
    }
    return value;
  }

  init({ initGit = true } = {}) {
    const dirs = [
      this.paths.homeDir,
      this.paths.factsDir,
      this.paths.factsTablesDir,
      this.paths.factsMetricsDir,
      this.paths.factsRulesDir,
      this.paths.lessonsDir,
      this.paths.stagingDir,
      this.paths.pendingReviewDir,
      this.paths.workspacesDir,
      this.paths.archiveDir,
      this.paths.runtimeDir,
      this.paths.locksDir,
    ];
    for (const d of dirs) {
      this._safePath(d);
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    this._safePath(this.paths.configFile);
    this._safePath(this.paths.candidateFactsFile);

    if (!fs.existsSync(this.paths.configFile)) {
      const serializable = { ...this.config };
      delete serializable.homeDir;
      atomicWriteFile(this.paths.configFile, `${JSON.stringify(serializable, null, 2)}\n`);
    }
    if (!fs.existsSync(this.paths.candidateFactsFile)) {
      atomicWriteFile(this.paths.candidateFactsFile, '');
    }
    if (initGit) {
      ensureMemoryGitRepo(this.paths.homeDir);
    }
    return this.paths;
  }

  withLock(scope, fn) {
    return withFileLock(this.paths.locksDir, scope, fn);
  }

  commitIfEnabled(message) {
    if (!this.config.gitAutoCommit) return false;
    return commitMemoryChanges(this.paths.homeDir, message);
  }

  // -------------------- LONG-TERM FACTS --------------------

  listFacts({ includeInactive = false } = {}) {
    this._safePath(this.paths.factsDir);
    const files = walkMarkdownFiles(this.paths.factsDir);
    const facts = [];
    for (const filePath of files) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const { data, body } = parseFrontmatter(raw);
      const status = data.status || 'active';
      if (!includeInactive && status !== 'active') continue;
      const entity = data.entity || path.basename(filePath, '.md');
      const category = data.category || 'general';
      const domain = inferDomain({
        explicit: data.domain,
        title: entity,
        text: body,
        category,
      });
      facts.push({
        id: data.id || slugify(path.basename(filePath, '.md')),
        category,
        domain,
        domain_locked: Boolean(data.domain_locked),
        entity,
        aliases: Array.isArray(data.aliases) ? data.aliases : [],
        related_tables: Array.isArray(data.related_tables) ? data.related_tables : [],
        status,
        version: Number(data.version || 1),
        valid_from: data.valid_from || null,
        superseded_by: data.superseded_by || null,
        confidence: data.confidence || 'high',
        evidence: Array.isArray(data.evidence) ? data.evidence : [],
        stale_after_days: Number(data.stale_after_days || this.config.factStaleAfterDays),
        updated_at: data.updated_at || null,
        body: body.trim(),
        filePath,
        raw,
      });
    }
    return facts;
  }

  getFactById(factId) {
    return this.listFacts({ includeInactive: true }).find((f) => f.id === factId) || null;
  }

  saveFact(factInput, { commitMessage } = {}) {
    this.init({ initGit: false });
    return this.withLock('facts', () => {
      const category = factInput.category || 'general';
      const subDir = CATEGORY_DIR_MAP[category] || 'domain_rules';
      const id = factInput.id || `fact_${slugify(category)}_${slugify(factInput.entity)}`;
      const fileName = `${slugify(factInput.entity || id)}.md`;
      const targetPath = this._safePath(factInput.filePath || path.join(this.paths.factsDir, subDir, fileName), this.paths.factsDir, { markdown: true });

      const nowIso = new Date().toISOString();
      const domain = inferDomain({
        explicit: factInput.domain,
        title: factInput.entity,
        text: factInput.body,
        category,
      });
      const meta = {
        id,
        category,
        domain,
        domain_locked: Boolean(factInput.domain_locked),
        entity: factInput.entity,
        aliases: factInput.aliases || [],
        related_tables: factInput.related_tables || [],
        status: factInput.status || 'active',
        version: Number(factInput.version || 1),
        valid_from: factInput.valid_from || nowIso.slice(0, 10),
        superseded_by: factInput.superseded_by || null,
        confidence: factInput.confidence || 'high',
        evidence: factInput.evidence || [],
        stale_after_days: Number(factInput.stale_after_days || this.config.factStaleAfterDays),
        updated_at: nowIso,
      };

      const content = stringifyFrontmatter(meta, factInput.body || '');
      atomicWriteFile(targetPath, content);

      if (commitMessage) {
        this.commitIfEnabled(commitMessage);
      }

      return { ...meta, body: (factInput.body || '').trim(), filePath: targetPath };
    });
  }

  supersedeFact(oldFactId, newFactInput) {
    const oldFact = this.getFactById(oldFactId);
    if (!oldFact) {
      throw new Error(`Fact not found: ${oldFactId}`);
    }
    const nextVersion = Number(oldFact.version || 1) + 1;
    const newId = `${oldFact.id.replace(/_v\d+$/, '')}_v${nextVersion}`;
    const archivedPath = oldFact.filePath.replace(/\.md$/, `.v${oldFact.version}.deprecated.md`);

    // Archive old version with superseded_by link
    this.saveFact(
      {
        ...oldFact,
        status: 'superseded',
        superseded_by: newId,
        filePath: archivedPath,
      },
      { commitMessage: null },
    );

    // Write new active version at the canonical file path
    const saved = this.saveFact(
      {
        ...newFactInput,
        id: newId,
        category: newFactInput.category || oldFact.category,
        domain: newFactInput.domain || oldFact.domain,
        domain_locked:
          newFactInput.domain_locked !== undefined
            ? Boolean(newFactInput.domain_locked)
            : Boolean(oldFact.domain_locked),
        entity: newFactInput.entity || oldFact.entity,
        aliases: [...new Set([...(oldFact.aliases || []), ...(newFactInput.aliases || [])])],
        related_tables: [
          ...new Set([...(oldFact.related_tables || []), ...(newFactInput.related_tables || [])]),
        ],
        version: nextVersion,
        status: 'active',
        superseded_by: null,
        filePath: oldFact.filePath,
      },
      { commitMessage: `fact: supersede ${oldFact.entity} to v${nextVersion}` },
    );

    return { oldFactId, archivedPath, newFact: saved };
  }

  // -------------------- LONG-TERM LESSONS --------------------

  listLessons() {
    this._safePath(this.paths.lessonsDir);
    const files = walkMarkdownFiles(this.paths.lessonsDir);
    const lessons = [];
    for (const filePath of files) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const { data, body } = parseFrontmatter(raw);
      const title = data.title || path.basename(filePath, '.md');
      const domain = inferDomain({
        explicit: data.domain,
        repoRoot: data.source_repo,
        threadId: data.source_thread,
        title,
        text: body,
      });
      lessons.push({
        id: data.id || slugify(path.basename(filePath, '.md')),
        title,
        domain,
        domain_locked: Boolean(data.domain_locked),
        tags: Array.isArray(data.tags) ? data.tags : [],
        source_repo: data.source_repo || null,
        source_thread: data.source_thread || null,
        created_at: data.created_at || null,
        body: body.trim(),
        filePath,
        raw,
      });
    }
    return lessons;
  }

  saveLesson(lessonInput, { commitMessage } = {}) {
    this.init({ initGit: false });
    return this.withLock('lessons', () => {
      const nowIso = new Date().toISOString();
      const datePrefix = nowIso.slice(0, 10);
      const id = lessonInput.id || `lesson_${datePrefix}_${slugify(lessonInput.title)}`;
      const filePath = this._safePath(
        lessonInput.filePath || path.join(this.paths.lessonsDir, `${datePrefix}-${slugify(lessonInput.title)}.md`),
        this.paths.lessonsDir, { markdown: true });
      const domain = inferDomain({
        explicit: lessonInput.domain,
        repoRoot: lessonInput.source_repo,
        threadId: lessonInput.source_thread,
        title: lessonInput.title,
        text: lessonInput.body,
      });
      const meta = {
        id,
        title: lessonInput.title,
        domain,
        domain_locked: Boolean(lessonInput.domain_locked),
        tags: lessonInput.tags || [],
        source_repo: lessonInput.source_repo || null,
        source_thread: lessonInput.source_thread || null,
        created_at: lessonInput.created_at || nowIso,
      };
      const content = stringifyFrontmatter(meta, lessonInput.body || '');
      atomicWriteFile(filePath, content);
      if (commitMessage) {
        this.commitIfEnabled(commitMessage);
      }
      return { ...meta, body: (lessonInput.body || '').trim(), filePath };
    });
  }

  // -------------------- SHORT-TERM PROGRESS THREADS --------------------

  getBranchDir(repoInput, explicitBranch) {
    const ctx =
      typeof repoInput === 'object' && repoInput.repoKey
        ? repoInput
        : resolveRepoContext(repoInput, explicitBranch);
    const branchDir = this._safePath(path.join(this.paths.workspacesDir, this._safeSegment(ctx.repoKey), this._safeSegment(ctx.branchSlug)), this.paths.workspacesDir);
    return {
      ctx,
      branchDir,
      threadsDir: path.join(branchDir, 'threads'),
      indexFile: path.join(branchDir, 'index.md'),
    };
  }

  readThread(repoInput, explicitBranch, threadId) {
    const { ctx, threadsDir } = this.getBranchDir(repoInput, explicitBranch);
    const filePath = this._safePath(path.join(threadsDir, `${slugify(threadId)}.md`), this.paths.workspacesDir, { markdown: true });
    if (!fs.existsSync(filePath)) return null;
    const thread = this._readThreadFile(filePath, threadId, 'workspace');
    return thread.git_branch === ctx.branch ? thread : null;
  }

  _readThreadFile(filePath, fallbackId, source) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const { data, body } = parseFrontmatter(raw);
    const tid = data.thread_id || slugify(fallbackId);
    const spec_sections = normalizeSpecSections(data.spec_sections);
    const domain = inferDomain({
      explicit: data.domain,
      repoRoot: data.repo_root,
      threadId: tid,
      summary: data.summary_1line,
      text: `${Object.values(spec_sections).join('\n')}\n${body}`,
    });
    return {
      source,
      snapshot_hash: crypto.createHash('sha256').update(raw).digest('hex'),
      thread_id: tid,
      repo_root: data.repo_root || null,
      git_branch: data.git_branch || null,
      status: data.status || 'working',
      domain,
      domain_locked: Boolean(data.domain_locked),
      summary_1line: data.summary_1line || '',
      touched_files: Array.isArray(data.touched_files) ? data.touched_files : [],
      last_agent: data.last_agent || 'unknown',
      updated_at: data.updated_at || null,
      created_at: data.created_at || null,
      confirmed: Array.isArray(data.confirmed) ? data.confirmed : [],
      ruled_out: Array.isArray(data.ruled_out) ? data.ruled_out : [],
      open_next: Array.isArray(data.open_next) ? data.open_next : [],
      spec_sections,
      body: body.trim(),
      filePath,
    };
  }

  readThreadIncludingArchived(repoInput, explicitBranch, threadId) {
    const { ctx } = this.getBranchDir(repoInput, explicitBranch);
    const tid = slugify(threadId);
    const workspace = this.readThread(ctx, ctx.branch, tid);
    if (workspace) return { ...workspace, repoKey: ctx.repoKey, branchSlug: ctx.branchSlug };

    const archiveDir = this._safePath(path.join(this.paths.archiveDir, ctx.repoKey, ctx.branchSlug), this.paths.archiveDir);
    if (!fs.existsSync(archiveDir)) return null;
    const matches = [];
    for (const entry of fs.readdirSync(archiveDir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.md')) continue;
      const filePath = this._safePath(path.join(archiveDir, entry.name), this.paths.archiveDir, { markdown: true });
      const raw = fs.readFileSync(filePath, 'utf8');
      const { data } = parseFrontmatter(raw);
      // Identity comes from the saved thread metadata, never a filename suffix.
      if (!data.thread_id || slugify(data.thread_id) !== tid || data.git_branch !== ctx.branch) continue;
      const thread = this._readThreadFile(filePath, tid, 'archived');
      const stat = fs.statSync(filePath);
      matches.push({ ...thread, repoKey: ctx.repoKey, branchSlug: ctx.branchSlug, archive_mtime_ms: stat.mtimeMs });
    }
    matches.sort((a, b) =>
      (Date.parse(b.updated_at || b.created_at) || 0) - (Date.parse(a.updated_at || a.created_at) || 0) ||
      b.archive_mtime_ms - a.archive_mtime_ms || b.filePath.localeCompare(a.filePath));
    return matches[0] || null;
  }

  readArchivedThreadSnapshot(filePath) {
    const resolved = this._safePath(filePath, this.paths.archiveDir, { markdown: true });
    return this._readThreadFile(resolved, path.basename(resolved, '.md'), 'archived');
  }

  listActiveThreads(repoInput, explicitBranch, { includeStale = false, includeCompleted = false } = {}) {
    const { threadsDir } = this.getBranchDir(repoInput, explicitBranch);
    if (!fs.existsSync(threadsDir)) return [];

    const ttlMs = this.config.threadTtlHours * 3600 * 1000;
    const now = Date.now();
    const threads = [];

    for (const file of fs.readdirSync(threadsDir)) {
      if (!file.endsWith('.md')) continue;
      const tid = path.basename(file, '.md');
      const thread = this.readThread(repoInput, explicitBranch, tid);
      if (!thread) continue;

      const updatedMs = thread.updated_at ? Date.parse(thread.updated_at) : 0;
      const isExpired = updatedMs > 0 && now - updatedMs > ttlMs;
      if (thread.status === 'completed' && !includeCompleted) continue;
      if ((thread.status === 'stale' || isExpired) && !includeStale) continue;

      threads.push({ ...thread, isExpired });
    }

    threads.sort((a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0));
    return threads;
  }

  listAllWorkspaceThreads() {
    if (!fs.existsSync(this.paths.workspacesDir)) return [];
    const results = [];
    for (const repoDir of fs.readdirSync(this.paths.workspacesDir)) {
      const repoPath = this._safePath(path.join(this.paths.workspacesDir, repoDir), this.paths.workspacesDir);
      if (!fs.statSync(repoPath).isDirectory()) continue;
      for (const branchDir of fs.readdirSync(repoPath)) {
        const threadsDir = this._safePath(path.join(repoPath, branchDir, 'threads'), this.paths.workspacesDir);
        if (!fs.existsSync(threadsDir)) continue;
        for (const file of fs.readdirSync(threadsDir)) {
          if (!file.endsWith('.md')) continue;
          const filePath = this._safePath(path.join(threadsDir, file), this.paths.workspacesDir, { markdown: true });
          const raw = fs.readFileSync(filePath, 'utf8');
          const { data, body } = parseFrontmatter(raw);
          const tid = data.thread_id || path.basename(file, '.md');
          const spec_sections = normalizeSpecSections(data.spec_sections);
          const domain = inferDomain({
            explicit: data.domain,
            repoRoot: data.repo_root,
            threadId: tid,
            summary: data.summary_1line,
            text: `${Object.values(spec_sections).join('\n')}\n${body}`,
          });
          results.push({
            repoKey: repoDir,
            branchSlug: branchDir,
            snapshot_hash: crypto.createHash('sha256').update(raw).digest('hex'),
            thread_id: tid,
            repo_root: data.repo_root || null,
            git_branch: data.git_branch || null,
            status: data.status || 'working',
            domain,
            domain_locked: Boolean(data.domain_locked),
            summary_1line: data.summary_1line || '',
            touched_files: Array.isArray(data.touched_files) ? data.touched_files : [],
            last_agent: data.last_agent || 'unknown',
            created_at: data.created_at || null,
            updated_at: data.updated_at || null,
            confirmed: Array.isArray(data.confirmed) ? data.confirmed : [],
            ruled_out: Array.isArray(data.ruled_out) ? data.ruled_out : [],
            open_next: Array.isArray(data.open_next) ? data.open_next : [],
            spec_sections,
            body: body.trim(),
            filePath,
          });
        }
      }
    }
    return results;
  }

  saveThread(repoInput, explicitBranch, threadData) {
    this.init({ initGit: false });
    const { ctx } = this.getBranchDir(repoInput, explicitBranch);
    return this.withLock(`ws_${ctx.repoKey}_${ctx.branchSlug}`, () => this._saveThreadUnlocked(ctx, threadData));
  }

  updateThread(repoInput, explicitBranch, threadId, updater) {
    this.init({ initGit: false });
    const { ctx } = this.getBranchDir(repoInput, explicitBranch);
    const tid = slugify(threadId);
    return this.withLock(`ws_${ctx.repoKey}_${ctx.branchSlug}`, () => {
      const existing = this.readThreadIncludingArchived(ctx, ctx.branch, tid);
      const next = updater(existing);
      if (next && typeof next.then === 'function') throw new Error('Thread updater must be synchronous');
      if (next === null || next === undefined) return null;
      return this._saveThreadUnlocked(ctx, { ...next, thread_id: tid });
    });
  }

  _saveThreadUnlocked(ctx, threadData) {
    const { threadsDir } = this.getBranchDir(ctx, ctx.branch);
    fs.mkdirSync(threadsDir, { recursive: true, mode: 0o700 });
    const tid = slugify(threadData.thread_id);
    const filePath = this._safePath(path.join(threadsDir, `${tid}.md`), this.paths.workspacesDir, { markdown: true });
    if (fs.existsSync(filePath)) {
      const current = this._readThreadFile(filePath, tid, 'workspace');
      if (current.git_branch !== ctx.branch) {
        throw new Error('Branch storage collision: this thread ID belongs to a different branch; use a distinct thread ID or memory profile');
      }
    }
    const nowIso = new Date().toISOString();
    const spec_sections = normalizeSpecSections(threadData.spec_sections);

    const domain = inferDomain({
      explicit: threadData.domain,
      repoRoot: ctx.repoRoot,
      threadId: tid,
      summary: threadData.summary_1line,
      text: [
        ...Object.values(spec_sections),
        ...(threadData.confirmed || []),
        ...(threadData.ruled_out || []),
        ...(threadData.open_next || []),
      ].join('\n'),
    });
    const meta = {
      thread_id: tid,
      repo_root: ctx.repoRoot,
      git_branch: ctx.branch,
      status: threadData.status || 'working',
      domain,
      domain_locked: Boolean(threadData.domain_locked),
      summary_1line: (threadData.summary_1line || '').slice(0, 80),
      touched_files: (threadData.touched_files || []).slice(0, 12),
      last_agent: threadData.last_agent || 'unknown',
      created_at: threadData.created_at || nowIso,
      updated_at: nowIso,
      confirmed: threadData.confirmed || [],
      ruled_out: threadData.ruled_out || [],
      open_next: threadData.open_next || [],
      spec_sections,
    };

    const renderList = (items) =>
      items.length ? items.map((x) => `- ${x}`).join('\n') : '- （暂无）';

    const specEntries = Object.entries(spec_sections);
    const specBlocks =
      specEntries.length > 0
        ? [
            '## 当前最新完整说明书',
            '',
            ...specEntries.flatMap(([secTitle, secContent]) => [`### ${secTitle}`, secContent, '']),
            '---',
            '',
            '## 里程碑与避坑快照',
            '',
          ]
        : [];

    const body = [
      ...specBlocks,
      '### 已证实有效',
      renderList(meta.confirmed),
      '',
      '### 已证伪与弯路记录',
      renderList(meta.ruled_out),
      '',
      '### 待验证假设与下一步',
      renderList(meta.open_next),
    ].join('\n');

    atomicWriteFile(filePath, stringifyFrontmatter(meta, body));
    this._rebuildBranchIndexUnlocked(ctx);
    return { ...meta, body, filePath };
  }

  archiveThread(repoKey, branchSlug, threadId, { requireCompleted = false, expectedUpdatedAt, expectedBranch, expectedSnapshotHash } = {}) {
    this._safeSegment(repoKey);
    this._safeSegment(branchSlug);
    return this.withLock(`ws_${repoKey}_${branchSlug}`, () => {
      const src = this._safePath(path.join(this.paths.workspacesDir, repoKey, branchSlug, 'threads', `${slugify(threadId)}.md`), this.paths.workspacesDir, { markdown: true });
      if (!fs.existsSync(src)) return null;
      const current = this._readThreadFile(src, threadId, 'workspace');
      if (expectedBranch !== undefined && current.git_branch !== expectedBranch) return null;
      if (requireCompleted && current.status !== 'completed') return null;
      if (expectedUpdatedAt !== undefined && current.updated_at !== expectedUpdatedAt) return null;
      if (expectedSnapshotHash !== undefined && current.snapshot_hash !== expectedSnapshotHash) return null;
      const destDir = this._safePath(path.join(this.paths.archiveDir, repoKey, branchSlug), this.paths.archiveDir);
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let dest;
      for (;;) {
        dest = this._safePath(path.join(destDir, `${stamp}-${crypto.randomBytes(8).toString('hex')}-${slugify(threadId)}.md`), this.paths.archiveDir, { markdown: true });
        try {
          fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      fs.unlinkSync(src);
      this._rebuildBranchIndexByKey(repoKey, branchSlug, current.git_branch);
      return dest;
    });
  }

  listArchivedThreads() {
    if (!fs.existsSync(this.paths.archiveDir)) return [];
    const results = [];
    for (const repoDir of fs.readdirSync(this.paths.archiveDir)) {
      const repoPath = this._safePath(path.join(this.paths.archiveDir, repoDir), this.paths.archiveDir);
      if (!fs.statSync(repoPath).isDirectory()) continue;
      for (const branchDir of fs.readdirSync(repoPath)) {
        const branchPath = this._safePath(path.join(repoPath, branchDir), this.paths.archiveDir);
        if (!fs.statSync(branchPath).isDirectory()) continue;
        for (const file of fs.readdirSync(branchPath)) {
          if (!file.endsWith('.md')) continue;
          const filePath = this._safePath(path.join(branchPath, file), this.paths.archiveDir, { markdown: true });
          const raw = fs.readFileSync(filePath, 'utf8');
          const { data, body } = parseFrontmatter(raw);
          const stat = fs.statSync(filePath);
          const tid = data.thread_id || path.basename(file, '.md');
          const spec_sections = normalizeSpecSections(data.spec_sections);
          const domain = inferDomain({
            explicit: data.domain,
            repoRoot: data.repo_root,
            threadId: tid,
            summary: data.summary_1line,
            text: `${Object.values(spec_sections).join('\n')}\n${body}`,
          });
          results.push({
            source: 'archived',
            archive_mtime_ms: stat.mtimeMs,
            repoKey: repoDir,
            branchSlug: branchDir,
            thread_id: tid,
            repo_root: data.repo_root || null,
            git_branch: data.git_branch || null,
            status: 'archived',
            domain,
            domain_locked: Boolean(data.domain_locked),
            summary_1line: data.summary_1line || '',
            touched_files: Array.isArray(data.touched_files) ? data.touched_files : [],
            last_agent: data.last_agent || 'unknown',
            created_at: data.created_at || stat.birthtime.toISOString(),
            updated_at: data.updated_at || stat.mtime.toISOString(),
            confirmed: Array.isArray(data.confirmed) ? data.confirmed : [],
            ruled_out: Array.isArray(data.ruled_out) ? data.ruled_out : [],
            open_next: Array.isArray(data.open_next) ? data.open_next : [],
            spec_sections,
            body: body.trim(),
            filePath,
          });
        }
      }
    }
    return results;
  }

  readBranchIndex(repoInput, explicitBranch) {
    const { ctx } = this.getBranchDir(repoInput, explicitBranch);
    return this._rebuildBranchIndexByKey(ctx.repoKey, ctx.branchSlug, ctx.branch);
  }

  _rebuildBranchIndexUnlocked(ctx) {
    return this._rebuildBranchIndexByKey(ctx.repoKey, ctx.branchSlug, ctx.branch);
  }

  _rebuildBranchIndexByKey(repoKey, branchSlug, displayBranch) {
    const branchDir = this._safePath(path.join(this.paths.workspacesDir, this._safeSegment(repoKey), this._safeSegment(branchSlug)), this.paths.workspacesDir);
    const threadsDir = path.join(branchDir, 'threads');
    const indexFile = path.join(branchDir, 'index.md');
    if (!fs.existsSync(threadsDir)) return '';

    const ttlMs = this.config.threadTtlHours * 3600 * 1000;
    const now = Date.now();
    const active = [];

    for (const file of fs.readdirSync(threadsDir)) {
      if (!file.endsWith('.md')) continue;
      const raw = fs.readFileSync(this._safePath(path.join(threadsDir, file), this.paths.workspacesDir, { markdown: true }), 'utf8');
      const { data } = parseFrontmatter(raw);
      if (data.git_branch !== (displayBranch || 'default')) continue;
      if (data.status === 'completed' || data.status === 'stale') continue;
      const updatedMs = data.updated_at ? Date.parse(data.updated_at) : 0;
      if (updatedMs > 0 && now - updatedMs > ttlMs) continue;
      const hasSpec =
        data.spec_sections &&
        typeof data.spec_sections === 'object' &&
        !Array.isArray(data.spec_sections) &&
        Object.keys(data.spec_sections).length > 0;
      active.push({
        thread_id: data.thread_id || path.basename(file, '.md'),
        summary_1line: data.summary_1line || '',
        touched_files: Array.isArray(data.touched_files) ? data.touched_files : [],
        last_agent: data.last_agent || 'agent',
        updated_at: data.updated_at || '',
        hasSpec,
      });
    }

    active.sort((a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0));
    const capped = active.slice(0, this.config.maxIndexThreads);

    if (capped.length === 0) {
      if (fs.existsSync(indexFile)) atomicWriteFile(indexFile, '');
      return '';
    }

    const lines = capped.map((t) => {
      const filesPart = t.touched_files.length ? t.touched_files.slice(0, 2).join(', ') : 'general';
      const ago = formatRelativeTime(t.updated_at);
      const specTag = t.hasSpec ? ', 含完整说明书' : '';
      return `- [${t.thread_id}] (${ago}, ${t.last_agent}${specTag}, ${filesPart}): ${t.summary_1line}`;
    });

    const rendered = `${lines.join('\n')}\n`;
    atomicWriteFile(indexFile, rendered);
    return rendered.trim();
  }

  // -------------------- SHORT-TERM CANDIDATE FACTS --------------------

  appendCandidateFact(candidate) {
    this.init({ initGit: false });
    return this.withLock('candidate_facts', () => {
      const entry = {
        id: candidate.id || `cand_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        created_at: new Date().toISOString(),
        status: candidate.status || 'unverified',
        ...candidate,
      };
      fs.appendFileSync(this.paths.candidateFactsFile, `${JSON.stringify(entry)}\n`, 'utf8');
      return entry;
    });
  }

  readCandidateFacts() {
    this._safePath(this.paths.candidateFactsFile);
    if (!fs.existsSync(this.paths.candidateFactsFile)) return [];
    const lines = fs
      .readFileSync(this.paths.candidateFactsFile, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim());
    const items = [];
    for (const line of lines) {
      try {
        items.push(JSON.parse(line));
      } catch {
        // Skip malformed line
      }
    }
    return items;
  }

  rewriteCandidateFacts(items) {
    this.init({ initGit: false });
    return this.withLock('candidate_facts', () => {
      const text = items.map((x) => JSON.stringify(x)).join('\n');
      atomicWriteFile(this.paths.candidateFactsFile, text ? `${text}\n` : '');
    });
  }

  // -------------------- PENDING REVIEW QUEUE --------------------

  createPendingReview(proposal) {
    this.init({ initGit: false });
    return this.withLock('pending_review', () => {
      const id =
        proposal.id ? this._safeSegment(proposal.id) : `rev_${Date.now()}_${slugify(proposal.entity || 'fact')}_${crypto.randomBytes(2).toString('hex')}`;
      const filePath = this._safePath(path.join(this.paths.pendingReviewDir, `${id}.md`), this.paths.pendingReviewDir, { markdown: true });
      const category = proposal.category || 'general';
      const domain = inferDomain({
        explicit: proposal.domain,
        title: proposal.entity,
        text: proposal.proposed_body || '',
        category,
      });
      const meta = {
        id,
        action: proposal.action || 'CONFLICT',
        entity: proposal.entity,
        category,
        domain,
        domain_locked: Boolean(proposal.domain_locked),
        target_fact_id: proposal.target_fact_id || null,
        aliases: proposal.aliases || [],
        related_tables: proposal.related_tables || [],
        evidence: proposal.evidence || [],
        reason: proposal.reason || '',
        created_at: new Date().toISOString(),
      };
      const content = stringifyFrontmatter(meta, proposal.proposed_body || '');
      atomicWriteFile(filePath, content);
      return { ...meta, proposed_body: (proposal.proposed_body || '').trim(), filePath };
    });
  }

  listPendingReviews() {
    this._safePath(this.paths.pendingReviewDir);
    const files = walkMarkdownFiles(this.paths.pendingReviewDir);
    return files.map((filePath) => {
      const raw = fs.readFileSync(filePath, 'utf8');
      const { data, body } = parseFrontmatter(raw);
      return {
        ...data,
        id: data.id || path.basename(filePath, '.md'),
        proposed_body: body.trim(),
        filePath,
      };
    });
  }

  deletePendingReview(reviewId) {
    const item = this.listPendingReviews().find((r) => r.id === reviewId);
    if (!item) return false;
    fs.unlinkSync(item.filePath);
    return true;
  }

  /**
   * Manually override the domain (work / learning / exploration) of any memory item
   * and lock it so future automated updates won't overwrite the user's classification.
   */
  updateItemDomain({ itemType, id, repoRoot, gitBranch, threadId, filePath, domain }) {
    const norm = normalizeDomain(domain);
    if (!norm) {
      throw new Error(`Invalid domain "${domain}". Must be one of: work, learning, exploration.`);
    }

    if (itemType === 'candidate') {
      const items = this.readCandidateFacts();
      const idx = items.findIndex((c) => c.id === id);
      if (idx === -1) throw new Error(`Candidate fact not found: ${id}`);
      items[idx].domain = norm;
      items[idx].domain_locked = true;
      this.rewriteCandidateFacts(items);
      return { ok: true, itemType, id, domain: norm };
    }

    if (itemType === 'fact') {
      const fact = this.getFactById(id);
      if (!fact) throw new Error(`Fact not found: ${id}`);
      this.saveFact(
        { ...fact, domain: norm, domain_locked: true },
        { commitMessage: `domain: 将权威事实 ${fact.entity} 分类改为 ${norm}` },
      );
      return { ok: true, itemType, id, domain: norm };
    }

    if (itemType === 'lesson') {
      const lesson = this.listLessons().find((l) => l.id === id);
      if (!lesson) throw new Error(`Lesson not found: ${id}`);
      this.saveLesson(
        { ...lesson, domain: norm, domain_locked: true },
        { commitMessage: `domain: 将经验案例 ${lesson.title} 分类改为 ${norm}` },
      );
      return { ok: true, itemType, id, domain: norm };
    }

    if (itemType === 'thread' || itemType === 'archived_thread') {
      let targetPath = filePath;
      if (!targetPath) {
        const list =
          itemType === 'archived_thread' ? this.listArchivedThreads() : this.listAllWorkspaceThreads();
        const resolvedRepo = repoRoot ? resolveRepoContext(repoRoot, gitBranch).repoRoot : '';
        const found =
          list.find(
            (t) =>
              t.thread_id === (threadId || id) &&
              (!resolvedRepo || t.repo_root === resolvedRepo || t.repo_root === repoRoot) &&
              (!gitBranch || t.git_branch === gitBranch),
          ) || list.find((t) => t.thread_id === (threadId || id));
        targetPath = found?.filePath;
      }
      if (!targetPath || !fs.existsSync(targetPath)) {
        throw new Error(`Thread file not found for ${threadId || id}`);
      }
      const allowedDir = itemType === 'archived_thread' ? this.paths.archiveDir : this.paths.workspacesDir;
      const resolved = this._safePath(targetPath, allowedDir, { markdown: true });
      const [repoKey, branchSlug] = path.relative(allowedDir, resolved).split(path.sep);
      this._safeSegment(repoKey);
      this._safeSegment(branchSlug);
      return this.withLock(`ws_${repoKey}_${branchSlug}`, () => {
        const raw = fs.readFileSync(resolved, 'utf8');
        const { data, body } = parseFrontmatter(raw);
        data.domain = norm;
        data.domain_locked = true;
        atomicWriteFile(resolved, stringifyFrontmatter(data, body));
        return { ok: true, itemType, thread_id: data.thread_id || threadId || id, domain: norm };
      });
    }

    throw new Error(`Unsupported itemType: ${itemType}`);
  }
}

function formatRelativeTime(iso) {
  if (!iso) return '刚刚';
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h前`;
  return `${Math.floor(diffSec / 86400)}d前`;
}
