# orca-session-favorites（会话收藏）

面向多服务器工作流的 Orca 官方 API 插件，支持区分并收藏**本机**与**远程配对服务器**的完整智能体会话，不受 Orca 上游更新影响。

## 功能

- **多服务器隔离**：自动发现本机与已配对的远程 Orca 环境，按 `服务器 + 智能体 + 会话 ID` 独立存储，顶部可一键切换服务器范围。
- **三视图覆盖收藏、历史与用量统计**：
  - `已收藏`：点击卡片标题或标题右侧的 ▷ 按钮，复制 Orca 完整原标题，并自动切换到右侧栏「智能体会话历史」、按服务器与「全部」范围填入搜索框。从 Bot 或群聊页面点击时，会先切到项目工作区，再按会话 ID 调用原生卡片的恢复操作。⋯ 菜单支持交接给智能体、展开对话预览、置顶和复制会话 ID。
  - `历史会话`：默认展示 Orca 的完整会话和其他多轮会话，合并换段和未开始的分叉。同名会话用开始时间区分。Bot 主聊天（含被替换的旧主聊天）与侧聊会标出所属 Bot。群聊和群聊标签各显示一条，可搜索、收藏并按 Orca 原生方式恢复。独立的群聊成员记录、Look around、Tidy-up、后台自动化、Bot worker 和临时目录探针会被排除。支持仅看多轮和全文检索。
  - `统计`：按所选服务器范围（全部 / 本机 / 远程服务器）汇总会话 token 用量，顶部展示总量及输入、缓存、输出和缓存命中率。支持「不分组」与「按智能体分组（带小计）」切换，以及按 token 用量正序（低→高）或倒序（高→低）排列。会话卡片沿用历史会话的标题、元信息、标签和点击打开行为。
- **原生会话历史卡片星标**：Orca 自带「智能体会话历史」的每张卡片右下角显示星标（空心 ☆ 未收藏、橙色 ★ 已收藏），点击即收藏或取消，与插件面板双向同步，不会打开或恢复会话。本功能经 Orca 主进程的本机调试接口注入页面，依赖 Orca 的页面结构；对应不上的卡片不显示星标，Orca 更新后结构变化时安静失效，插件面板不受影响。群聊恢复和跨页面打开也依赖这条 macOS 注入路径。找不到对应的恢复按钮时，保留已打开的历史搜索。
- **多关键词搜索**：空格分开的多个词须全部出现（标题、摘要或正文均可，顺序和大小写不限，全角字符按半角处理），标题同时含全部词的会话排在最前。
- **一键快捷收藏**：命令面板执行「会话收藏：收藏当前工作区活跃会话」或按快捷键 `⌘⇧D`，自动收藏当前聚焦工作区的活跃会话并弹出系统通知。

## Token 统计口径与数据源

- **单位与精度**：一律使用 billion tokens（`B`，`1 B = 10^9 tokens`）。100 万 token 以上保留 4 位小数（如 `0.0035 B`），更小会话自动扩展至 5–6 位小数（不足 1,000 tokens 记为 `<0.000001 B`）；鼠标悬停任意数字均显示精确的整数 token 数。
- **统计口径**：
  - `缓存`：仅统计缓存命中读取的 token。
  - `输入`：非缓存输入 + 缓存写入（将缓存写入并入输入，悬停「输入」时同时列出新输入与缓存写入明细）。
  - `输出`：模型输出 token（包含各智能体已折入输出字段的思考/推理 token）。
  - `总量`：`输入 + 缓存 + 输出`。
  - `缓存命中率`：`缓存 ÷ (输入 + 缓存)`，等价于 `缓存读取 ÷ (非缓存输入 + 缓存写入 + 缓存读取)`。
  - 无法获取 token 数据的智能体或会话统一标注「无数据」，排在列表末尾，不计入合计，不做估算。
- **各智能体数据源与去重规则**（全部只读访问原始会话记录，按会话单归属分配文件避免跨会话重复计数）：
  - **Claude**：读取会话 `.jsonl`（及同会话 `subagents/*.jsonl`）中 `type="assistant"` 的 `message.usage`（`input_tokens`、`cache_creation_input_tokens`、`cache_read_input_tokens`、`output_tokens`），按 `message.id`（回退 `requestId` / `uuid`）取各字段最大值去重，消除流式分块、多内容块和换段/分叉重复。
  - **Codex**：读取 `.jsonl` / `.jsonl.zst` 中 `event_msg`（`payload.type="token_count"`）的累计 `total_token_usage`（回退 `token_usage_record.payload.thread_token_usage`）。按单调分段取峰值，忽略重复的 `token_count` 广播并兼容文件内计数重置；因 OpenAI/Codex 的 `input_tokens` 已包含 `cached_input_tokens`，拆分非缓存输入为 `max(0, input_tokens - cached_input_tokens - cache_write_input_tokens)`。
  - **Antigravity**：读取 `transcript_full.jsonl` / `transcript.jsonl` 中含 `input_tokens` / `output_tokens` 的记录（`PLANNER_RESPONSE`、`CHECKPOINT`），其 `input_tokens` 为非缓存输入、与 `cache_read_tokens` 互斥；跨换段文件按 `response_id` 或 `(created_at, step_index, type, ...)` 去重。
  - **DeepSeek Harness（DSH）**：读取 `session.v4.jsonl.zstd` / `.jsonl` 中 `assistant/message` 与 `compaction/summary` 的 `data.usage`（`inputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`，其中 `inputTokens` 为非缓存输入），忽略失败重试的 `assistant/attempt`，按 `data.message.id` / `data.compactionId` 去重。
  - **CodeBuddy**：读取 `.jsonl` 中 `providerData.rawUsage`（`prompt_tokens`、`prompt_cache_hit_tokens`、`prompt_cache_miss_tokens`、`completion_tokens`，回退 `providerData.usage`），按 `providerData.messageId`（回退 `(conversationRequestId, stepSeq)`）去重。
  - **Pi**：读取 `.jsonl` 中 `type="message"` 且 `role="assistant"` 的 `message.usage`（`input`、`cacheRead`、`cacheWrite`、`output`），跳过全零错误占位行并按消息 `id` 去重。
  - **Bot 群聊 / 群聊标签**：汇总该房间内全部成员会话的去重用量，不单独列出成员会话。
- **远程读取与增量缓存**：已配对远程服务器沿用本插件现有的 SSH 只读执行链路，在远程本机完成解析和去重后仅传回变更会话的紧凑增量 JSON。统计缓存保存在插件自有存储中，按会话全部 transcript 文件的 `realpath + mtime + size + 解析器版本` 指纹做增量更新；后台异步扫描，不阻塞面板打开与切换。

## 安装

```sh
# 从 GitHub 安装
orca plugin install Hungway/orca-session-favorites --json
# 或从本地克隆目录安装
orca plugin install "$PWD" --json
# 按提示带 --approve <fingerprint> 确认一次即可启用
```

## 测试与校验

```sh
node --experimental-strip-types --test tests/*.test.ts
orca plugin validate . --json
orca plugin check . --json
```
