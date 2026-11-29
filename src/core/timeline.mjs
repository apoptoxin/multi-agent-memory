import path from 'node:path';
import { slugify } from '../utils/text.mjs';
import { DOMAIN_LABELS, normalizeDomain } from '../utils/domain.mjs';

function parseDateBoundary(input, endOfDay = false) {
  if (!input) return null;
  const s = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return Date.parse(`${s}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+08:00`);
  }
  const ts = Date.parse(s);
  return Number.isNaN(ts) ? null : ts;
}

function formatDay(isoOrTs) {
  const ts = typeof isoOrTs === 'number' ? isoOrTs : Date.parse(isoOrTs || '');
  if (!ts || Number.isNaN(ts)) return '未知日期';
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function isTempOrSelftestEntry(item) {
  const haystack = `${item.repo_root || ''} ${item.thread_id || ''} ${item.git_branch || ''} ${item.title || ''}`.toLowerCase();
  return (
    haystack.includes('/private/var/folders/') ||
    haystack.includes('/tmp/') ||
    haystack.includes('selftest') ||
    haystack.includes('smoke-test')
  );
}

function deriveProjectName(repoRoot, fallbackKey) {
  if (repoRoot) {
    if (repoRoot === 'global' || fallbackKey === 'global-default') return '全局默认空间';
    if (repoRoot.includes('/private/var/folders/') || repoRoot.includes('/tmp/')) return '临时自测环境';
    const base = path.basename(repoRoot);
    if (base && base !== '/' && base !== '.') return base;
  }
  if (fallbackKey === 'global-default') return '全局默认空间';
  return fallbackKey || '未归类项目';
}

/**
 * Aggregate active threads, archived threads, distilled lessons, and fact updates
 * within a time range to support weekly / monthly / bi-monthly work recaps.
 */
export function buildWorkTimeline(
  store,
  { startDate = '', endDate = '', days = 60, repoFilter = '', domain = '', includeTemp = false } = {},
) {
  const now = Date.now();
  const parsedEnd = parseDateBoundary(endDate, true) ?? now;
  const parsedStart =
    parseDateBoundary(startDate, false) ?? parsedEnd - Math.max(1, Number(days || 60)) * 86400 * 1000;

  const filterLower = String(repoFilter || '').trim().toLowerCase();
  const domainFilter = normalizeDomain(domain);
  const inRange = (iso) => {
    const ts = Date.parse(iso || '');
    if (!ts || Number.isNaN(ts)) return false;
    return ts >= parsedStart && ts <= parsedEnd;
  };
  const matchesRepo = (repoRoot, repoKey, title) => {
    if (!filterLower) return true;
    return `${repoRoot || ''} ${repoKey || ''} ${title || ''}`.toLowerCase().includes(filterLower);
  };
  const matchesDomain = (itemDomain) => {
    if (!domainFilter) return true;
    return itemDomain === domainFilter;
  };

  // 1. Combine active + archived work threads
  const activeThreads = store
    .listAllWorkspaceThreads()
    .map((t) => ({ ...t, source: t.status === 'completed' ? 'completed' : 'active' }));
  const archivedThreads = store.listArchivedThreads();
  const inRangeWorkItems = [...activeThreads, ...archivedThreads].filter((t) => {
    if (!includeTemp && isTempOrSelftestEntry(t)) return false;
    if (!matchesRepo(t.repo_root, t.repoKey, t.thread_id)) return false;
    return inRange(t.updated_at || t.created_at);
  });

  // Filter the selected dates before deduplicating: a newer version outside the
  // range must not hide a historical version that belongs to this report.
  const timestamp = (item) => Date.parse(item.updated_at || item.created_at) || 0;
  const newestFirst = (a, b) => timestamp(b) - timestamp(a) ||
    Number(a.source === 'archived') - Number(b.source === 'archived') ||
    (b.archive_mtime_ms || 0) - (a.archive_mtime_ms || 0) ||
    String(b.filePath || '').localeCompare(String(a.filePath || ''));
  inRangeWorkItems.sort(newestFirst);
  const latestByThread = new Map();
  for (const item of inRangeWorkItems) {
    const key = JSON.stringify([item.repoKey, item.branchSlug, item.git_branch, slugify(item.thread_id)]);
    if (!latestByThread.has(key)) latestByThread.set(key, item);
  }
  // Apply category filters to the latest version so old classifications do not
  // reappear after a thread has been reclassified.
  const allWorkItems = [...latestByThread.values()].filter((item) => matchesDomain(item.domain));

  // 2. Lessons distilled in range
  const lessons = store
    .listLessons()
    .filter((l) => {
      if (!includeTemp && isTempOrSelftestEntry({ repo_root: l.source_repo, title: l.title })) return false;
      if (!matchesRepo(l.source_repo, '', l.title)) return false;
      if (!matchesDomain(l.domain)) return false;
      return inRange(l.created_at);
    })
    .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));

  // 3. Long-term facts added or updated in range
  const facts = store
    .listFacts({ includeInactive: true })
    .filter((f) => {
      if (!matchesRepo('', '', `${f.entity} ${(f.related_tables || []).join(' ')}`)) return false;
      if (!matchesDomain(f.domain)) return false;
      return inRange(f.updated_at || f.valid_from);
    })
    .sort((a, b) => Date.parse(b.updated_at || b.valid_from || 0) - Date.parse(a.updated_at || a.valid_from || 0));

  // 4. Group work items by project
  const projectMap = new Map();
  const agentCounts = {};
  const domainCounts = { work: 0, learning: 0, exploration: 0 };
  let totalConfirmed = 0;
  let totalRuledOut = 0;

  for (const item of allWorkItems) {
    const projectName = deriveProjectName(item.repo_root, item.repoKey);
    const groupKey = item.repo_root || item.repoKey || projectName;
    if (!projectMap.has(groupKey)) {
      projectMap.set(groupKey, {
        projectName,
        repoRoot: item.repo_root || '',
        items: [],
      });
    }
    const confirmed = item.confirmed || [];
    const ruledOut = item.ruled_out || [];
    totalConfirmed += confirmed.length;
    totalRuledOut += ruledOut.length;

    const ag = item.last_agent || 'unknown';
    agentCounts[ag] = (agentCounts[ag] || 0) + 1;
    if (domainCounts[item.domain] !== undefined) domainCounts[item.domain] += 1;

    projectMap.get(groupKey).items.push({
      thread_id: item.thread_id,
      filePath: item.filePath,
      date: formatDay(item.updated_at || item.created_at),
      updated_at: item.updated_at,
      git_branch: item.git_branch,
      status: item.status,
      source: item.source,
      domain: item.domain,
      last_agent: ag,
      summary_1line: item.summary_1line,
      confirmed,
      ruled_out: ruledOut,
      open_next: item.open_next || [],
      spec_sections: item.spec_sections || {},
      touched_files: item.touched_files || [],
    });
  }

  const projects = [...projectMap.values()].sort((a, b) => b.items.length - a.items.length);

  const rangeLabel = `${formatDay(parsedStart)} 至 ${formatDay(parsedEnd)}`;
  const domainSuffix = domainFilter ? ` · 仅「${DOMAIN_LABELS[domainFilter]}」` : '';
  const recapLines = [
    `# 工作回顾素材包（${rangeLabel}${domainSuffix}）`,
    '',
    `> 共覆盖 **${projects.length}** 个项目、**${allWorkItems.length}** 项任务记录（确认产出 ${totalConfirmed} 条、排障避坑 ${totalRuledOut} 条），沉淀权威事实 **${facts.length}** 条、长期经验 **${lessons.length}** 条。`,
    '',
  ];

  if (projects.length === 0 && facts.length === 0 && lessons.length === 0) {
    recapLines.push('该时间段内暂无记录。');
  } else {
    if (projects.length > 0) {
      recapLines.push('## 一、按项目汇总的工作内容与产出');
      for (const proj of projects) {
        recapLines.push('', `### ${proj.projectName}`);
        for (const it of proj.items) {
          const statusZh =
            it.source === 'archived' ? '已归档' : it.status === 'completed' ? '已结项' : '进行中';
          const domZh = DOMAIN_LABELS[it.domain] || '工作';
          recapLines.push(
            `- **[${it.date}] [${domZh}] ${it.summary_1line || it.thread_id}**（${statusZh} · ${it.last_agent}）`,
          );
          for (const c of it.confirmed) {
            recapLines.push(`  - 产出/结论：${c}`);
          }
          for (const r of it.ruled_out) {
            recapLines.push(`  - 排障/避坑：${r}`);
          }
        }
      }
    }

    if (facts.length > 0) {
      recapLines.push('', '## 二、沉淀与更新的权威事实 / 业务口径');
      for (const f of facts) {
        recapLines.push(
          `- **${f.entity}**（${f.category}，v${f.version}，${f.status === 'active' ? '现行' : '历史版本'}，${formatDay(f.updated_at || f.valid_from)}）：${f.body.replace(/\s+/g, ' ').slice(0, 140)}`,
        );
      }
    }

    if (lessons.length > 0) {
      recapLines.push('', '## 三、沉淀的长期排障经验');
      for (const l of lessons) {
        recapLines.push(`- **[${formatDay(l.created_at)}] ${l.title}**`);
      }
    }
  }

  return {
    range: {
      startDate: formatDay(parsedStart),
      endDate: formatDay(parsedEnd),
      label: rangeLabel,
    },
    stats: {
      projectCount: projects.length,
      workItemCount: allWorkItems.length,
      activeCount: allWorkItems.filter((x) => x.source === 'active').length,
      archivedCount: allWorkItems.filter((x) => x.source === 'archived').length,
      completedCount: allWorkItems.filter((x) => x.source === 'completed').length,
      confirmedCount: totalConfirmed,
      ruledOutCount: totalRuledOut,
      factCount: facts.length,
      lessonCount: lessons.length,
      agentCounts,
      domainCounts,
    },
    domainFilter: domainFilter || 'all',
    projects,
    facts: facts.map((f) => ({
      id: f.id,
      entity: f.entity,
      category: f.category,
      version: f.version,
      status: f.status,
      date: formatDay(f.updated_at || f.valid_from),
      body: f.body,
    })),
    lessons: lessons.map((l) => ({
      id: l.id,
      title: l.title,
      date: formatDay(l.created_at),
      source_repo: l.source_repo,
      body: l.body,
    })),
    recap_markdown: `${recapLines.join('\n')}\n`,
  };
}
