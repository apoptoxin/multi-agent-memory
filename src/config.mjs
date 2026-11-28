import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  homeDir: path.join(os.homedir(), '.agent-memory'),
  host: '127.0.0.1',
  port: 8765,
  threadTtlHours: 48,
  maxThreadItemsPerSection: 6,
  maxIndexThreads: 8,
  maxFactsPerRoute: 3,
  ftsScoreThreshold: 1.2,
  factStaleAfterDays: 90,
  autoPromoteCategories: ['table_mapping', 'domain_rule', 'system_constraint', 'general'],
  reviewRequiredCategories: ['metric_definition'],
  gitAutoCommit: true,
  consolidateCommand: 'codex exec',
};

// This service exposes private memory without user authentication. Never bind or
// send hook payloads to a non-loopback host, even when configuration overrides it.
export function normalizeLoopbackHost(value) {
  const host = String(value || '').trim().toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') return '127.0.0.1';
  if (host === '::1' || host === '[::1]') return '::1';
  throw new Error('Memory HTTP host must be a loopback address');
}

export function validatePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Memory HTTP port must be an integer between 1 and 65535');
  }
  return port;
}

export function localHttpBaseUrl(config) {
  const host = normalizeLoopbackHost(config.host);
  return `http://${host === '::1' ? '[::1]' : host}:${validatePort(config.port)}`;
}

/**
 * Resolve the active memory home directory.
 * Respects AGENT_MEMORY_HOME env var for isolated testing or multi-profile setups.
 */
export function resolveMemoryHome(overrideHome) {
  if (overrideHome) return path.resolve(overrideHome);
  if (process.env.AGENT_MEMORY_HOME) return path.resolve(process.env.AGENT_MEMORY_HOME);
  return DEFAULT_CONFIG.homeDir;
}

/**
 * Load lightweight JSON/YAML-subset config from <memoryHome>/config.json if present.
 */
export function loadConfig(overrideHome) {
  const homeDir = resolveMemoryHome(overrideHome);
  const config = {
    ...DEFAULT_CONFIG,
    homeDir,
  };

  const jsonPath = path.join(homeDir, 'config.json');
  if (fs.existsSync(jsonPath)) {
    try {
      const userCfg = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      Object.assign(config, userCfg, { homeDir });
    } catch {
      // Ignore malformed user config and fall back to defaults.
    }
  }

  if (process.env.AGENT_MEMORY_PORT) {
    config.port = process.env.AGENT_MEMORY_PORT;
  }
  if (process.env.AGENT_MEMORY_HOST) {
    config.host = process.env.AGENT_MEMORY_HOST;
  }

  config.host = normalizeLoopbackHost(config.host);
  config.port = validatePort(config.port);
  return config;
}

export function getPaths(homeDir) {
  return {
    homeDir,
    configFile: path.join(homeDir, 'config.json'),
    factsDir: path.join(homeDir, 'facts'),
    factsTablesDir: path.join(homeDir, 'facts', 'tables'),
    factsMetricsDir: path.join(homeDir, 'facts', 'metrics'),
    factsRulesDir: path.join(homeDir, 'facts', 'domain_rules'),
    lessonsDir: path.join(homeDir, 'lessons'),
    stagingDir: path.join(homeDir, 'staging'),
    candidateFactsFile: path.join(homeDir, 'staging', 'candidate_facts.jsonl'),
    pendingReviewDir: path.join(homeDir, 'staging', 'pending_review'),
    workspacesDir: path.join(homeDir, 'workspaces'),
    archiveDir: path.join(homeDir, 'archive'),
    runtimeDir: path.join(homeDir, 'runtime'),
    memoryDb: path.join(homeDir, 'runtime', 'memory.sqlite'),
    sessionDb: path.join(homeDir, 'runtime', 'session_state.sqlite'),
    locksDir: path.join(homeDir, 'runtime', 'locks'),
  };
}
