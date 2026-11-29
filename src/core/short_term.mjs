import { searchThreads } from './thread_search.mjs';
import { normalizeSpecSections } from '../storage/store.mjs';
import { inferDomain } from '../utils/domain.mjs';
import { resolveRepoContext } from '../utils/git.mjs';
import { slugify } from '../utils/text.mjs';

const EVIDENCE_TIER_MAP = {
  user_confirmed: 1,
  ddl_or_code_verified: 1,
  code_ref: 1,
  sql_executed: 2,
  test_passed: 2,
  command_verified: 2,
  model_inferred: 3,
};

export function classifyEvidenceTier(evidenceType) {
  return EVIDENCE_TIER_MAP[String(evidenceType || 'model_inferred').toLowerCase()] || 3;
}

export function mergeSpecSections(existingSpec, incomingSpec, { replaceSpec = false } = {}) {
  const base = replaceSpec ? {} : { ...normalizeSpecSections(existingSpec) };
  if (!incomingSpec || typeof incomingSpec !== 'object' || Array.isArray(incomingSpec)) {
    return normalizeSpecSections(base);
  }
  for (const [rawKey, rawVal] of Object.entries(incomingSpec)) {
    const key = String(rawKey || '').trim();
    if (!key) continue;
    if (rawVal === null || rawVal === undefined) {
      delete base[key];
      continue;
    }
    const valStr = String(rawVal).trim();
    if (!valStr || valStr === '__DELETE__') {
      delete base[key];
    } else {
      base[key] = valStr;
    }
  }
  return normalizeSpecSections(base);
}

function mergeUniqueRolling(existingList, incomingList, maxItems) {
  const out = [...(existingList || [])];
  const seen = new Set(out.map((s) => s.trim().toLowerCase()));
  for (const raw of incomingList || []) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      out.push(clean);
      seen.add(key);
    }
  }
  return out.length > maxItems ? out.slice(out.length - maxItems) : out;
}

/**
 * M2: Short-Term Memory Processor (Zero-LLM deterministic normalization).
 * Separates episodic progress (rolling 3-column merge) from candidate facts (with enforced evidence tiers).
 */
export class ShortTermProcessor {
  constructor(store, sessionState) {
    this.store = store;
    this.sessionState = sessionState;
  }

  commitTurnMemory(payload) {
    let rawRepo = payload.repo_root || payload.cwd || '';
    let rawBranch = payload.git_branch || '';
    if (!rawRepo && payload.conversation_id && this.sessionState) {
      const sessCtx = this.sessionState.getSessionContext(payload.conversation_id);
      if (sessCtx?.repoRoot) {
        rawRepo = sessCtx.repoRoot;
        if (!rawBranch && sessCtx.gitBranch) rawBranch = sessCtx.gitBranch;
      }
    }
    const ctx = resolveRepoContext(rawRepo || 'global', rawBranch);
    const maxItems = this.store.config.maxThreadItemsPerSection;

    let savedThread = null;
    if (payload.thread_id || payload.summary_1line || payload.progress_delta || payload.spec_sections) {
      const tid = slugify(payload.thread_id || payload.summary_1line || 'active-work');
      let resolutionCandidates = [];
      let existingIdConflict = false;
      savedThread = this.store.updateThread(ctx, ctx.branch, tid, (existing) => {
        if (existing && payload.new_thread === true) {
          existingIdConflict = true;
          return null;
        }
        if (!existing && payload.new_thread !== true) {
          resolutionCandidates = searchThreads(this.store, {
            repoRoot: ctx.repoRoot,
            branch: ctx.branch,
            query: payload.summary_1line || '',
            touchedFiles: payload.touched_files || [],
            limit: 5,
          }).filter((candidate) => candidate.strong_match || candidate.match_type === 'summary_exact' || candidate.match_type === 'thread_id');
          if (resolutionCandidates.length) return null;
        }
        const delta = payload.progress_delta || {};

        const confirmed = mergeUniqueRolling(existing?.confirmed, delta.confirmed, maxItems);
        const ruled_out = mergeUniqueRolling(existing?.ruled_out, delta.ruled_out, maxItems);
        // For open_next, replace if caller passes replace_open_next=true, otherwise rolling merge.
        const open_next = payload.replace_open_next
          ? (delta.open_next || []).map((s) => String(s).trim()).filter(Boolean).slice(0, maxItems)
          : mergeUniqueRolling(existing?.open_next, delta.open_next, maxItems);

        const spec_sections = mergeSpecSections(existing?.spec_sections, payload.spec_sections, {
          replaceSpec: Boolean(payload.replace_spec),
        });

        const touched_files = [
          ...new Set([...(existing?.touched_files || []), ...(payload.touched_files || [])]),
        ].slice(-12);

        const resolvedDomain = existing?.domain_locked
          ? existing.domain
          : inferDomain({
              explicit: payload.domain || existing?.domain,
              repoRoot: ctx.repoRoot,
              threadId: tid,
              summary: payload.summary_1line || existing?.summary_1line,
              text: [...Object.values(spec_sections), ...confirmed, ...ruled_out, ...open_next].join('\n'),
            });

        return {
          thread_id: tid,
          status: payload.thread_status || 'working',
          domain: resolvedDomain,
          domain_locked: Boolean(existing?.domain_locked),
          summary_1line: payload.summary_1line || existing?.summary_1line || tid,
          touched_files,
          last_agent: payload.agent_name || 'unknown',
          created_at: existing?.created_at,
          confirmed,
          ruled_out,
          open_next,
          spec_sections,
        };
      });
      if (existingIdConflict) {
        return {
          ok: false,
          error: 'thread_id_exists',
          thread_id: tid,
          message: 'This thread ID already exists in the selected scope. Reuse it without new_thread, or choose a different ID for a separate task.',
        };
      }
      if (resolutionCandidates.length) {
        return {
          ok: false,
          error: 'thread_resolution_required',
          candidates: resolutionCandidates,
          message: 'Read the matching thread and reuse its ID, or set new_thread=true to confirm a separate task.',
        };
      }
    }

    const queuedFacts = [];
    for (const rawFact of payload.candidate_facts || []) {
      if (!rawFact?.entity || !rawFact?.statement) continue;
      const evidenceType = rawFact.evidence_type || 'model_inferred';
      const tier = classifyEvidenceTier(evidenceType);
      const factDomain = inferDomain({
        explicit: rawFact.domain || payload.domain || savedThread?.domain,
        repoRoot: ctx.repoRoot,
        threadId: savedThread?.thread_id || payload.thread_id,
        title: rawFact.entity,
        text: rawFact.statement,
        category: rawFact.category || 'general',
      });
      const entry = this.store.appendCandidateFact({
        entity: String(rawFact.entity).trim(),
        category: rawFact.category || 'general',
        domain: factDomain,
        aliases: Array.isArray(rawFact.aliases) ? rawFact.aliases : [],
        related_tables: Array.isArray(rawFact.related_tables) ? rawFact.related_tables : [],
        statement: String(rawFact.statement).trim(),
        evidence_type: evidenceType,
        evidence_tier: tier,
        evidence_ref: rawFact.evidence_ref || null,
        source_agent: payload.agent_name || 'unknown',
        source_repo: ctx.repoRoot,
        source_branch: ctx.branch,
        source_thread: savedThread?.thread_id || payload.thread_id || null,
      });
      queuedFacts.push(entry);
    }

    if (this.sessionState) {
      this.sessionState.recordCommit({
        conversationId: payload.conversation_id,
        repoKey: ctx.repoKey,
        branchSlug: ctx.branchSlug,
        agentName: payload.agent_name || 'unknown',
        threadId: savedThread?.thread_id || '',
      });
    }

    return {
      ok: true,
      repo: ctx.repoRoot,
      branch: ctx.branch,
      thread: savedThread
        ? {
            thread_id: savedThread.thread_id,
            status: savedThread.status,
            summary_1line: savedThread.summary_1line,
            spec_section_keys: Object.keys(savedThread.spec_sections || {}),
            filePath: savedThread.filePath,
          }
        : null,
      queued_candidate_facts: queuedFacts.map((f) => ({
        id: f.id,
        entity: f.entity,
        evidence_tier: f.evidence_tier,
        evidence_type: f.evidence_type,
      })),
    };
  }

  markThreadDone({ repo_root, cwd, git_branch, conversation_id, thread_id }) {
    let rawRepo = repo_root || cwd || '';
    let rawBranch = git_branch || '';
    if (!rawRepo && conversation_id && this.sessionState) {
      const sessCtx = this.sessionState.getSessionContext(conversation_id);
      if (sessCtx?.repoRoot) {
        rawRepo = sessCtx.repoRoot;
        if (!rawBranch && sessCtx.gitBranch) rawBranch = sessCtx.gitBranch;
      }
    }
    const ctx = resolveRepoContext(rawRepo || 'global', rawBranch);
    const updated = this.store.updateThread(ctx, ctx.branch, thread_id, (existing) => {
      if (!existing || existing.source !== 'workspace') return null;
      return { ...existing, status: 'completed' };
    });
    if (!updated) {
      return { ok: false, error: `Thread not found in the selected repository and branch: ${thread_id}` };
    }

    return {
      ok: true,
      thread_id: updated.thread_id,
      status: updated.status,
      message: 'Thread marked completed and queued for next consolidation.',
    };
  }
}
