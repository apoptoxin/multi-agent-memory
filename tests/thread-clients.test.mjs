import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentMemoryClient } from '../integrations/custom-agent/ts_client.mjs';

// All data is synthetic. The transport is mocked; no local server is contacted.
const candidate = { thread_id: 'demo-catalog', summary_1line: '合成目录字段检查' };
const thread = { ...candidate, spec_sections: { 最新完整方案: '使用合成目录条目验证交接' } };
const conflict = { ok: false, error: 'thread_resolution_required', candidates: [candidate] };

async function withTransport(handler, run) {
  const original = http.request;
  const requests = [];
  http.request = (url, options, callback) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = (body) => {
      const request = { path: url.pathname, payload: JSON.parse(body) };
      requests.push(request);
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.destroy = () => {};
        callback(res);
        res.emit('data', Buffer.from(JSON.stringify(handler(request))));
        res.emit('end');
      });
    };
    return req;
  };
  try { await run(requests); }
  finally { http.request = original; }
}

test('Node thread search and read preserve scope and never implicitly write or select', async () => {
  await withTransport(({ path }) => path === '/v1/search-threads'
    ? { query: '合成目录', count: 1, threads: [candidate] }
    : { found: true, thread }, async (requests) => {
    const client = new AgentMemoryClient({ agentName: 'demo-agent' });
    const scope = { repoRoot: 'global', gitBranch: 'demo', conversationId: 'demo-conversation' };
    const found = await client.searchThreads({
      ...scope, query: '合成目录', threadId: 'demo-catalog', touchedFiles: ['examples/demo_catalog.py'], limit: 3,
    });
    assert.deepEqual(found, { query: '合成目录', count: 1, threads: [candidate] });
    assert.deepEqual(requests[0], {
      path: '/v1/search-threads', payload: {
        repo_root: 'global', git_branch: 'demo', conversation_id: 'demo-conversation',
        query: '合成目录', thread_id: 'demo-catalog', touched_files: ['examples/demo_catalog.py'], limit: 3,
      },
    });
    assert.deepEqual(await client.readThread({ ...scope, threadId: 'demo-catalog' }), thread);
    assert.deepEqual(requests[1], {
      path: '/v1/read-thread', payload: {
        repo_root: 'global', git_branch: 'demo', conversation_id: 'demo-conversation', thread_id: 'demo-catalog',
      },
    });
    assert.equal(requests.length, 2);
    assert.ok(requests.every(({ path }) => path !== '/v1/commit'));
  });
});

test('Node commit preserves resolution errors and only creates a separate topic explicitly', async () => {
  await withTransport(({ payload }) => payload.new_thread ? { ok: true, thread } : conflict, async (requests) => {
    const client = new AgentMemoryClient();
    const payload = { repo_root: 'global', thread_id: 'demo-other-id', summary_1line: '合成目录字段检查' };
    assert.deepEqual(await client.commitTurn(payload), conflict);
    assert.equal(requests.length, 1, 'a conflict must not trigger an implicit retry');
    assert.equal(requests[0].payload.new_thread, false);
    assert.equal(requests[0].payload.thread_id, 'demo-other-id');
    assert.deepEqual(await client.commitTurn({ ...payload, newThread: true }), { ok: true, thread });
    assert.equal(requests[1].payload.new_thread, true);
    assert.equal('newThread' in requests[1].payload, false);
    assert.deepEqual(await client.commitTurn({ ...payload, new_thread: true }), { ok: true, thread });
    await assert.rejects(() => client.commitTurn({ ...payload, new_thread: 'false' }), TypeError);
    await assert.rejects(() => client.commitTurn({ ...payload, new_thread: false, newThread: true }), TypeError);
    assert.equal(requests.length, 3, 'invalid create flags must not be transmitted');
  });
});

test('Node thread clients preserve empty results and conversation-only lookup scope', async () => {
  let available = true;
  await withTransport(({ path }) => !available ? null : path === '/v1/search-threads'
    ? { query: 'unmatched demo', count: 0, threads: [] }
    : { found: false, thread: null, error: 'thread_not_found' }, async (requests) => {
    const client = new AgentMemoryClient();
    assert.deepEqual(await client.searchThreads({ query: 'unmatched demo', conversationId: 'demo-conversation' }), {
      query: 'unmatched demo', count: 0, threads: [],
    });
    assert.equal('repo_root' in requests[0].payload, false, 'do not override conversation scope with global');
    assert.equal(await client.readThread({ threadId: 'demo-missing', conversationId: 'demo-conversation' }), null);
    available = false;
    assert.equal(await client.searchThreads({ query: 'unmatched demo' }), null, 'outage is not an empty match set');
  });
});

test('Python thread clients preserve scope, complete reads, and unresolved commits', () => {
  const modulePath = fileURLToPath(new URL('../integrations/custom-agent/python_client.py', import.meta.url));
  const script = `
import importlib.util, json, sys, urllib.parse
spec = importlib.util.spec_from_file_location("demo_client", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
candidate = {"thread_id": "demo-catalog", "summary_1line": "synthetic catalog"}
thread = dict(candidate, spec_sections={"plan": "synthetic catalog handoff"})
conflict = {"ok": False, "error": "thread_resolution_required", "candidates": [candidate]}
requests = []
empty = False
class Response:
    status = 200
    def __init__(self, body): self.body = body
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def read(self, limit): return json.dumps(self.body).encode()
class Opener:
    def open(self, req, timeout):
        path = urllib.parse.urlsplit(req.full_url).path
        payload = json.loads(req.data)
        requests.append({"path": path, "payload": payload})
        if path == "/v1/search-threads":
            return Response({"query": payload["query"], "count": 0 if empty else 1, "threads": [] if empty else [candidate]})
        if path == "/v1/read-thread":
            return Response({"found": not empty, "thread": None if empty else thread})
        return Response({"ok": True, "thread": thread} if payload["new_thread"] else conflict)
module.urllib.request.build_opener = lambda *args: Opener()
client = module.AgentMemoryClient(agent_name="demo-agent")
scope = {"repo_root": "global", "git_branch": "demo", "conversation_id": "demo-conversation"}
found = client.search_threads("synthetic catalog", thread_id="demo-catalog", touched_files=["examples/demo_catalog.py"], limit=3, **scope)
assert found == {"query": "synthetic catalog", "count": 1, "threads": [candidate]}
assert requests[0] == {"path": "/v1/search-threads", "payload": dict(scope, query="synthetic catalog", thread_id="demo-catalog", touched_files=["examples/demo_catalog.py"], limit=3)}
assert client.read_thread("demo-catalog", **scope) == thread
assert requests[1] == {"path": "/v1/read-thread", "payload": dict(scope, thread_id="demo-catalog")}
assert len(requests) == 2
result = client.commit_turn(thread_id="demo-other-id", summary_1line="synthetic catalog", **scope)
assert result == conflict
assert len(requests) == 3
assert requests[2]["payload"]["new_thread"] is False
assert requests[2]["payload"]["thread_id"] == "demo-other-id"
assert client.commit_turn(thread_id="demo-other-id", summary_1line="separate synthetic topic", new_thread=True, **scope)["ok"] is True
assert requests[3]["payload"]["new_thread"] is True
try:
    client.commit_turn(thread_id="demo-other-id", summary_1line="synthetic catalog", new_thread="false", **scope)
except TypeError:
    pass
else:
    raise AssertionError("invalid create flag must not be transmitted")
assert len(requests) == 4
empty = True
assert client.read_thread("demo-missing", **scope) is None
assert client.search_threads("unmatched demo", conversation_id="demo-conversation") == {"query": "unmatched demo", "count": 0, "threads": []}
assert requests[-1]["payload"]["repo_root"] is None
client._post = lambda *args: None
assert client.search_threads("unmatched demo") is None
print("python thread contract checks passed")
`;
  assert.match(execFileSync('python3', ['-B', '-c', script, modulePath], { encoding: 'utf8' }), /contract checks passed/);
});
