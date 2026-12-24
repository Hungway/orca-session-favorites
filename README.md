# orca-session-favorites（会话收藏）

面向多服务器工作流的 Orca 官方 API 插件，支持区分并收藏**本机**与**远程配对服务器**的完整智能体会话，不受 Orca 上游更新影响。

## 功能

- **多服务器隔离**：自动发现本机与已配对的远程 Orca 环境，按 `服务器 + 智能体 + 会话 ID` 独立存储，顶部可一键切换服务器范围。
- **三视图覆盖全部会话**：
  - `已收藏`：点击卡片标题或标题右侧的 ▷ 按钮，复制 Orca 完整原标题，并自动切换到右侧栏「智能体会话历史」、按服务器与「全部」范围填入搜索框（找不到元素时静默退回仅复制）；⋯ 菜单里可交接给智能体，另支持展开对话预览、置顶与复制会话 ID；卡片标题始终与 Orca 里的标题一致。
  - `活跃会话`：列出各服务器工作区当前已打开的聊天与终端智能体，点星标即可收藏。
  - `历史会话`：默认展示 Orca 里的完整会话与 Orca 之外的多轮会话（合并换段和未开始分叉，保留 Bot 主聊天（含被替换的旧主聊天）与侧聊并标出所属 Bot，自动排除 Bot 群聊成员会话、Look around、Tidy-up、自动化后台运行、Bot worker 与临时目录探针；同名不同会话显示开始时间区分），支持仅看多轮和全文检索。
- **一键快捷收藏**：命令面板执行「会话收藏：收藏当前工作区活跃会话」或按快捷键 `⌘⇧D`，自动收藏当前聚焦工作区的活跃会话并弹出系统通知。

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
