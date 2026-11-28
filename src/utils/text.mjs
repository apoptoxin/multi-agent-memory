import crypto from 'node:crypto';

export function slugify(input) {
  if (!input) return 'untitled';
  const cleaned = String(input)
    .trim()
    .toLowerCase()
    .replace(/[/\\]+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'untitled';
}

export function normalizeEntityKey(input) {
  return String(input || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text || '', 'utf8').digest('hex');
}

/**
 * Extract candidate identifiers, table names, field names, and Chinese phrases from user prompts
 * for zero-LLM exact entity matching and FTS5 retrieval.
 */
export function extractQueryTokens(text) {
  if (!text) return { identifiers: [], phrases: [], allTokens: [] };
  const raw = String(text);

  // 1. Technical identifiers (table names, column names, camelCase, snake_case, metrics like GMV/DAU/ARPU)
  const idMatches = raw.match(/[A-Za-z][A-Za-z0-9_.-]{1,63}/g) || [];
  const identifiers = new Set();
  for (const m of idMatches) {
    const lower = m.toLowerCase();
    if (STOP_EN.has(lower)) continue;
    identifiers.add(lower);
  }

  // 2. Chinese runs (2-12 chars) + bigrams/trigrams for flexible matching without external segmenters.
  const zhRuns = raw.match(/[\u4e00-\u9fa5]{2,16}/g) || [];
  const phrases = new Set();
  for (const run of zhRuns) {
    const trimmed = stripZhStopwords(run);
    if (trimmed.length >= 2) phrases.add(trimmed);
    if (trimmed.length > 4) {
      for (let i = 0; i <= trimmed.length - 2; i += 1) {
        const bi = trimmed.slice(i, i + 2);
        if (!STOP_ZH.has(bi)) phrases.add(bi);
      }
      for (let i = 0; i <= trimmed.length - 3; i += 1) {
        phrases.add(trimmed.slice(i, i + 3));
      }
    }
  }

  const allTokens = [...new Set([...identifiers, ...phrases])];
  return {
    identifiers: [...identifiers],
    phrases: [...phrases],
    allTokens,
  };
}

/**
 * Build a searchable normalized text field for SQLite FTS5 that handles both English identifiers
 * and Chinese bigrams so FTS5 matches Chinese phrases cleanly without external extensions.
 */
export function buildFtsSearchableText(text) {
  if (!text) return '';
  const base = String(text);
  const extra = [];

  // Split snake_case and camelCase identifiers so partial tokens match.
  const ids = base.match(/[A-Za-z][A-Za-z0-9_.-]{2,}/g) || [];
  for (const id of ids) {
    extra.push(id.toLowerCase());
    const split = id
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[._-]+/g, ' ')
      .toLowerCase();
    if (split !== id.toLowerCase()) extra.push(split);
  }

  // Generate overlapping Chinese bigrams for reliable FTS5 matching.
  const zhRuns = base.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of zhRuns) {
    extra.push(run);
    for (let i = 0; i <= run.length - 2; i += 1) {
      extra.push(run.slice(i, i + 2));
    }
  }

  return `${base}\n${extra.join(' ')}`;
}

/**
 * Escape a token safely for SQLite FTS5 MATCH syntax.
 */
export function escapeFtsToken(token) {
  return `"${String(token).replace(/"/g, '""')}"`;
}

function stripZhStopwords(run) {
  let s = run;
  const prefixes = ['帮我', '请问', '一下', '看看', '查一下', '关于', '刚才', '上次', '这个', '那个', '怎么', '为什么', '是什么', '什么'];
  for (const p of prefixes) {
    if (s.startsWith(p) && s.length - p.length >= 2) s = s.slice(p.length);
  }
  const suffixes = ['是什么', '怎么算', '口径', '一下', '的问题', '吗', '呢', '吧'];
  for (const suf of suffixes) {
    if (s.endsWith(suf) && s.length - suf.length >= 2 && suf !== '口径') {
      s = s.slice(0, -suf.length);
    }
  }
  return s;
}

const STOP_EN = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have', 'what', 'how', 'why',
  'can', 'you', 'please', 'help', 'write', 'fix', 'code', 'file', 'test', 'check',
  'is', 'are', 'was', 'were', 'be', 'to', 'of', 'in', 'on', 'at', 'by', 'or', 'an', 'as',
]);

const STOP_ZH = new Set([
  '帮我', '一下', '一个', '这个', '那个', '什么', '怎么', '如何', '为什么', '可以', '需要',
  '现在', '刚才', '之前', '已经', '没有', '不是', '就是', '然后', '或者', '如果', '因为',
]);
