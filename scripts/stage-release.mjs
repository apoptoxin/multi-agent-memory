import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const forbidden = /(^|\/)(?:\.git|\.env(?:\..*)?|\.agent-memory|node_modules|runtime|dist|\.DS_Store)(?:\/|$)|\.(?:sqlite(?:3)?|db|log|pem|key|p12|pfx|zip|dmg|bak)$/i;

export function stageRelease(source, destination) {
  const root = fs.realpathSync(source);
  const target = path.resolve(destination);
  const entries = fs.readFileSync(path.join(root, 'release-files.txt'), 'utf8').split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
  if (!entries.length || new Set(entries).size !== entries.length) throw new Error('Invalid release allowlist');
  if (fs.existsSync(target) && fs.readdirSync(target).length) throw new Error('Release staging directory must be empty');
  const inputs = entries.map((entry) => {
    if (path.isAbsolute(entry) || entry.includes('\\') || entry.includes('\0') || entry.split('/').some((part) => !part || part === '.' || part === '..') || forbidden.test(entry)) {
      throw new Error('Unsafe release allowlist entry');
    }
    let current = root;
    for (const part of entry.split('/')) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Release inputs cannot be symbolic links');
    }
    if (!fs.statSync(current).isFile()) throw new Error('Release inputs must be regular files');
    return { entry, sourcePath: current };
  });
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const { entry, sourcePath } of inputs) {
    const output = path.join(target, entry);
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    // Fresh bytes omit source ownership, timestamps, resource forks and xattrs.
    fs.writeFileSync(output, fs.readFileSync(sourcePath), { flag: 'wx', mode: entry.endsWith('.sh') || entry.endsWith('.command') || entry === 'bin/mem' || entry === '.githooks/pre-push' ? 0o755 : 0o644 });
  }
  return inputs.length;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4) throw new Error('Usage: stage-release.mjs SOURCE DESTINATION');
  console.log(`Staged ${stageRelease(process.argv[2], process.argv[3])} allowlisted release files`);
}
