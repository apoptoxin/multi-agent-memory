export const VALID_DOMAINS = ['work', 'learning', 'exploration'];

export const DOMAIN_LABELS = {
  work: '工作',
  learning: '学习',
  exploration: '探索尝试',
};

const LEARNING_PATTERNS = [
  /学习/i,
  /教程/i,
  /笔记/i,
  /读书/i,
  /课程/i,
  /原理/i,
  /知识库/i,
  /积累沉淀/i,
  /obsidian/i,
  /\blearn(ing)?\b/i,
  /\bstudy\b/i,
  /\btutorial\b/i,
  /\bcourse\b/i,
  /\bnotes?\b/i,
];

const EXPLORATION_PATTERNS = [
  /探索/i,
  /尝试/i,
  /实验/i,
  /试验/i,
  /原型/i,
  /折腾/i,
  /自测/i,
  /冒烟/i,
  /效率工具/i,
  /共享记忆/i,
  /multi[_-]?agent[_-]?memory/i,
  /agent[_-]?memory/i,
  /selftest/i,
  /\bdemo\b/i,
  /\bpoc\b/i,
  /\bprototype\b/i,
  /\bexperiment\b/i,
  /\bplayground\b/i,
  /\bpet\b/i,
  /\/tmp\//i,
  /\/private\/var\/folders\//i,
];

const WORK_PATTERNS = [
  /\bmr\b/i,
  /\bpr\b/i,
  /合并请求/i,
  /线上/i,
  /需求/i,
  /业务/i,
  /推送/i,
  /角标/i,
  /授权率/i,
  /\bgmv\b/i,
  /\bdau\b/i,
  /\bmau\b/i,
  /口径/i,
  /数仓/i,
  /指标/i,
  /\bdwd_/i,
  /\bdws_/i,
  /\bdim_/i,
  /\bads_/i,
];

export function normalizeDomain(input) {
  if (!input) return null;
  const s = String(input).trim().toLowerCase();
  if (s === 'work' || s === '工作') return 'work';
  if (s === 'learning' || s === 'learn' || s === '学习') return 'learning';
  if (s === 'exploration' || s === 'explore' || s === '探索' || s === '探索尝试') return 'exploration';
  return null;
}

/**
 * Zero-LLM deterministic auto-classifier into work / learning / exploration.
 */
export function inferDomain({ explicit, repoRoot, threadId, title, summary, text, category } = {}) {
  const norm = normalizeDomain(explicit);
  if (norm) return norm;

  const combined = [repoRoot, threadId, title, summary, text].filter(Boolean).join('\n');

  // Metric definitions & warehouse table mappings strongly default to work unless clearly learning/exploration.
  if (category === 'metric_definition' || category === 'table_mapping') {
    if (LEARNING_PATTERNS.some((re) => re.test(combined))) return 'learning';
    return 'work';
  }

  let learnScore = 0;
  let exploreScore = 0;
  let workScore = 0;

  for (const re of LEARNING_PATTERNS) {
    if (re.test(combined)) learnScore += 2;
  }
  for (const re of EXPLORATION_PATTERNS) {
    if (re.test(combined)) exploreScore += 2;
  }
  for (const re of WORK_PATTERNS) {
    if (re.test(combined)) workScore += 2;
  }

  if (learnScore > 0 && learnScore >= exploreScore && learnScore >= workScore) return 'learning';
  if (exploreScore > 0 && exploreScore >= workScore) return 'exploration';
  return 'work';
}
