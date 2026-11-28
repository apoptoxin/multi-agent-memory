import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { localHttpBaseUrl, normalizeLoopbackHost, validatePort } from '../src/config.mjs';
import { createDualProtocolServer } from '../src/server/http_server.mjs';

// Exercise the real HTTP request handler in memory: no socket, running daemon,
// user memory directory, credentials, or external service is used by these tests.
async function request({ method = 'GET', path = '/v1/health', headers = {}, body = '', peer = '127.0.0.1', runtime } = {}) {
  const server = createDualProtocolServer(runtime || {
    indexer: { getStats: () => ({ totalIndexed: 0 }) },
    shortTerm: { commitTurnMemory: (payload) => ({ ok: true, received: payload }) },
  });
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  req.method = method;
  req.url = path;
  req.headers = { host: '127.0.0.1:8765', ...headers };
  req.rawHeaders = Object.entries(req.headers).flat();
  req.socket = { remoteAddress: peer, localPort: 8765 };
  const result = { headers: {}, status: null, body: '' };
  const res = {
    setHeader(name, value) { result.headers[name.toLowerCase()] = value; },
    writeHead(status, responseHeaders = {}) {
      result.status = status;
      for (const [key, value] of Object.entries(responseHeaders)) this.setHeader(key, value);
    },
    end(value = '') { result.body = String(value); },
  };
  await server.listeners('request')[0](req, res);
  return result;
}

test('HTTP accepts loopback native MCP and exact same-origin JSON requests', async () => {
  const health = await request();
  assert.equal(health.status, 200);
  assert.equal(health.headers['cache-control'], 'no-store');
  assert.equal(health.headers['x-frame-options'], 'DENY');
  assert.equal('homeDir' in JSON.parse(health.body), false);
  const mcp = await request({ method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
  assert.equal(mcp.status, 200);
  assert.deepEqual(JSON.parse(mcp.body).result, {});
  const commit = await request({ method: 'POST', path: '/v1/commit', headers: { origin: 'http://127.0.0.1:8765', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json; charset=utf-8' }, body: '{"example":true}' });
  assert.equal(commit.status, 200);
  assert.equal(JSON.parse(commit.body).received.example, true);
});

test('HTTP rejects rebinding, non-loopback peers, cross-origin ports, and malformed hosts', async () => {
  for (const host of ['', 'example.invalid:8765', '127.0.0.1:bad', '127.0.0.1:99999', '127.0.0.1:8766', '127.0.0.1:8765@example.invalid']) {
    assert.equal((await request({ headers: { host } })).status, 403);
  }
  assert.equal((await request({ peer: '192.0.2.10' })).status, 403);
  for (const origin of ['null', 'http://example.invalid', 'http://127.0.0.1:9000', 'http://localhost:8765', 'https://127.0.0.1:8765', 'http://127.0.0.1:8765/']) {
    assert.equal((await request({ headers: { origin } })).status, 403);
  }
  assert.equal((await request({ headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await request({ headers: { 'sec-fetch-site': 'same-site' } })).status, 403);
  assert.equal((await request({ path: 'http://example.invalid/v1/health' })).status, 400);
  assert.equal((await request({ path: '//example.invalid/v1/health' })).status, 400);
  // Bad input must not throw outside the request handler or kill later requests.
  assert.equal((await request()).status, 200);
});

test('HTTP enforces JSON media type and body limits without reflecting request contents', async () => {
  for (const type of ['text/plain', 'application/jsonp', 'application/json-malformed']) {
    assert.equal((await request({ method: 'POST', path: '/v1/commit', headers: { 'content-type': type }, body: '{}' })).status, 415);
  }
  const invalid = await request({ method: 'POST', path: '/v1/commit', headers: { 'content-type': 'application/json' }, body: '{synthetic-private-marker}' });
  assert.equal(invalid.status, 400);
  assert.doesNotMatch(invalid.body, /synthetic-private-marker/);
  assert.equal((await request({ method: 'POST', path: '/v1/commit', headers: { 'content-type': 'application/json', 'content-length': String(5 * 1024 * 1024) } })).status, 413);
  assert.equal((await request({ method: 'POST', path: '/v1/commit', headers: { 'content-type': 'application/json' }, body: ' '.repeat(4 * 1024 * 1024 + 1) })).status, 413);
  const failed = await request({ runtime: { indexer: { getStats() { throw new Error('synthetic-private-marker'); } } } });
  assert.equal(failed.status, 500);
  assert.doesNotMatch(failed.body, /synthetic-private-marker/);
});

test('HTTP configuration cannot bind or post memory to a non-loopback endpoint', () => {
  assert.equal(normalizeLoopbackHost('localhost'), '127.0.0.1');
  assert.equal(localHttpBaseUrl({ host: '::1', port: 8765 }), 'http://[::1]:8765');
  for (const host of ['0.0.0.0', '::', '192.0.2.10', 'example.invalid', '127.0.0.1@example.invalid', '127.1']) {
    assert.throws(() => normalizeLoopbackHost(host), /loopback/);
  }
  for (const port of [0, -1, 65536, 1.5, '8765junk']) assert.throws(() => validatePort(port));
});

test('dashboard keeps hostile IDs and paths in data attributes, never executable handlers', () => {
  const html = fs.readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/\s+loadData\(\);\s*$/, '');
  const sandbox = vm.createContext({ document: { addEventListener() {} } });
  vm.runInContext(script, sandbox);
  const malicious = `example'\"><img src=x onerror=globalThis.compromised=true>');globalThis.compromised=true;//`;
  sandbox.testPayload = { id: malicious, repo: malicious };
  const action = vm.runInContext("actionData('edit-fact', testPayload)", sandbox);
  assert.doesNotMatch(action, /<img/);
  assert.match(action, /data-memory-action="edit-fact"/);
  assert.match(action, /&quot;/);
  assert.match(action, /&#39;/);
  const picker = vm.runInContext("renderDomainSelect(testPayload, 'work')", sandbox);
  assert.match(picker, /onchange="onChangeDomain\(this\)"/);
  assert.doesNotMatch(picker, /<img/);
  assert.equal(sandbox.compromised, undefined);
  // The previous vulnerable dynamic event attributes must stay removed.
  assert.doesNotMatch(html, /onclick=['"][^\n]*\$\{JSON\.stringify/);
});
