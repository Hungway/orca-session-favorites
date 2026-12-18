import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  buildFavoriteId,
  cleanSnippet,
  cleanTitle,
  matchTerminalHandle,
  normalizeHosts,
  resolveDesktopWorkspaceId,
  type RawCliHost,
  type RawCliTerminal,
} from './model.ts'
import type {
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

export async function fetchLiveSessionsForHost(
  host: HostInfo,
  workspaces: WorkspaceSnapshot[],
): Promise<{ sessions: SessionRecord[]; online: boolean }> {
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
    return { sessions: [], online: host.kind === 'local' }
  }

  const terminals = Array.isArray(termRes.result?.terminals) ? termRes.result.terminals : []
  const agents = Array.isArray(agentRes.result?.agents) ? agentRes.result.agents : []

  const sessions: SessionRecord[] = []
  for (const item of agents) {
    const orcaSessionId = typeof item.orcaSessionId === 'string' ? item.orcaSessionId : null
    if (!orcaSessionId) continue
    // Skip internal bot group member rows if they duplicate a bot workspace unless explicitly named
    if (orcaSessionId.startsWith('bot-group-member-')) continue

    const agent = (item.agent || 'agent').toLowerCase()
    const rawTitle = cleanTitle(item.title, item.workspace || agent)
    const matchedWorkspace = resolveDesktopWorkspaceId(
      workspaces,
      host.key,
      item.worktreeId,
      item.workspace,
      null,
    )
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
      workspaceId: matchedWorkspace?.id ?? item.worktreeId ?? null,
      workspaceName: matchedWorkspace?.name ?? item.workspace ?? null,
      cwd: matchedWorkspace?.path ?? null,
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

  return { sessions, online: true }
}

interface RawSearchHit {
  agent?: string
  sessionId?: string
  title?: string
  cwd?: string | null
  branch?: string | null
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
      title: cleanTitle(hit.title, `${agent} 会话`),
      workspaceId: matchedWorkspace?.id ?? hit.structuredSession?.workspaceId ?? null,
      workspaceName: matchedWorkspace?.name ?? (hit.cwd ? hit.cwd.split('/').pop() ?? null : null),
      cwd: hit.cwd ?? null,
      branch: hit.branch ?? null,
      snippet: cleanSnippet(hit.evidence?.snippet),
      state: 'history',
      running: false,
      messageCount: typeof hit.messageCount === 'number' ? hit.messageCount : null,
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
