/**
 * Zero-dependency YAML-subset Frontmatter + Markdown parser & serializer.
 * Supports flat key/value scalars, inline JSON arrays/objects, and simple YAML string lists.
 */

function parseScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to string stripping.
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function serializeScalar(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (Array.isArray(val) || typeof val === 'object') return JSON.stringify(val);
  const str = String(val);
  if (/[:#\n"'[\]{}]/.test(str) || str.trim() !== str || str === '') {
    return JSON.stringify(str);
  }
  return str;
}

export function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { data: {}, body: content };
  }

  const rawHeader = match[1];
  const body = match[2] ?? '';
  const data = {};
  const lines = rawHeader.split(/\r?\n/);

  let currentListKey = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const listMatch = line.match(/^\s*-\s+(.*)$/);
    if (listMatch && currentListKey) {
      if (!Array.isArray(data[currentListKey])) data[currentListKey] = [];
      data[currentListKey].push(parseScalar(listMatch[1]));
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kvMatch) {
      const key = kvMatch[1];
      const valueStr = kvMatch[2];
      if (valueStr === '') {
        data[key] = [];
        currentListKey = key;
      } else {
        data[key] = parseScalar(valueStr);
        currentListKey = null;
      }
    }
  }

  return { data, body };
}

export function stringifyFrontmatter(data, body = '') {
  const lines = ['---'];
  for (const [key, val] of Object.entries(data)) {
    if (val === undefined) continue;
    lines.push(`${key}: ${serializeScalar(val)}`);
  }
  lines.push('---', '');
  const trimmedBody = body.replace(/^\r?\n+/, '');
  return `${lines.join('\n')}${trimmedBody}${trimmedBody.endsWith('\n') || trimmedBody === '' ? '' : '\n'}`;
}
