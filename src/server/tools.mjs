/**
 * M7: Standard MCP Tool definitions & execution handlers shared across Stdio and Streamable HTTP.
 */
import { searchThreads } from '../core/thread_search.mjs';

function threadScope(runtime, args) {
  let repoRoot = args.repo_root || '';
  let branch = args.git_branch || '';
  if (!repoRoot && args.conversation_id && runtime.sessionState) {
    const session = runtime.sessionState.getSessionContext(args.conversation_id);
    repoRoot = session?.repoRoot || '';
    branch = branch || session?.gitBranch || '';
  }
  return { repoRoot: repoRoot || 'global', branch };
}

export const MCP_TOOLS = [
  {
    name: 'commit_turn_memory',
    description:
      '提交本轮任务的短期记忆：包含《当前最新完整说明书》（spec_sections，按章节增量维护任务最新全貌，供跨 Agent 无损接力）、三栏快照（搞定了啥、排除了啥坑、下一步干啥）以及带证据等级的候选事实。凡有实质代码改动、方案共创、排查或口径核验的轮次结束前调用。写作要求：用通俗简体中文“说人话”（禁机器日志腔和无意义哈希），但方案全貌、规则契约、参数口径等接力细节必须写透。',
    inputSchema: {
      type: 'object',
      properties: {
        repo_root: {
          type: 'string',
          description: '强烈建议传入当前项目根目录绝对路径；若当前无活跃项目工作区，请统一传 "global"',
        },
        git_branch: { type: 'string', description: '当前 Git 分支名（省略时自动探测）' },
        agent_name: {
          type: 'string',
          description: '调用方 Agent 名称，如 antigravity / codex / custom-agent',
        },
        conversation_id: { type: 'string', description: '可选：当前会话 ID，用于关联会话工作区与 Stop Hook 核验' },
        thread_id: {
          type: 'string',
          description: '任务主题标识（简短易懂的英文/拼音标识，如 gmv-reconcile；同主题持续复用同一 ID）',
        },
        new_thread: {
          type: 'boolean',
          description: '默认 false。新建前先 search_threads 并读取相关候选；仅在已确认是独立新事项时传 true 并使用不同 ID。thread_resolution_required 或 thread_id_exists 均表示尚未写入，不能当作成功。',
        },
        summary_1line: {
          type: 'string',
          description: '用大白话一句话说清“当前最新进展/结论”（简体中文，35字以内，供目录索引展示）',
        },
        domain: {
          type: 'string',
          enum: ['work', 'learning', 'exploration'],
          description:
            '必填，请结合整轮对话语义判断归属大类：work（工作：正式业务开发、需求、MR/评审、线上排障、数仓表与业务口径）、learning（学习：技术原理调研、教程、读书/课程笔记、知识梳理）、exploration（探索尝试：个人效率工具搭建、新技术 PoC/Demo、实验折腾、灵感试水）。',
        },
        spec_sections: {
          type: 'object',
          description:
            '《当前最新完整说明书》分章节字典（Key 为章节标题，Value 为该章节最新完整 Markdown 内容）。推荐 4 大通用章节：「背景与目标」「最新完整方案」「关键规则与参数契约」「核心文件与产物地图」，也支持按需扩展自定义章节。首轮建档请写全核心章节；后续迭代仅需传入本轮新增或有变动的章节（未传章节服务端自动原样保留；已推翻的旧设计直接用最新终态覆盖，不留矛盾旧话；传空字符串或 null 可删除废弃章节）。源码或超长原文勿全文照抄，在「核心文件与产物地图」中写明绝对路径或飞书文档链接及职责摘要。',
          additionalProperties: {
            type: ['string', 'null'],
          },
        },
        replace_spec: {
          type: 'boolean',
          description: '是否清空旧说明书并用本次 spec_sections 全量替换（默认 false 为按章节局部增量覆盖合并）',
        },
        touched_files: {
          type: 'array',
          items: { type: 'string' },
          description: '本轮涉及的主要文件、脚本或产物路径',
        },
        replace_open_next: {
          type: 'boolean',
          description: '是否用新的 open_next 覆盖旧待办（默认 false 为滚动合并）',
        },
        progress_delta: {
          type: 'object',
          properties: {
            confirmed: {
              type: 'array',
              items: { type: 'string' },
              description: '说人话（简体中文）：本轮敲定的关键里程碑或核心结论（供周报/双月总结回溯）',
            },
            ruled_out: {
              type: 'array',
              items: { type: 'string' },
              description: '说人话（简体中文）：排除了哪个方向、踩过什么坑及原因（直接写“别往XX查/做了，因为YY”）',
            },
            open_next: {
              type: 'array',
              items: { type: 'string' },
              description: '说人话（简体中文）：下一个 Agent 接手后的精确第一步待办',
            },
          },
        },
        candidate_facts: {
          type: 'array',
          description: '本轮发现的跨任务可复用客观事实线索（仅写入候选池，经验证后才进长期权威库；必须用通俗简体中文写清）',
          items: {
            type: 'object',
            required: ['entity', 'statement', 'evidence_type'],
            properties: {
              entity: { type: 'string', description: '核心实体/指标/表名，如 GMV 或 demo_catalog' },
              category: {
                type: 'string',
                enum: ['table_mapping', 'metric_definition', 'domain_rule', 'system_constraint', 'general'],
              },
              aliases: { type: 'array', items: { type: 'string' }, description: '中文别名或常用同义词列表' },
              related_tables: { type: 'array', items: { type: 'string' } },
              statement: {
                type: 'string',
                description: '像给新人讲业务一样用简体中文说清事实（如：查XX看哪张表、怎么算、要过滤啥；表名/字段名保留原文）',
              },
              evidence_type: {
                type: 'string',
                enum: [
                  'user_confirmed',
                  'ddl_or_code_verified',
                  'sql_executed',
                  'test_passed',
                  'command_verified',
                  'model_inferred',
                ],
                description: '证据来源类型（model_inferred 将被沉淀门控拦截）',
              },
              evidence_ref: { type: 'string', description: '证据出处，如文件路径+行号、命令或执行过的 SQL 摘要' },
            },
          },
        },
      },
      required: ['thread_id', 'summary_1line', 'domain'],
    },
  },
  {
    name: 'lookup_fact',
    description:
      '查询长期权威事实库（如某业务实体对应哪张数仓表、字段含义、核心指标的数据口径与生效版本）。优先精确实体/表名/别名命中。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询关键词、表名、指标名或业务问题' },
        entity_hint: { type: 'string', description: '可选：精确实体名提示（如 GMV / demo_catalog）' },
        limit: { type: 'number', description: '返回条数上限，默认 5' },
        include_inactive: { type: 'boolean', description: '是否包含已被覆盖的历史旧口径，默认 false' },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_lessons',
    description: '检索从历史工作进展中沉淀出的长期排障经验与避坑案例库。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '报错信息、症状或排障场景关键词' },
        limit: { type: 'number', description: '返回条数上限，默认 3' },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_threads',
    description: '在当前仓库与分支中检索活跃、休眠和归档事项。续聊或创建新事项前先搜索；候选只表示可能相关，先 read_thread 核对，再复用原 ID 续写。不会自动合并或恢复记录。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '事项主题或有辨识度的关键词；也可提供已知 thread_id 或 touched_files。没有主题线索时不猜测事项' },
        thread_id: { type: 'string', description: '可选：已知事项 ID，精确查找优先' },
        repo_root: { type: 'string', description: '项目根目录绝对路径（无活跃工作区传 "global"）' },
        git_branch: { type: 'string', description: 'Git 分支名' },
        conversation_id: { type: 'string', description: '可选：用于恢复当前会话的工作区' },
        touched_files: { type: 'array', items: { type: 'string' }, description: '可选：与事项有关的文件，用于辅助检索' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回多少条候选，默认 5' },
      },
    },
  },
  {
    name: 'list_active_threads',
    description: '列出当前仓库与分支下近期活跃进展目录。48 小时只影响活跃展示；跨天续聊、休眠或归档事项请用 search_threads 查找。',
    inputSchema: {
      type: 'object',
      properties: {
        repo_root: { type: 'string', description: '项目根目录绝对路径（无活跃工作区传 "global"）' },
        git_branch: { type: 'string', description: 'Git 分支名（省略时自动探测）' },
        conversation_id: { type: 'string', description: '可选：当前会话 ID' },
      },
    },
  },
  {
    name: 'read_thread',
    description: '按当前仓库、分支和 ID 深读事项，含休眠和归档记录的完整说明书与进展。只读，不会恢复或改写记录；确认续聊后用原 ID 调用 commit_turn_memory。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: '主题 ID（从目录或 list_active_threads 获取）' },
        repo_root: { type: 'string', description: '项目根目录绝对路径（无活跃工作区传 "global"）' },
        git_branch: { type: 'string', description: 'Git 分支名' },
        conversation_id: { type: 'string', description: '可选：用于恢复当前会话的工作区' },
      },
      required: ['thread_id'],
    },
  },
  {
    name: 'mark_thread_done',
    description: '标记某短期进展任务已完结，将其从活跃目录移除并纳入下一次冷热沉淀（蒸馏经验/归档）。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: '待结项的主题 ID' },
        repo_root: { type: 'string', description: '项目根目录绝对路径（无活跃工作区传 "global"）' },
        git_branch: { type: 'string', description: 'Git 分支名' },
        conversation_id: { type: 'string', description: '可选：当前会话 ID' },
      },
      required: ['thread_id'],
    },
  },
  {
    name: 'get_work_timeline',
    description:
      '按时间范围回溯所有沉淀与进行中的工作记录（聚合活跃进展、archive 历史归档、长期经验库与权威事实变更），默认拉取最近 60 天（双月），适合用来写周报、月报、双月总结或复盘做过的事项。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '回溯最近多少天，默认 60（双月）；若指定了 start_date 则以日期为准' },
        start_date: { type: 'string', description: '可选：开始日期，格式 YYYY-MM-DD（如 2026-10-01）' },
        end_date: { type: 'string', description: '可选：结束日期，格式 YYYY-MM-DD（默认今天）' },
        repo_filter: { type: 'string', description: '可选：按项目名或路径关键词筛选' },
        domain: {
          type: 'string',
          enum: ['work', 'learning', 'exploration'],
          description: '可选：按大类筛选（work=工作 / learning=学习 / exploration=探索尝试）；写正式工作双月总结时建议传 work',
        },
        include_temp: { type: 'boolean', description: '是否包含临时测试/selftest 目录记录，默认 false' },
      },
    },
  },
];

export function executeMcpTool(runtime, name, args = {}) {
  switch (name) {
    case 'commit_turn_memory':
      return runtime.shortTerm.commitTurnMemory(args);

    case 'lookup_fact': {
      const results = runtime.indexer.lookupFacts(args.query, {
        entityHint: args.entity_hint || '',
        limit: Number(args.limit || 5),
        includeInactive: Boolean(args.include_inactive),
      });
      return {
        query: args.query,
        count: results.length,
        facts: results,
      };
    }

    case 'search_lessons': {
      const results = runtime.indexer.searchLessons(args.query, {
        limit: Number(args.limit || 3),
      });
      return {
        query: args.query,
        count: results.length,
        lessons: results,
      };
    }

    case 'search_threads': {
      const scope = threadScope(runtime, args);
      const threads = searchThreads(runtime.store, {
        ...scope,
        query: args.query || '',
        threadId: args.thread_id || '',
        touchedFiles: args.touched_files || [],
        limit: args.limit ?? 5,
      });
      return { query: args.query || '', count: threads.length, threads };
    }

    case 'list_active_threads': {
      let targetRepo = args.repo_root || '';
      let targetBranch = args.git_branch || '';
      if (!targetRepo && args.conversation_id && runtime.sessionState) {
        const sess = runtime.sessionState.getSessionContext(args.conversation_id);
        if (sess?.repoRoot) {
          targetRepo = sess.repoRoot;
          if (!targetBranch && sess.gitBranch) targetBranch = sess.gitBranch;
        }
      }
      targetRepo = targetRepo || 'global';
      const threads = runtime.store.listActiveThreads(targetRepo, targetBranch);
      const indexMd = runtime.store.readBranchIndex(targetRepo, targetBranch);

      return {
        count: threads.length,
        index_markdown: indexMd,
        threads: threads.map((t) => ({
          thread_id: t.thread_id,
          summary_1line: t.summary_1line,
          last_agent: t.last_agent,
          spec_section_keys: Object.keys(t.spec_sections || {}),
          touched_files: t.touched_files,
          updated_at: t.updated_at,
        })),
        other_workspace_threads: [],
      };
    }

    case 'read_thread': {
      const scope = threadScope(runtime, args);
      const thread = runtime.store.readThreadIncludingArchived(
        scope.repoRoot,
        scope.branch,
        args.thread_id,
      );
      if (!thread) {
        return { found: false, thread: null, error: `Thread not found in this workspace and branch: ${args.thread_id}` };
      }
      return { found: true, thread };
    }

    case 'mark_thread_done':
      return runtime.shortTerm.markThreadDone(args);

    case 'get_work_timeline':
      return runtime.getWorkTimeline({
        days: args.days,
        startDate: args.start_date,
        endDate: args.end_date,
        repoFilter: args.repo_filter,
        domain: args.domain,
        includeTemp: Boolean(args.include_temp),
      });

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}
