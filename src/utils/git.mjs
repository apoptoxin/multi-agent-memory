import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { slugify } from './text.mjs';

function runGit(args, cwd) {
  try {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('GIT_')) delete env[key];
    }
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    });
    const safeArgs = [
      '--no-pager',
      '-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false',
      '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
      '-c', 'core.attributesFile=' + os.devNull,
      '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
    ];
    const options = {
      env,
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    };
    // Even `git status` can execute clean/process filters from .gitattributes.
    // Reading config does not run those commands; disable each driver before
    // any command that examines or stages working-tree contents.
    let filterKeys = '';
    try {
      filterKeys = execFileSync('git', [
        ...safeArgs, 'config', '--includes', '--null', '--name-only', '--get-regexp', '^filter\\.',
      ], options);
    } catch (error) {
      if (error.status !== 1) throw error; // Exit 1 means no matching keys.
    }
    for (const key of new Set(filterKeys.split('\0').filter(Boolean))) {
      if (/\.(?:clean|smudge|process)$/.test(key)) safeArgs.push('-c', `${key}=`);
      if (key.endsWith('.required')) safeArgs.push('-c', `${key}=false`);
    }
    return execFileSync('git', [...safeArgs, ...args], options).trim();
  } catch {
    return null;
  }
}

function isGlobalFallbackDir(rawInput, resolvedDir) {
  if (!rawInput || String(rawInput).trim() === '' || String(rawInput).trim().toLowerCase() === 'global') {
    return true;
  }
  const home = os.homedir();
  if (resolvedDir === '/' || resolvedDir === home) {
    return true;
  }
  const geminiScratch = path.join(home, '.gemini', 'antigravity', 'scratch');
  if (resolvedDir.startsWith(path.join(home, '.gemini')) && !resolvedDir.startsWith(geminiScratch)) {
    return true;
  }
  if (resolvedDir === path.join(home, '.codex') || resolvedDir.startsWith(path.join(home, '.codex', 'skills'))) {
    return true;
  }
  return false;
}

/**
 * Resolve git repo root, current branch, and stable workspace keys from any directory.
 * Unifies daemon `/` and hook `~/.gemini/config` fallback paths into a single `global-default` space.
 */
export function resolveRepoContext(cwdInput, explicitBranch) {
  const trimmedInput = typeof cwdInput === 'string' ? cwdInput.trim() : '';
  const candidateDir = trimmedInput && trimmedInput.toLowerCase() !== 'global' ? path.resolve(trimmedInput) : '';

  if (!candidateDir || isGlobalFallbackDir(trimmedInput, candidateDir)) {
    const branch = explicitBranch || 'default';
    return {
      repoRoot: 'global',
      repoName: '全局默认空间',
      repoKey: 'global-default',
      branch,
      branchSlug: slugify(branch) || 'default',
      isGitRepo: false,
    };
  }

  const existsDir = fs.existsSync(candidateDir) ? candidateDir : null;
  const gitRoot = existsDir ? runGit(['rev-parse', '--show-toplevel'], existsDir) : null;
  const repoRoot = gitRoot || candidateDir;

  if (!gitRoot && isGlobalFallbackDir(trimmedInput, repoRoot)) {
    const branch = explicitBranch || 'default';
    return {
      repoRoot: 'global',
      repoName: '全局默认空间',
      repoKey: 'global-default',
      branch,
      branchSlug: slugify(branch) || 'default',
      isGitRepo: false,
    };
  }

  const detectedBranch = gitRoot
    ? runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot) || 'detached'
    : 'default';
  const branch = explicitBranch || detectedBranch;

  const repoName = path.basename(repoRoot) || 'workspace';
  const hash = crypto.createHash('sha1').update(repoRoot).digest('hex').slice(0, 10);
  const repoKey = `${slugify(repoName)}-${hash}`;
  const branchSlug = slugify(branch) || 'default';

  return {
    repoRoot,
    repoName,
    repoKey,
    branch,
    branchSlug,
    isGitRepo: Boolean(gitRoot),
  };
}

/**
 * Compute a quick fingerprint of uncommitted workspace changes (for Stop Hook substantiveness checks).
 */
export function getWorkspaceDiffFingerprint(cwdInput) {
  if (!cwdInput || cwdInput === 'global' || !fs.existsSync(cwdInput)) return '';
  const status = runGit(['status', '--porcelain'], cwdInput);
  if (status === null) return '';
  const diffStat = runGit(['diff', '--no-ext-diff', '--no-textconv', '--stat'], cwdInput) || '';
  return crypto.createHash('sha1').update(`${status}\n---\n${diffStat}`).digest('hex');
}

/**
 * Ensure the memory home directory is initialized as a local Git repo for audit & rollback.
 */
export function ensureMemoryGitRepo(homeDir) {
  const gitDir = path.join(homeDir, '.git');
  if (!fs.existsSync(gitDir)) {
    runGit(['init', '-b', 'main'], homeDir);
    runGit(['config', 'user.name', 'agent-memory'], homeDir);
    runGit(['config', 'user.email', 'agent-memory@local'], homeDir);
  }
  const gitignorePath = path.join(homeDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, 'runtime/\n*.tmp.*\n.DS_Store\n', 'utf8');
  }
}

/**
 * Create a lightweight git commit in ~/.agent-memory when long-term assets change.
 * Only stages long-term SSOT paths so ephemeral short-term workspaces/staging aren't mixed in.
 */
export function commitMemoryChanges(homeDir, message) {
  if (!fs.existsSync(path.join(homeDir, '.git'))) return false;
  const trackedTargets = ['facts', 'lessons', '.gitignore'].filter((rel) =>
    fs.existsSync(path.join(homeDir, rel)),
  );
  if (trackedTargets.length === 0) return false;
  const status = runGit(['status', '--porcelain', '--', ...trackedTargets], homeDir);
  if (!status) return false;
  runGit(['add', '-A', '--', ...trackedTargets], homeDir);
  const res = runGit(['commit', '-m', message, '--no-verify', '--only', '--', ...trackedTargets], homeDir);
  return res !== null;
}

/**
 * Read recent git history of ~/.agent-memory for audit trail display in the visualizer.
 */
export function getRecentMemoryCommits(homeDir, limit = 12) {
  if (!fs.existsSync(path.join(homeDir, '.git'))) return [];
  const out = runGit(
    ['log', `-n`, String(limit), '--pretty=format:%h\t%ci\t%s'],
    homeDir,
  );
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [hash, date, ...msgParts] = line.split('\t');
      return { hash, date, message: msgParts.join('\t') };
    });
}
