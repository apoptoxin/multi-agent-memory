import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../utils/text.mjs';

/**
 * Tracks lightweight runtime session/turn state in SQLite so:
 * 1. PreInvocation hook injects context at most once per distinct user prompt (not on every tool step).
 * 2. Stop hook knows whether commit_turn_memory was called since the turn started.
 */
export class SessionStateStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        conversation_id TEXT PRIMARY KEY,
        repo_root TEXT DEFAULT '',
        git_branch TEXT DEFAULT '',
        repo_key TEXT,
        branch_slug TEXT,
        last_prompt_hash TEXT,
        turn_start_ts INTEGER,
        turn_start_diff_fp TEXT,
        last_commit_ts INTEGER DEFAULT 0,
        reminded_for_prompt_hash TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS branch_commits (
        branch_key TEXT PRIMARY KEY,
        last_commit_ts INTEGER NOT NULL,
        last_agent TEXT,
        last_thread_id TEXT
      );
    `);
    this._ensureColumns();
  }

  _ensureColumns() {
    const cols = new Set(
      this.db
        .prepare('PRAGMA table_info(sessions)')
        .all()
        .map((c) => c.name),
    );
    if (!cols.has('repo_root')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN repo_root TEXT DEFAULT '';");
    }
    if (!cols.has('git_branch')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN git_branch TEXT DEFAULT '';");
    }
  }

  getSessionContext(conversationId) {
    if (!conversationId) return null;
    const row = this.db
      .prepare('SELECT repo_root, git_branch, repo_key, branch_slug FROM sessions WHERE conversation_id = ?')
      .get(conversationId);
    if (!row || !row.repo_root) return null;
    return {
      repoRoot: row.repo_root,
      gitBranch: row.git_branch || '',
      repoKey: row.repo_key || '',
      branchSlug: row.branch_slug || '',
    };
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  /**
   * Called on PreInvocation (or before_turn). Returns { isNewPrompt: boolean }.
   */
  recordPrompt(conversationId, { repoRoot, gitBranch, repoKey, branchSlug, userPrompt, diffFp }) {
    if (!conversationId) return { isNewPrompt: true };
    const promptHash = sha256(userPrompt || '');
    const now = Date.now();
    const row = this.db
      .prepare('SELECT last_prompt_hash FROM sessions WHERE conversation_id = ?')
      .get(conversationId);

    if (row && row.last_prompt_hash === promptHash) {
      return { isNewPrompt: false };
    }

    this.db
      .prepare(
        `INSERT INTO sessions (conversation_id, repo_root, git_branch, repo_key, branch_slug, last_prompt_hash, turn_start_ts, turn_start_diff_fp, reminded_for_prompt_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')
         ON CONFLICT(conversation_id) DO UPDATE SET
           repo_root = excluded.repo_root,
           git_branch = excluded.git_branch,
           repo_key = excluded.repo_key,
           branch_slug = excluded.branch_slug,
           last_prompt_hash = excluded.last_prompt_hash,
           turn_start_ts = excluded.turn_start_ts,
           turn_start_diff_fp = excluded.turn_start_diff_fp,
           reminded_for_prompt_hash = ''`,
      )
      .run(
        conversationId,
        repoRoot || '',
        gitBranch || '',
        repoKey || '',
        branchSlug || '',
        promptHash,
        now,
        diffFp || '',
      );

    return { isNewPrompt: true };
  }

  /**
   * Called whenever commit_turn_memory succeeds.
   */
  recordCommit({ conversationId, repoKey, branchSlug, agentName, threadId }) {
    const now = Date.now();
    if (repoKey && branchSlug) {
      const branchKey = `${repoKey}::${branchSlug}`;
      this.db
        .prepare(
          `INSERT INTO branch_commits (branch_key, last_commit_ts, last_agent, last_thread_id)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(branch_key) DO UPDATE SET
             last_commit_ts = excluded.last_commit_ts,
             last_agent = excluded.last_agent,
             last_thread_id = excluded.last_thread_id`,
        )
        .run(branchKey, now, agentName || 'unknown', threadId || '');
    }

    if (conversationId) {
      this.db
        .prepare(
          `INSERT INTO sessions (conversation_id, repo_key, branch_slug, last_commit_ts)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET last_commit_ts = excluded.last_commit_ts`,
        )
        .run(conversationId, repoKey || '', branchSlug || '', now);
    }
  }

  /**
   * Evaluate whether the Stop Hook should block and ask the agent to commit memory.
   */
  evaluateStopGate({
    conversationId,
    repoKey,
    branchSlug,
    currentDiffFp,
    hasSubstantiveTranscriptTools = false,
    continuationActive = false,
  }) {
    if (continuationActive) {
      return { shouldBlock: false, reason: 'continuation_already_active' };
    }

    const session = conversationId
      ? this.db.prepare('SELECT * FROM sessions WHERE conversation_id = ?').get(conversationId)
      : null;

    const turnStartTs = session?.turn_start_ts || 0;
    const startDiffFp = session?.turn_start_diff_fp || '';

    // Prevent double-reminding for the same user prompt.
    if (session && session.last_prompt_hash && session.reminded_for_prompt_hash === session.last_prompt_hash) {
      return { shouldBlock: false, reason: 'already_reminded_this_turn' };
    }

    // Did anything substantive happen during this turn?
    const diffChanged = Boolean(currentDiffFp && startDiffFp && currentDiffFp !== startDiffFp);
    const isSubstantive = diffChanged || hasSubstantiveTranscriptTools;
    if (!isSubstantive) {
      return { shouldBlock: false, reason: 'no_substantive_activity' };
    }

    // Was memory committed since this turn began (by conversationId or same repo+branch)?
    // Only fall back to global branch_commits when conversationId is absent, avoiding cross-window leaks.
    let lastCommitTs = session?.last_commit_ts || 0;
    if (repoKey && branchSlug) {
      const bc = this.db
        .prepare('SELECT last_commit_ts FROM branch_commits WHERE branch_key = ?')
        .get(`${repoKey}::${branchSlug}`);
      if (bc && bc.last_commit_ts > lastCommitTs) {
        lastCommitTs = bc.last_commit_ts;
      }
    }
    if (!conversationId) {
      const latestGlobal = this.db
        .prepare('SELECT MAX(last_commit_ts) AS ts FROM branch_commits')
        .get();
      if (latestGlobal && Number(latestGlobal.ts || 0) > lastCommitTs) {
        lastCommitTs = Number(latestGlobal.ts);
      }
    }

    if (turnStartTs > 0 && lastCommitTs >= turnStartTs) {
      return { shouldBlock: false, reason: 'already_committed_this_turn' };
    }
    // Fallback when turnStartTs wasn't recorded: allow if committed within last 90 seconds.
    if (turnStartTs === 0 && Date.now() - lastCommitTs < 90_000) {
      return { shouldBlock: false, reason: 'recently_committed' };
    }

    if (conversationId && session?.last_prompt_hash) {
      this.db
        .prepare('UPDATE sessions SET reminded_for_prompt_hash = ? WHERE conversation_id = ?')
        .run(session.last_prompt_hash, conversationId);
    }

    return {
      shouldBlock: true,
      reason: 'substantive_activity_without_memory_commit',
    };
  }
}
