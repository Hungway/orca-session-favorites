import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  buildFavoriteId,
  cleanSnippet,
  cleanTitle,
  isExcludedSessionSource,
  isGroupHistorySession,
  matchTerminalHandle,
  normalizeHosts,
  resolveDesktopWorkspaceId,
  type RawCliHost,
  type RawCliTerminal,
} from './model.ts'
import type {
  TerminalTabRef,
  HostInfo,
  InstalledAgentInfo,
  SessionRecord,
  TranscriptMessage,
  WorkspaceSnapshot,
} from './types.ts'

export function resolveOrcaBin(): string {
  const bundled = '/Applications/Orca.app/Contents/Resources/bin/orca'
  return existsSync(bundled) ? bundled : 'orca'
}

function runOrcaJson<T>(
  args: string[],
  timeoutMs = 8000,
): Promise<{ ok: boolean; result?: T; error?: string }> {
  const bin = resolveOrcaBin()
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const text = (stdout || '').trim()
        if (text) {
          try {
            const parsed = JSON.parse(text)
            if (parsed && typeof parsed === 'object') {
              if (parsed.ok === true) {
                resolve({ ok: true, result: parsed.result as T })
                return
              }
              resolve({
                ok: false,
                error: parsed.error?.message || stderr || err?.message || 'orca command failed',
              })
              return
            }
          } catch {
            // fall through
          }
        }
        resolve({
          ok: false,
          error: err?.message || stderr?.trim() || 'orca command failed',
        })
      },
    )
  })
}

export async function fetchHostsFromCli(): Promise<HostInfo[]> {
  const res = await runOrcaJson<{ hosts?: RawCliHost[] }>(['host', 'list', '--json'], 6000)
  if (!res.ok || !Array.isArray(res.result?.hosts)) {
    return normalizeHosts([])
  }
  return normalizeHosts(res.result.hosts)
}

export async function fetchIndexSessionCount(host: HostInfo): Promise<number | null> {
  const args = ['search', '--index-status', '--json']
  if (host.envSelector) args.push('--environment', host.envSelector)
  const res = await runOrcaJson<{ sessionsByAgent?: Record<string, number> }>(args, 5000)
  if (!res.ok || !res.result?.sessionsByAgent) return null
  return Object.values(res.result.sessionsByAgent).reduce(
    (sum, n) => sum + (typeof n === 'number' && Number.isFinite(n) ? n : 0),
    0,
  )
}

interface RawCliAgent {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  worktreeId?: string | null
  workspace?: string | null
  repo?: string | null
  hostId?: string | null
  paneKey?: string | null
  title?: string | null
  lastAssistantMessage?: string | null
  updatedAt?: number | null
}

export async function fetchAutomationExcludedIds(host: HostInfo): Promise<{
  sessionIds: Set<string>
  workspaceIds: Set<string>
}> {
  const sessionIds = new Set<string>()
  const workspaceIds = new Set<string>()

  const runsArgs = ['automations', 'runs', '--json']
  const listArgs = ['automations', 'list', '--json']
  if (host.envSelector) {
    runsArgs.push('--environment', host.envSelector)
    listArgs.push('--environment', host.envSelector)
  }

  const [runsRes, listRes] = await Promise.all([
    runOrcaJson<{
      runs?: {
        chatSessionId?: string | null
        terminalSessionId?: string | null
        workspaceId?: string | null
      }[]
    }>(runsArgs, 5000),
    runOrcaJson<{
      automations?: {
        bot?: { chat?: { sessionId?: string | null } | null } | null
        workspaceId?: string | null
      }[]
    }>(listArgs, 5000),
  ])

  for (const r of runsRes.result?.runs ?? []) {
    if (typeof r?.chatSessionId === 'string' && r.chatSessionId) {
      sessionIds.add(r.chatSessionId)
    }
    if (typeof r?.terminalSessionId === 'string' && r.terminalSessionId) {
      sessionIds.add(r.terminalSessionId)
    }
  }
  for (const a of listRes.result?.automations ?? []) {
    if (a?.bot) {
      if (typeof a.workspaceId === 'string' && a.workspaceId) {
        workspaceIds.add(a.workspaceId)
      }
      if (typeof a.bot.chat?.sessionId === 'string' && a.bot.chat.sessionId) {
        sessionIds.add(a.bot.chat.sessionId)
      }
    }
  }

  return { sessionIds, workspaceIds }
}

export async function fetchLiveSessionsForHost(
  host: HostInfo,
  workspaces: WorkspaceSnapshot[],
  excludedSessionIds?: ReadonlySet<string>,
  excludedWorkspaceIds?: ReadonlySet<string>,
): Promise<{ sessions: SessionRecord[]; online: boolean; terminalTabs: TerminalTabRef[] }> {
  const agentArgs = ['agent', 'list', '--json']
  const termArgs = ['terminal', 'list', '--json']
  if (host.envSelector) {
    agentArgs.push('--environment', host.envSelector)
    termArgs.push('--environment', host.envSelector)
  }

  const [agentRes, termRes] = await Promise.all([
    runOrcaJson<{ agents?: RawCliAgent[] }>(agentArgs, 7000),
    runOrcaJson<{ terminals?: RawCliTerminal[] }>(termArgs, 6000),
  ])

  if (!agentRes.ok) {
    return { sessions: [], online: host.kind === 'local', terminalTabs: [] }
  }

  const terminals = Array.isArray(termRes.result?.terminals) ? termRes.result.terminals : []
  const agents = Array.isArray(agentRes.result?.agents) ? agentRes.result.agents : []

  // A terminal agent's pane key is `<tab id>:<pane id>`; a chat's has no colon.
  const terminalTabs = agents.flatMap((a): TerminalTabRef[] => {
    const [tabId, pane] = (a.paneKey ?? '').split(':')
    if (!tabId || !pane || !a.orcaSessionId) return []
    return [{ hostKey: host.key, tabId, sessionId: a.orcaSessionId, updatedAt: a.updatedAt ?? 0 }]
  })

  const sessions: SessionRecord[] = []
  for (const item of agents) {
    const orcaSessionId = typeof item.orcaSessionId === 'string' ? item.orcaSessionId : null
    if (!orcaSessionId) continue

    const agent = (item.agent || 'agent').toLowerCase()
    const rawTitle = cleanTitle(item.title, item.workspace || agent)
    const matchedWorkspace = resolveDesktopWorkspaceId(
      workspaces,
      host.key,
      item.worktreeId,
      item.workspace,
      null,
    )
    const wsId = matchedWorkspace?.id ?? item.worktreeId ?? null
    const cwd = matchedWorkspace?.path ?? null

    if (
      isExcludedSessionSource({
        sessionId: orcaSessionId,
        orcaSessionId,
        workspaceId: wsId,
        cwd,
        excludedSessionIds,
        excludedWorkspaceIds,
      }) ||
      (item.worktreeId && excludedWorkspaceIds?.has(item.worktreeId))
    ) {
      continue
    }

    const terminalId = matchTerminalHandle(terminals, item.worktreeId, rawTitle, agent)
    const sourceKind =
      item.kind === 'terminal' || terminalId ? 'live-terminal' : 'live-chat'
    const state =
      item.state === 'working' ||
      item.state === 'blocked' ||
      item.state === 'waiting' ||
      item.state === 'done'
        ? item.state
        : 'done'

    sessions.push({
      favoriteId: buildFavoriteId(host.key, agent, orcaSessionId),
      hostKey: host.key,
      hostLabel: host.label,
      envSelector: host.envSelector,
      sessionId: orcaSessionId,
      orcaSessionId,
      terminalId,
      sourceKind,
      agent,
      title: rawTitle,
      workspaceId: wsId,
      workspaceName: matchedWorkspace?.name ?? item.workspace ?? null,
      cwd,
      branch: matchedWorkspace?.branch ?? null,
      snippet: cleanSnippet(item.lastAssistantMessage),
      state,
      running: true,
      messageCount: null,
      updatedAt:
        typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
          ? item.updatedAt
          : Date.now(),
    })
  }

  return { sessions, online: true, terminalTabs }
}

interface RawSearchHit {
  agent?: string
  sessionId?: string
  title?: string
  cwd?: string | null
  branch?: string | null
  createdAt?: string | number | null
  updatedAt?: string | number | null
  messageCount?: number | null
  evidence?: { snippet?: string | null } | null
  structuredSession?: { sessionId?: string | null; workspaceId?: string | null } | null
}

export async function searchSessionsOnHost(
  host: HostInfo,
  query: string,
  workspaces: WorkspaceSnapshot[],
  limit = 40,
  excludedSessionIds?: ReadonlySet<string>,
  excludedWorkspaceIds?: ReadonlySet<string>,
  botSessionNames?: ReadonlyMap<string, string>,
  nativeIdToParent?: ReadonlyMap<string, SessionRecord>,
): Promise<{ sessions: SessionRecord[]; error?: string }> {
  const trimmed = query.trim()
  if (!trimmed) return { sessions: [] }

  const args = [
    'search',
    '--query',
    trimmed,
    '--sort',
    'newest',
    '--limit',
    String(Math.min(100, Math.max(1, limit))),
    '--json',
  ]
  if (host.envSelector) {
    args.push('--environment', host.envSelector)
  }

  const res = await runOrcaJson<{ hits?: RawSearchHit[] }>(args, 9000)
  if (!res.ok) {
    return { sessions: [], error: res.error || `搜索 ${host.label} 失败` }
  }

  const hits = Array.isArray(res.result?.hits) ? res.result.hits : []
  const sessions: SessionRecord[] = []
  for (const hit of hits) {
    if (!hit.sessionId) continue
    const agent = (hit.agent || 'agent').toLowerCase()
    const matchedWorkspace = resolveDesktopWorkspaceId(
      workspaces,
      host.key,
      hit.structuredSession?.workspaceId ?? null,
      null,
      hit.cwd ?? null,
    )
    const parsedCreatedAt =
      typeof hit.createdAt === 'number'
        ? hit.createdAt
        : typeof hit.createdAt === 'string'
          ? Date.parse(hit.createdAt) || 0
          : 0
    const parsedTime =
      typeof hit.updatedAt === 'number'
        ? hit.updatedAt
        : typeof hit.updatedAt === 'string'
          ? Date.parse(hit.updatedAt) || 0
          : 0

    const structuredId =
      typeof hit.structuredSession?.sessionId === 'string' && hit.structuredSession.sessionId
        ? hit.structuredSession.sessionId
        : null
    const wsId = matchedWorkspace?.id ?? hit.structuredSession?.workspaceId ?? null
    const title = cleanTitle(hit.title, `${agent} 会话`)
    const snippet = cleanSnippet(hit.evidence?.snippet)
    const parent = (structuredId && nativeIdToParent?.get(`${host.key}::${structuredId}`)) ||
      nativeIdToParent?.get(`${host.key}::${hit.sessionId}`)
    if (parent && isGroupHistorySession(parent.sessionId)) {
      sessions.push({ ...parent, snippet: snippet ?? parent.snippet })
      continue
    }
    const msgCount = typeof hit.messageCount === 'number' ? hit.messageCount : null
    if (
      isExcludedSessionSource({
        sessionId: hit.sessionId,
        orcaSessionId: structuredId,
        workspaceId: wsId,
        cwd: hit.cwd ?? matchedWorkspace?.path ?? null,
        messageCount: msgCount ?? 1,
        excludedSessionIds,
        excludedWorkspaceIds,
        allowedBotSessionIds: botSessionNames,
      })
    ) {
      continue
    }
    const botName =
      (structuredId ? botSessionNames?.get(structuredId) : undefined) ??
      botSessionNames?.get(hit.sessionId) ??
      null

    sessions.push({
      favoriteId: buildFavoriteId(host.key, agent, structuredId || hit.sessionId),
      hostKey: host.key,
      hostLabel: host.label,
      envSelector: host.envSelector,
      sessionId: structuredId || hit.sessionId,
      orcaSessionId: structuredId,
      resumableSessionId: hit.sessionId,
      terminalId: null,
      sourceKind: 'history',
      agent,
      title,
      workspaceId: wsId,
      workspaceName: matchedWorkspace?.name ?? (hit.cwd ? hit.cwd.split('/').pop() ?? null : null),
      botName,
      cwd: hit.cwd ?? null,
      branch: hit.branch ?? null,
      snippet,
      state: 'history',
      running: false,
      messageCount: msgCount,
      createdAt: parsedCreatedAt || parsedTime || null,
      updatedAt: parsedTime,
    })
  }

  return { sessions }
}

export async function openPanelViaCli(
  pluginKeyCandidates: string[],
  panelId: string,
): Promise<string | null> {
  for (const key of pluginKeyCandidates) {
    const res = await runOrcaJson<unknown>(
      ['plugin', 'open', key, '--panel', panelId, '--json'],
      5000,
    )
    if (res.ok) return key
  }
  return null
}

export async function fetchInstalledAgentsForHost(
  host: HostInfo,
): Promise<InstalledAgentInfo[]> {
  const args = ['agent', 'installed', '--json']
  if (host.envSelector) args.push('--environment', host.envSelector)
  const res = await runOrcaJson<{
    agents?: { id?: string; name?: string; default?: boolean }[]
  }>(args, 5000)
  if (!res.ok || !Array.isArray(res.result?.agents)) return []
  return res.result.agents
    .filter((a): a is { id: string; name?: string; default?: boolean } => typeof a?.id === 'string')
    .map((a) => ({
      id: a.id,
      name: a.name || a.id,
      isDefault: a.default === true,
    }))
}

export async function readAgentTranscriptViaCli(
  orcaSessionId: string,
  envSelector?: string | null,
): Promise<{ ok: boolean; messages: TranscriptMessage[]; error?: string }> {
  const args = ['agent', 'read', orcaSessionId, '--json']
  if (envSelector) args.push('--environment', envSelector)
  const res = await runOrcaJson<{
    entries?: { kind?: string; role?: string; text?: string }[]
  }>(args, 7000)
  if (!res.ok) {
    return { ok: false, messages: [], error: res.error || '读取会话记录失败' }
  }
  const entries = Array.isArray(res.result?.entries) ? res.result.entries : []
  const messages: TranscriptMessage[] = []
  for (const entry of entries) {
    if (entry?.kind !== 'message') continue
    if (entry.role !== 'user' && entry.role !== 'assistant') continue
    const text = typeof entry.text === 'string' ? entry.text.trim() : ''
    if (!text) continue
    messages.push({ role: entry.role, text })
  }
  return { ok: true, messages }
}

export async function launchAgentHandoffViaCli(params: {
  agent: string
  worktreeSelector?: string | null
  prompt: string
  surface?: 'chat' | 'terminal'
  envSelector?: string | null
}): Promise<{
  ok: boolean
  outcomeKind?: string | null
  terminalId?: string | null
  error?: string
}> {
  const args = ['agent', 'launch', '--agent', params.agent, '--focus', '--json']
  if (params.worktreeSelector) {
    args.push('--worktree', params.worktreeSelector)
  }
  if (params.surface === 'chat' || params.surface === 'terminal') {
    args.push('--surface', params.surface)
  }
  if (params.prompt) {
    args.push('--prompt', params.prompt)
  }
  if (params.envSelector) {
    args.push('--environment', params.envSelector)
  }

  const res = await runOrcaJson<{
    outcome?: { kind?: string; handle?: string; terminalId?: string }
    terminal?: { handle?: string }
  }>(args, 15000)
  if (!res.ok) {
    return { ok: false, error: res.error || '启动目标智能体失败' }
  }
  return {
    ok: true,
    outcomeKind: res.result?.outcome?.kind ?? null,
    terminalId: res.result?.outcome?.handle ?? res.result?.terminal?.handle ?? null,
  }
}
