# Multi-Agent Memory

供单台电脑上的多个 Agent 共用的本地记忆服务。通过 MCP、HTTP API 和生命周期 Hook，把任务进展、候选事实、长期事实和排障经验分开管理。

本仓库只包含程序、通用配置模板、文档与合成测试；个人记忆、聊天记录、数据库、运行日志和机器配置不属于发布内容。

## 能力

- **任务接续**：按项目、分支和主题保存进展，支持分章节增量维护说明书，以及“已确认 / 已排除 / 下一步”快照。
- **事实治理**：候选事实附证据类型；确定性规则拦截纯模型推断，冲突与指定类别进入人工审阅，保留版本关系。
- **本地检索**：以 Markdown/YAML 为可读真源，使用 Node.js 内置 SQLite 的实体索引和 FTS5 检索。
- **多端接入**：提供 Streamable HTTP MCP、Stdio MCP、REST API，以及 Codex、Antigravity 和自建 Agent 的适配模板。
- **管理与回顾**：本地 Web 控制台支持查看、编辑、审批、分类、重建索引和时间轴导出。

系统没有第三方 npm 运行依赖，也不直接调用外部模型 API。接入的宿主 Agent 如何处理检索到的内容，取决于该 Agent 的模型与隐私设置；“本地存储”不代表宿主模型一定离线。

## 源码运行

需要支持 `node:sqlite` 的 Node.js（最低 22.5，建议使用受支持的 24 或更高版本）及 Git。进入本仓库目录后运行：

```bash
node --version
npm run init
npm run serve
```

初始化默认创建 `~/.agent-memory` 作为个人记忆目录。服务运行后访问 `http://127.0.0.1:8765/`。

首次体验可以指定独立目录，避免接触已有记忆：

```bash
AGENT_MEMORY_HOME="$PWD/.demo-memory" npm run init
AGENT_MEMORY_HOME="$PWD/.demo-memory" npm run serve
```

请勿将该演示运行目录提交到 Git。仓库的忽略规则是辅助防线，发布前仍需审核实际跟踪文件。

```bash
npm test
node --no-warnings src/cli/mem.mjs status
node --no-warnings src/cli/mem.mjs consolidate --dry-run
node --no-warnings src/cli/mem.mjs recap --days 30 --domain work
```

## 接入

- **MCP HTTP**：连接 `http://127.0.0.1:8765/mcp`。
- **MCP Stdio**：以 Node.js 启动 `src/cli/mem.mjs stdio`。
- **Codex / Antigravity**：参考 `integrations/` 下的模板与 Hook 脚本。配置中的路径需适配安装位置。
- **自建 Agent**：参考 `integrations/custom-agent/python_client.py` 和 `ts_client.mjs`。

全局 Hook 会改变 Agent 会话的读写行为。启用前应检查接入协议，确认哪些任务内容允许写入共享记忆；不要将密钥、原始认证信息或无需共享的内容写入。

## 文档

- [架构与合成示例](docs/multi_agent_memory_design.md)
- [安装与配置](docs/安装与配置说明.md)
- [架构图 HTML](docs/diagrams/architecture.html)
- [能力图 HTML](docs/diagrams/panorama.html)
- [流程图 HTML](docs/diagrams/workflow.html)

HTML 图可以下载后在浏览器中打开，不依赖外部图片、字体或脚本。

## 数据边界

HTTP 服务用于同一台可信电脑上的协作。项目与分支标签用于组织上下文，不是多个不可信用户之间的安全隔离。记忆文件、索引与本地 Git 历史都可能包含敏感内容，不应随源码上传或直接暴露到公网。

从 MCP、Hook 或 HTTP 返回给宿主 Agent 的内容会进入该 Agent 的处理流程。启用共享前，应按自己的数据要求选择宿主、限制写入内容，并检查第三方 Agent 的同步与遥测设置。

## 发布前审核

审计范围与限制见 [SECURITY.md](SECURITY.md)，本次审查记录见 [SECURITY_AUDIT.md](SECURITY_AUDIT.md)。`release-files.txt` 是允许发布的文件清单。

```bash
npm run audit:release
npm run audit:staged
npm run audit:history
```

`publish-to-github.command` 适用于已审查并提交的独立副本：在本机复扫后，用已登录的 GitHub CLI 创建私有 `multi-agent-memory` 仓库并验证远端提交。若仓库名称已存在、已有远端、文件发生未提交修改或扫描失败，脚本会停止；不会覆盖既有仓库。脚本不安装 GitHub CLI，不收集或保存登录凭据。
