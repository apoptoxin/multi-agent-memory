import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Atomic file write: write to temp file in same directory, then POSIX rename.
 */
export function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Lightweight cross-process exclusive file lock using O_CREAT | O_EXCL (`wx`).
 * Automatically reaps stale locks older than staleMs.
 */
export function withFileLock(locksDir, scopeName, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  fs.mkdirSync(locksDir, { recursive: true });
  const safeScope = scopeName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const lockFile = path.join(locksDir, `${safeScope}.lock`);
  const start = Date.now();

  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out acquiring memory lock for scope "${scopeName}"`);
      }
      // Short synchronous sleep via Atomics.wait (zero CPU busy spin).
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // ignore
    }
  }
}
