export type HostKind = 'local' | 'environment' | 'ssh'

export interface InstalledAgentInfo {
  id: string
  name: string
  isDefault?: boolean
}

export interface HostInfo {
  /** Stable key used to scope favorites: 'local', 'env:<id>', or 'ssh:<id>' */
  key: string
  /** Display name shown in server tabs, e.g. '本机 Mac' or 'Remote server' */
  label: string
  /** Raw machine/host name when different from label */
  detail?: string | null
  kind: HostKind
  /** CLI selector value passed to `--environment <selector>` for remote environments */
  envSelector: string | null
  /** Associated workspace hostId prefix in Orca (`local`, `runtime:<id>`, `ssh:<id>`) */
  workspaceHostId: string
  /** Whether the host is currently reachable */
  online: boolean
  /** Indexed historical session count from `orca search --index-status` when known */
  indexedSessionCount?: number | null
  /** Installed agent CLIs on this host (for handoff target picker) */
  installedAgents?: InstalledAgentInfo[]
}

export type SessionSourceKind = 'live-chat' | 'live-terminal' | 'history'

export interface SessionRecord {
  /** Stable key scoped by server: `<hostKey>::<agent>::<sessionId>` */
  favoriteId: string
  hostKey: string
  hostLabel: string
  envSelector: string | null
  /** Primary session identifier (complete parent orcaSessionId when known, else provider sessionId) */
  sessionId: string
  /** Orca structured conversation id, when available */
  orcaSessionId: string | null
  /** Latest provider native session id (for copy-ID and transcript lookup) */
  resumableSessionId?: string | null
  /** All underlying provider nativeIds merged into this complete conversation */
  chainIds?: string[]
  /** Live terminal handle when backed by an open terminal */
  terminalId: string | null
  sourceKind: SessionSourceKind
  agent: string
  title: string
  workspaceId: string | null
  workspaceName: string | null
  /** Owning Orca Bot name for a Bot main chat or side chat; null for ordinary sessions */
  botName?: string | null
  /** Every member Bot of a group chat or group-chat tab; null for other sessions */
  groupBotNames?: string[] | null
  cwd: string | null
  branch: string | null
  snippet: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done' | 'history'
  running: boolean
  messageCount: number | null
  turnCount?: number | null
  createdAt?: number | null
  updatedAt: number
}

export interface FavoriteItem {
  id: string
  hostKey: string
  hostLabel: string
  envSelector: string | null
  sessionId: string
  orcaSessionId: string | null
  resumableSessionId?: string | null
  terminalId: string | null
  sourceKind: SessionSourceKind
  agent: string
  title: string
  customTitle: string | null
  note: string | null
  workspaceId: string | null
  workspaceName: string | null
  botName?: string | null
  groupBotNames?: string[] | null
  cwd: string | null
  branch: string | null
  snippet: string | null
  messageCount?: number | null
  turnCount?: number | null
  createdAt?: number | null
  favoritedAt: number
  updatedAt: number
  pinned: boolean
}

/** An icon name from Orca's folder set, or an emoji, up to two letters, or a small uploaded picture. */
export type FolderIcon =
  | string
  | { type: 'emoji'; emoji: string }
  | { type: 'letters'; text: string }
  | { type: 'image'; src: string }

export interface FavoriteFolder {
  id: string
  name: string
  icon: FolderIcon
  /** `#rrggbb`, or null for the plain look */
  color: string | null
  folded: boolean
  pinned: boolean
  /** Ids of the favorites filed here */
  keys: string[]
}

export type FolderAction =
  | { action: 'create'; name: string; icon?: unknown; color?: unknown; keys?: string[] }
  | { action: 'rename'; id: string; name: string }
  | { action: 'appearance'; id: string; icon?: unknown; color?: unknown }
  | { action: 'fold'; id: string; folded: boolean }
  | { action: 'pin'; id: string; pinned: boolean }
  | { action: 'move'; keys: string[]; folderId: string | null; unfold?: boolean }
  | { action: 'reorder'; id: string; targetId: string; after: boolean }
  | { action: 'delete'; id: string }

export interface FolderActionResult {
  ok: boolean
  folders: FavoriteFolder[]
  /** The folder the change ended in, when there is one */
  id?: string | null
  error?: string
}

export interface WorkspaceSnapshot {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project: string | null
  projectId: string | null
  path: string
  branch: string | null
  hostId: string | null
}

export interface PanelStateSnapshot {
  hosts: HostInfo[]
  workspaces: WorkspaceSnapshot[]
  activeHostKey: string
  activeWorkspaceId: string | null
  activeWorkspaceName: string | null
  favorites: FavoriteItem[]
  folders: FavoriteFolder[]
  liveSessions: SessionRecord[]
  historySessions: SessionRecord[]
  updatedAt: number
  healthNotice?: string | null
}

/** The Bot or group-chat tag a list is narrowed to. `key` is the Bot name, or the encoded group id. */
export interface SessionTag {
  kind: 'bot' | 'group'
  key: string
  hostKey: string
}

export interface SearchSessionsResponse {
  query: string
  hostKey: string
  results: SessionRecord[]
  error?: string | null
}

export interface TranscriptMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface SessionPreviewResult {
  ok: boolean
  messages: TranscriptMessage[]
  cwd: string | null
  branch: string | null
  sessionId: string
  error?: string | null
}

export interface HandoffRequest {
  session: {
    hostKey: string
    hostLabel: string
    envSelector?: string | null
    sessionId: string
    orcaSessionId?: string | null
    sourceKind: string
    agent: string
    title: string
    customTitle?: string | null
    note?: string | null
    workspaceId?: string | null
    workspaceName?: string | null
    cwd?: string | null
    branch?: string | null
    snippet?: string | null
  }
  targetAgent: string
  targetWorkspaceId?: string | null
  surface?: 'chat' | 'terminal'
  extraInstruction?: string | null
}

export interface HandoffResult {
  ok: boolean
  message: string
  outcomeKind?: string | null
  terminalId?: string | null
}

export interface HistoryJumpRequest {
  title: string
  hostKey: string
  hostLabel?: string | null
  envSelector?: string | null
  openNative?: boolean
  sessionIds?: string[]
  waitForVault?: boolean
}

export interface HistoryJumpResult {
  ok: boolean
  reason?: string
  message?: string
  hostSwitched?: boolean
  scopeSwitched?: boolean
  /** true once the session's tab is open, false when Orca did not open it, absent when no card matched */
  opened?: boolean
  /** Orca's own error text when it refused to open the session */
  openError?: string
}

export interface TokenUsage {
  /** Non-cached input tokens (excluding cache read and cache write) */
  nonCachedInputTokens: number
  /** Cache write / creation input tokens (merged into inputTokens for display and totals) */
  cacheWriteTokens: number
  /** Cache hit read input tokens */
  cacheReadTokens: number
  /** Output tokens (including thinking/reasoning tokens reported inside provider output) */
  outputTokens: number
  /** Displayed Input tokens = nonCachedInputTokens + cacheWriteTokens */
  inputTokens: number
  /** Total tokens = inputTokens + cacheReadTokens + outputTokens */
  totalTokens: number
  /** Cache hit rate in [0, 1] = cacheReadTokens / (inputTokens + cacheReadTokens), or null if 0 */
  cacheHitRate: number | null
}

export interface SessionTokenStatsEntry {
  favoriteId: string
  hasData: boolean
  usage: TokenUsage | null
  /** All of this session's usage ran through the Codex CLI and is counted under Codex */
  forwardedOnly?: boolean
  /** Per-agent breakdown when a session spans multiple agents (e.g. Bot group rooms) */
  byAgent?: Record<string, TokenUsage>
  /** Per-model breakdown keyed by model family id; adds up exactly to `usage` */
  byModel?: Record<string, ModelTokenNumbers>
}

/** [non-cached input, cache write, cache read, output] */
export type ModelTokenNumbers = [number, number, number, number]

export interface ModelFamilyInfo {
  label: string
  recognized: boolean
  /** Raw model names merged into this family, per host */
  rawByHost: Record<string, string[]>
}

export interface WorkBuddyCreditRow {
  label: string
  credits: number
  calls: number
  usage: TokenUsage
  /** Tokens per 1000 credits, or null without any charge */
  per1000: { input: number; cache: number; output: number; total: number } | null
}

export interface WorkBuddyCreditRegion extends WorkBuddyCreditRow {
  id: 'cn' | 'global'
  /** By model, channel and time band */
  rows: WorkBuddyCreditRow[]
}

export interface WorkBuddyCreditSummary {
  /** Credits actually charged, as reported per request */
  credits: number
  paidCalls: number
  freeCalls: number
  freeUsage: TokenUsage
  /** WorkBuddy requests whose transcript has no charge field */
  unrecordedCalls: number
  unrecordedUsage: TokenUsage
  /** Domestic, then international; only those with a charge. Their prices are far apart, so there is no common ratio. */
  regions: WorkBuddyCreditRegion[]
}

export interface AgentUnlistedStatsEntry {
  hostKey: string
  agent: string
  usage: TokenUsage
  /** Number of unlisted transcript files contributing non-zero tokens */
  fileCount: number
  /** Per-model breakdown keyed by model family id; adds up exactly to `usage` */
  byModel?: Record<string, ModelTokenNumbers>
}

/** DSH usage that the local Codex CLI executed; it is counted under Codex only */
export interface ForwardedUsageEntry {
  hostKey: string
  agent: string
  totalTokens: number
}

export interface TokenStatsSnapshot {
  bySessionId: Record<string, SessionTokenStatsEntry>
  /** Unlisted host-wide usage (workers, automations, archived, probes, etc.) keyed by `${hostKey}::${agent}` */
  unlistedByHostAgent: Record<string, AgentUnlistedStatsEntry>
  /** Usage left out of an agent's totals because Codex already counts it, keyed by `${hostKey}::${agent}` */
  forwardedByHostAgent: Record<string, ForwardedUsageEntry>
  /** Families referenced by any `byModel` */
  modelFamilies: Record<string, ModelFamilyInfo>
  /** WorkBuddy credit conversion keyed by host key, plus 'all' */
  workbuddyCredits: Record<string, WorkBuddyCreditSummary>
  scanning: boolean
  hostErrors?: Record<string, string>
  updatedAt: number
}

/** A terminal tab and the conversation the agent in it last reported. */
export interface TerminalTabRef {
  hostKey: string
  tabId: string
  sessionId: string
  updatedAt: number
}
