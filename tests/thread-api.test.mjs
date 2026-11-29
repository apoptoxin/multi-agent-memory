// All tasks, paths and conversations here are synthetic; no real memory is read.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveRepoContext } from '../src/utils/git.mjs';
import { createMemoryRuntime } from '../src/runtime.mjs';
import { createDualProtocolServer } from '../src/server/http_server.mjs';
import { handleMcpMessage } from '../src/server/mcp_protocol.mjs';
import { executeMcpTool, MCP_TOOLS } from '../src/server/tools.mjs';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-api-test-'));
  const runtime = createMemoryRuntime(home);
  t.after(() => { runtime.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const scope = { repo_root: '/tmp/synthetic-thread-api', git_branch: 'main' };
  const payload = {
    ...scope, thread_id: 'catalog-name-lookup', summary_1line: '合成目录名称检索支持重复名称',
    domain: 'learning', spec_sections: { 关键约定: '重复名称返回全部匹配条目。' },
    progress_delta: { confirmed: ['名称索引已实现'], open_next: ['补齐边界测试'] },
  };
  assert.equal(runtime.shortTerm.commitTurnMemory(payload).ok, true);
  const ctx = resolveRepoContext(scope.repo_root, scope.git_branch);
  runtime.store.archiveThread(ctx.repoKey, ctx.branchSlug, payload.thread_id);
  return { home, runtime, scope, payload };
}

async function post(runtime, endpoint, body) {
  const server = createDualProtocolServer(runtime);
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, {
    method: 'POST', url: endpoint,
    headers: { host: '127.0.0.1:8765', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1', localPort: 8765 },
  });
  req.rawHeaders = Object.entries(req.headers).flat();
  let status, response;
  const res = {
    setHeader() {},
    writeHead(code) { status = code; },
    end(value) { response = JSON.parse(value); },
  };
  await server.listeners('request')[0](req, res);
  assert.equal(status, 200);
  return response;
}

test('REST search/read discovers archived work and commit resumes the same record', async (t) => {
  const { runtime, scope, payload } = fixture(t);
  const search = await post(runtime, '/v1/search-threads', { ...scope, query: payload.summary_1line });
  assert.equal(search.count, 1);
  assert.equal(search.threads[0].thread_id, payload.thread_id);
  assert.equal(search.threads[0].source, 'archived');
  const read = await post(runtime, '/v1/read-thread', { ...scope, thread_id: payload.thread_id });
  assert.equal(read.found, true);
  assert.deepEqual(read.thread.spec_sections, payload.spec_sections);
  assert.equal(runtime.store.listAllWorkspaceThreads().length, 0, 'search/read are read-only');
  const commit = await post(runtime, '/v1/commit', {
    ...scope, thread_id: payload.thread_id, summary_1line: '合成目录检索边界测试通过', domain: 'learning',
    progress_delta: { confirmed: ['边界测试通过'] },
  });
  assert.equal(commit.ok, true);
  const restored = executeMcpTool(runtime, 'read_thread', { ...scope, thread_id: payload.thread_id }).thread;
  assert.deepEqual(restored.spec_sections, payload.spec_sections);
  assert.equal(restored.created_at, read.thread.created_at);
  assert.equal(runtime.store.listAllWorkspaceThreads().length, 1);
});

test('MCP uses conversation scope, rejects cross-scope reads, and reports duplicate creation as an error', (t) => {
  const { runtime, scope, payload } = fixture(t);
  runtime.sessionState.recordPrompt('synthetic-thread-session', {
    repoRoot: scope.repo_root, gitBranch: scope.git_branch,
    repoKey: 'synthetic', branchSlug: 'main', userPrompt: '继续目录检索', diffFp: '',
  });
  const args = { conversation_id: 'synthetic-thread-session', thread_id: payload.thread_id };
  assert.equal(executeMcpTool(runtime, 'read_thread', args).found, true);
  assert.equal(executeMcpTool(runtime, 'search_threads', args).count, 1);
  for (const wrong of [{ ...scope, git_branch: 'other' }, { ...scope, repo_root: '/tmp/other-synthetic-project' }]) {
    assert.equal(executeMcpTool(runtime, 'read_thread', { ...wrong, thread_id: payload.thread_id }).found, false);
    assert.equal(executeMcpTool(runtime, 'search_threads', { ...wrong, query: payload.summary_1line }).count, 0);
  }
  const message = handleMcpMessage(runtime, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'commit_turn_memory', arguments: { ...payload, thread_id: 'accidental-new-id' } },
  });
  assert.equal(message.result.isError, true);
  assert.equal(JSON.parse(message.result.content[0].text).error, 'thread_resolution_required');
  assert.equal(runtime.store.listAllWorkspaceThreads().length, 0);
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'search_threads'));
});

test('CLI searches and reads archived records using explicit project scope', (t) => {
  const { home, scope, payload } = fixture(t);
  const cli = fileURLToPath(new URL('../src/cli/mem.mjs', import.meta.url));
  const run = (command, input) => JSON.parse(execFileSync(process.execPath, [
    '--no-warnings', cli, command, input, '--home', home, '--repo', scope.repo_root, '--branch', scope.git_branch,
  ], { encoding: 'utf8' }));
  assert.equal(run('search-threads', payload.summary_1line).threads[0].thread_id, payload.thread_id);
  assert.deepEqual(run('read-thread', payload.thread_id).thread.spec_sections, payload.spec_sections);
});

test('a rejected commit in a transcript cannot bypass the Stop hook through another conversation', async (t) => {
  const { home, runtime, scope, payload } = fixture(t);
  const ctx = resolveRepoContext(scope.repo_root, scope.git_branch);
  runtime.sessionState.recordPrompt('synthetic-uncommitted-session', {
    repoRoot: ctx.repoRoot, gitBranch: ctx.branch, repoKey: ctx.repoKey, branchSlug: ctx.branchSlug,
    userPrompt: '继续合成目录任务', diffFp: '',
  });
  runtime.sessionState.recordCommit({
    conversationId: 'synthetic-other-session', repoKey: ctx.repoKey, branchSlug: ctx.branchSlug,
    agentName: 'test-agent', threadId: payload.thread_id,
  });
  const rejected = runtime.shortTerm.commitTurnMemory({
    ...payload, thread_id: 'wrong-new-id', conversation_id: 'synthetic-uncommitted-session',
  });
  assert.equal(rejected.error, 'thread_resolution_required');
  assert.equal(runtime.sessionState.evaluateStopGate({
    conversationId: 'synthetic-uncommitted-session', repoKey: ctx.repoKey, branchSlug: ctx.branchSlug,
    currentDiffFp: '', hasSubstantiveTranscriptTools: true,
  }).shouldBlock, true, 'a different conversation in the same branch cannot satisfy this turn');
  const transcript = path.join(home, 'synthetic-transcript.jsonl');
  fs.writeFileSync(transcript, [
    { role: 'user', content: '继续合成目录任务' },
    { name: 'apply_patch', arguments: 'synthetic edit' },
    { name: 'commit_turn_memory', output: rejected },
  ].map(row => JSON.stringify(row)).join('\n'));
  const server = createDualProtocolServer(runtime);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const cli = fileURLToPath(new URL('../src/cli/mem.mjs', import.meta.url));
    for (const kind of ['codex-hook-stop-gate', 'hook-stop-gate']) {
      // Reset the prompt so each host gets one independent reminder.
      runtime.sessionState.recordPrompt('synthetic-uncommitted-session', {
        repoRoot: ctx.repoRoot, gitBranch: ctx.branch, repoKey: ctx.repoKey, branchSlug: ctx.branchSlug,
        userPrompt: kind, diffFp: '',
      });
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--no-warnings', cli, kind, '--home', home], {
          env: { ...process.env, AGENT_MEMORY_PORT: String(server.address().port), AGENT_MEMORY_HOST: '127.0.0.1' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.resume();
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error('Synthetic hook failed')));
        child.stdin.end(JSON.stringify({
          cwd: scope.repo_root, workspacePaths: [scope.repo_root],
          session_id: 'synthetic-uncommitted-session', conversationId: 'synthetic-uncommitted-session',
          transcript_path: transcript, transcriptPath: transcript,
        }));
      });
      assert.equal(result.decision, kind.startsWith('codex') ? 'block' : 'continue');
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
