#!/usr/bin/env node
/**
 * Safe, idempotent, non-destructive config merger & cleaner for Antigravity and Codex.
 * Always creates timestamped backups before modifying existing user files.
 */
import fs from 'node:fs';
import path from 'node:path';

const MARKER_START = '<!-- agent-memory-protocol:start -->';
const MARKER_END = '<!-- agent-memory-protocol:end -->';

function backupIfExists(filePath) {
  if (!fs.existsSync(filePath)) return;
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || stat.size === 0) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  fs.copyFileSync(filePath, `${filePath}.bak.${stamp}`);
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new Error(`Invalid JSON configuration: ${path.basename(filePath)}; refusing to overwrite it`);
  }
}

function writeJsonPretty(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function upsertMarkedBlock(filePath, blockContent) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const wrapped = `${MARKER_START}\n${blockContent.trim()}\n${MARKER_END}\n`;

  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, wrapped, 'utf8');
    return 'created';
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) {
    fs.writeFileSync(filePath, wrapped, 'utf8');
    return 'written';
  }

  backupIfExists(filePath);
  const startIdx = raw.indexOf(MARKER_START);
  const endIdx = raw.indexOf(MARKER_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = raw.slice(0, startIdx).replace(/\s+$/, '');
    const after = raw.slice(endIdx + MARKER_END.length).replace(/^\s+/, '');
    const merged = [before, wrapped.trim(), after].filter(Boolean).join('\n\n') + '\n';
    fs.writeFileSync(filePath, merged, 'utf8');
    return 'updated';
  }

  // Avoid duplicating if the exact heading already exists without markers.
  if (raw.includes('Multi-Agent 共享记忆协议')) {
    return 'already_present';
  }

  const merged = `${raw.replace(/\s+$/, '')}\n\n${wrapped}`;
  fs.writeFileSync(filePath, merged, 'utf8');
  return 'appended';
}

function removeMarkedBlock(filePath) {
  if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) return false;
  const raw = fs.readFileSync(filePath, 'utf8');
  const startIdx = raw.indexOf(MARKER_START);
  const endIdx = raw.indexOf(MARKER_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return false;
  backupIfExists(filePath);
  const before = raw.slice(0, startIdx).replace(/\s+$/, '');
  const after = raw.slice(endIdx + MARKER_END.length).replace(/^\s+/, '');
  const cleaned = [before, after].filter(Boolean).join('\n\n');
  fs.writeFileSync(filePath, cleaned ? `${cleaned}\n` : '', 'utf8');
  return true;
}

function upsertCodexTomlMcp(tomlPath, url) {
  fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
  const section = `[mcp_servers.agent-memory]\nurl = "${url}"\n`;

  if (!fs.existsSync(tomlPath)) {
    fs.writeFileSync(tomlPath, section, 'utf8');
    return 'created';
  }

  const raw = fs.readFileSync(tomlPath, 'utf8');
  if (/^\[mcp_servers\.agent-memory\]/m.test(raw)) {
    // Update URL line in place if needed.
    const updated = raw.replace(
      /(\[mcp_servers\.agent-memory\][\r\n]+url\s*=\s*)"[^"]*"/,
      `$1"${url}"`,
    );
    if (updated !== raw) {
      backupIfExists(tomlPath);
      fs.writeFileSync(tomlPath, updated, 'utf8');
      return 'updated';
    }
    return 'unchanged';
  }

  backupIfExists(tomlPath);
  const next = `${raw.replace(/\s+$/, '')}\n\n${section}`;
  fs.writeFileSync(tomlPath, next, 'utf8');
  return 'appended';
}

function removeCodexTomlMcp(tomlPath) {
  if (!fs.existsSync(tomlPath)) return false;
  const raw = fs.readFileSync(tomlPath, 'utf8');
  if (!/^\[mcp_servers\.agent-memory\]/m.test(raw)) return false;
  backupIfExists(tomlPath);
  const next = raw.replace(/\n*\[mcp_servers\.agent-memory\][\s\S]*?(?=\n\[|\s*$)/m, '\n');
  fs.writeFileSync(tomlPath, `${next.trim()}\n`, 'utf8');
  return true;
}

const CODEX_HOOK_SCRIPTS = new Set([
  'codex-hook-session-start.sh',
  'codex-hook-user-prompt-submit.sh',
  'codex-hook-stop-gate.sh',
]);

function isAgentMemoryCodexGroup(group) {
  if (!group || !Array.isArray(group.hooks)) return false;
  return group.hooks.some((h) => {
    if (typeof h?.command !== 'string') return false;
    const base = path.basename(h.command.trim().split(/\s+/)[0] || '');
    return CODEX_HOOK_SCRIPTS.has(base);
  });
}

function upsertCodexHooksJson(hooksPath, installRoot) {
  const existing = readJsonSafe(hooksPath);
  backupIfExists(hooksPath);
  if (!existing.hooks || typeof existing.hooks !== 'object') {
    existing.hooks = {};
  }

  const desired = {
    SessionStart: {
      matcher: 'startup|resume|clear|compact|fork',
      hooks: [
        {
          type: 'command',
          command: path.join(installRoot, 'hooks', 'codex-hook-session-start.sh'),
          timeout: 5,
          statusMessage: 'Loading shared agent-memory index',
        },
      ],
    },
    UserPromptSubmit: {
      hooks: [
        {
          type: 'command',
          command: path.join(installRoot, 'hooks', 'codex-hook-user-prompt-submit.sh'),
          timeout: 5,
        },
      ],
    },
    Stop: {
      hooks: [
        {
          type: 'command',
          command: path.join(installRoot, 'hooks', 'codex-hook-stop-gate.sh'),
          timeout: 5,
        },
      ],
    },
  };

  for (const [eventName, groupSpec] of Object.entries(desired)) {
    const prevList = Array.isArray(existing.hooks[eventName]) ? existing.hooks[eventName] : [];
    const filtered = prevList.filter((g) => !isAgentMemoryCodexGroup(g));
    existing.hooks[eventName] = [...filtered, groupSpec];
  }

  writeJsonPretty(hooksPath, existing);
}

function removeCodexHooksJson(hooksPath) {
  if (!fs.existsSync(hooksPath)) return false;
  const existing = readJsonSafe(hooksPath);
  if (!existing.hooks || typeof existing.hooks !== 'object') return false;

  let changed = false;
  for (const eventName of Object.keys(existing.hooks)) {
    if (!Array.isArray(existing.hooks[eventName])) continue;
    const before = existing.hooks[eventName].length;
    existing.hooks[eventName] = existing.hooks[eventName].filter((g) => !isAgentMemoryCodexGroup(g));
    if (existing.hooks[eventName].length !== before) changed = true;
    if (existing.hooks[eventName].length === 0) {
      delete existing.hooks[eventName];
    }
  }

  if (!changed) return false;
  backupIfExists(hooksPath);
  if (Object.keys(existing.hooks).length === 0 && Object.keys(existing).length === 1) {
    fs.unlinkSync(hooksPath);
  } else {
    writeJsonPretty(hooksPath, existing);
  }
  return true;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function removeCodexHookTrustToml(tomlPath, hooksJsonPath) {
  if (!fs.existsSync(tomlPath)) return false;
  const raw = fs.readFileSync(tomlPath, 'utf8');
  const prefix = `[hooks.state."${hooksJsonPath}:`;
  if (!raw.includes(prefix)) return false;
  backupIfExists(tomlPath);
  const re = new RegExp(`\\n*\\[hooks\\.state\\."${escapeRegExp(hooksJsonPath)}:[^"]+"\\][\\s\\S]*?(?=\\n\\[|\\s*$)`, 'gm');
  const next = raw.replace(re, '\n');
  fs.writeFileSync(tomlPath, `${next.trim()}\n`, 'utf8');
  return true;
}

const mode = process.argv[2];
const homeDir = process.env.HOME;
const installDir = process.env.INSTALL_DIR;
const nodeBin = process.env.NODE_BIN || 'node';
const port = process.env.AGENT_MEMORY_PORT || '8765';
const mcpUrl = `http://127.0.0.1:${port}/mcp`;

if (!homeDir || !installDir) {
  console.error('Missing HOME or INSTALL_DIR environment variable.');
  process.exit(1);
}

const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
const codexDir = path.join(homeDir, '.codex');

if (mode === 'install') {
  const protocolPath = path.join(installDir, 'integrations', 'AGENTS.memory-protocol.md');
  const protocolText = fs.readFileSync(protocolPath, 'utf8');

  // 1. Antigravity mcp_config.json
  const mcpConfigPath = path.join(geminiConfigDir, 'mcp_config.json');
  const mcpConfig = readJsonSafe(mcpConfigPath);
  if (!mcpConfig.mcpServers || typeof mcpConfig.mcpServers !== 'object') mcpConfig.mcpServers = {};
  backupIfExists(mcpConfigPath);
  mcpConfig.mcpServers['agent-memory'] = { url: mcpUrl };
  writeJsonPretty(mcpConfigPath, mcpConfig);
  console.log(`  [OK] Antigravity MCP 配置已合并: ${mcpConfigPath}`);

  // 2. Antigravity hooks.json
  const hooksPath = path.join(geminiConfigDir, 'hooks.json');
  const hooksConfig = readJsonSafe(hooksPath);
  backupIfExists(hooksPath);
  hooksConfig['agent-memory-sync'] = {
    SessionStart: [
      { type: 'command', command: path.join(installDir, 'hooks', 'hook-session-start.sh'), timeout: 5 },
    ],
    PreInvocation: [
      { type: 'command', command: path.join(installDir, 'hooks', 'hook-pre-invocation.sh'), timeout: 5 },
    ],
    Stop: [
      { type: 'command', command: path.join(installDir, 'hooks', 'hook-stop-gate.sh'), timeout: 5 },
    ],
  };
  writeJsonPretty(hooksPath, hooksConfig);
  console.log(`  [OK] Antigravity Hooks 配置已合并: ${hooksPath}`);

  // 3. Antigravity global AGENTS.md
  const agyAgentsPath = path.join(geminiConfigDir, 'AGENTS.md');
  const agyRes = upsertMarkedBlock(agyAgentsPath, protocolText);
  console.log(`  [OK] Antigravity 全局协议 (${agyRes}): ${agyAgentsPath}`);

  // 4. Antigravity memory-consolidate Skill (templated with target Mac's actual node & installDir)
  const skillDir = path.join(geminiConfigDir, 'skills', 'memory-consolidate');
  fs.mkdirSync(skillDir, { recursive: true });
  const skillTemplate = fs.readFileSync(
    path.join(installDir, 'integrations', 'antigravity', 'skills', 'memory-consolidate', 'SKILL.md'),
    'utf8',
  );
  const renderedSkill = skillTemplate;
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), renderedSkill, 'utf8');
  console.log(`  [OK] 冷沉淀 Skill 已安装: ${path.join(skillDir, 'SKILL.md')}`);

  // 5. Codex integration (always configure if ~/.codex exists, or create cleanly)
  const codexExists = fs.existsSync(codexDir);
  if (codexExists) {
    const codexToml = path.join(codexDir, 'config.toml');
    const tomlRes = upsertCodexTomlMcp(codexToml, mcpUrl);
    console.log(`  [OK] Codex MCP 配置 (${tomlRes}): ${codexToml}`);

    const codexAgents = path.join(codexDir, 'AGENTS.md');
    const codexAgentsEmpty =
      !fs.existsSync(codexAgents) ||
      (!fs.lstatSync(codexAgents).isSymbolicLink() && fs.readFileSync(codexAgents, 'utf8').trim() === '');

    if (codexAgentsEmpty) {
      if (fs.existsSync(codexAgents)) fs.unlinkSync(codexAgents);
      fs.symlinkSync(agyAgentsPath, codexAgents);
      console.log(`  [OK] Codex AGENTS.md 已软链至 Antigravity 同源协议`);
    } else if (!fs.lstatSync(codexAgents).isSymbolicLink()) {
      const cRes = upsertMarkedBlock(codexAgents, protocolText);
      console.log(`  [OK] Codex AGENTS.md 已无损合并 (${cRes})`);
    } else {
      console.log(`  [OK] Codex AGENTS.md 已是软链，保持不变`);
    }

    const codexSkillsDir = path.join(codexDir, 'skills');
    fs.mkdirSync(codexSkillsDir, { recursive: true });
    const codexSkillLink = path.join(codexSkillsDir, 'memory-consolidate');
    if (fs.existsSync(codexSkillLink) || (fs.lstatSync(codexSkillLink, { throwIfNoEntry: false })?.isSymbolicLink())) {
      fs.rmSync(codexSkillLink, { recursive: true, force: true });
    }
    fs.symlinkSync(skillDir, codexSkillLink);
    console.log(`  [OK] Codex 冷沉淀 Skill 已软链同源`);

    const codexHooksPath = path.join(codexDir, 'hooks.json');
    upsertCodexHooksJson(codexHooksPath, installDir);
    console.log('  [OK] Codex 生命周期 Hooks 已合并；请在宿主中审阅并确认，安装器不会自动授信。');
  } else {
    console.log('  [SKIP] 未检测到 ~/.codex 目录，已跳过 Codex 配置（安装 Codex 后重新运行安装器即可自动接入）');
  }
} else if (mode === 'uninstall') {
  const mcpConfigPath = path.join(geminiConfigDir, 'mcp_config.json');
  if (fs.existsSync(mcpConfigPath)) {
    const cfg = readJsonSafe(mcpConfigPath);
    if (cfg.mcpServers && cfg.mcpServers['agent-memory']) {
      backupIfExists(mcpConfigPath);
      delete cfg.mcpServers['agent-memory'];
      writeJsonPretty(mcpConfigPath, cfg);
      console.log(`  [OK] 已从 Antigravity mcp_config.json 移除 agent-memory`);
    }
  }

  const hooksPath = path.join(geminiConfigDir, 'hooks.json');
  if (fs.existsSync(hooksPath)) {
    const h = readJsonSafe(hooksPath);
    if (h['agent-memory-sync']) {
      backupIfExists(hooksPath);
      delete h['agent-memory-sync'];
      writeJsonPretty(hooksPath, h);
      console.log(`  [OK] 已从 Antigravity hooks.json 移除 agent-memory-sync`);
    }
  }

  const agyAgentsPath = path.join(geminiConfigDir, 'AGENTS.md');
  if (removeMarkedBlock(agyAgentsPath)) {
    console.log(`  [OK] 已从 Antigravity AGENTS.md 移除记忆协议片段`);
  }

  const skillDir = path.join(geminiConfigDir, 'skills', 'memory-consolidate');
  if (fs.existsSync(skillDir)) {
    fs.rmSync(skillDir, { recursive: true, force: true });
    console.log(`  [OK] 已移除 Antigravity memory-consolidate Skill`);
  }

  if (fs.existsSync(codexDir)) {
    if (removeCodexTomlMcp(path.join(codexDir, 'config.toml'))) {
      console.log(`  [OK] 已从 Codex config.toml 移除 agent-memory`);
    }
    const codexAgents = path.join(codexDir, 'AGENTS.md');
    if (fs.lstatSync(codexAgents, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (fs.readlinkSync(codexAgents) === agyAgentsPath) {
        fs.unlinkSync(codexAgents);
        console.log(`  [OK] 已移除 Codex AGENTS.md 软链`);
      }
    } else {
      removeMarkedBlock(codexAgents);
    }
    const codexSkillLink = path.join(codexDir, 'skills', 'memory-consolidate');
    if (fs.lstatSync(codexSkillLink, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fs.unlinkSync(codexSkillLink);
      console.log(`  [OK] 已移除 Codex memory-consolidate Skill 软链`);
    }
    const codexHooksPath = path.join(codexDir, 'hooks.json');
    if (removeCodexHooksJson(codexHooksPath)) {
      console.log(`  [OK] 已从 Codex hooks.json 移除共享记忆 Hooks`);
    }
    if (removeCodexHookTrustToml(path.join(codexDir, 'config.toml'), codexHooksPath)) {
      console.log(`  [OK] 已从 Codex config.toml 清理 Hooks 信任记录`);
    }
  }
} else {
  console.error(`Unknown mode: ${mode}`);
  process.exit(1);
}
