# orca-session-favorites（会话收藏）

面向多服务器工作流的 Orca 官方 API 插件，支持区分并收藏**本机**与**远程配对服务器**的完整智能体会话，不受 Orca 上游更新影响。

## 功能

- **多服务器隔离**：自动发现本机与已配对的远程 Orca 环境，按 `服务器 + 智能体 + 会话 ID` 独立存储，顶部可一键切换服务器范围。
- **三视图覆盖收藏、历史与用量统计**：
  - `已收藏`：点击卡片标题或标题右侧的 ▷ 按钮，复制 Orca 完整原标题，并自动切换到右侧栏「智能体会话历史」、按服务器与「全部」范围填入搜索框，再按会话 ID 点原生卡片的恢复按钮，直接打开会话。从 Bot 或群聊页面点击时，会先切到项目工作区。会话标签页出现后才提示「已打开」；Orca 打不开时（例如所属项目已移除）显示 Orca 给出的原因。⋯ 菜单支持交接给智能体、展开对话预览、置顶和复制会话 ID。
  - `历史会话`：默认展示 Orca 的完整会话和其他多轮会话，合并换段和未开始的分叉。同名会话用开始时间区分。Bot 主聊天（含被替换的旧主聊天）与侧聊会标出所属 Bot。群聊和群聊标签各显示一条，可搜索、收藏并按 Orca 原生方式恢复。独立的群聊成员记录、Look around、Tidy-up、后台自动化、Bot worker 和临时目录探针会被排除。支持仅看多轮和全文检索。
  - `统计`：按所选服务器范围（全部 / 本机 / 远程服务器）统计各主机上各智能体的全部 token 用量（含不在历史列表里的 worker、自动化、已归档等记录，不含 Pi），按主机、同智能体全局去重，顶部展示总合计及输入、缓存、输出和缓存命中率。支持「不分组」「按智能体（带小计）」「按模型」切换，以及按 token 用量正序（低→高）或倒序（高→低）排列。会话列表只显示有 token 记录的历史会话，不在列表中的用量归入各智能体下的一行「其他（worker、自动化、已归档等，未在历史中列出）」，保证列表各行之和等于小计；无 token 记录的会话不单独占卡片，在小计处以小字标注数量。会话卡片沿用历史会话的标题、元信息、标签和点击打开行为。
- **按 Bot 或群筛选**：点卡片上的 Bot 名，在 `历史会话` 里列出这个 Bot 的全部会话，依次是已归档（标题以「归档」结尾）、未归档、参与的群聊；点群聊标签，列出这个群的主群聊和全部标签，已归档的在前。筛选时可以继续搜索，点顶部带 × 的标签回到原来的分页、搜索词和位置。
- **收藏文件夹**：`已收藏` 里可以把会话归进文件夹，名称、图标和操作与 Orca 左侧栏的 Bot 文件夹一致。标题栏的文件夹按钮新建；文件夹的 ⋯ 或右键菜单可置顶、添加会话、更改图标（图标、表情符号、字母、图片）、重命名、上移、下移和删除；会话的 ⋯ 或右键菜单有「移至文件夹」。会话可以拖进文件夹，拖到底部「无文件夹」即移出；文件夹可以上下拖动排序。每个会话只属于一个文件夹，删除文件夹不会删除收藏。搜索时自动展开有结果的文件夹。
- **原生会话历史卡片星标**：Orca 自带「智能体会话历史」的每张卡片右下角显示星标（空心 ☆ 未收藏、橙色 ★ 已收藏），点击即收藏或取消，与插件面板双向同步，不会打开或恢复会话。本功能经 Orca 主进程的本机调试接口注入页面，依赖 Orca 的页面结构；对应不上的卡片不显示星标，Orca 更新后结构变化时安静失效，插件面板不受影响。群聊恢复和跨页面打开也依赖这条 macOS 注入路径。找不到对应的恢复按钮时，保留已打开的历史搜索。
- **标签页右键「加入收藏」**：右击任意会话标签页（普通聊天、Bot 聊天、群聊、终端里的智能体），「标签颜色」上方有「加入收藏」，已收藏的显示「取消收藏」，与面板和卡片星标同步。普通终端、网页和文件标签没有这一项。刚打开、插件还没读到的会话，点击后会先刷新再收藏。与星标走同一条注入通道，依赖项在 `orca-deps.json` 的 `tab-menu` 下；菜单结构变化时这一项不出现，Orca 原有菜单不受影响。
- **多关键词搜索**：空格分开的多个词须全部出现（标题、摘要或正文均可，顺序和大小写不限，全角字符按半角处理），标题同时含全部词的会话排在最前。
- **一键快捷收藏**：命令面板执行「会话收藏：收藏当前工作区活跃会话」或按快捷键 `⌘⇧D`，自动收藏当前聚焦工作区的活跃会话并弹出系统通知。

## Token 统计口径与数据源

- **单位与精度**：
  - 顶部大号总合计在 `>= 0.01 B` 时使用 billion tokens（`B`，`1 B = 10^9 tokens`）保留 **2 位小数**（如 `12.01 B`）。
  - 其他所有数字（合计下的输入、缓存、输出、智能体小计、会话行与「其他」行）在 `>= 0.01 B` 时使用 `B` 保留 **4 位小数**（如 `2.5342 B`）。
  - 任何低于 `0.01 B` 的正数自动改用 million tokens（`M`，`1 M = 10^6 tokens`）保留 **2 位小数**（如 `3.50 M`，不足 `0.005 M` 记为 `<0.01 M`，`0` 记为 `0 B`）。
  - 鼠标悬停任意数字均显示精确的整数 token 数；缓存命中率统一保留 **1 位小数**。
- **统计口径**：
  - `缓存`：仅统计缓存命中读取的 token。
  - `输入`：非缓存输入 + 缓存写入（将缓存写入并入输入，悬停「输入」时同时列出新输入与缓存写入明细）。
  - `输出`：模型输出 token（包含各智能体已折入输出字段的思考/推理 token）。
  - `总量`：`输入 + 缓存 + 输出`。
  - `缓存命中率`：`缓存 ÷ (输入 + 缓存)`，等价于 `缓存读取 ÷ (非缓存输入 + 缓存写入 + 缓存读取)`。
  - 统计页不包含 Pi。无 token 记录的会话不单独占卡片、不计入合计，改为在智能体小计（或不分组顶部摘要）以小字说明「N 个会话无 token 记录」，不做估算。
- **全量覆盖与全局去重规则**（全部只读访问原始会话记录，按主机 + 智能体范围全局去重，同一条消息仅计一次并归属最早出现它的会话或文件）：
  - **历史列表外记录归口**：除历史列表已收录的会话外，同步扫描主机上同智能体的其余全部 transcript 文件（Bot worker、自动化运行、Look around、Tidy-up、临时探针、Codex `archived_sessions` 等），在全局去重后汇总到对应智能体下的一行「其他（worker、自动化、已归档等，未在历史中列出）」，保证列表各行之和严格等于智能体小计、各小计之和等于顶部总合计。
  - **Claude**：扫描 `~/.claude/projects` 与 `<orca>/claude-profiles/*/home/projects` 全部 `.jsonl`（含 `subagents/*.jsonl`，按真实路径去重符号链接），提取 `type="assistant"` 的 `message.usage`（`input_tokens`、`cache_creation_input_tokens`、`cache_read_input_tokens`、`output_tokens`），按 `message.id`（回退 `requestId` / `uuid`）全主机全局去重取各字段最大值，消除流式分块、多内容块及恢复/分叉/子代理跨文件复制重复。
  - **Codex**：扫描 `~/.codex/sessions`、`~/.codex/archived_sessions` 及 Orca Codex 账户目录下全部 `.jsonl` / `.jsonl.zst`。优先按 `event_msg`（`payload.type="token_count"`）中各独立 `total_token_usage` 步长对应的 `last_token_usage` 累加并按 `(timestamp, total_token_usage, last_token_usage)` 全局去重，既忽略重复的速率限制广播，又消除分叉/子线程继承父线程累计基线导致的重复计数；缺少 `last_token_usage` 时回退 `total_token_usage` / `thread_token_usage` 单调分段峰值；非缓存输入拆分为 `max(0, input_tokens - cached_input_tokens - cache_write_input_tokens)`。
  - **Antigravity**：扫描 `~/.gemini/antigravity-cli/brain`、`~/.gemini/antigravity/brain` 与 `<orca>/agy-sessions` 中各会话的 `transcript_full.jsonl`（缺失时回退 `transcript.jsonl`，跳过 `chunks/` 分片镜像），读取含 `input_tokens` / `output_tokens` 的记录（`PLANNER_RESPONSE`、`CHECKPOINT`），其 `input_tokens` 与 `cache_read_tokens` 互斥；全主机按 `response_id` 或 `(created_at, step_index, type, ...)` 全局去重。
  - **DeepSeek Harness（DSH）**：扫描 `~/.dsh/sessions` 全部 `session.v4.jsonl.zstd` / `.jsonl`，读取 `assistant/message` 与 `compaction/summary` 的 `data.usage`（`inputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`），忽略失败重试的 `assistant/attempt`，全主机按 `data.message.id` / `data.compactionId` 全局去重。
  - **CodeBuddy**：扫描 `~/.codebuddy/projects` 全部 `.jsonl`，读取 `providerData.rawUsage`（`prompt_tokens`、`prompt_cache_hit_tokens`、`prompt_cache_miss_tokens`、`completion_tokens`，回退 `providerData.usage`），全主机按 `providerData.messageId`（回退 `(conversationRequestId, stepSeq)`）全局去重。
  - **Bot 群聊 / 群聊标签**：按各成员所属智能体分别纳入对应智能体的全主机全局去重与小计（不分组视图合并显示房间总用量），避免跨智能体成员串算到单个智能体名下，且成员会话不单独列出。
- **远程读取与增量缓存**：已配对远程服务器沿用本插件现有的 SSH 只读执行链路，在远程本机完成全量扫描、解析与去重后仅传回变更智能体的紧凑增量 JSON。统计缓存保存在插件自有存储中，按各主机、各智能体全部 transcript 文件的 `realpath + mtime + size + 归属 + 解析器版本` 指纹做增量更新；后台异步扫描，不阻塞面板打开与切换。

## 按模型统计

「按模型」只列各模型的总量、输入、缓存、输出和命中率，不列会话，各行之和等于顶部总合计。

- **归类依据**：逐条消息取实际应答的模型，中途换过模型的会话会拆到各自的模型下。
  - Claude 与 Antigravity 取消息自带的模型名；Codex 取该轮 `turn_context` 的模型。
  - DSH 优先取上游响应里的模型名（`replayState.response.model`），没有时才用请求的模型名，这样智能分流等路由名会还原成实际模型。经本机 Codex CLI 转发、只记为 `default` 的轮次，若同一时刻有 token 增量完全一致的 Codex 会话，只计入 Codex，在 DSH 小计里以小字注明转发量；对不上的仍留在 DSH，单独列为「未识别：default」。
  - Antigravity 压缩上下文的记录（`CHECKPOINT`）不写模型名，归入同一会话里离它最近、有名字的模型（先看之前，再看之后）；整个会话都没有名字时，归入该主机上 Antigravity 用量最多的模型。
  - CodeBuddy 取 `rawUsage.model_calls` 里实际调用的模型。
- **归并规则**：同一家、同一档位的不同版本合并（`gpt-5.6-luna` 与 `gpt-6-luna` 都是 GPT Luna，`claude-opus-5-5` 与 `opus-5-6` 都是 Claude Opus）；Claude、GPT、Gemini 的不同档位分开。DeepSeek、MiniMax、Hy、Kimi、Qwen、GLM 各算一个模型，不分档位。推理强度、日期、`preview`、`free` 等后缀不算档位。没有档位名的 GPT 保留版本号，如 `GPT 5.5`。
- **Codex 自动审查**：`codex-auto-review` 是服务端代号，本地记录不写实际模型，一律计入 GPT Luna。
- **单独成行**：智能体没写模型名的用量标「智能体名（未记录模型）」，认不出的名称标「未识别：原始名」。

## WorkBuddy 积分折算

统计页的小卡片显示「每 1000 积分 ≈ 多少 token」，国内版和国际版各一行，并分列输入、缓存、输出；悬停可看按模型、渠道和时段的分项。两边单价差好几倍，不合成一个数，否则它只会跟着两边的用量比例变。

- **数据来源**：每次请求返回的实扣积分，即 DSH 记录的 `usage.workbuddyCredits` 与 CodeBuddy 记录的 `rawUsage.credit`。不调用任何接口，也不用定价表估算。
- **算法**：国内版、国际版分别用实际扣费请求的 token 合计 ÷ 这些请求的积分合计 × 1000，包含全部模型。CodeBuddy 按国内价扣费，计入国内版。
- **不计入折算**：扣费为 0 的免费用量，以及没有扣费记录的请求（较早版本的 DSH 不记录积分）。两者的 token 数在卡片里另列。
- **时段**：DeepSeek 分项按北京时间划分，工作日 9–12 点与 14–18 点为全价时段，其余时间和周末全天为闲时半价（法定节假日没有核实过，仍按星期几算）。这是从实扣记录归纳出的规律，只用于分项显示，不影响折算结果。

## Orca 更新后失效怎么修

本插件通过根目录的 `orca-deps.json` 记录对 Orca 页面标记、React 属性、数据库表列和 CLI 命令的依赖，并在启动时与运行中自动体检（`src/health.ts`）：

- **自动隔离与提示**：每次 Orca 版本或插件版本变化时，插件会异步扫描安装包内的编译产物（`app.asar.unpacked/out/{renderer,main,shared,cli}` 与 `app.asar`），结果缓存到插件存储中，同一版本不重复扫。清单按 `severity` 区分 `core` 与 `minor`：仅 `core` 标记静态缺失时才会停用对应项并在三个分页标签下方显示一行次要文字提示（运行时连续异常仅提示与上报，保持通道以便自动恢复）；仅 `minor` 变化时只写日志与上报，不停用功能也不在面板提示；找不到安装包或读取异常时记为「无法检查」，不会误报。
- **可选自动上报**：如需在检测到失效时向本机维护 Bot 发通知，可在本机创建 `~/.config/orca-plugin-health.json`，写入 `{"to":"bot:<维护者名>"}`。文件不存在时只写插件日志，不发送消息；同一组「Orca 版本 + 插件版本 + 失效项」只报一次。
- **排查与修复步骤**：
  1. 从插件日志或通知里的 `缺失依赖`、`needles`、`Orca 源码` 和 `插件文件` 定位变更点。
  2. 对照新版 Orca 源码核实新标记、新表列或新命令参数，按需修改对应源码文件（修改注入窗口的星标脚本时须递增 `STAR_VERSION`，不要改共用定时器名 `__orcaFavJumpInspTimer`）。
  3. 同步更新 `orca-deps.json` 中的 `needles` / `appNeedles`、`files` 与 `verifiedOrca`。
  4. 运行 `node --experimental-strip-types --test tests/*.test.ts` 与 `orca plugin check . --json`，确认清单一致性测试和全部功能测试通过后再发布更新。

## 文件夹图标数据

`panel/folder-icons.js` 的图形取自 Lucide 0.577.0（ISC License），与 Orca 的文件夹图标同一套、同一顺序；`panel/folder-emoji.js` 的中文名称和搜索词取自 emojibase-data 18.0.0（MIT License），打开表情符号页时才加载。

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
