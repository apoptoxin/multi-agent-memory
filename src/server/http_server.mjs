import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inferDomain } from '../utils/domain.mjs';
import {
  getRecentMemoryCommits,
  getWorkspaceDiffFingerprint,
  resolveRepoContext,
} from '../utils/git.mjs';
import { handleMcpMessage } from './mcp_protocol.mjs';
import { executeMcpTool } from './tools.mjs';

const WEB_INDEX_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web/index.html');
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function requestError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(requestError('Request body too large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(requestError('Invalid JSON body', 400));
      }
    });
    req.on('aborted', () => reject(requestError('Request aborted', 400)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function checkLocalRequestSafety(req) {
  if (!LOOPBACK_PEERS.has(req.socket.remoteAddress)) {
    return { ok: false, status: 403, error: 'Only loopback clients are allowed' };
  }
  const host = req.headers.host;
  const hostCount = (req.rawHeaders || []).filter((_, i, list) => i % 2 === 0 && list[i].toLowerCase() === 'host').length;
  if (typeof host !== 'string' || hostCount > 1 ||
      !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i.test(host)) {
    return { ok: false, status: 403, error: 'Forbidden Host header' };
  }
  let requestOrigin;
  try {
    requestOrigin = new URL(`http://${host}`);
    if (Number(requestOrigin.port || 80) !== req.socket.localPort) {
      return { ok: false, status: 403, error: 'Host port does not match this server' };
    }
  } catch {
    return { ok: false, status: 403, error: 'Malformed Host header' };
  }
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { ok: false, status: 403, error: 'Cross-origin browser requests are forbidden' };
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      const parsedOrigin = new URL(String(origin));
      if (parsedOrigin.origin !== requestOrigin.origin || String(origin) !== parsedOrigin.origin) {
        return { ok: false, status: 403, error: 'Cross-origin browser requests are forbidden' };
      }
    } catch {
      return { ok: false, status: 403, error: 'Malformed Origin header' };
    }
  }
  if (req.method === 'POST') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (ct.split(';')[0].trim() !== 'application/json') {
      return { ok: false, status: 415, error: 'POST requests require Content-Type: application/json' };
    }
    const contentLength = req.headers['content-length'];
    if (contentLength && Number(contentLength) > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Request body too large' };
    }
  }
  return { ok: true, origin: requestOrigin.origin };
}

/**
 * Dual-Protocol Local Server:
 * - Streamable HTTP MCP at POST /mcp (Antigravity, Codex, MCP-capable custom agents)
 * - Lightweight REST API at /v1/* (Hooks + custom agents without MCP clients)
 */
export function createDualProtocolServer(runtime) {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    const safety = checkLocalRequestSafety(req);
    if (!safety.ok) {
      return sendJson(res, safety.status, { error: safety.error });
    }
    try {
      // Only accept origin-form request targets. Absolute URLs and network-path
      // targets can otherwise override the already validated local authority.
      if (!req.url || !req.url.startsWith('/') || req.url.startsWith('//')) {
        return sendJson(res, 400, { error: 'Invalid request target' });
      }
      let url;
      try {
        url = new URL(req.url, safety.origin);
      } catch {
        return sendJson(res, 400, { error: 'Invalid request target' });
      }
      if (url.origin !== safety.origin) return sendJson(res, 400, { error: 'Invalid request target' });
      const pathname = url.pathname;
      // -------------------- VISUALIZER WEB UI (/) --------------------
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(WEB_INDEX_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
          'Cache-Control': 'no-store',
        });
        return res.end(html);
      }

      // -------------------- HEALTH --------------------
      if (req.method === 'GET' && pathname === '/v1/health') {
        const stats = runtime.indexer.getStats();
        return sendJson(res, 200, {
          status: 'ok',
          stats,
        });
      }

      // -------------------- DASHBOARD & GOVERNANCE APIs --------------------
      if (req.method === 'GET' && pathname === '/v1/dashboard/overview') {
        runtime.indexer.sync();
        const stats = runtime.indexer.getStats();
        const facts = runtime.store.listFacts({ includeInactive: true }).map((f) => ({
          id: f.id,
          category: f.category,
          domain: f.domain,
          domain_locked: f.domain_locked,
          entity: f.entity,
          aliases: f.aliases,
          related_tables: f.related_tables,
          status: f.status,
          version: f.version,
          valid_from: f.valid_from,
          superseded_by: f.superseded_by,
          confidence: f.confidence,
          evidence: f.evidence,
          stale_after_days: f.stale_after_days,
          updated_at: f.updated_at,
          body: f.body,
          filePath: f.filePath,
        }));
        const lessons = runtime.store.listLessons().map((l) => ({
          id: l.id,
          title: l.title,
          domain: l.domain,
          domain_locked: l.domain_locked,
          tags: l.tags,
          source_repo: l.source_repo,
          source_thread: l.source_thread,
          created_at: l.created_at,
          body: l.body,
          filePath: l.filePath,
        }));
        const threads = runtime.store.listAllWorkspaceThreads();
        threads.sort((a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0));
        const candidates = runtime.store
          .readCandidateFacts()
          .map((c) => ({
            ...c,
            domain: inferDomain({
              explicit: c.domain,
              repoRoot: c.source_repo,
              threadId: c.source_thread,
              title: c.entity,
              text: c.statement,
              category: c.category,
            }),
          }))
          .reverse();
        const pendingReviews = runtime.store.listPendingReviews();
        const archivedCount = runtime.store.listArchivedThreads().length;
        const recentCommits = getRecentMemoryCommits(runtime.paths.homeDir, 12);

        return sendJson(res, 200, {
          homeDir: runtime.paths.homeDir,
          config: {
            host: runtime.config.host,
            port: runtime.config.port,
            threadTtlHours: runtime.config.threadTtlHours,
            factStaleAfterDays: runtime.config.factStaleAfterDays,
          },
          stats: { ...stats, archivedCount },
          facts,
          lessons,
          threads,
          candidates,
          pendingReviews,
          recentCommits,
        });
      }

      if ((req.method === 'GET' || req.method === 'POST') && pathname === '/v1/timeline') {
        const body = req.method === 'POST' ? await readJsonBody(req) : {};
        const params = url.searchParams;
        const daysRaw = body.days ?? params.get('days');
        const result = runtime.getWorkTimeline({
          days: daysRaw ? Number(daysRaw) : 60,
          startDate: body.start_date || body.from || params.get('from') || params.get('start_date') || '',
          endDate: body.end_date || body.to || params.get('to') || params.get('end_date') || '',
          repoFilter: body.repo_filter || body.repo || params.get('repo') || '',
          domain: body.domain || params.get('domain') || '',
          includeTemp:
            body.include_temp === true ||
            params.get('include_temp') === '1' ||
            params.get('include_temp') === 'true',
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/v1/domain') {
        const body = await readJsonBody(req);
        const result = runtime.store.updateItemDomain({
          itemType: body.item_type || body.itemType,
          id: body.id,
          repoRoot: body.repo_root || body.repoRoot,
          gitBranch: body.git_branch || body.gitBranch,
          threadId: body.thread_id || body.threadId,
          filePath: body.file_path || body.filePath,
          domain: body.domain,
        });
        runtime.indexer.sync();
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/v1/facts') {
        const body = await readJsonBody(req);
        if (!body.entity || !body.body) {
          return sendJson(res, 400, { error: 'entity and body are required' });
        }
        let saved;
        if (body.supersede_fact_id) {
          const resSup = runtime.store.supersedeFact(body.supersede_fact_id, {
            category: body.category || 'general',
            domain: body.domain,
            domain_locked: Boolean(body.domain),
            entity: String(body.entity).trim(),
            aliases: Array.isArray(body.aliases) ? body.aliases : [],
            related_tables: Array.isArray(body.related_tables) ? body.related_tables : [],
            evidence: [
              {
                tier: 1,
                type: 'user_confirmed',
                ref: 'web-ui:manual_supersede',
                verified_at: new Date().toISOString().slice(0, 10),
              },
            ],
            body: String(body.body),
          });
          saved = resSup.newFact;
        } else {
          const existing = body.id ? runtime.store.getFactById(body.id) : null;
          saved = runtime.store.saveFact(
            {
              ...(existing || {}),
              id: existing?.id || body.id,
              filePath: existing?.filePath,
              category: body.category || existing?.category || 'general',
              domain: body.domain || existing?.domain,
              domain_locked: body.domain ? true : Boolean(existing?.domain_locked),
              entity: String(body.entity).trim(),
              aliases: Array.isArray(body.aliases) ? body.aliases : existing?.aliases || [],
              related_tables: Array.isArray(body.related_tables)
                ? body.related_tables
                : existing?.related_tables || [],
              evidence: existing?.evidence?.length
                ? existing.evidence
                : [
                    {
                      tier: 1,
                      type: 'user_confirmed',
                      ref: 'web-ui:manual_edit',
                      verified_at: new Date().toISOString().slice(0, 10),
                    },
                  ],
              body: String(body.body),
            },
            {
              commitMessage: existing
                ? `web-ui: 更新权威事实 ${body.entity}`
                : `web-ui: 新增权威事实 ${body.entity}`,
            },
          );
        }
        runtime.indexer.sync();
        return sendJson(res, 200, { ok: true, fact: saved });
      }

      if (req.method === 'POST' && pathname === '/v1/reviews/approve') {
        const body = await readJsonBody(req);
        if (!body.review_id) return sendJson(res, 400, { error: 'review_id is required' });
        const result = runtime.consolidation.approveReview(body.review_id);
        return sendJson(res, 200, { ok: true, result });
      }

      if (req.method === 'POST' && pathname === '/v1/reviews/reject') {
        const body = await readJsonBody(req);
        if (!body.review_id) return sendJson(res, 400, { error: 'review_id is required' });
        const result = runtime.consolidation.rejectReview(body.review_id);
        return sendJson(res, 200, { ok: true, result });
      }

      if (req.method === 'POST' && pathname === '/v1/threads/done') {
        const body = await readJsonBody(req);
        const result = runtime.shortTerm.markThreadDone(body);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/v1/reindex') {
        const result = runtime.indexer.sync({ force: true });
        return sendJson(res, 200, { ok: true, result });
      }

      // -------------------- STREAMABLE HTTP MCP (/mcp) --------------------
      if (pathname === '/mcp') {
        if (req.method === 'DELETE') {
          res.writeHead(204);
          return res.end();
        }
        if (req.method === 'GET') {
          return sendJson(res, 405, {
            error: 'Use POST /mcp for Streamable HTTP JSON-RPC requests.',
          });
        }
        if (req.method !== 'POST') {
          return sendJson(res, 405, { error: 'Method not allowed' });
        }

        const payload = await readJsonBody(req);
        const sessionId = req.headers['mcp-session-id'] || crypto.randomUUID();
        const extraHeaders = { 'Mcp-Session-Id': String(sessionId) };

        if (Array.isArray(payload)) {
          const responses = payload
            .map((msg) => handleMcpMessage(runtime, msg))
            .filter((r) => r !== null);
          if (responses.length === 0) {
            res.writeHead(202, extraHeaders);
            return res.end();
          }
          return sendJson(res, 200, responses, extraHeaders);
        }

        const response = handleMcpMessage(runtime, payload);
        if (response === null) {
          res.writeHead(202, extraHeaders);
          return res.end();
        }
        return sendJson(res, 200, response, extraHeaders);
      }

      // -------------------- LOCAL REST API (/v1/*) --------------------
      if (req.method === 'POST' && (pathname === '/v1/search-threads' || pathname === '/v1/read-thread')) {
        const body = await readJsonBody(req);
        const tool = pathname === '/v1/search-threads' ? 'search_threads' : 'read_thread';
        return sendJson(res, 200, executeMcpTool(runtime, tool, body));
      }

      if (req.method === 'POST' && pathname === '/v1/session-start') {
        const body = await readJsonBody(req);
        const result = runtime.router.buildSessionStartContext({
          cwd: body.cwd,
          repoRoot: body.repo_root || body.repoRoot,
          branch: body.git_branch || body.branch,
          includeProtocol: Boolean(body.include_protocol || body.includeProtocol),
          agentName: body.agent_name || body.agentName || '',
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/v1/route-context') {
        const body = await readJsonBody(req);
        const cwd = body.repo_root || body.repoRoot || body.cwd || 'global';
        const ctx = resolveRepoContext(cwd, body.git_branch || body.branch);
        const conversationId = body.conversation_id || body.conversationId || '';
        const userInput = body.user_input || body.userInput || body.lastUserInput || '';

        if (conversationId && body.dedup_prompt !== false) {
          const diffFp = getWorkspaceDiffFingerprint(ctx.repoRoot);
          const { isNewPrompt } = runtime.sessionState.recordPrompt(conversationId, {
            repoRoot: ctx.repoRoot,
            gitBranch: ctx.branch,
            repoKey: ctx.repoKey,
            branchSlug: ctx.branchSlug,
            userPrompt: userInput,
            diffFp,
          });
          if (!isNewPrompt) {
            return sendJson(res, 200, {
              hasContext: false,
              skippedDuplicatePrompt: true,
              matchedFacts: [],
              xmlContext: '',
            });
          }
        }

        const routed = runtime.router.routePromptContext({
          cwd: ctx.repoRoot,
          repoRoot: ctx.repoRoot,
          branch: ctx.branch,
          userInput,
          includeProgressIndex: Boolean(body.include_progress_index),
        });
        return sendJson(res, 200, routed);
      }

      if (req.method === 'POST' && pathname === '/v1/stop-check') {
        const body = await readJsonBody(req);
        const cwd = body.repo_root || body.repoRoot || body.cwd || 'global';
        const ctx = resolveRepoContext(cwd, body.git_branch || body.branch);
        const currentDiffFp = getWorkspaceDiffFingerprint(ctx.repoRoot);

        const decision = runtime.sessionState.evaluateStopGate({
          conversationId: body.conversation_id || body.conversationId || '',
          repoKey: ctx.repoKey,
          branchSlug: ctx.branchSlug,
          currentDiffFp,
          hasSubstantiveTranscriptTools: Boolean(body.has_substantive_tools),
          continuationActive: Boolean(body.continuation_active || body.continuationActive),
        });
        return sendJson(res, 200, decision);
      }

      if (req.method === 'POST' && pathname === '/v1/commit') {
        const body = await readJsonBody(req);
        const result = runtime.shortTerm.commitTurnMemory(body);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/v1/lookup') {
        const body = await readJsonBody(req);
        const facts = runtime.indexer.lookupFacts(body.query || '', {
          entityHint: body.entity_hint || '',
          limit: Number(body.limit || 5),
          includeInactive: Boolean(body.include_inactive),
        });
        return sendJson(res, 200, { count: facts.length, facts });
      }

      if (req.method === 'POST' && pathname === '/v1/consolidate') {
        const body = await readJsonBody(req);
        const report = runtime.consolidation.runConsolidation({
          dryRun: Boolean(body.dry_run),
        });
        return sendJson(res, 200, report);
      }

      return sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      const status = Number(err.statusCode) || 500;
      return sendJson(res, status, {
        error: status === 400 || status === 413 ? err.message : 'Request failed; check the local input and configuration',
      });
    }
  });

  return server;
}
