/**
 * Lightweight zero-dependency Node/TS client for custom in-house agents.
 */
import http from 'node:http';

function localBaseUrl(value) {
  // Validate the original spelling before WHATWG URL normalization.
  if (typeof value !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?\/?$/.test(value)) {
    throw new TypeError('Memory endpoint must be an HTTP loopback origin');
  }
  const url = new URL(value);
  if (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) {
    throw new TypeError('Memory endpoint port is out of range');
  }
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.origin;
}

export class AgentMemoryClient {
  constructor({ agentName = 'custom-js-agent', baseUrl = 'http://127.0.0.1:8765', timeoutMs = 2000 } = {}) {
    this.agentName = agentName;
    this.baseUrl = localBaseUrl(baseUrl);
    this.timeoutMs = timeoutMs;
  }

  async _post(endpoint, payload) {
    const baseUrl = localBaseUrl(this.baseUrl);
    if (!/^\/v1\/[a-z-]+$/.test(endpoint)) throw new TypeError('Unsupported memory API path');
    const body = JSON.stringify(payload);
    // A dedicated direct Agent ignores environment proxies and global fetch
    // dispatchers. node:http never follows redirects; every 3xx is rejected.
    const agent = new http.Agent({ keepAlive: false, proxyEnv: {} });
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      let req;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        agent.destroy();
        resolve(value);
      };
      try {
        req = http.request(new URL(`${baseUrl}${endpoint}`), {
          method: 'POST',
          agent,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, (res) => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.destroy();
            done(null);
            return;
          }
          const chunks = [];
          let size = 0;
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size > 2 * 1024 * 1024) {
              res.destroy();
              done(null);
            } else chunks.push(chunk);
          });
          res.on('end', () => {
            try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
            catch { done(null); }
          });
          res.on('error', () => done(null));
          res.on('aborted', () => done(null));
        });
        timer = setTimeout(() => { req.destroy(); done(null); }, this.timeoutMs);
        req.on('error', () => done(null));
        req.end(body);
      } catch { done(null); }
    });
  }

  async sessionStart({ repoRoot, gitBranch, includeProtocol = true }) {
    const res = await this._post('/v1/session-start', {
      repo_root: repoRoot,
      git_branch: gitBranch,
      include_protocol: includeProtocol,
      agent_name: this.agentName,
    });
    return res?.hasContext ? res.xmlContext : '';
  }

  async beforeTurn({ userInput, repoRoot, gitBranch, conversationId = '', includeProgressIndex = true }) {
    const res = await this._post('/v1/route-context', {
      repo_root: repoRoot,
      git_branch: gitBranch,
      conversation_id: conversationId,
      user_input: userInput,
      include_progress_index: includeProgressIndex,
      dedup_prompt: Boolean(conversationId),
    });
    return res?.hasContext ? res.xmlContext : '';
  }

  async lookupFact(query, { entityHint = '', limit = 5 } = {}) {
    const res = await this._post('/v1/lookup', { query, entity_hint: entityHint, limit });
    return res?.facts || [];
  }

  /**
   * Return { query, count, threads } without choosing or changing a thread.
   * null means the service was unavailable, not that no match exists.
   * The host must read relevant candidates before deciding which ID to reuse.
   */
  async searchThreads({ query = '', repoRoot, gitBranch, conversationId = '', threadId, touchedFiles = [], limit = 5 } = {}) {
    return this._post('/v1/search-threads', {
      repo_root: repoRoot,
      git_branch: gitBranch,
      conversation_id: conversationId,
      query,
      thread_id: threadId,
      touched_files: touchedFiles,
      limit,
    });
  }

  /** Read the complete thread in scope, without selecting or modifying it. */
  async readThread({ threadId, repoRoot, gitBranch, conversationId = '' }) {
    const res = await this._post('/v1/read-thread', {
      repo_root: repoRoot,
      git_branch: gitBranch,
      conversation_id: conversationId,
      thread_id: threadId,
    });
    return res?.thread ?? null;
  }

  /**
   * Commit turn memory; new_thread (or newThread) defaults to false.
   * Check result?.ok before treating a write as successful. Resolution errors
   * and their candidates are returned unchanged for the host to review.
   * This client never automatically retries with a different thread ID.
   */
  async commitTurn(payload) {
    const { newThread, ...data } = payload || {};
    if (data.new_thread !== undefined && newThread !== undefined && data.new_thread !== newThread) {
      throw new TypeError('new_thread and newThread must agree');
    }
    const createNew = data.new_thread ?? newThread ?? false;
    if (typeof createNew !== 'boolean') throw new TypeError('new_thread must be a boolean');
    return this._post('/v1/commit', {
      repo_root: payload?.repo_root || 'global',
      domain: payload?.domain || 'work',
      agent_name: this.agentName,
      ...data,
      new_thread: createNew,
    });
  }

  async shouldPromptCommit({ repoRoot, gitBranch, conversationId, hasSubstantiveTools = false }) {
    const res = await this._post('/v1/stop-check', {
      repo_root: repoRoot,
      git_branch: gitBranch,
      conversation_id: conversationId,
      has_substantive_tools: hasSubstantiveTools,
    });
    return Boolean(res?.shouldBlock);
  }
}
