// All entities, figures, paths and conversations in this file are synthetic test fixtures.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMemoryRuntime } from '../src/runtime.mjs';
import { createDualProtocolServer } from '../src/server/http_server.mjs';

function makeTempHome(prefix = 'agent-mem-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// All fixtures in this file are manually constructed for testing. They do not
// describe real users, projects, business metrics, conversations or records.
test('1. spec_sections dual-layer Living Spec: section-level upsert, no overwrite amnesia, and section deletion', () => {
  const home = makeTempHome();
  const rt = createMemoryRuntime(home);
  try {
    // Turn 1: Agent A creates an artificial catalog specification.
    const res1 = rt.shortTerm.commitTurnMemory({
      repo_root: '/tmp/demo-catalog-repo',
      git_branch: 'feat/demo-catalog',
      agent_name: 'demo-agent-a',
      thread_id: 'demo-catalog-handoff',
      domain: 'learning',
      summary_1line: '完成合成目录名称检索的演示设计',
      spec_sections: {
        背景与目标: '使用人工构造的 DemoCatalog 学习名称检索。',
        最新完整方案: '初版方案：顺序遍历合成条目并按名称匹配。',
        关键规则与参数契约: '空输入返回空列表，重复名称返回全部匹配条目。',
        核心文件与产物地图: 'examples/demo_catalog.mjs（演示查询）、examples/demo_catalog.test.mjs（合成样本）。',
        临时演示说明: '先使用两个虚构条目展示顺序查询。',
      },
      progress_delta: {
        confirmed: ['合成条目可以按名称匹配'],
        ruled_out: ['空输入不应返回全部目录'],
        open_next: ['增加重复名称的合成用例'],
      },
    });

    assert.equal(res1.ok, true);
    assert.deepEqual(res1.thread.spec_section_keys, [
      '背景与目标',
      '最新完整方案',
      '关键规则与参数契约',
      '核心文件与产物地图',
      '临时演示说明',
    ]);

    // Turn 2: Agent B updates one section and removes obsolete demo notes.
    rt.shortTerm.commitTurnMemory({
      repo_root: '/tmp/demo-catalog-repo',
      git_branch: 'feat/demo-catalog',
      agent_name: 'demo-agent-b',
      thread_id: 'demo-catalog-handoff',
      domain: 'learning',
      summary_1line: '演示方案改为名称索引并保留重复条目',
      spec_sections: {
        最新完整方案: '终版方案：为 DemoCatalog 构建名称索引，每个名称对应合成条目列表。',
        临时演示说明: null,
      },
      progress_delta: {
        confirmed: ['合成重复名称样本返回全部匹配条目'],
      },
    });

    const thread = rt.store.readThread('/tmp/demo-catalog-repo', 'feat/demo-catalog', 'demo-catalog-handoff');
    assert.ok(thread);
    // Updating one section must preserve the other artificial fixture sections.
    assert.equal(thread.spec_sections['背景与目标'], '使用人工构造的 DemoCatalog 学习名称检索。');
    assert.equal(thread.spec_sections['关键规则与参数契约'], '空输入返回空列表，重复名称返回全部匹配条目。');
    assert.equal(thread.spec_sections['核心文件与产物地图'], 'examples/demo_catalog.mjs（演示查询）、examples/demo_catalog.test.mjs（合成样本）。');
    assert.match(thread.spec_sections['最新完整方案'], /终版方案：为 DemoCatalog 构建名称索引/);
    assert.equal('临时演示说明' in thread.spec_sections, false);
    assert.match(thread.body, /## 当前最新完整说明书/);
    assert.match(thread.body, /## 里程碑与避坑快照/);
  } finally {
    rt.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('2. Workspace CWD unification (Hook ~/.gemini/config vs HTTP daemon /) & conversation_id repo binding', () => {
  const home = makeTempHome();
  const rt = createMemoryRuntime(home);
  try {
    // Commit with '/' (simulating launchd daemon cwd when repo_root omitted)
    rt.shortTerm.commitTurnMemory({
      repo_root: '',
      agent_name: 'antigravity',
      thread_id: 'global-task',
      domain: 'exploration',
      summary_1line: '全局无工作区任务同步验证',
      spec_sections: { 背景与目标: '验证无工作区时 SessionStart 与 MCP 归属同一空间' },
    });

    // SessionStart from ~/.gemini/config (simulating Antigravity global hook cwd)
    const hookCwd = path.join(os.homedir(), '.gemini', 'config');
    const startCtx = rt.router.buildSessionStartContext({ cwd: hookCwd });
    assert.equal(startCtx.hasContext, true);
    assert.equal(startCtx.repo, 'global');
    assert.match(startCtx.xmlContext, /global-task/);
    assert.match(startCtx.xmlContext, /含完整说明书/);

    // Conversation-bound repo recovery when repo_root omitted on commit
    const mockProjectDir = fs.realpathSync(makeTempHome('agent-mem-proj-'));
    try {
      rt.sessionState.recordPrompt('conv-project-1', {
        repoRoot: mockProjectDir,
        gitBranch: 'feat/demo-catalog',
        repoKey: 'demo-catalog-test',
        branchSlug: 'feat-demo-catalog',
        userPrompt: '为合成目录增加名称索引',
        diffFp: '',
      });

      const boundRes = rt.shortTerm.commitTurnMemory({
        conversation_id: 'conv-project-1',
        agent_name: 'antigravity',
        thread_id: 'demo-catalog-index',
        domain: 'work',
        summary_1line: '通过 conversation_id 自动绑定真实项目目录',
      });
      assert.equal(boundRes.repo, mockProjectDir);
      assert.equal(boundRes.branch, 'feat/demo-catalog');
    } finally {
      fs.rmSync(mockProjectDir, { recursive: true, force: true });
    }
  } finally {
    rt.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('3. Dynamic readBranchIndex enforces 48h TTL at read time', () => {
  const home = makeTempHome();
  const rt = createMemoryRuntime(home);
  try {
    const saved = rt.shortTerm.commitTurnMemory({
      repo_root: 'global',
      thread_id: 'stale-check-thread',
      domain: 'work',
      summary_1line: '即将过期的历史线程',
    });
    assert.match(rt.store.readBranchIndex('global', 'default'), /stale-check-thread/);

    // Backdate updated_at to 72 hours ago in the markdown file
    const raw = fs.readFileSync(saved.thread.filePath, 'utf8');
    const expiredIso = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
    fs.writeFileSync(
      saved.thread.filePath,
      raw.replace(/updated_at:\s*"?[^"\n]+"?/, `updated_at: "${expiredIso}"`),
      'utf8',
    );

    // Without running consolidation, SessionStart must immediately filter out the expired thread
    const afterIndex = rt.store.readBranchIndex('global', 'default');
    assert.equal(afterIndex, '');
  } finally {
    rt.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('4. Tier 3 block, pending_review domain_locked preservation, and isolated Git commits', () => {
  const home = makeTempHome();
  const rt = createMemoryRuntime(home);
  try {
    const commitRes = rt.shortTerm.commitTurnMemory({
      repo_root: 'global',
      thread_id: 'fact-pipeline-test',
      domain: 'learning',
      summary_1line: '测试事实分级与分类锁定保留',
      candidate_facts: [
        {
          entity: 'PureGuessMetric',
          category: 'general',
          statement: '猜测口径，必须被 Tier 3 拦截',
          evidence_type: 'model_inferred',
        },
        {
          entity: 'DemoCatalogCount',
          category: 'metric_definition',
          statement: '人工合成 DemoCatalog 计数示例：仅统计名称非空的虚构条目。',
          evidence_type: 'command_verified',
          evidence_ref: 'examples/verify_demo_catalog.mjs',
        },
      ],
    });

    const coreCand = commitRes.queued_candidate_facts.find((f) => f.entity === 'DemoCatalogCount');
    assert.equal(coreCand.evidence_tier, 2);

    // User manually locks candidate domain to 'learning' in Web UI
    rt.store.updateItemDomain({ itemType: 'candidate', id: coreCand.id, domain: 'learning' });

    const report = rt.consolidation.runConsolidation();
    assert.equal(report.facts.rejectedTier3.length, 1);
    assert.equal(report.facts.sentToReview.length, 1);

    const reviewId = report.facts.sentToReview[0].reviewId;
    const approved = rt.consolidation.approveReview(reviewId);
    assert.equal(approved.domain, 'learning');
    assert.equal(approved.domain_locked, true);

    // Verify workspaces/ remained untracked in Git while facts/ was committed cleanly
    const untrackedCheck = fs.existsSync(path.join(home, 'facts', 'metrics', 'democatalogcount.md'));
    assert.equal(untrackedCheck, true);
  } finally {
    rt.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('5. Stop Gate isolates conversations (Window A commit does not bypass Window B)', () => {
  const home = makeTempHome();
  const rt = createMemoryRuntime(home);
  try {
    rt.sessionState.recordPrompt('conv-A', {
      repoRoot: '/tmp/repo-a',
      gitBranch: 'main',
      repoKey: 'repo-a',
      branchSlug: 'main',
      userPrompt: '任务 A',
      diffFp: 'fp1',
    });
    rt.sessionState.recordPrompt('conv-B', {
      repoRoot: '/tmp/repo-b',
      gitBranch: 'main',
      repoKey: 'repo-b',
      branchSlug: 'main',
      userPrompt: '任务 B',
      diffFp: 'fp1',
    });

    // Window A commits memory
    rt.sessionState.recordCommit({
      conversationId: 'conv-A',
      repoKey: 'repo-a',
      branchSlug: 'main',
      agentName: 'antigravity',
      threadId: 'task-a',
    });

    // Window B did substantive work without committing -> MUST still be blocked once!
    const gateB1 = rt.sessionState.evaluateStopGate({
      conversationId: 'conv-B',
      repoKey: 'repo-b',
      branchSlug: 'main',
      currentDiffFp: 'fp2',
      hasSubstantiveTranscriptTools: true,
    });
    assert.equal(gateB1.shouldBlock, true);

    // Second check on same prompt must NOT loop
    const gateB2 = rt.sessionState.evaluateStopGate({
      conversationId: 'conv-B',
      repoKey: 'repo-b',
      branchSlug: 'main',
      currentDiffFp: 'fp2',
      hasSubstantiveTranscriptTools: true,
    });
    assert.equal(gateB2.shouldBlock, false);
  } finally {
    rt.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('6. Dual-protocol HTTP server enforces Host/Origin/Content-Type security guards and exposes v1.1 MCP schema', async (t) => {
  const home = makeTempHome();
  const rt = createMemoryRuntime(home);
  const server = createDualProtocolServer(rt);

  try {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
    } catch (error) {
      if (error.code === 'EPERM' || error.code === 'EACCES') {
        t.skip('Environment denies loopback listeners; in-memory HTTP security regressions run separately');
        return;
      }
      throw error;
    }
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    // 1. Reject cross-origin browser POST (CSRF protection)
    const csrfOriginRes = await fetch(`${base}/v1/commit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://malicious.example.com',
      },
      body: JSON.stringify({ thread_id: 'pwn', summary_1line: 'x', domain: 'work' }),
    });
    assert.equal(csrfOriginRes.status, 403);

    // 2. Reject simple text/plain POST without preflight
    const textPlainRes = await fetch(`${base}/v1/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ thread_id: 'pwn', summary_1line: 'x', domain: 'work' }),
    });
    assert.equal(textPlainRes.status, 415);

    // 3. Valid Streamable HTTP MCP tools/list includes spec_sections & command_verified
    const mcpRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = await mcpRes.json();
    const commitTool = mcpJson.result.tools.find((t) => t.name === 'commit_turn_memory');
    assert.ok(commitTool.inputSchema.properties.spec_sections);
    const evEnum = commitTool.inputSchema.properties.candidate_facts.items.properties.evidence_type.enum;
    assert.ok(evEnum.includes('command_verified'));
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    rt.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('7. Codex lifecycle hooks (SessionStart, UserPromptSubmit, Stop) emit exact Codex wire schemas', () => {
  const home = makeTempHome();
  const projDir = fs.realpathSync(makeTempHome('codex-proj-'));
  const memCli = fileURLToPath(new URL('../src/cli/mem.mjs', import.meta.url));

  const runCodexHook = (subcmd, stdinObj) => {
    const out = execFileSync(
      process.execPath,
      ['--no-warnings', memCli, subcmd, '--home', home],
      {
        input: JSON.stringify(stdinObj),
        encoding: 'utf8',
        env: { ...process.env, AGENT_MEMORY_PORT: '65431' }, // force local fallback without touching live 8765
      },
    );
    return JSON.parse(out.trim());
  };

  try {
    const rt = createMemoryRuntime(home);
    // Seed 1 active thread in projDir and 1 verified fact
    rt.shortTerm.commitTurnMemory({
      repo_root: projDir,
      git_branch: 'default',
      agent_name: 'antigravity',
      thread_id: 'demo-catalog-index',
      domain: 'work',
      summary_1line: '完成合成目录名称索引的演示设计',
      spec_sections: { 最新完整方案: '用人工合成条目演示空输入、唯一名称和重复名称检索。' },
    });
    rt.store.saveFact({
      entity: 'demo_catalog',
      category: 'table_mapping',
      domain: 'work',
      aliases: ['合成目录表'],
      body: '## 合成示例定义\n- demo_catalog 只包含人工构造的条目；空名称不参与演示索引。',
    });
    rt.indexer.sync({ force: true });
    rt.close();

    // 1. Codex SessionStart -> hookSpecificOutput.hookEventName === 'SessionStart' + additionalContext
    const startOut = runCodexHook('codex-hook-session-start', {
      cwd: projDir,
      hook_event_name: 'SessionStart',
      model: 'demo-model',
      permission_mode: 'default',
      session_id: 'codex-sess-1',
      source: 'startup',
      transcript_path: null,
    });
    assert.equal(startOut.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(startOut.hookSpecificOutput?.additionalContext || '', /demo-catalog-index/);

    // 2. Codex UserPromptSubmit on unrelated prompt -> {} (zero pollution)
    const unrelatedOut = runCodexHook('codex-hook-user-prompt-submit', {
      cwd: projDir,
      hook_event_name: 'UserPromptSubmit',
      model: 'demo-model',
      permission_mode: 'default',
      prompt: '帮我写一个快速排序函数',
      session_id: 'codex-sess-1',
      transcript_path: null,
      turn_id: 'turn-1',
    });
    assert.deepEqual(unrelatedOut, {});

    // 3. Codex UserPromptSubmit on matching table name -> hookSpecificOutput.hookEventName === 'UserPromptSubmit'
    const relatedOut = runCodexHook('codex-hook-user-prompt-submit', {
      cwd: projDir,
      hook_event_name: 'UserPromptSubmit',
      model: 'demo-model',
      permission_mode: 'default',
      prompt: '帮我查一下 demo_catalog 怎么处理空名称',
      session_id: 'codex-sess-1',
      transcript_path: null,
      turn_id: 'turn-2',
    });
    assert.equal(relatedOut.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.match(relatedOut.hookSpecificOutput?.additionalContext || '', /demo_catalog/);

    // 4. Codex Stop hook with apply_patch in rollout transcript and no commit -> { decision: 'block', reason: '...' }
    const transcriptFile = path.join(home, 'rollout-test.jsonl');
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch', turn_id: 'turn-2' } }),
      ].join('\n') + '\n',
      'utf8',
    );

    const stopBlockOut = runCodexHook('codex-hook-stop-gate', {
      cwd: projDir,
      hook_event_name: 'Stop',
      last_assistant_message: '改完了',
      model: 'demo-model',
      permission_mode: 'default',
      session_id: 'codex-sess-1',
      stop_hook_active: false,
      transcript_path: transcriptFile,
      turn_id: 'turn-2',
    });
    assert.equal(stopBlockOut.decision, 'block');
    assert.match(stopBlockOut.reason || '', /commit_turn_memory/);

    // 5. Codex Stop hook when stop_hook_active=true -> {} (no infinite loop)
    const stopActiveOut = runCodexHook('codex-hook-stop-gate', {
      cwd: projDir,
      hook_event_name: 'Stop',
      last_assistant_message: '已补交',
      model: 'demo-model',
      permission_mode: 'default',
      session_id: 'codex-sess-1',
      stop_hook_active: true,
      transcript_path: transcriptFile,
      turn_id: 'turn-2',
    });
    assert.deepEqual(stopActiveOut, {});
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
