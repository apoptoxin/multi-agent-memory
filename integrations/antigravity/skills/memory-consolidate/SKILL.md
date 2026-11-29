---
name: memory-consolidate
description: >-
  触发多 Agent 共享记忆系统的冷热沉淀流程：使用当前宿主 Agent 模型对短期候选事实执行证据校验与冲突分析，
  并将明确已结项的短期进展蒸馏为长期经验库。无需外部小模型。
---

# Memory Consolidation Skill（冷热记忆沉淀）

> **表达与语言要求**：沉淀写入长期事实库、经验案例库及待审阅提案的所有内容，必须使用**通俗易懂的简体中文说人话**（先讲结论、少堆黑话和无意义哈希，仅表名、字段名、文件名保留原文）。若短期记录里存在英文或晦涩的机器腔描述，沉淀整理时统一改写为普通人一眼就能看懂的大白话后再落库。

未完成事项即使超过 48 小时也只从活跃目录隐藏，不要因时间将其标记完成或归档。

当用户要求“整理记忆 / 沉淀长期记忆 / 运行 memory-consolidate”时，按以下步骤执行：

1. 运行以下命令预览本次待沉淀的候选事实与明确已结项进展线程：
   ```bash
   ~/.local/share/multi-agent-memory/bin/mem consolidate --prepare
   ```
2. 审阅输出结果，检查是否存在：
   - 与现有长期事实冲突的候选指标口径或表映射；
   - 含有高价值排障弯路（`ruled_out` + `confirmed`）的已结项线程；
   - 未人工锁定（`domain_locked` 不为 `true`）但大类归属不准确的记录（按语义核对 `work` 工作 / `learning` 学习 / `exploration` 探索尝试；如有误判，可先调 `POST http://127.0.0.1:8765/v1/domain` 修正）。
3. 执行正式冷热沉淀（自动过滤 Tier 3 纯猜测、安全晋升 Tier 1/2 事实、冲突项送入 `pending_review`、蒸馏经验库并归档明确 completed 的线程）：
   ```bash
   ~/.local/share/multi-agent-memory/bin/mem consolidate
   ```
4. 若返回报告中 `sentToReview` 非空，列出待审阅条目摘要，并提示用户可运行 `~/.local/share/multi-agent-memory/bin/mem review`（或在对话中确认后由你执行 `--approve <id>` / `--reject <id>`）。
