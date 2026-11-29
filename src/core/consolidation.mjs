import { normalizeEntityKey } from '../utils/text.mjs';

/**
 * M5: Async Consolidation Engine (Short-Term -> Long-Term Cold Memory).
 *
 * Works in two complementary modes (both zero-external-LLM):
 * 1. Deterministic mode (`runConsolidation`): enforces Evidence Tier gate (blocks Tier 3),
 *    detects exact-entity conflicts, auto-promotes safe Tier 1/2 facts, sends conflicts &
 *    sensitive metric updates to `staging/pending_review/`, distills valuable threads into
 *    `lessons/`, and archives explicitly completed threads.
 * 2. Host-Agent-Assisted mode (`prepareHostPrompt`): outputs a compact, pre-filtered prompt
 *    package for `codex exec` or `/memory-consolidate` Skill to perform deep semantic merging.
 */
export class ConsolidationEngine {
  constructor(store, indexer) {
    this.store = store;
    this.indexer = indexer;
  }

  runConsolidation({ dryRun = false, archiveAllCompleted = true } = {}) {
    const report = {
      dryRun,
      facts: {
        rejectedTier3: [],
        noopDuplicates: [],
        autoPromoted: [],
        sentToReview: [],
      },
      threads: {
        distilledLessons: [],
        archived: [],
        keptActive: 0,
      },
    };

    // -------------------- PIPELINE A: CANDIDATE FACTS -> LONG-TERM FACTS --------------------
    const candidates = this.store.readCandidateFacts();
    const existingFacts = this.store.listFacts({ includeInactive: false });
    const entityMap = new Map();
    for (const f of existingFacts) {
      entityMap.set(normalizeEntityKey(f.entity), f);
      for (const a of f.aliases || []) {
        entityMap.set(normalizeEntityKey(a), f);
      }
    }

    const remainingCandidates = [];

    for (const cand of candidates) {
      const tier = Number(cand.evidence_tier || 3);

      // Gate 1: Reject pure model inferences (Tier 3)
      if (tier >= 3) {
        report.facts.rejectedTier3.push({
          id: cand.id,
          entity: cand.entity,
          reason: 'evidence_tier_3_model_inferred_blocked',
        });
        continue;
      }

      const normEntity = normalizeEntityKey(cand.entity);
      const existing = entityMap.get(normEntity) || null;
      const needsReviewCategory = (this.store.config.reviewRequiredCategories || []).includes(
        cand.category,
      );

      // Duplicate / NOOP check
      if (existing && existing.body.toLowerCase().includes(cand.statement.toLowerCase())) {
        report.facts.noopDuplicates.push({ id: cand.id, entity: cand.entity });
        continue;
      }

      const evidenceRecord = {
        tier,
        type: cand.evidence_type,
        ref: cand.evidence_ref || `${cand.source_agent}:${cand.source_thread || 'session'}`,
        verified_at: (cand.created_at || new Date().toISOString()).slice(0, 10),
      };

      if (!existing) {
        // Brand new fact
        if (needsReviewCategory && tier > 1) {
          if (!dryRun) {
            const rev = this.store.createPendingReview({
              action: 'NEW_SENSITIVE_FACT',
              entity: cand.entity,
              category: cand.category,
              domain: cand.domain,
              domain_locked: Boolean(cand.domain_locked),
              aliases: cand.aliases || [],
              related_tables: cand.related_tables || [],
              evidence: [evidenceRecord],
              reason: `核心口径类别（${cand.category}）当前仅具 Tier ${tier} 证据，需人工确认后再合入长期权威事实库`,
              proposed_body: `## 事实与口径定义\n- ${cand.statement}\n`,
            });
            report.facts.sentToReview.push({ reviewId: rev.id, entity: cand.entity, action: rev.action });
          } else {
            report.facts.sentToReview.push({ entity: cand.entity, action: 'NEW_SENSITIVE_FACT' });
          }
        } else {
          if (!dryRun) {
            const saved = this.store.saveFact(
              {
                category: cand.category,
                domain: cand.domain,
                domain_locked: Boolean(cand.domain_locked),
                entity: cand.entity,
                aliases: cand.aliases || [],
                related_tables: cand.related_tables || [],
                evidence: [evidenceRecord],
                body: `## 事实与口径定义\n- ${cand.statement}\n`,
              },
              { commitMessage: `consolidate: 沉淀权威事实 ${cand.entity}` },
            );
            entityMap.set(normEntity, saved);
            report.facts.autoPromoted.push({ factId: saved.id, entity: saved.entity, action: 'CREATE' });
          } else {
            report.facts.autoPromoted.push({ entity: cand.entity, action: 'CREATE' });
          }
        }
      } else {
        // Existing fact found -> check conflict / review policy
        if (needsReviewCategory || tier > 1) {
          if (!dryRun) {
            const proposedBody = [
              existing.body,
              '',
              '### 拟补充或变更内容（待人工确认）',
              `- ${cand.statement} *（证据来源：${evidenceRecord.type}，出处：${evidenceRecord.ref}）*`,
            ].join('\n');
            const rev = this.store.createPendingReview({
              action: needsReviewCategory ? 'SUPERSEDE_REVIEW' : 'CONFLICT_OR_ENRICH_REVIEW',
              entity: existing.entity,
              category: existing.category,
              domain: existing.domain_locked ? existing.domain : cand.domain || existing.domain,
              domain_locked: Boolean(existing.domain_locked || cand.domain_locked),
              target_fact_id: existing.id,
              aliases: [...new Set([...(existing.aliases || []), ...(cand.aliases || [])])],
              related_tables: [
                ...new Set([...(existing.related_tables || []), ...(cand.related_tables || [])]),
              ],
              evidence: [...(existing.evidence || []), evidenceRecord],
              reason: `与现行权威事实 ${existing.id}（v${existing.version}）命中同一实体，请人工确认是增量补充还是覆盖旧口径`,
              proposed_body: proposedBody,
            });
            report.facts.sentToReview.push({ reviewId: rev.id, entity: existing.entity, action: rev.action });
          } else {
            report.facts.sentToReview.push({ entity: existing.entity, action: 'SUPERSEDE_REVIEW' });
          }
        } else {
          // Tier 1 non-sensitive enrichment -> safe auto-enrich with git commit rollback safety
          if (!dryRun) {
            const enrichedBody = `${existing.body}\n- ${cand.statement}`;
            const saved = this.store.saveFact(
              {
                ...existing,
                aliases: [...new Set([...(existing.aliases || []), ...(cand.aliases || [])])],
                related_tables: [
                  ...new Set([...(existing.related_tables || []), ...(cand.related_tables || [])]),
                ],
                evidence: [...(existing.evidence || []), evidenceRecord],
                body: enrichedBody,
              },
              { commitMessage: `consolidate: 补充权威事实 ${existing.entity}` },
            );
            entityMap.set(normEntity, saved);
            report.facts.autoPromoted.push({ factId: saved.id, entity: saved.entity, action: 'ENRICH' });
          } else {
            report.facts.autoPromoted.push({ entity: existing.entity, action: 'ENRICH' });
          }
        }
      }
    }

    if (!dryRun && candidates.length > 0) {
      this.store.rewriteCandidateFacts(remainingCandidates);
    }

    // -------------------- PIPELINE B: SHORT-TERM THREADS -> LESSONS + ARCHIVE --------------------
    const allThreads = this.store.listAllWorkspaceThreads();

    for (const snapshot of allThreads) {
      let thread = snapshot;
      const isCompleted = thread.status === 'completed';

      if (!(archiveAllCompleted && isCompleted)) {
        report.threads.keptActive += 1;
        continue;
      }

      if (!dryRun) {
        const archivedPath = this.store.archiveThread(thread.repoKey, thread.branchSlug, thread.thread_id, {
          requireCompleted: true,
          expectedUpdatedAt: thread.updated_at,
          expectedBranch: thread.git_branch,
          expectedSnapshotHash: thread.snapshot_hash,
        });
        if (!archivedPath) {
          report.threads.keptActive += 1;
          continue;
        }
        report.threads.archived.push({ threadId: thread.thread_id, archivedPath });
        // Distill the exact frozen version that was archived, never an unlocked
        // workspace snapshot. A later resume cannot leak stale conclusions here.
        thread = this.store.readArchivedThreadSnapshot(archivedPath);
      }

      // Only distill into long-term Lessons if there were genuine troubleshooting insights (ruled_out + confirmed).
      const hasValuableLessons =
        (thread.ruled_out || []).length > 0 && (thread.confirmed || []).length > 0;

      if (hasValuableLessons) {
        const lessonTitle = thread.summary_1line || thread.thread_id;
        const specEntries = Object.entries(thread.spec_sections || {});
        const specSummaryLines =
          specEntries.length > 0
            ? [
                '',
                '## 关联方案与契约快照',
                ...specEntries.flatMap(([k, v]) => [`### ${k}`, v]),
              ]
            : [];
        const lessonBody = [
          '## 排障结论与有效方案',
          ...(thread.confirmed || []).map((x) => `- ${x}`),
          '',
          '## 已证伪方向 / 避坑记录',
          ...(thread.ruled_out || []).map((x) => `- ${x}`),
          ...specSummaryLines,
          '',
          '## 涉及文件',
          ...(thread.touched_files || []).map((f) => `- \`${f}\``),
        ].join('\n');

        if (!dryRun) {
          const savedLesson = this.store.saveLesson(
            {
              title: lessonTitle,
              domain: thread.domain,
              domain_locked: Boolean(thread.domain_locked),
              tags: [thread.thread_id, ...(thread.touched_files || []).slice(0, 3)],
              source_repo: thread.repo_root,
              source_thread: thread.thread_id,
              body: lessonBody,
            },
            { commitMessage: `consolidate: distill lesson from ${thread.thread_id}` },
          );
          report.threads.distilledLessons.push({
            lessonId: savedLesson.id,
            title: savedLesson.title,
            sourceThread: thread.thread_id,
          });
        } else {
          report.threads.distilledLessons.push({ title: lessonTitle, sourceThread: thread.thread_id });
        }
      }

      if (dryRun) report.threads.archived.push({ threadId: thread.thread_id });
    }

    if (!dryRun) {
      this.indexer.sync();
    }

    return report;
  }

  /**
   * Approve a pending review item, either creating a new fact or superseding an existing one.
   */
  approveReview(reviewId) {
    const rev = this.store.listPendingReviews().find((r) => r.id === reviewId);
    if (!rev) {
      throw new Error(`Pending review not found: ${reviewId}`);
    }

    let result;
    if (rev.target_fact_id) {
      result = this.store.supersedeFact(rev.target_fact_id, {
        category: rev.category,
        domain: rev.domain,
        domain_locked: Boolean(rev.domain_locked),
        entity: rev.entity,
        aliases: rev.aliases || [],
        related_tables: rev.related_tables || [],
        evidence: rev.evidence || [],
        body: rev.proposed_body,
      });
    } else {
      result = this.store.saveFact(
        {
          category: rev.category,
          domain: rev.domain,
          domain_locked: Boolean(rev.domain_locked),
          entity: rev.entity,
          aliases: rev.aliases || [],
          related_tables: rev.related_tables || [],
          evidence: rev.evidence || [],
          body: rev.proposed_body,
        },
        { commitMessage: `review: approve new fact ${rev.entity}` },
      );
    }

    this.store.deletePendingReview(reviewId);
    this.indexer.sync();
    return result;
  }

  rejectReview(reviewId) {
    const ok = this.store.deletePendingReview(reviewId);
    if (!ok) throw new Error(`Pending review not found: ${reviewId}`);
    return { rejected: reviewId };
  }

  /**
   * Generate a compact prompt bundle for host Agent Headless CLI (`codex exec`) or `/memory-consolidate` Skill.
   */
  prepareHostPrompt() {
    const candidates = this.store.readCandidateFacts().filter((c) => Number(c.evidence_tier || 3) < 3);
    const pendingReviews = this.store.listPendingReviews();
    const threads = this.store
      .listAllWorkspaceThreads()
      .filter((t) => t.status === 'completed');

    return [
      '# 冷热记忆沉淀任务包（供宿主 Agent 模型执行）',
      '',
      '> 语言要求：所有沉淀生成的长期事实定义、口径说明、冲突分析与排障经验案例，必须使用**简体中文**组织（仅表名、字段名、文件路径、代码符号与原始报错片段保留英文原文）。',
      '',
      `待核验 Tier 1/2 候选事实数：${candidates.length}`,
      `待整理已明确结项线程数：${threads.length}`,
      `待人工审阅队列数：${pendingReviews.length}`,
      '',
      '## 候选事实清单',
      candidates.length ? JSON.stringify(candidates, null, 2) : '（无）',
      '',
      '## 待蒸馏进展线程',
      threads.length
        ? threads
            .map(
              (t) =>
                `- [${t.thread_id}]（分支：${t.git_branch}）：${t.summary_1line}\n  已证实：${JSON.stringify(t.confirmed)}\n  已证伪弯路：${JSON.stringify(t.ruled_out)}`,
            )
            .join('\n')
        : '（无）',
    ].join('\n');
  }
}
