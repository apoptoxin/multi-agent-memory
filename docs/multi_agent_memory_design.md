# Multi-Agent Memory 架构与数据流

本文件说明源码中的主要职责与数据边界。所有示例均为人工合成，使用 `demo` 命名，不对应真实用户、业务系统、设备或会话。

## 目标与边界

同一台电脑上切换不同 Agent 时，任务进展容易留在各自的会话中。系统将可复用信息保存到独立的本地记忆目录，并提供统一的读写接口，减少重复交代背景。

服务本身采用确定性代码，不调用外部模型或向量服务。内容的提取与总结由接入的宿主 Agent 完成。宿主可能使用云端模型，因此系统不能保证所有接入场景的数据都只在本机处理。

该设计面向可信本机协作，不提供多租户权限隔离；项目、分支、主题和分类是检索与组织维度。来源于模型的证据声明仍需核验，证据类型并不是不可伪造的证明。

## 主要组件

| 组件 | 路径 | 职责 |
| --- | --- | --- |
| CLI 与 Hook 入口 | `src/cli/`、`hooks/` | 初始化、查询、沉淀与会话生命周期适配 |
| 协议服务 | `src/server/` | HTTP REST、MCP HTTP 与 MCP Stdio |
| 记忆处理 | `src/core/` | 进展合并、事实沉淀、精准路由与时间轴 |
| 可读真源 | `src/storage/store.mjs` | Markdown/YAML、候选池、待审阅项与归档管理 |
| 会话状态 | `src/storage/session_state.mjs` | 会话上下文、提交记录与 Stop Gate 状态 |
| 本地索引 | `src/index/` | 实体、别名与 SQLite FTS5 索引 |
| 本地界面 | `src/web/index.html` | 查看、编辑、审批、分类与回顾 |
| 安装适配 | `installer/`、`integrations/` | macOS 安装流程与 Agent 配置模板 |

静态图见 [架构](diagrams/architecture.html)、[能力](diagrams/panorama.html) 和 [流程](diagrams/workflow.html)。

## 记忆层次

| 数据 | 生命周期与作用 | 默认目录 |
| --- | --- | --- |
| 任务进展 | 按项目、分支、主题接续任务；包含说明书与三栏快照 | `workspaces/` |
| 候选事实 | 暂存带证据类型的事实声明，等待规则处理或审阅 | `staging/` |
| 长期事实 | 保存当前事实及被替代版本的关系 | `facts/` |
| 长期经验 | 保存可复用的排障与避坑经验 | `lessons/` |
| 归档 | 保留明确完成后归档的任务，也兼容读取旧版本已有归档 | `archive/` |
| 运行数据 | SQLite 索引、会话状态、锁等 | `runtime/` |

这些目录位于使用者选择的记忆根目录，默认是 `~/.agent-memory`，均属于运行数据，不是源码发布内容。

## 跨天接续与任务身份

任务身份是同一作用域内的 `repo_root + git_branch + thread_id`。`conversation_id` 用来关联会话，不代替主题身份；换 Agent、换会话或过了一天，都不应重建同一事项。

`list_active_threads`、`search_threads` 与 `read_thread` 都严格使用当前项目和分支。需要查看另一个作用域时，应先明确目标，再显式传入对应参数；不能因主题相似自动跨作用域查找或合并。活跃目录响应中的 `other_workspace_threads` 仅为兼容保留，值为空数组。

默认 `threadTtlHours = 48` 只控制活跃目录的展示：超过该时间未更新的未完成主题成为搜索时可发现的休眠候选，文件与说明书仍保留。`consolidate` 不再因时间经过而归档未完成任务，只处理明确为 `completed` 的主题。结束对话不等于完成任务。

| 情况 | 正确操作 |
| --- | --- |
| 已知原主题 ID、事项明确 | 保持原项目与分支，读取原记录后继续该 ID |
| 活跃目录没有出现旧事项 | 用 `search_threads` 搜索休眠和归档候选，不能据此判断记录已丢失 |
| 中文主题匹配到多个候选 | 读取候选说明书辨认；仍有歧义则让用户明确事项，不自动合并 |
| 只有“继续上次”等模糊指代 | 结合当前上下文定位；无法唯一确定时先澄清，再写入 |
| 新 ID 命中同摘要等强候选 | 将 `thread_resolution_required` 视为未完成写入，读取候选后选择旧 ID 或明确的新事项 |
| 确认是独立新事项 | 选择不同 ID，并显式填写 `new_thread: true` |

`read_thread` 在指定作用域中优先读取当前工作区记录；若只剩归档，则读取该主题最新的归档内容。读取本身不创建新主题。继续用原 ID 提交时，以读到的记录为基础更新，保留原 `created_at`、未修改说明书和历史进展，再按已有合并规则加入本轮变化。

这里的“保留历史进展”不表示快照无限增长：三栏仍遵循条数上限和去重规则；`replace_open_next` 可显式替换待办，`replace_spec` 可显式替换整份说明书。无需全量替换时只提交变化章节，避免意外清空旧内容。已有归档仍用于历史回顾。

## 写入流程

1. 在当前项目与分支调用 `search_threads` 搜索事项，不把活跃目录当作完整历史清单。
2. 读取相关候选的 `spec_sections`、三栏进展及上下文，确认继续已有事项还是创建独立事项。
3. 提交当前主题 ID、语义分类、说明书变化和进展；候选事实继续附带证据类型。
4. 检查业务结果。若得到 `thread_resolution_required`，先解决任务身份，不将接口返回或工具执行完成等同于记忆保存成功。
5. 只有任务明确完成时才调用 `mark_thread_done`；后续沉淀可将已完成主题归档。

Hook 在可识别的实质活动后检查本轮是否已提交记忆，必要时提醒补写，并提供防重复提醒逻辑。它是辅助机制，不能保证覆盖所有 Agent 版本、工具命名和异常退出方式。

以下是人工合成的续聊提交示例。应先搜索并读取该主题，确认身份后使用相同作用域与 ID：

```json
{
  "repo_root": "global",
  "git_branch": "demo",
  "agent_name": "demo-agent",
  "thread_id": "demo-input-validation",
  "domain": "learning",
  "summary_1line": "演示输入校验，已覆盖空值与正常值",
  "spec_sections": {
    "背景与目标": "用合成示例学习输入校验。",
    "最新完整方案": "在 demo/validate.mjs 中集中处理输入。",
    "关键规则与参数契约": "空字符串返回明确错误；正常字符串返回处理结果。",
    "核心文件与产物地图": "demo/validate.mjs 与 demo/validate.test.mjs 均为示例文件。"
  },
  "progress_delta": {
    "confirmed": ["合成测试覆盖空字符串和正常字符串。"],
    "ruled_out": ["无需引入外部服务。"],
    "open_next": ["增加仅含空白字符的合成用例。"]
  },
  "candidate_facts": []
}
```

示例不包含真实仓库路径、对话 ID、业务表或运行输出。

## 候选事实与沉淀

证据类型按配置映射为不同等级。纯模型推断不会自动成为长期事实；冲突及指定类别进入人工审阅。沉淀流程只归档明确标记 `completed` 的进展；未完成主题不会仅因超过活跃展示期限而被归档。旧版本已经产生的归档仍可搜索、读取并续写。

分类锁定用于保留用户在界面中作出的分类选择。事实版本关系用于追踪更新；本地 Git 用于记录真源变更。它们不能代替证据核验、独立备份或访问控制。

沉淀可以由 CLI 手动触发，macOS 安装流程也可配置定时任务。深度语义整理若调用宿主 Agent，会遵循该宿主的数据处理方式；系统自身不需要独立模型 API Key。

## 接入方式

- **MCP HTTP**：默认端点为 `http://127.0.0.1:8765/mcp`。
- **MCP Stdio**：启动 `node --no-warnings src/cli/mem.mjs stdio`。
- **REST**：由 `src/server/http_server.mjs` 提供，参考自建 Agent 客户端。
- **Hook**：会话启动、提问前和结束前分别负责目录注入、上下文路由与漏写提醒。

共有八个 MCP 工具：

| 工具 | 作用 |
| --- | --- |
| `list_active_threads` | 获取近期活跃目录，不能代替完整历史搜索 |
| `search_threads` | 在当前项目与分支搜索活跃、休眠及归档候选 |
| `read_thread` | 按作用域与 ID 读取当前记录或最新归档的说明书和进展 |
| `commit_turn_memory` | 更新进展、说明书及候选事实；必要时返回任务辨认门禁 |
| `mark_thread_done` | 明确标记任务完成，供后续沉淀归档 |
| `lookup_fact` | 查找长期事实 |
| `search_lessons` | 检索长期经验 |
| `get_work_timeline` | 按时间回顾进展与沉淀记录 |

自建 Agent 可使用两个对应的 REST 入口：

```http
POST /v1/search-threads
Content-Type: application/json

{"repo_root":"global","git_branch":"demo","query":"演示输入校验"}
```

搜索只返回候选，不替调用方自动决定任务。确认候选身份后，用返回的主题 ID 读取：

```http
POST /v1/read-thread
Content-Type: application/json

{"repo_root":"global","git_branch":"demo","thread_id":"demo-input-validation"}
```

随后通过 `commit_turn_memory` 或 `POST /v1/commit` 使用同一作用域和 ID 提交变化。若确认为独立新任务，应选择不同 ID，显式填写 `new_thread: true`。不能因为工具调用成功返回就忽略 `thread_resolution_required`。

具体字段与返回值以 `src/server/tools.mjs`、`src/server/http_server.mjs` 为准。

## 隐私与运行边界

程序在正常使用中可能处理项目路径、会话标识、任务摘要、证据引用和业务事实。这些信息可能出现在可读真源、SQLite、日志、本地 Git 历史，以及返回给宿主 Agent 的工具结果中。

发布程序时，只发布审核后的源码与合成示例。不要发布个人记忆目录、已有安装包、配置备份、日志、数据库或原始会话；删除工作区文件也不能清除已经进入 Git 历史的内容。

“同机共用”意味着获准连接服务或读取记忆目录的进程可以接触记忆。不要把监听端口映射到公网，也不要将普通分类筛选理解为授权机制。宿主与外部模型之间的传输范围需要单独确认。

## 验证方式

仓库测试使用合成数据检验核心行为。运行测试前应确认测试目录与真实记忆隔离。发布前需审核待提交文件及 Git 对象，检查个人标识、凭据、运行数据和意外二进制文件；静态扫描通过不代表能排除所有漏洞。
