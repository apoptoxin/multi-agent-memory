#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROTOCOL = 'integrations/AGENTS.memory-protocol.md';
const UNITS = ['src', 'package.json', PROTOCOL];

function checkedPath(root, relative, { optional = false, directory = false } = {}) {
  let current = root;
  for (const [index, part] of relative.split('/').entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      if (optional && index === relative.split('/').length - 1) return null;
      throw new Error('A required runtime path is missing');
    }
    if (stat.isSymbolicLink()) throw new Error('Runtime paths cannot be symbolic links');
    const last = index === relative.split('/').length - 1;
    if (!last && !stat.isDirectory()) throw new Error('Runtime parent paths must be directories');
    if (last && !(directory ? stat.isDirectory() : stat.isFile())) {
      throw new Error('Unexpected runtime path type');
    }
  }
  return current;
}

function realDirectory(input) {
  const directory = path.resolve(input);
  if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) {
    throw new Error('Runtime roots and their parents must be real directories, not symbolic links');
  }
  return directory;
}

function allowlistedInputs(source) {
  const manifest = checkedPath(source, 'release-files.txt');
  const entries = fs.readFileSync(manifest, 'utf8').split(/\r?\n/).filter(line => line && !line.startsWith('#'));
  if (!entries.length || entries.length !== new Set(entries).size) throw new Error('Invalid release allowlist');
  for (const entry of entries) {
    if (path.isAbsolute(entry) || entry.includes('\\') || entry.includes('\0') ||
        entry.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Unsafe release allowlist entry');
    }
  }
  const inputs = entries.filter(entry => entry.startsWith('src/') || entry === 'package.json' || entry === PROTOCOL);
  if (!inputs.includes('src/cli/mem.mjs') || !inputs.includes('package.json') || !inputs.includes(PROTOCOL)) {
    throw new Error('Release allowlist is missing required runtime files');
  }
  for (const entry of inputs) {
    if (entry.startsWith('src/') && !/\.(?:mjs|js|html|css)$/.test(entry)) {
      throw new Error('Runtime update accepts source code files only');
    }
    checkedPath(source, entry);
  }
  return inputs;
}

function validateInstalledSource(install, allowed) {
  checkedPath(install, 'src', { directory: true });
  checkedPath(install, 'package.json');
  checkedPath(install, 'integrations', { directory: true });
  checkedPath(install, PROTOCOL, { optional: true });
  const visit = (relative) => {
    const directory = checkedPath(install, relative, { directory: true });
    for (const name of fs.readdirSync(directory)) {
      const entry = `${relative}/${name}`;
      const stat = fs.lstatSync(path.join(install, entry));
      if (stat.isSymbolicLink()) throw new Error('Installed runtime source cannot contain symbolic links');
      if (stat.isDirectory()) visit(entry);
      else if (!stat.isFile() || !allowed.has(entry)) {
        throw new Error('Installed source contains an unexpected file; no files were changed');
      }
    }
  };
  visit('src');
}

function writeFreshFile(from, to, mode = 0o644) {
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  fs.writeFileSync(to, fs.readFileSync(from), { flag: 'wx', mode });
}

function restoreCopy(from, to) {
  const stat = fs.lstatSync(from);
  if (stat.isSymbolicLink()) throw new Error('Backup contains an unexpected symbolic link');
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { mode: stat.mode & 0o777 });
    for (const name of fs.readdirSync(from)) restoreCopy(path.join(from, name), path.join(to, name));
  } else if (stat.isFile()) {
    writeFreshFile(from, to, stat.mode & 0o777);
  } else {
    throw new Error('Backup contains an unexpected file type');
  }
}

/**
 * Update code only. No memory directory, host integration configuration, service,
 * credential or database is opened. Callers must restart their service afterward.
 * The optional rename implementation permits testing a failed activation without
 * altering permissions or using an actual installed application.
 */
export function upgradeRuntime({
  sourceRoot = DEFAULT_SOURCE,
  installDir = path.join(os.homedir(), '.local/share/multi-agent-memory'),
  checkOnly = false,
} = {}, { rename = fs.renameSync } = {}) {
  const source = realDirectory(sourceRoot);
  const install = realDirectory(installDir);
  const contains = (a, b) => b === a || b.startsWith(a + path.sep);
  if (contains(source, install) || contains(install, source)) throw new Error('Source and installed runtime must not overlap');
  const inputs = allowlistedInputs(source);
  validateInstalledSource(install, new Set(inputs));
  const backupRoot = path.join(install, '.runtime-upgrades');
  const backupStat = fs.lstatSync(backupRoot, { throwIfNoEntry: false });
  if (backupStat && (!backupStat.isDirectory() || backupStat.isSymbolicLink() || (backupStat.mode & 0o077))) {
    throw new Error('Runtime backup directory must be private and must not be a symbolic link');
  }
  const lockPath = path.join(install, '.runtime-upgrade.lock');
  if (fs.lstatSync(lockPath, { throwIfNoEntry: false })) throw new Error('Another runtime upgrade may be in progress');
  if (checkOnly) return { checked: true, changed: false, fileCount: inputs.length };

  const lock = fs.openSync(lockPath, 'wx', 0o600);
  let backup;
  const touched = [];
  try {
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    backup = fs.mkdtempSync(path.join(backupRoot, 'upgrade-'));
    const stagedRoot = path.join(backup, 'new');
    const oldRoot = path.join(backup, 'old');
    fs.mkdirSync(oldRoot, { mode: 0o700 });
    for (const entry of inputs) {
      writeFreshFile(path.join(source, entry), path.join(stagedRoot, entry), entry === 'src/cli/mem.mjs' ? 0o755 : 0o644);
    }
    // Validate again after staging and before the first change to live code.
    validateInstalledSource(install, new Set(inputs));
    for (const unit of UNITS) {
      const live = path.join(install, unit);
      const old = path.join(oldRoot, unit);
      const state = { live, old, hadOriginal: fs.existsSync(live), movedOriginal: false, activated: false };
      touched.push(state);
      fs.mkdirSync(path.dirname(old), { recursive: true, mode: 0o700 });
      if (state.hadOriginal) {
        rename(live, old);
        state.movedOriginal = true;
      }
      rename(path.join(stagedRoot, unit), live);
      state.activated = true;
    }
    fs.rmSync(stagedRoot, { recursive: true, force: true });
    return { checked: true, changed: true, fileCount: inputs.length, backup: path.relative(install, backup) };
  } catch (cause) {
    let restored = true;
    for (const state of touched.reverse()) {
      try {
        if (state.activated) fs.rmSync(state.live, { recursive: true, force: true });
        if (state.movedOriginal) restoreCopy(state.old, state.live);
      } catch {
        restored = false;
      }
    }
    throw new Error(restored
      ? 'Runtime update failed; original code was preserved or restored, with any backup retained'
      : 'Runtime update failed and rollback was incomplete; retain the private backup for recovery', { cause });
  } finally {
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    let installDir, checkOnly = false;
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--check') checkOnly = true;
      else if (args[i] === '--install-dir' && args[i + 1] && !args[i + 1].startsWith('--')) installDir = args[++i];
      else throw new Error('Usage: upgrade-runtime.mjs [--install-dir DIRECTORY] [--check]');
    }
    console.log(JSON.stringify(upgradeRuntime({ installDir, checkOnly })));
  } catch (error) {
    // Do not print native filesystem errors, which may include private paths.
    console.error(error.code ? 'Runtime update failed; check the local installation and permissions' : error.message);
    process.exitCode = 1;
  }
}
