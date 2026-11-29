import path from 'node:path';
import { resolveRepoContext } from '../utils/git.mjs';
import { slugify } from '../utils/text.mjs';

// These words describe the act of asking or managing work, not the topic of a
// task. They must not make an unrelated old task look like a continuation.
const STOP_WORDS = new Set([
  '继续', '接着', '接下来', '上次', '上回', '之前', '以前', '前面', '刚才', '那个', '这个', '这些', '那些',
  '那件事', '这件事', '事情', '事项', '任务', '工作', '项目', '内容', '部分', '问题', '进展', '进度',
  '今天', '昨天', '明天', '现在', '最近', '当时', '后来', '之后', '以后', '目前', '两天', '几天',
  '我们', '你们', '他们', '我想', '帮我', '帮忙', '一下', '看看', '如何', '怎么', '什么', '为什么',
  '是否', '能否', '可以', '需要', '应该', '已经', '没有', '还是', '还有', '重新', '一起', '关于',
  '完成', '实现', '开发', '修改', '调整', '补充', '补齐', '完善', '优化', '改造', '更新', '处理',
  '设计', '方案', '策略', '讨论', '分析', '检查', '测试', '验证', '排查', '解决', '修复', '功能',
  '通过', '成功', '失败', '异常', '边界', '自测', '联调', '提测', '提交', '发布', '结束', '收尾',
  '系统', '模块', '接口', '信息', '状态', '结果', '数据', '代码', '文件', '文档', '说明', '相关',
  'the', 'and', 'for', 'with', 'this', 'that', 'these', 'those', 'from', 'have', 'what', 'how', 'why',
  'can', 'could', 'would', 'you', 'your', 'our', 'please', 'help', 'write', 'fix', 'code', 'file', 'test',
  'check', 'is', 'are', 'was', 'were', 'be', 'to', 'of', 'in', 'on', 'at', 'by', 'or', 'an', 'as',
  'continue', 'resume', 'previous', 'last', 'task', 'work', 'project', 'again', 'next', 'update', 'status',
  'progress', 'discuss', 'implement', 'implementation', 'improve', 'change', 'changes', 'design', 'plan',
  'pick', 'up', 'where', 'we', 'left', 'off', 'doing', 'done', 'today', 'yesterday', 'tomorrow', 'src',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'md', 'py', 'sh', 'html', 'css',
]);
const SINGLE_STOP_WORDS = new Set('我你他她它们的了着过和与在把将让对向为从而又也都就还再很最更先来去做说聊看请要想是有没不这那该个些一二两几天后前上次多吗呢吧啊'.split(''));
const COMMON_BASENAMES = new Set([
  'readme', 'readme.md', 'package.json', 'package-lock.json', 'index.js', 'index.ts', 'index.mjs',
  'index.html', 'config.json', 'config.toml', 'settings.json', 'agents.md', 'skill.md',
]);
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

function normalizedText(value, maxLength = 4096) {
  return typeof value === 'string' ? value.slice(0, maxLength).normalize('NFKC').trim().toLowerCase() : '';
}

function topicTerms(value) {
  const text = typeof value === 'string'
    ? value.slice(0, 4096).normalize('NFKC').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    : '';
  const terms = new Set();
  let singleHan = '';
  const add = (term) => {
    if (term.length >= 2 && !STOP_WORDS.has(term) && !/^\d+$/.test(term)) terms.add(term);
  };
  const flush = () => { add(singleHan); singleHan = ''; };
  for (const part of segmenter.segment(text)) {
    if (!part.isWordLike) { flush(); continue; }
    const word = part.segment;
    if (/^\p{Script=Han}$/u.test(word)) {
      if (SINGLE_STOP_WORDS.has(word)) flush();
      else singleHan += word;
      continue;
    }
    flush();
    for (const term of word.split(/[._-]+/)) add(term);
  }
  flush();
  return terms;
}

function normalizedSummary(value) {
  return normalizedText(value, 512).replace(/[\p{P}\p{Z}\s]+/gu, '');
}

function fileIdentity(value, repoRoot) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const file = value.slice(0, 4096).normalize('NFC').trim().replace(/\\/g, '/');
  return repoRoot === 'global' ? path.posix.normalize(file) : path.resolve(repoRoot, file);
}

function timestamp(item) {
  return Date.parse(item.updated_at || item.created_at || '') || 0;
}

function compareVersions(a, b) {
  return timestamp(a) - timestamp(b) || (Number(a.archive_mtime_ms) || 0) - (Number(b.archive_mtime_ms) || 0) ||
    String(a.filePath || '').localeCompare(String(b.filePath || ''));
}

function activityOf(item, source, ttlHours, now) {
  if (source === 'archived') return 'archived';
  if (item.status === 'completed') return 'completed';
  if (item.status === 'stale' || item.status === 'dormant' || !timestamp(item) || now - timestamp(item) > ttlHours * 3600000) {
    return 'dormant';
  }
  return 'active';
}

function containsIdentifier(query, identifier) {
  // The explicit threadId option also accepts short IDs. In natural language,
  // short/common words alone are not sufficient evidence of an ID reference.
  if (identifier.length < 4) return false;
  const boundary = /\p{Script=Han}/u.test(identifier) ? /[\p{L}\p{N}_.-]/u : /[a-z0-9_.-]/i;
  let start = query.indexOf(identifier);
  while (start >= 0) {
    const before = query[start - 1] || '';
    const after = query[start + identifier.length] || '';
    if (!boundary.test(before) && !boundary.test(after)) return true;
    start = query.indexOf(identifier, start + identifier.length);
  }
  return false;
}

function mentionsThreadId(query, id) {
  if (!containsIdentifier(query, id)) return false;
  return /[._-]/.test(id) || (query === id && (id.length >= 8 || /\p{Script=Han}/u.test(id))) ||
    ['"', "'", '`'].some((quote) => query.includes(`${quote}${id}${quote}`));
}

function backgroundTerms(item) {
  // Summaries track the latest progress and can lose the original subject.
  // Bounded background/plan text supplies weak recall only, never authority or
  // full-context injection. Unrelated spec sections and body are not searched.
  const sections = item.spec_sections;
  if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return new Set();
  const text = Object.entries(sections)
    .filter(([key, value]) => /背景|目标|方案|background|goals?|plans?|design/i.test(key) && typeof value === 'string')
    .slice(0, 3)
    .map(([, value]) => value.slice(0, 1200))
    .join('\n');
  return topicTerms(text);
}

/**
 * Read-only topic lookup across active, dormant, completed, and archived work.
 * Repo and branch remain hard boundaries. Matching never restores or merges a
 * thread, and candidates never contain the full specification or body.
 *
 * strong_match is a resolution gate, not permission to merge: explicit IDs,
 * distinctive exact summaries, or >= 2 shared topic words with >= 80% coverage
 * on both sides. Shared files or one short keyword alone are always weak.
 */
export function searchThreads(store, options = {}) {
  const { repoRoot = 'global', cwd, branch, query = '', threadId = '', touchedFiles = [], limit = 5 } = options;
  const scopeInput = Object.hasOwn(options, 'repoRoot') ? repoRoot : (cwd || repoRoot);
  const ctx = resolveRepoContext(scopeInput || 'global', branch);
  const queryText = normalizedText(query);
  const queryTerms = topicTerms(query);
  const rawRequestedId = typeof threadId === 'string' ? threadId.trim() : '';
  const requestedId = rawRequestedId ? slugify(rawRequestedId) : '';
  // A label such as "task/a" must not silently resolve to the different ID
  // "task-a". Tool callers can obtain canonical IDs through a query first.
  if (requestedId && normalizedText(rawRequestedId) !== requestedId) return [];
  const inputFiles = new Set((Array.isArray(touchedFiles) ? touchedFiles : [])
    .map((file) => fileIdentity(file, ctx.repoRoot)).filter(Boolean));
  if (!requestedId && !queryTerms.size && !inputFiles.size) return [];

  const deduplicated = new Map();
  for (const [source, items] of [
    ['workspace', store.listAllWorkspaceThreads()],
    ['archived', store.listArchivedThreads()],
  ]) {
    for (const item of items) {
      if (item.repoKey !== ctx.repoKey || item.branchSlug !== ctx.branchSlug || item.git_branch !== ctx.branch || !item.thread_id) continue;
      const id = slugify(item.thread_id);
      if (normalizedText(item.thread_id) !== id) continue;
      const previous = deduplicated.get(id);
      if (!previous || (previous.source === source && compareVersions(item, previous.item) > 0)) {
        deduplicated.set(id, { item, source, id });
      }
    }
  }

  const now = Date.now();
  const configuredTtl = Number(store.config?.threadTtlHours);
  const ttlHours = Number.isFinite(configuredTtl) && configuredTtl > 0 ? configuredTtl : 48;
  const results = [];
  for (const { item, source, id } of deduplicated.values()) {
    if (requestedId && id !== requestedId) continue;
    const summary = String(item.summary_1line || '').slice(0, 160);
    const summaryTerms = topicTerms(summary);
    const candidateTerms = new Set([...summaryTerms, ...topicTerms(id)]);
    const shared = [...queryTerms].filter((term) => candidateTerms.has(term));
    const sharedSummary = [...queryTerms].filter((term) => summaryTerms.has(term));
    const specTerms = backgroundTerms(item);
    const sharedSpec = [...queryTerms].filter((term) => specTerms.has(term));
    const specMatch = sharedSpec.length >= 2;
    const strongTopic = sharedSummary.length >= 2 &&
      sharedSummary.length / queryTerms.size >= 0.8 && sharedSummary.length / summaryTerms.size >= 0.8;
    const distinctiveSummary = summaryTerms.size >= 2 || [...summaryTerms].some((term) =>
      /\p{Script=Han}/u.test(term) ? term.length >= 4 : term.length >= 6);
    const summaryExact = queryTerms.size > 0 && distinctiveSummary && normalizedSummary(query) === normalizedSummary(summary);
    const referencedId = Boolean(requestedId) || (queryTerms.size > 0 && mentionsThreadId(queryText, normalizedText(id)));
    const files = Array.isArray(item.touched_files) ? item.touched_files : [];
    const fileExact = files.some((file) => inputFiles.has(fileIdentity(file, ctx.repoRoot)));
    const namedFile = files.some((file) => {
      if (typeof file !== 'string') return false;
      const normalizedFile = file.replace(/\\/g, '/').toLowerCase();
      const basename = path.posix.basename(normalizedFile);
      if (COMMON_BASENAMES.has(basename)) {
        const qualified = normalizedFile.split('/').filter(Boolean).slice(-2).join('/');
        return qualified.includes('/') && containsIdentifier(queryText, qualified);
      }
      return basename.includes('.') && basename.length >= 4 && containsIdentifier(queryText, basename);
    });
    const keywordMatch = shared.length >= 2 || (shared.length === 1 &&
      (queryTerms.size === 1 || (shared[0].length >= 4 && shared.length / queryTerms.size >= 0.5)));
    if (!referencedId && !summaryExact && !fileExact && !namedFile && !keywordMatch && !specMatch) continue;

    const matchType = referencedId ? 'thread_id' : summaryExact ? 'summary_exact' : fileExact ? 'file_exact' : 'keyword';
    const score = referencedId ? 100 : summaryExact ? 95 : fileExact ? 90 :
      Math.min(79, 40 + shared.length * 9 + Math.round(15 * shared.length / Math.max(1, queryTerms.size)) +
        (namedFile ? 12 : 0) + (specMatch ? Math.min(12, sharedSpec.length * 3) : 0));
    results.push({
      thread_id: id,
      repo_root: ctx.repoRoot,
      git_branch: ctx.branch,
      summary_1line: summary,
      status: source === 'archived' ? 'archived' : (item.status || 'working'),
      source,
      updated_at: item.updated_at || null,
      created_at: item.created_at || null,
      score,
      match_type: matchType,
      strong_match: Boolean(referencedId || summaryExact || strongTopic),
      activity: activityOf(item, source, ttlHours, now),
      spec_section_keys: Object.keys(item.spec_sections || {}).slice(0, 12).map((key) => key.slice(0, 80)),
    });
  }
  const resultLimit = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(20, Math.floor(Number(limit)))) : 5;
  return results.sort((a, b) => Number(b.strong_match) - Number(a.strong_match) || b.score - a.score ||
    timestamp(b) - timestamp(a) || a.thread_id.localeCompare(b.thread_id)).slice(0, resultLimit);
}
