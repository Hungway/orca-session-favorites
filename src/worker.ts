import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  loadLocalCompleteConversations,
  readLocalJournalTranscript,
} from './local-journal.ts'
import {
  buildCliWorktreeSelector,
  buildFavoriteId,
  buildHandoffPrompt,
  buildResumeCommand,
  buildStatusBarTooltip,
  cleanTitle,
  collapseSearchHits,
  deduplicateSessions,
  formatStatusBarText,
  mergeCompleteAndCliSessions,
  normalizeHostKeyFromWorkspaceHostId,
  parseStoredFavorites,
  resolveDesktopWorkspaceId,
  SUPPORTED_RESUME_AGENTS,
  syncFavoritesWithLiveSessions,
  toggleFavoriteInList,
  updateFavoriteInList,
  workspaceHostMatchesHostKey,
} from './model.ts'
import {
  fetchHostsFromCli,
  fetchIndexSessionCount,
  fetchInstalledAgentsForHost,
  fetchLiveSessionsForHost,
  launchAgentHandoffViaCli,
  openPanelViaCli,
  readAgentTranscriptViaCli,
  searchSessionsOnHost,
} from './orca-cli.ts'
import type {
  FavoriteItem,
  HandoffRequest,
  HandoffResult,
  HostInfo,
  OpenSessionResult,
  PanelStateSnapshot,
  SearchSessionsResponse,
  SessionPreviewResult,
  SessionRecord,
  TranscriptMessage,
  WorkspaceSnapshot,
} from './types.ts'

const STATUS_ID = 'favorites'
const PANEL_ID = 'favorites-panel'
const STORAGE_KEY = 'favorites.v1'
const HOSTS_CACHE_KEY = 'hosts.v1'
const PING_TIMEOUT_MS = 220
const REOPEN_CONFIRM_MS = 450
const REFRESH_MIN_INTERVAL_MS = 12_000

function resolvePluginKeyCandidates(): string[] {
  const candidates: string[] = []
  try {
    const filePath = fileURLToPath(import.meta.url)
    const pluginRoot = dirname(dirname(filePath))
    const maybeKey = basename(dirname(pluginRoot))
    if (maybeKey && maybeKey.includes('.') && !maybeKey.startsWith('.')) {
      candidates.push(maybeKey)
    }
  } catch {
    // ignore
  }
  for (const fallback of ['local.session-favorites', 'hungway.session-favorites']) {
    if (!candidates.includes(fallback)) candidates.push(fallback)
  }
  return candidates
}

export default function activate(orca: OrcaWorkerApi) {
  let hosts: HostInfo[] = []
  let workspaces: WorkspaceSnapshot[] = []
  let favorites: FavoriteItem[] = []
  let liveSessions: SessionRecord[] = []
  let historySessions: SessionRecord[] = []
  let nativeIdToParent = new Map<string, SessionRecord>()
  let activeHostKey = 'local'
  let activeWorkspaceId: string | null = null
  let activeWorkspaceName: string | null = null
  let lastUpdatedAt = 0
  let inFlightRefresh: Promise<PanelStateSnapshot> | null = null
  let workingPluginKey: string | null = null

  const pendingPings = new Map<string, () => void>()
  let panelReportedVisible: boolean | null = null
  let collapsedWithPanelActive = false
  const visibleWaiters = new Set<() => void>()

  function waitForPanelVisible(timeoutMs: number): Promise<boolean> {
    if (panelReportedVisible === true) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(t)
        visibleWaiters.delete(done)
        resolve(true)
      }
      const t = setTimeout(() => {
        visibleWaiters.delete(done)
        resolve(false)
      }, timeoutMs)
      visibleWaiters.add(done)
    })
  }

  async function isPanelCurrentlyVisible(): Promise<boolean> {
    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    return new Promise<boolean>((resolve) => {
      const t = setTimeout(() => {
        pendingPings.delete(nonce)
        resolve(false)
      }, PING_TIMEOUT_MS)
      pendingPings.set(nonce, () => {
        clearTimeout(t)
        pendingPings.delete(nonce)
        resolve(true)
      })
      orca.panels.post('panel.ping', { nonce })
    })
  }

  function toPanelSession(s: SessionRecord): SessionRecord {
    return {
      favoriteId: s.favoriteId,
      hostKey: s.hostKey,
      hostLabel: s.hostLabel,
      envSelector: s.envSelector,
      sessionId: s.sessionId,
      orcaSessionId: s.orcaSessionId,
      resumableSessionId: s.resumableSessionId ?? null,
      terminalId: s.terminalId,
      sourceKind: s.sourceKind,
      agent: s.agent,
      title: s.title.length > 90 ? `${s.title.slice(0, 90)}…` : s.title,
      workspaceId: s.workspaceId,
      workspaceName: s.workspaceName,
      cwd: s.cwd,
      branch: s.branch,
      snippet: s.snippet && s.snippet.length > 100 ? `${s.snippet.slice(0, 100)}…` : s.snippet,
      state: s.state,
      running: s.running,
      messageCount: s.messageCount,
      turnCount: s.turnCount ?? null,
      updatedAt: s.updatedAt,
    }
  }

  function currentSnapshot(): PanelStateSnapshot {
    return {
      hosts,
      workspaces,
      activeHostKey,
      activeWorkspaceId,
      activeWorkspaceName,
      favorites,
      liveSessions: liveSessions.map(toPanelSession),
      historySessions: historySessions.map(toPanelSession),
      updatedAt: lastUpdatedAt,
    }
  }

  async function pushStatusBar() {
    await orca.host
      .call('statusBar.update', {
        id: STATUS_ID,
        text: formatStatusBarText(favorites.length),
        icon: 'star',
        tone: 'neutral',
        tooltip: buildStatusBarTooltip(favorites, hosts),
      })
      .catch(() => {})
  }

  function broadcastState() {
    // Post a tiny invalidation signal so large history lists never hit the 256 KiB panels.post cap
    orca.panels.post('state.changed', { updatedAt: lastUpdatedAt || Date.now() })
  }

  async function persistFavorites() {
    await orca.storage.set(STORAGE_KEY, favorites as any).catch((err) => {
      orca.log(`storage.set failed: ${err?.message ?? err}`)
    })
    await pushStatusBar()
    broadcastState()
  }

  async function loadStoredFavorites() {
    const [rawFavs, rawHosts] = await Promise.all([
      orca.storage.get(STORAGE_KEY).catch(() => null),
      orca.storage.get(HOSTS_CACHE_KEY).catch(() => null),
    ])
    favorites = parseStoredFavorites(rawFavs)
    if (Array.isArray(rawHosts) && rawHosts.length > 0 && hosts.length === 0) {
      hosts = rawHosts as unknown as HostInfo[]
    }
    await pushStatusBar()
  }

  async function updateActiveWorkspaceContext(
    context?: { workspaceId?: string; branch: string; displayName: string } | null,
  ) {
    const ctx =
      context !== undefined
        ? context
        : await orca.host.call('workspace.readContext').catch(() => null)
    activeWorkspaceId = ctx?.workspaceId ?? null
    activeWorkspaceName = ctx?.displayName ?? null
    if (activeWorkspaceId) {
      const ws = workspaces.find((w) => w.id === activeWorkspaceId)
      if (ws) {
        activeHostKey = normalizeHostKeyFromWorkspaceHostId(ws.hostId)
        return
      }
    }
    if (!activeWorkspaceId) activeHostKey = 'local'
  }

  async function refreshAll(reason: string): Promise<PanelStateSnapshot> {
    if (inFlightRefresh) return inFlightRefresh
    inFlightRefresh = (async () => {
      try {
        const [wsRes, cliHosts, ctx] = await Promise.all([
          orca.host.call('workspace.list', { includeStatus: false }).catch(() => null),
          fetchHostsFromCli(),
          orca.host.call('workspace.readContext').catch(() => null),
        ])

        workspaces = Array.isArray(wsRes?.workspaces)
          ? wsRes.workspaces.map((w) => ({
              id: w.id,
              kind: w.kind,
              name: w.name,
              project: w.project ?? null,
              projectId: w.projectId ?? null,
              path: w.path,
              branch: w.branch ?? null,
              hostId: w.hostId ?? null,
            }))
          : []

        hosts = cliHosts
        await updateActiveWorkspaceContext(ctx)

        // Fetch live sessions + index counts + installed agents per host, plus complete local conversations & standalone CLI history
        const localHost = hosts.find((h) => h.key === 'local') ?? hosts[0]
        const [perHostLive, perHostIndexCounts, perHostInstalled, localJournalRes, localHistoryRes] =
          await Promise.all([
            Promise.all(hosts.map((h) => fetchLiveSessionsForHost(h, workspaces))),
            Promise.all(hosts.map((h) => fetchIndexSessionCount(h))),
            Promise.all(hosts.map((h) => fetchInstalledAgentsForHost(h))),
            loadLocalCompleteConversations(localHost, workspaces),
            orca.host.has('agent.listSessions')
              ? orca.host.call('agent.listSessions', { limit: 200 }).catch(() => null)
              : Promise.resolve(null),
          ])

        nativeIdToParent = localJournalRes.nativeIdToParent

        hosts = hosts.map((h, i) => ({
          ...h,
          online: perHostLive[i]?.online ?? h.online,
          indexedSessionCount: perHostIndexCounts[i] ?? h.indexedSessionCount ?? null,
          installedAgents:
            perHostInstalled[i] && perHostInstalled[i].length > 0
              ? perHostInstalled[i]
              : h.installedAgents ?? [],
        }))

        const allLive = perHostLive.flatMap((r) => r.sessions)
        // Enrich local live sessions with full turn/message counts & latest resumable nativeId from local journal
        liveSessions = deduplicateSessions(
          allLive.map((s) => {
            const parent =
              s.hostKey === 'local'
                ? nativeIdToParent.get(s.sessionId) ??
                  (s.orcaSessionId ? nativeIdToParent.get(s.orcaSessionId) : undefined)
                : undefined
            if (!parent) return s
            return {
              ...s,
              resumableSessionId: parent.resumableSessionId ?? s.resumableSessionId ?? null,
              chainIds: parent.chainIds,
              messageCount: parent.messageCount ?? s.messageCount,
              turnCount: parent.turnCount ?? s.turnCount ?? null,
            }
          }),
        )

        const wsById = new Map(workspaces.map((w) => [w.id, w]))
        const cliHistory: SessionRecord[] = []
        for (const s of localHistoryRes?.sessions ?? []) {
          const agent = (s.agent || 'agent').toLowerCase()
          const ws = s.workspaceId ? wsById.get(s.workspaceId) : null
          cliHistory.push({
            favoriteId: buildFavoriteId(localHost.key, agent, s.sessionId),
            hostKey: localHost.key,
            hostLabel: localHost.label,
            envSelector: null,
            sessionId: s.sessionId,
            orcaSessionId: null,
            resumableSessionId: s.sessionId,
            terminalId: null,
            sourceKind: 'history',
            agent,
            title: cleanTitle(s.title, `${agent} 会话`),
            workspaceId: s.workspaceId ?? null,
            workspaceName: ws?.name ?? null,
            cwd: ws?.path ?? null,
            branch: s.branch ?? ws?.branch ?? null,
            snippet: null,
            state: s.running ? 'done' : 'history',
            running: s.running,
            messageCount: s.messageCount,
            turnCount: s.messageCount > 0 ? Math.max(1, Math.ceil(s.messageCount / 2)) : null,
            updatedAt: s.updatedAt || s.createdAt || 0,
          })
        }

        // Complete conversations = local complete Orca chats + standalone CLI history (excluding split fragments) + live sessions across all hosts
        historySessions = mergeCompleteAndCliSessions(
          localJournalRes.sessions,
          cliHistory,
          liveSessions,
          nativeIdToParent,
        )

        // Keep favorite metadata (terminal handles, latest resumableSessionId, workspace names, counts) fresh
        const synced = syncFavoritesWithLiveSessions(favorites, historySessions)
        if (JSON.stringify(synced) !== JSON.stringify(favorites)) {
          favorites = synced
          await orca.storage.set(STORAGE_KEY, favorites as any).catch(() => {})
        }

        lastUpdatedAt = Date.now()
        await orca.storage.set(HOSTS_CACHE_KEY, hosts as any).catch(() => {})
        await pushStatusBar()
        broadcastState()
        orca.log(
          `[${reason}] refreshed ${hosts.length} host(s), live=${liveSessions.length}, history=${historySessions.length}, favs=${favorites.length}`,
        )
        return currentSnapshot()
      } catch (err: any) {
        orca.log(`[${reason}] refresh failed: ${err?.message ?? err}`)
        return currentSnapshot()
      } finally {
        inFlightRefresh = null
      }
    })()
    return inFlightRefresh
  }

  async function openFavoriteOrSession(
    target: {
      hostKey: string
      hostLabel: string
      sessionId: string
      orcaSessionId?: string | null
      terminalId?: string | null
      sourceKind: string
      agent: string
      title: string
      workspaceId?: string | null
      workspaceName?: string | null
      cwd?: string | null
    },
    mode: 'auto' | 'folder' | 'current-folder' = 'auto',
  ): Promise<OpenSessionResult> {
    // 1. Check live terminal handle first when opening normally (or in original folder)
    const liveMatch = liveSessions.find(
      (s) =>
        s.hostKey === target.hostKey &&
        (s.sessionId === target.sessionId ||
          (target.orcaSessionId && s.orcaSessionId === target.orcaSessionId)),
    )
    const terminalId = liveMatch?.terminalId ?? target.terminalId ?? null
    if (mode !== 'current-folder' && terminalId && orca.host.has('terminal.focus')) {
      try {
        const focused = await orca.host.call('terminal.focus', { terminalId })
        if (focused?.focused) {
          return {
            ok: true,
            mode: 'terminal_focused',
            message: `已切换到「${target.title}」`,
          }
        }
      } catch {
        // Terminal handle may be stale; fall through to workspace / resume
      }
    }

    // 2. Resolve target desktop workspace for this host
    let matchedWorkspace: WorkspaceSnapshot | null = null
    if (mode === 'current-folder' && activeWorkspaceId) {
      const currentWs = workspaces.find((w) => w.id === activeWorkspaceId) ?? null
      if (currentWs && workspaceHostMatchesHostKey(currentWs.hostId, target.hostKey)) {
        matchedWorkspace = currentWs
      }
    }
    if (!matchedWorkspace) {
      matchedWorkspace = resolveDesktopWorkspaceId(
        workspaces,
        target.hostKey,
        liveMatch?.workspaceId ?? target.workspaceId,
        liveMatch?.workspaceName ?? target.workspaceName,
        target.cwd,
      )
    }
    // Fallback to any workspace on the same host if user explicitly asked to resume in folder
    if (!matchedWorkspace && (mode === 'folder' || mode === 'current-folder')) {
      matchedWorkspace =
        workspaces.find((w) => workspaceHostMatchesHostKey(w.hostId, target.hostKey)) ?? null
    }
    const targetWorkspaceId = matchedWorkspace?.id ?? liveMatch?.workspaceId ?? target.workspaceId

    // 3. Resume historical (or explicitly requested) session via official agent.resume + terminal.focus
    // Always use the LATEST resumable provider nativeId so multi-turn sessions resume at the latest turn, not a split fragment.
    const parentRecord =
      target.hostKey === 'local'
        ? nativeIdToParent.get(target.sessionId) ??
          (target.orcaSessionId ? nativeIdToParent.get(target.orcaSessionId) : undefined)
        : undefined
    const resumeId =
      (target as any).resumableSessionId ||
      parentRecord?.resumableSessionId ||
      target.sessionId

    const shouldTryResume =
      (target.sourceKind === 'history' || mode === 'current-folder' || !liveMatch) &&
      Boolean(targetWorkspaceId) &&
      SUPPORTED_RESUME_AGENTS.has(target.agent.toLowerCase()) &&
      orca.host.has('agent.resume')

    if (shouldTryResume && targetWorkspaceId) {
      try {
        const resumed = await orca.host.call('agent.resume', {
          workspaceId: targetWorkspaceId,
          agent: target.agent.toLowerCase() as any,
          sessionId: resumeId,
        })
        if (resumed?.terminalId && orca.host.has('terminal.focus')) {
          await orca.host.call('terminal.focus', { terminalId: resumed.terminalId }).catch(() => {})
        }
        return {
          ok: true,
          mode: 'session_resumed',
          message: `已在「${target.hostLabel}${matchedWorkspace ? ` · ${matchedWorkspace.name}` : ''}」恢复完整会话`,
        }
      } catch (err: any) {
        orca.log(`agent.resume failed for ${resumeId}: ${err?.message ?? err}`)
        // Fall through to opening the workspace if possible
      }
    }

    // 4. Open the owning workspace (covers native Orca chat tabs on both the local and remote hosts)
    if (targetWorkspaceId && orca.host.has('workspace.open')) {
      try {
        await orca.host.call('workspace.open', { workspaceId: targetWorkspaceId })
        return {
          ok: true,
          mode: 'workspace_opened',
          message: `已打开「${target.hostLabel}${matchedWorkspace ? ` · ${matchedWorkspace.name}` : ''}」，可在顶部标签栏点击该会话`,
        }
      } catch (err: any) {
        return {
          ok: false,
          mode: 'failed',
          message: `无法打开工作区：${err?.message ?? '请确认服务器在线'}`,
        }
      }
    }

    return {
      ok: false,
      mode: 'failed',
      message: `未找到「${target.hostLabel}」上对应的工作区，可复制恢复命令或使用「交接给智能体」`,
    }
  }

  async function loadSessionPreview(target: {
    hostKey: string
    envSelector?: string | null
    sessionId: string
    orcaSessionId?: string | null
    resumableSessionId?: string | null
    agent: string
    cwd?: string | null
    branch?: string | null
    snippet?: string | null
  }): Promise<SessionPreviewResult> {
    const parentRecord =
      target.hostKey === 'local'
        ? nativeIdToParent.get(target.sessionId) ??
          (target.orcaSessionId ? nativeIdToParent.get(target.orcaSessionId) : undefined)
        : undefined
    const effectiveResumeId =
      target.resumableSessionId || parentRecord?.resumableSessionId || target.sessionId
    const resumeCommand = buildResumeCommand(target.agent, effectiveResumeId, target.cwd)
    const host = hosts.find((h) => h.key === target.hostKey)
    const envSelector = target.envSelector ?? host?.envSelector ?? null

    const liveMatch = liveSessions.find(
      (s) =>
        s.hostKey === target.hostKey &&
        (s.sessionId === target.sessionId ||
          (target.orcaSessionId && s.orcaSessionId === target.orcaSessionId)),
    )
    const readId = target.orcaSessionId || parentRecord?.orcaSessionId || liveMatch?.orcaSessionId || null

    // 1. Prefer complete local journal transcript for local Orca conversations (covers closed multi-turn chats too!)
    if (readId && target.hostKey === 'local') {
      const localMsgs = await readLocalJournalTranscript(readId)
      if (localMsgs.length > 0) {
        const preview =
          localMsgs.length > 6
            ? [localMsgs[0], ...localMsgs.slice(-5)]
            : localMsgs
        return {
          ok: true,
          messages: preview,
          resumeCommand,
          cwd: target.cwd ?? parentRecord?.cwd ?? liveMatch?.cwd ?? null,
          branch: target.branch ?? parentRecord?.branch ?? liveMatch?.branch ?? null,
          sessionId: effectiveResumeId,
        }
      }
    }

    // 2. Live CLI `orca agent read` (works on BOTH local and remote hosts!)
    if (readId) {
      const readRes = await readAgentTranscriptViaCli(readId, envSelector)
      if (readRes.ok && readRes.messages.length > 0) {
        const preview =
          readRes.messages.length > 6
            ? [readRes.messages[0], ...readRes.messages.slice(-5)]
            : readRes.messages
        return {
          ok: true,
          messages: preview,
          resumeCommand,
          cwd: target.cwd ?? liveMatch?.cwd ?? null,
          branch: target.branch ?? liveMatch?.branch ?? null,
          sessionId: effectiveResumeId,
        }
      }
    }

    const fallbackMessages: TranscriptMessage[] = target.snippet
      ? [{ role: 'assistant', text: target.snippet }]
      : []

    return {
      ok: true,
      messages: fallbackMessages,
      resumeCommand,
      cwd: target.cwd ?? null,
      branch: target.branch ?? null,
      sessionId: effectiveResumeId,
    }
  }

  async function handoffSessionToAgent(req: HandoffRequest): Promise<HandoffResult> {
    const session = req?.session
    const targetAgent = typeof req?.targetAgent === 'string' ? req.targetAgent.trim().toLowerCase() : ''
    if (!session || !targetAgent) {
      return { ok: false, message: '请选择要交接的目标智能体' }
    }

    const host = hosts.find((h) => h.key === session.hostKey)
    const envSelector = session.envSelector ?? host?.envSelector ?? null

    // 1. Resolve target workspace on the SAME server
    let targetWs: WorkspaceSnapshot | null = null
    if (req.targetWorkspaceId) {
      targetWs = workspaces.find((w) => w.id === req.targetWorkspaceId) ?? null
    }
    if (!targetWs) {
      targetWs = resolveDesktopWorkspaceId(
        workspaces,
        session.hostKey,
        session.workspaceId,
        session.workspaceName,
        session.cwd,
      )
    }
    if (!targetWs && activeWorkspaceId) {
      const cur = workspaces.find((w) => w.id === activeWorkspaceId) ?? null
      if (cur && workspaceHostMatchesHostKey(cur.hostId, session.hostKey)) {
        targetWs = cur
      }
    }
    if (!targetWs) {
      targetWs =
        workspaces.find((w) => workspaceHostMatchesHostKey(w.hostId, session.hostKey)) ?? null
    }

    // 2. Gather complete multi-turn conversation transcript (from local journal or `orca agent read`)
    let messages: TranscriptMessage[] = []
    const parentRecord =
      session.hostKey === 'local'
        ? nativeIdToParent.get(session.sessionId) ??
          (session.orcaSessionId ? nativeIdToParent.get(session.orcaSessionId) : undefined)
        : undefined
    const liveMatch = liveSessions.find(
      (s) =>
        s.hostKey === session.hostKey &&
        (s.sessionId === session.sessionId ||
          (session.orcaSessionId && s.orcaSessionId === session.orcaSessionId)),
    )
    const readId =
      session.orcaSessionId || parentRecord?.orcaSessionId || liveMatch?.orcaSessionId || null
    if (readId && session.hostKey === 'local') {
      messages = await readLocalJournalTranscript(readId)
    }
    if (messages.length === 0 && readId) {
      const readRes = await readAgentTranscriptViaCli(readId, envSelector)
      if (readRes.ok) messages = readRes.messages
    }

    const prompt = buildHandoffPrompt({
      title: session.customTitle || session.title,
      agent: session.agent,
      hostLabel: session.hostLabel || host?.label || session.hostKey,
      sessionId: session.sessionId,
      workspaceName: targetWs?.name ?? session.workspaceName,
      cwd: targetWs?.path ?? session.cwd,
      branch: targetWs?.branch ?? session.branch,
      note: session.note,
      snippet: session.snippet ?? liveMatch?.snippet ?? null,
      messages,
      extraInstruction: req.extraInstruction,
    })

    const surface = req.surface === 'terminal' ? 'terminal' : 'chat'
    const worktreeSelector = buildCliWorktreeSelector(
      targetWs,
      session.workspaceId,
      session.cwd,
      session.workspaceName,
    )

    // 3. Launch via official `orca agent launch` (supports both local and `--environment <remote>` + chat/terminal!)
    const cliRes = await launchAgentHandoffViaCli({
      agent: targetAgent,
      worktreeSelector,
      prompt,
      surface,
      envSelector,
    })

    if (cliRes.ok) {
      // Also open desktop workspace if targeting remote environment so the user immediately sees the new tab
      if (targetWs?.id && orca.host.has('workspace.open')) {
        await orca.host.call('workspace.open', { workspaceId: targetWs.id }).catch(() => {})
      }
      if (cliRes.terminalId && orca.host.has('terminal.focus')) {
        await orca.host.call('terminal.focus', { terminalId: cliRes.terminalId }).catch(() => {})
      }
      setTimeout(() => void refreshAll('post-handoff'), 1200)
      return {
        ok: true,
        outcomeKind: cliRes.outcomeKind ?? surface,
        terminalId: cliRes.terminalId ?? null,
        message: `已交接给 ${targetAgent}（${session.hostLabel}${targetWs ? ` · ${targetWs.name}` : ''}）`,
      }
    }

    // 4. Fallback to host API `agent.launch` for terminal mode if CLI rejected chat surface
    if (targetWs?.id && orca.host.has('agent.launch')) {
      try {
        const launched = await orca.host.call('agent.launch', {
          workspaceId: targetWs.id,
          agent: targetAgent,
          prompt,
        })
        if (launched?.terminalId && orca.host.has('terminal.focus')) {
          await orca.host.call('terminal.focus', { terminalId: launched.terminalId }).catch(() => {})
        }
        setTimeout(() => void refreshAll('post-handoff'), 1200)
        return {
          ok: true,
          outcomeKind: 'terminal',
          terminalId: launched?.terminalId ?? null,
          message: `已在终端交接给 ${targetAgent}（${session.hostLabel} · ${targetWs.name}）`,
        }
      } catch (err: any) {
        return {
          ok: false,
          message: `交接失败：${err?.message || cliRes.error || '请确认目标智能体可用'}`,
        }
      }
    }

    return {
      ok: false,
      message: `交接失败：${cliRes.error || '未能找到可用工作区或智能体'}`,
    }
  }

  // --- Panel RPC Handlers ---

  orca.panels.handle('state.get', async () => {
    if (hosts.length === 0) {
      return (await refreshAll('panel-init')) as any
    }
    const age = Date.now() - lastUpdatedAt
    if (age > REFRESH_MIN_INTERVAL_MS) {
      void refreshAll('panel-bg')
    }
    return currentSnapshot() as any
  })

  orca.panels.handle('state.refresh', async () => {
    return (await refreshAll('panel-manual')) as any
  })

  orca.panels.handle('sessions.search', async (input: any): Promise<any> => {
    const query = typeof input?.query === 'string' ? input.query.trim() : ''
    const hostKey = typeof input?.hostKey === 'string' ? input.hostKey : 'all'
    if (!query) {
      const empty: SearchSessionsResponse = { query: '', hostKey, results: [] }
      return empty
    }
    const targetHosts =
      hostKey === 'all' ? hosts : hosts.filter((h) => h.key === hostKey)
    const responses = await Promise.all(
      targetHosts.map((h) => searchSessionsOnHost(h, query, workspaces, 40)),
    )
    const merged = collapseSearchHits(
      responses.flatMap((r) => r.sessions),
      nativeIdToParent,
    )
    const firstErr = responses.find((r) => r.error)?.error ?? null
    const out: SearchSessionsResponse = {
      query,
      hostKey,
      results: merged,
      error: merged.length === 0 ? firstErr : null,
    }
    return out
  })

  orca.panels.handle('favorites.toggle', async (input: any) => {
    const session = input?.session as SessionRecord | undefined
    if (!session || !session.favoriteId) {
      return { ok: false, added: false, favorites } as any
    }
    const res = toggleFavoriteInList(favorites, session)
    favorites = res.favorites
    await persistFavorites()
    return { ok: true, added: res.added, item: res.item, favorites } as any
  })

  orca.panels.handle('favorites.remove', async (input: any) => {
    const id = typeof input?.id === 'string' ? input.id : ''
    if (!id) return { ok: false, favorites } as any
    favorites = favorites.filter((f) => f.id !== id)
    await persistFavorites()
    return { ok: true, favorites } as any
  })

  orca.panels.handle('favorites.update', async (input: any) => {
    const id = typeof input?.id === 'string' ? input.id : ''
    if (!id) return { ok: false, favorites } as any
    favorites = updateFavoriteInList(favorites, id, {
      ...(input.customTitle !== undefined ? { customTitle: input.customTitle } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(typeof input.pinned === 'boolean' ? { pinned: input.pinned } : {}),
    })
    await persistFavorites()
    return { ok: true, favorites } as any
  })

  orca.panels.handle('favorites.open', async (input: any) => {
    if (!input || typeof input !== 'object') {
      return { ok: false, mode: 'failed', message: '无效会话参数' } as any
    }
    const mode =
      input.mode === 'folder' || input.mode === 'current-folder' ? input.mode : 'auto'
    const target = input.session ?? input
    return (await openFavoriteOrSession(target, mode)) as any
  })

  orca.panels.handle('sessions.preview', async (input: any) => {
    if (!input || typeof input !== 'object') {
      return { ok: false, messages: [], resumeCommand: '', cwd: null, branch: null, sessionId: '' } as any
    }
    return (await loadSessionPreview(input)) as any
  })

  orca.panels.handle('sessions.handoff', async (input: any) => {
    if (!input || typeof input !== 'object') {
      return { ok: false, message: '无效交接参数' } as any
    }
    return (await handoffSessionToAgent(input as HandoffRequest)) as any
  })

  orca.panels.handle('panel.visibility', (input: any) => {
    panelReportedVisible = input?.visible === true
    if (panelReportedVisible) {
      for (const w of [...visibleWaiters]) w()
    }
    return { ok: true }
  })

  orca.panels.handle('panel.pong', (input: any) => {
    const nonce = typeof input?.nonce === 'string' ? input.nonce : ''
    const resolver = pendingPings.get(nonce)
    if (resolver) resolver()
    return { ok: true }
  })

  // --- Events ---

  orca.events.on('workspace.changed', async (payload) => {
    await updateActiveWorkspaceContext(payload?.context ?? null)
    broadcastState()
  })

  orca.events.on('agent.status.changed', () => {
    if (Date.now() - lastUpdatedAt > REFRESH_MIN_INTERVAL_MS) {
      void refreshAll('agent-status')
    }
  })

  // --- Commands ---

  orca.commands.register('open-panel', async () => {
    const visible = panelReportedVisible === true ? await isPanelCurrentlyVisible() : false
    if (visible) {
      if (orca.host.has('commands.run')) {
        await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => {})
      }
      collapsedWithPanelActive = true
      panelReportedVisible = false
      return
    }
    if (collapsedWithPanelActive && orca.host.has('commands.run')) {
      collapsedWithPanelActive = false
      panelReportedVisible = false
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => {})
      if (await waitForPanelVisible(REOPEN_CONFIRM_MS)) {
        if (Date.now() - lastUpdatedAt > REFRESH_MIN_INTERVAL_MS) {
          setTimeout(() => void refreshAll('panel-reopen'), 0)
        }
        return
      }
    }
    const keys = workingPluginKey ? [workingPluginKey] : resolvePluginKeyCandidates()
    const matchedKey = await openPanelViaCli(keys, PANEL_ID)
    if (matchedKey) {
      workingPluginKey = matchedKey
    } else if (orca.host.has('commands.run')) {
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => {})
    }
    if (Date.now() - lastUpdatedAt > REFRESH_MIN_INTERVAL_MS) {
      setTimeout(() => void refreshAll('panel-open'), 0)
    }
  })

  orca.commands.register('favorite-active', async () => {
    await refreshAll('cmd-favorite-active')
    if (!activeWorkspaceId) {
      await orca.host
        .call('notifications.show', {
          title: '会话收藏',
          body: '当前没有聚焦的工作区，请在右侧「会话收藏」面板手动星标。',
        })
        .catch(() => {})
      return '当前没有聚焦的工作区。'
    }

    const candidates = liveSessions
      .filter((s) => s.hostKey === activeHostKey && s.workspaceId === activeWorkspaceId)
      .sort((a, b) => {
        // Prefer currently working/waiting agent, then most recently updated
        const aBusy = a.state === 'working' || a.state === 'waiting' || a.state === 'blocked' ? 1 : 0
        const bBusy = b.state === 'working' || b.state === 'waiting' || b.state === 'blocked' ? 1 : 0
        if (aBusy !== bBusy) return bBusy - aBusy
        return b.updatedAt - a.updatedAt
      })

    const picked = candidates[0]
    if (!picked) {
      await orca.host
        .call('notifications.show', {
          title: '会话收藏',
          body: `工作区「${activeWorkspaceName ?? activeWorkspaceId}」暂无活跃会话，请在收藏面板搜索历史记录。`,
        })
        .catch(() => {})
      return '当前工作区没有可收藏的活跃会话。'
    }

    const res = toggleFavoriteInList(favorites, picked)
    favorites = res.favorites
    await persistFavorites()
    const verb = res.added ? '已收藏' : '已取消收藏'
    const msg = `${verb} [${picked.hostLabel}] ${picked.title}`
    await orca.host
      .call('notifications.show', {
        title: '会话收藏',
        body: msg,
      })
      .catch(() => {})
    return msg
  })

  orca.commands.register('refresh-sessions', async () => {
    const snap = await refreshAll('cmd-refresh')
    return `已刷新 ${snap.hosts.length} 台服务器：活跃 ${snap.liveSessions.length} 个，收藏 ${snap.favorites.length} 个。`
  })

  // --- Startup ---
  void (async () => {
    await loadStoredFavorites()
    await refreshAll('startup')
  })()
}

export function deactivate() {}
