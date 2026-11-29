#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import readline from 'node:readline/promises';
import { createMemoryRuntime } from '../runtime.mjs';
import { createDualProtocolServer } from '../server/http_server.mjs';
import { startStdioServer } from '../server/stdio_server.mjs';
import { executeMcpTool } from '../server/tools.mjs';
import { getWorkspaceDiffFingerprint, resolveRepoContext } from '../utils/git.mjs';
import { localHttpBaseUrl, normalizeLoopbackHost, validatePort } from '../config.mjs';

const [, , cmd = 'help', ...rest] = process.argv;

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function readStdinAll() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
  });
}

async function tryLocalHttp(config, endpoint, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    // A fresh direct HTTP connection avoids fetch/global-agent proxy settings.
    // node:http never follows redirects, so private hook payloads stay local.
    const payload = JSON.stringify(body);
    return await new Promise((resolve, reject) => {
      const req = http.request(`${localHttpBaseUrl(config)}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        agent: false,
        signal: controller.signal,
      }, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) {
            res.destroy(new Error('Local response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { resolve(null); }
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(payload);
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function inspectCurrentTurnTranscript(transcriptPath, activeTurnId = '') {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { hasSubstantiveTools: false };
  }
  try {
    const stat = fs.statSync(transcriptPath);
    const readSize = Math.min(stat.size, 256 * 1024);
    const buf = Buffer.alloc(readSize);
    const fd = fs.openSync(transcriptPath, 'r');
    fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);

    // Slice from the active turn_id (Codex) or last user input entry (Antigravity / Codex) so earlier turns don't trigger false positives.
    let startIdx = -1;
    if (activeTurnId) {
      const escapedTurn = String(activeTurnId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const turnRe = new RegExp(`"turn_id"\\s*:\\s*"${escapedTurn}"`);
      for (let i = 0; i < lines.length; i += 1) {
        if (turnRe.test(lines[i])) {
          startIdx = i;
          break;
        }
      }
    }
    if (startIdx === -1) {
      startIdx = 0;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (/"(USER_INPUT|userInput|UserMessage|role"\s*:\s*"user)"/i.test(lines[i])) {
          startIdx = i;
          break;
        }
      }
    }
    const turnSlice = lines.slice(startIdx).join('\n');

    const hasSubstantiveTools =
      /"(edit_file|write_file|run_command|multi_replace_file_content|replace_file_content|apply_patch|exec_command|Bash|Edit|Write|FileChangeItem|CommandExecutionItem|PatchApplyBegin|ExecCommandBegin|sql|query)"/i.test(
        turnSlice,
      );
    return { hasSubstantiveTools };
  } catch {
    return { hasSubstantiveTools: false };
  }
}

async function main() {
  const { flags, positional } = parseFlags(rest);
  const home = typeof flags.home === 'string' ? flags.home : undefined;

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(`multi-agent-memory (mem CLI)

Usage:
  mem init                         Initialize ~/.agent-memory four-quadrant store & Git repo
  mem serve [--port 8765]          Start dual-protocol server (Streamable HTTP MCP + REST API)
  mem stdio                        Start Stdio MCP server
  mem status                       Show memory health, facts, lessons, threads, pending reviews
  mem reindex                      Rebuild SQLite entity + FTS5 index from Markdown SSOT
  mem consolidate [--dry-run] [--prepare]
                                   Run short-term -> long-term consolidation (or print host prompt)
  mem review [--approve <id> | --reject <id>]
                                   Interactively review pending fact proposals / conflicts
  mem fact add --entity <name> --category <cat> --statement <text> [--tables t1,t2] [--aliases a1,a2]
  mem fact list                    List active long-term facts
  mem lookup <query>               Test precision fact lookup from terminal
  mem search-threads [query] [--repo <root>] [--branch <name>] [--limit 5]
                                   Find active, dormant, and archived task candidates
  mem read-thread <id> [--repo <root>] [--branch <name>]
                                   Read a task and its full spec without changing it
  mem recap [--days 60] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--domain work|learning|exploration] [--repo <name>] [--include-temp] [--json]
                                   Export work timeline & bi-monthly summary recap bundle

Antigravity Hook Subcommands (read hook JSON from stdin, output JSON to stdout):
  mem hook-session-start
  mem hook-pre-invocation
  mem hook-stop-gate

Codex Hook Subcommands (read Codex hook JSON from stdin, output Codex wire JSON to stdout):
  mem codex-hook-session-start
  mem codex-hook-user-prompt-submit
  mem codex-hook-stop-gate`);
    return;
  }

  if (cmd === 'stdio') {
    startStdioServer(home);
    return;
  }

  if (cmd === 'init') {
    const rt = createMemoryRuntime(home, { autoInit: true });
    console.log(`Initialized multi-agent memory home at: ${rt.paths.homeDir}`);
    console.log(`Indexed stats:`, rt.indexer.getStats());
    rt.close();
    return;
  }

  if (cmd === 'serve') {
    const rt = createMemoryRuntime(home, { autoInit: true });
    const host = normalizeLoopbackHost(typeof flags.host === 'string' ? flags.host : rt.config.host);
    const port = validatePort(flags.port || rt.config.port);
    const server = createDualProtocolServer(rt);

    server.listen(port, host, () => {
      console.error(`[agent-memory] Dual-protocol server listening on http://${host}:${port}`);
      console.error(`[agent-memory]   Streamable HTTP MCP : http://${host}:${port}/mcp`);
      console.error(`[agent-memory]   Local REST API      : http://${host}:${port}/v1/*`);
      console.error(`[agent-memory]   Memory Home (SSOT)  : ${rt.paths.homeDir}`);
    });

    const shutdown = () => {
      server.close(() => {
        rt.close();
        process.exit(0);
      });
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (cmd === 'status') {
    const rt = createMemoryRuntime(home, { autoInit: true });
    const stats = rt.indexer.getStats();
    const candidates = rt.store.readCandidateFacts();
    const pending = rt.store.listPendingReviews();
    const allThreads = rt.store.listAllWorkspaceThreads();
    const activeThreads = allThreads.filter((t) => t.status === 'working');

    console.log(`Memory Home       : ${rt.paths.homeDir}`);
    console.log(`Long-Term Facts   : ${stats.factCount} active (${stats.supersededCount} superseded/deprecated)`);
    console.log(`Entity Index Keys : ${stats.entityKeys}`);
    console.log(`Long-Term Lessons : ${stats.lessonCount}`);
    console.log(`Active Threads    : ${activeThreads.length} (total workspace threads: ${allThreads.length})`);
    console.log(`Candidate Facts   : ${candidates.length} queued`);
    console.log(`Pending Reviews   : ${pending.length} awaiting human review`);
    rt.close();
    return;
  }

  if (cmd === 'reindex') {
    const rt = createMemoryRuntime(home, { autoInit: true });
    const res = rt.indexer.sync({ force: true });
    console.log('Reindexed SQLite entity + FTS5 index:', res);
    rt.close();
    return;
  }

  if (cmd === 'consolidate') {
    const rt = createMemoryRuntime(home, { autoInit: true });
    if (flags.prepare) {
      console.log(rt.consolidation.prepareHostPrompt());
    } else {
      const report = rt.consolidation.runConsolidation({ dryRun: Boolean(flags['dry-run']) });
      console.log(JSON.stringify(report, null, 2));
    }
    rt.close();
    return;
  }

  if (cmd === 'review') {
    const rt = createMemoryRuntime(home, { autoInit: true });
    if (typeof flags.approve === 'string') {
      const res = rt.consolidation.approveReview(flags.approve);
      console.log('Approved:', JSON.stringify(res, null, 2));
      rt.close();
      return;
    }
    if (typeof flags.reject === 'string') {
      const res = rt.consolidation.rejectReview(flags.reject);
      console.log('Rejected:', JSON.stringify(res, null, 2));
      rt.close();
      return;
    }

    const pending = rt.store.listPendingReviews();
    if (pending.length === 0) {
      console.log('No pending reviews.');
      rt.close();
      return;
    }

    if (!process.stdin.isTTY) {
      console.log(JSON.stringify(pending, null, 2));
      rt.close();
      return;
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    for (const item of pending) {
      console.log('\n========================================');
      console.log(`Review ID : ${item.id}`);
      console.log(`Action    : ${item.action} | Entity: ${item.entity} (${item.category})`);
      console.log(`Reason    : ${item.reason}`);
      console.log('--- Proposed Body ---');
      console.log(item.proposed_body);
      const ans = (await rl.question('\nDecision [a=approve / r=reject / s=skip]: ')).trim().toLowerCase();
      if (ans === 'a') {
        rt.consolidation.approveReview(item.id);
        console.log(`Approved ${item.id}`);
      } else if (ans === 'r') {
        rt.consolidation.rejectReview(item.id);
        console.log(`Rejected ${item.id}`);
      } else {
        console.log(`Skipped ${item.id}`);
      }
    }
    rl.close();
    rt.close();
    return;
  }

  if (cmd === 'fact') {
    const sub = positional[0] || 'list';
    const rt = createMemoryRuntime(home, { autoInit: true });
    if (sub === 'list') {
      const facts = rt.store.listFacts({ includeInactive: Boolean(flags.all) });
      for (const f of facts) {
        console.log(`- [${f.status}] ${f.id} | ${f.entity} (${f.category}, v${f.version}) -> ${f.filePath}`);
      }
    } else if (sub === 'add') {
      if (!flags.entity || !flags.statement) {
        console.error('Missing required flags: --entity and --statement');
        process.exitCode = 1;
      } else {
        const saved = rt.store.saveFact(
          {
            entity: String(flags.entity),
            category: String(flags.category || 'general'),
            aliases: flags.aliases ? String(flags.aliases).split(',').map((s) => s.trim()).filter(Boolean) : [],
            related_tables: flags.tables
              ? String(flags.tables).split(',').map((s) => s.trim()).filter(Boolean)
              : [],
            evidence: [
              {
                tier: 1,
                type: 'user_confirmed',
                ref: 'cli:mem_fact_add',
                verified_at: new Date().toISOString().slice(0, 10),
              },
            ],
            body: `## 定义与事实\n- ${flags.statement}\n`,
          },
          { commitMessage: `fact: add ${flags.entity} via CLI` },
        );
        rt.indexer.sync();
        console.log('Saved fact:', saved.id, '->', saved.filePath);
      }
    }
    rt.close();
    return;
  }

  if (cmd === 'search-threads' || cmd === 'read-thread') {
    const rt = createMemoryRuntime(home, { autoInit: true });
    try {
      const result = executeMcpTool(rt, cmd.replaceAll('-', '_'), {
        repo_root: typeof flags.repo === 'string' ? flags.repo : process.cwd(),
        git_branch: typeof flags.branch === 'string' ? flags.branch : '',
        query: positional.join(' '),
        thread_id: cmd === 'read-thread' ? positional[0] : undefined,
        limit: typeof flags.limit === 'string' ? Number(flags.limit) : 5,
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.found === false) process.exitCode = 1;
    } finally {
      rt.close();
    }
    return;
  }

  if (cmd === 'lookup') {
    const query = positional.join(' ');
    const rt = createMemoryRuntime(home, { autoInit: true });
    const routed = rt.router.routePromptContext({
      cwd: process.cwd(),
      userInput: query,
      includeProgressIndex: Boolean(flags['with-progress']),
    });
    console.log(JSON.stringify(routed, null, 2));
    rt.close();
    return;
  }

  if (cmd === 'recap') {
    const rt = createMemoryRuntime(home, { autoInit: true });
    const timeline = rt.getWorkTimeline({
      days: flags.days ? Number(flags.days) : 60,
      startDate: typeof flags.from === 'string' ? flags.from : '',
      endDate: typeof flags.to === 'string' ? flags.to : '',
      repoFilter: typeof flags.repo === 'string' ? flags.repo : '',
      domain: typeof flags.domain === 'string' ? flags.domain : '',
      includeTemp: Boolean(flags['include-temp']),
    });
    if (flags.json) {
      console.log(JSON.stringify(timeline, null, 2));
    } else {
      console.log(timeline.recap_markdown);
    }
    rt.close();
    return;
  }

  // -------------------- ANTIGRAVITY HOOK COMMANDS (HTTP-first, local fallback) --------------------
  if (cmd === 'hook-session-start') {
    const raw = await readStdinAll();
    const input = raw ? JSON.parse(raw) : {};
    const cwd = input.workspacePaths?.[0] || input.cwd || 'global';
    const includeProtocol = Boolean(
      flags['with-protocol'] ||
        process.env.AGENT_MEMORY_INCLUDE_PROTOCOL === '1' ||
        input.includeProtocol ||
        input.include_protocol,
    );
    const agentName =
      (typeof flags['agent-name'] === 'string' && flags['agent-name']) ||
      process.env.AGENT_MEMORY_AGENT_NAME ||
      input.agentName ||
      input.agent_name ||
      '';
    const rt = createMemoryRuntime(home, { autoInit: true });
    const resp =
      (await tryLocalHttp(rt.config, '/v1/session-start', {
        cwd,
        include_protocol: includeProtocol,
        agent_name: agentName,
      })) ||
      rt.router.buildSessionStartContext({ cwd, includeProtocol, agentName });
    rt.close();

    if (resp?.hasContext && resp.xmlContext) {
      process.stdout.write(
        `${JSON.stringify({
          injectSteps: [{ systemMessage: { systemMessage: resp.xmlContext } }],
        })}\n`,
      );
    } else {
      process.stdout.write('{}\n');
    }
    return;
  }

  if (cmd === 'hook-pre-invocation') {
    const raw = await readStdinAll();
    const input = raw ? JSON.parse(raw) : {};
    const cwd = input.workspacePaths?.[0] || input.cwd || 'global';
    const userInput = input.lastUserInput || '';
    const conversationId = input.conversationId || '';
    const rt = createMemoryRuntime(home, { autoInit: true });

    let resp = await tryLocalHttp(rt.config, '/v1/route-context', {
      cwd,
      conversationId,
      lastUserInput: userInput,
      include_progress_index: false,
    });

    if (!resp) {
      const ctx = resolveRepoContext(cwd);
      const diffFp = getWorkspaceDiffFingerprint(ctx.repoRoot);
      const { isNewPrompt } = rt.sessionState.recordPrompt(conversationId, {
        repoRoot: ctx.repoRoot,
        gitBranch: ctx.branch,
        repoKey: ctx.repoKey,
        branchSlug: ctx.branchSlug,
        userPrompt: userInput,
        diffFp,
      });
      resp = isNewPrompt
        ? rt.router.routePromptContext({
            cwd: ctx.repoRoot,
            repoRoot: ctx.repoRoot,
            branch: ctx.branch,
            userInput,
            includeProgressIndex: false,
          })
        : { hasContext: false, xmlContext: '' };
    }
    rt.close();

    if (resp?.hasContext && resp.xmlContext) {
      process.stdout.write(
        `${JSON.stringify({
          injectSteps: [{ systemMessage: { systemMessage: resp.xmlContext } }],
          terminationBehavior: '',
        })}\n`,
      );
    } else {
      process.stdout.write('{}\n');
    }
    return;
  }

  if (cmd === 'hook-stop-gate') {
    const raw = await readStdinAll();
    const input = raw ? JSON.parse(raw) : {};

    // Never block on errors, cancellations, or second-pass continuations.
    if (input.continuationActive || (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL')) {
      process.stdout.write('{}\n');
      return;
    }

    const cwd = input.workspacePaths?.[0] || input.cwd || 'global';
    const { hasSubstantiveTools: hasTools } = inspectCurrentTurnTranscript(
      input.transcriptPath,
    );
    const rt = createMemoryRuntime(home, { autoInit: true });

    let decision = await tryLocalHttp(rt.config, '/v1/stop-check', {
      cwd,
      conversationId: input.conversationId || '',
      continuationActive: Boolean(input.continuationActive),
      has_substantive_tools: hasTools,
    });

    if (!decision) {
      const ctx = resolveRepoContext(cwd);
      decision = rt.sessionState.evaluateStopGate({
        conversationId: input.conversationId || '',
        repoKey: ctx.repoKey,
        branchSlug: ctx.branchSlug,
        currentDiffFp: getWorkspaceDiffFingerprint(ctx.repoRoot),
        hasSubstantiveTranscriptTools: hasTools,
        continuationActive: Boolean(input.continuationActive),
      });
    }
    rt.close();

    if (decision?.shouldBlock) {
      process.stdout.write(
        `${JSON.stringify({
          decision: 'continue',
          reason:
            '检测到本轮有实质代码修改或工具执行，但尚未同步短期记忆。请先调用 agent-memory 的 commit_turn_memory 工具：显式传入 repo_root（无工作区传 "global"）与 domain（work/learning/exploration），在 spec_sections 中按章节增量更新《当前最新完整说明书》（确保下一个 Agent 能完整看懂最新全貌），并用通俗简体中文更新三栏里程碑与避坑记录后再结束回复。',
        })}\n`,
      );
    } else {
      process.stdout.write('{}\n');
    }
    return;
  }

  // -------------------- CODEX HOOK COMMANDS (HTTP-first, local fallback) --------------------
  if (cmd === 'codex-hook-session-start') {
    const raw = await readStdinAll();
    const input = raw ? JSON.parse(raw) : {};
    const cwd = input.cwd || 'global';
    const includeProtocol = Boolean(
      flags['with-protocol'] ||
        process.env.AGENT_MEMORY_INCLUDE_PROTOCOL === '1' ||
        input.includeProtocol ||
        input.include_protocol,
    );
    const rt = createMemoryRuntime(home, { autoInit: true });
    const resp =
      (await tryLocalHttp(rt.config, '/v1/session-start', {
        cwd,
        include_protocol: includeProtocol,
        agent_name: 'codex',
      })) ||
      rt.router.buildSessionStartContext({ cwd, includeProtocol, agentName: 'codex' });
    rt.close();

    if (resp?.hasContext && resp.xmlContext) {
      process.stdout.write(
        `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: resp.xmlContext,
          },
        })}\n`,
      );
    } else {
      process.stdout.write('{}\n');
    }
    return;
  }

  if (cmd === 'codex-hook-user-prompt-submit') {
    const raw = await readStdinAll();
    const input = raw ? JSON.parse(raw) : {};
    const cwd = input.cwd || 'global';
    const userInput = input.prompt || input.user_prompt || '';
    const sessionId = input.session_id || input.conversationId || '';
    const rt = createMemoryRuntime(home, { autoInit: true });

    let resp = await tryLocalHttp(rt.config, '/v1/route-context', {
      cwd,
      conversationId: sessionId,
      lastUserInput: userInput,
      include_progress_index: false,
    });

    if (!resp) {
      const ctx = resolveRepoContext(cwd);
      const diffFp = getWorkspaceDiffFingerprint(ctx.repoRoot);
      const { isNewPrompt } = rt.sessionState.recordPrompt(sessionId, {
        repoRoot: ctx.repoRoot,
        gitBranch: ctx.branch,
        repoKey: ctx.repoKey,
        branchSlug: ctx.branchSlug,
        userPrompt: userInput,
        diffFp,
      });
      resp = isNewPrompt
        ? rt.router.routePromptContext({
            cwd: ctx.repoRoot,
            repoRoot: ctx.repoRoot,
            branch: ctx.branch,
            userInput,
            includeProgressIndex: false,
          })
        : { hasContext: false, xmlContext: '' };
    }
    rt.close();

    if (resp?.hasContext && resp.xmlContext) {
      process.stdout.write(
        `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: resp.xmlContext,
          },
        })}\n`,
      );
    } else {
      process.stdout.write('{}\n');
    }
    return;
  }

  if (cmd === 'codex-hook-stop-gate') {
    const raw = await readStdinAll();
    const input = raw ? JSON.parse(raw) : {};

    // Prevent infinite loops when already continuing from a previous Stop hook block.
    if (input.stop_hook_active) {
      process.stdout.write('{}\n');
      return;
    }

    const cwd = input.cwd || 'global';
    const sessionId = input.session_id || '';
    const { hasSubstantiveTools: hasTools } = inspectCurrentTurnTranscript(
      input.transcript_path,
      input.turn_id || '',
    );

    const rt = createMemoryRuntime(home, { autoInit: true });
    let decision = await tryLocalHttp(rt.config, '/v1/stop-check', {
      cwd,
      conversationId: sessionId,
      continuationActive: Boolean(input.stop_hook_active),
      has_substantive_tools: hasTools,
    });

    if (!decision) {
      const ctx = resolveRepoContext(cwd);
      decision = rt.sessionState.evaluateStopGate({
        conversationId: sessionId,
        repoKey: ctx.repoKey,
        branchSlug: ctx.branchSlug,
        currentDiffFp: getWorkspaceDiffFingerprint(ctx.repoRoot),
        hasSubstantiveTranscriptTools: hasTools,
        continuationActive: Boolean(input.stop_hook_active),
      });
    }
    rt.close();

    if (decision?.shouldBlock) {
      process.stdout.write(
        `${JSON.stringify({
          decision: 'block',
          reason:
            '检测到本轮有实质代码修改或工具执行，但尚未同步短期记忆。请先调用 agent-memory 的 commit_turn_memory 工具：显式传入 repo_root（无工作区传 "global"）、agent_name="codex" 与 domain（work/learning/exploration），在 spec_sections 中按章节增量更新《当前最新完整说明书》（确保下一个 Agent 能完整看懂最新全貌），并用通俗简体中文更新三栏里程碑与避坑记录后再结束回复。',
        })}\n`,
      );
    } else {
      process.stdout.write('{}\n');
    }
    return;
  }

  console.error(`Unknown command: ${cmd}. Run "mem help" for usage.`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[mem error] ${err.message}`);
  process.exitCode = 1;
});
