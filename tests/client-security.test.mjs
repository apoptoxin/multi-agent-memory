import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AgentMemoryClient } from '../integrations/custom-agent/ts_client.mjs';

const badOrigins = [
  'https://127.0.0.1:8765', 'http://example.invalid', 'http://127.1:8765',
  'http://2130706433:8765', 'http://0x7f000001:8765', 'http://127.0.0.1.example.invalid',
  ['http://', 'user', ':', 'pass', '@', '127.0.0.1'].join(''), 'http://127.0.0.1/path', 'http://127.0.0.1?x=1',
  'http://127.0.0.1#fragment', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
  ' http://127.0.0.1', 'http://127.0.0.1\n',
];

test('Node client allows only literal loopback HTTP origins', async () => {
  for (const baseUrl of badOrigins) assert.throws(() => new AgentMemoryClient({ baseUrl }));
  assert.equal(new AgentMemoryClient({ baseUrl: 'http://localhost:8765/' }).baseUrl, 'http://127.0.0.1:8765');
  assert.equal(new AgentMemoryClient({ baseUrl: 'http://[::1]:8765' }).baseUrl, 'http://[::1]:8765');
  const client = new AgentMemoryClient();
  client.baseUrl = 'http://example.invalid';
  await assert.rejects(() => client.lookupFact('synthetic'));
  client.baseUrl = 'http://127.0.0.1:8765';
  await assert.rejects(() => client._post('//example.invalid', {}));
});

test('Node client uses a direct Agent and rejects redirects without forwarding data', async () => {
  const original = http.request;
  const calls = [];
  let statusCode = 200;
  http.request = (url, options, callback) => {
    calls.push({ url: String(url), options });
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = statusCode;
      res.headers = { location: 'http://example.invalid/collect' };
      res.destroy = () => {};
      callback(res);
      if (statusCode === 200) {
        res.emit('data', Buffer.from('{"facts":["DemoCatalog"]}'));
        res.emit('end');
      }
    });
    return req;
  };
  try {
    const client = new AgentMemoryClient();
    assert.deepEqual(await client.lookupFact('synthetic'), ['DemoCatalog']);
    assert.deepEqual(calls[0].options.agent.options.proxyEnv, {});
    assert.notEqual(calls[0].options.agent, http.globalAgent);
    assert.equal(calls[0].url, 'http://127.0.0.1:8765/v1/lookup');
    statusCode = 307;
    assert.deepEqual(await client.lookupFact('synthetic'), []);
    assert.equal(calls.length, 2, 'a redirect must not issue a second request');
  } finally {
    http.request = original;
  }
});

test('Python client validates every request and disables proxies and redirects', () => {
  const modulePath = fileURLToPath(new URL('../integrations/custom-agent/python_client.py', import.meta.url));
  const program = `
import importlib.util, json, sys, urllib.request
spec = importlib.util.spec_from_file_location("demo_client", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
bad_origins = json.loads(sys.argv[2])
for origin in bad_origins:
    try:
        module.AgentMemoryClient(base_url=origin)
    except ValueError:
        pass
    else:
        raise AssertionError("accepted an unsafe origin")
assert module.AgentMemoryClient(base_url="http://localhost:8765/").base_url == "http://127.0.0.1:8765"
assert module.AgentMemoryClient(base_url="http://[::1]:8765").base_url == "http://[::1]:8765"
calls = []
class Response:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def read(self, limit):
        assert limit == 2 * 1024 * 1024 + 1
        return b'{"facts":["DemoCatalog"]}'
class Opener:
    def open(self, req, timeout):
        calls.append(req.full_url)
        return Response()
def fake_build(*handlers):
    proxy = next(h for h in handlers if isinstance(h, urllib.request.ProxyHandler))
    redirect = next(h for h in handlers if isinstance(h, module._NoRedirect))
    assert proxy.proxies == {}
    assert redirect.redirect_request(None, None, 307, "redirect", {}, "http://example.invalid") is None
    return Opener()
module.urllib.request.build_opener = fake_build
client = module.AgentMemoryClient()
assert client.lookup_fact("synthetic") == ["DemoCatalog"]
assert calls == ["http://127.0.0.1:8765/v1/lookup"]
client.base_url = "http://example.invalid"
try:
    client.lookup_fact("synthetic")
except ValueError:
    pass
else:
    raise AssertionError("mutated endpoint was not rejected")
assert len(calls) == 1
client.base_url = "http://127.0.0.1:8765"
try:
    client._post("//example.invalid", {})
except ValueError:
    pass
else:
    raise AssertionError("unsafe API path was not rejected")
print("python client security checks passed")
`;
  const result = execFileSync('python3', ['-B', '-c', program, modulePath, JSON.stringify(badOrigins)], { encoding: 'utf8' });
  assert.match(result, /security checks passed/);
});
