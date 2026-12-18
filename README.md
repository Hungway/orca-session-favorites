# orca-session-favorites（会话收藏）

面向多服务器工作流的 Orca 官方 API 插件，支持区分并收藏**本机**与**远程配对服务器**的完整智能体会话，不受 Orca 上游更新影响。

## 功能

- **多服务器隔离**：自动发现本机与已配对的远程 Orca 环境，按 `服务器 + 智能体 + 会话 ID` 独立存储，顶部可一键切换服务器范围。
- **三视图覆盖全部会话**：
  - `已收藏`：支持在文件夹中恢复、在当前工作区恢复、交接给智能体、展开对话预览、复制恢复命令、置顶、自定义备注与复制会话 ID。
  - `活跃会话`：列出各服务器工作区当前已打开的聊天与终端智能体，点星标即可收藏。
  - `历史会话`：按智能体折叠分类展示完整去重后的会话（合并换段和分叉片段，自动排除 Bot、自动化后台运行与临时目录探针），支持仅看多轮和全文检索。
- **一键快捷收藏**：命令面板执行「会话收藏：收藏当前工作区活跃会话」或按快捷键 `⌘⇧D`，自动收藏当前聚焦工作区的活跃会话并弹出系统通知。
- **底部状态栏入口**：右侧状态栏常驻显示收藏数量，悬停查看各服务器收藏统计，点击展开或收起右侧收藏面板。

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
