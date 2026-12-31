import { randomUUID } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  loadCompleteSessionsFromHostStore,
  preferCompleteStore,
  readFullTranscriptFromHostStore,
  type HostStoreLoadResult,
  type TranscriptFileRef,
} from './session-store.ts'
import {
  assignSessionTranscriptFiles,
  buildTokenStatsSnapshot,
  parseStoredTokenCache,
  scanHostTokenStats,
  type StoredTokenCache,
} from './token-stats.ts'
import { jumpToOrcaAgentHistory, runInOrcaMain, writeSystemClipboard } from './history-jump.ts'
import { applyFolderAction, parseStoredFolders, pruneFolders } from './folders.ts'
import { PluginHealthManager } from './health.ts'
import { buildStarIndex, NativeStarBridge } from './native-stars.ts'
import {
  buildCliWorktreeSelector,
  buildFavoriteId,
  buildHandoffPrompt,
  cleanTitle,
  collapseSearchHits,
  deduplicateSessions,
  filterAndRankSearchResults,
  isBotSessionPath,
  isExcludedSessionSource,
  isGroupHistorySession,
  mergeCompleteAndCliSessions,
  normalizeHostKeyFromWorkspaceHostId,
  parseSessionTag,
  parseStoredFavorites,
  resolveDesktopWorkspaceId,
  sessionHasTag,
  splitSearchTerms,
  syncFavoritesWithLiveSessions,
  toggleFavoriteInList,
  updateFavoriteInList,
  workspaceHostMatchesHostKey,
} from './model.ts'
import {
  fetchAutomationExcludedIds,
  fetchHostsFromCli,
  fetchIndexSessionCount,
  fetchInstalledAgentsForHost,
  fetchLiveSessionsForHost,
  launchAgentHandoffViaCli,
  openPanelViaCli,
  readAgentTranscriptViaCli,
  searchSessionsOnHost,
} from './orca-cli.ts'
import { toPanelSession } from './panel-session.ts'
import { resolveTabIndex, type TabTarget } from './tab-menu.ts'
import type {
  FavoriteFolder,
  FavoriteItem,
  FolderAction,
  HandoffRequest,
  HandoffResult,
  HostInfo,
  PanelStateSnapshot,
  SearchSessionsResponse,
  SessionPreviewResult,
  TerminalTabRef,
  SessionRecord,
  TokenStatsSnapshot,
  TranscriptMessage,
  WorkspaceSnapshot,
} from './types.ts'

const PANEL_ID = 'favorites-panel'
const STORAGE_KEY = 'favorites.v1'
const FOLDERS_KEY = 'folders.v1'
const HOSTS_CACHE_KEY = 'hosts.v1'
const TOKEN_CACHE_KEY = 'tokenStatsCache.v4'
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

let stopNativeStars: (() => void) | null = null

export default function activate(orca: OrcaWorkerApi) {
  let hosts: HostInfo[] = []
  let workspaces: WorkspaceSnapshot[] = []
  let favorites: FavoriteItem[] = []
  let folders: FavoriteFolder[] = []
  let liveSessions: SessionRecord[] = []
  let terminalTabs: TerminalTabRef[] = []
  let historySessions: SessionRecord[] = []
  let nativeIdToParent = new Map<string, SessionRecord>()
  let excludedSessionIds = new Set<string>()
  let excludedWorkspaceIds = new Set<string>()
  let botSessionNames = new Map<string, string>()
  let nonResumableSessionIds = new Set<string>()
  let activeHostKey = 'local'
  let activeWorkspaceId: string | null = null
  let activeWorkspaceName: string | null = null
  let lastUpdatedAt = 0
  let inFlightRefresh: Promise<PanelStateSnapshot> | null = null
  let workingPluginKey: string | null = null
  let tokenCache: StoredTokenCache = { version: 4, hostAgents: {} }
  let hostSearchFiles = new Map<string, Map<string, TranscriptFileRef[]>>()
  let hostStoreLoadedOk = new Set<string>()
  const lastCompleteStore = new Map<string, { result: HostStoreLoadResult; at: number }>()
  let tokenScanInFlight: Promise<void> | null = null
  let tokenScanPending = false
  let tokenScanning = false
  let tokenStatsUpdatedAt = 0
  let tokenHostErrors: Record<string, string> = {}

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

  function currentSnapshot(): PanelStateSnapshot {
    return {
      hosts,
      workspaces: workspaces.filter(
        (w) => !excludedWorkspaceIds.has(w.id) && !isBotSessionPath(w.path, null),
      ),
      activeHostKey,
      activeWorkspaceId,
      activeWorkspaceName,
      favorites,
      folders,
      liveSessions: liveSessions.map(toPanelSession),
      historySessions: historySessions.map(toPanelSession),
      updatedAt: lastUpdatedAt,
      healthNotice: health.getPanelNotice(),
    }
  }

  function broadcastState() {
    // Post a tiny invalidation signal so large history lists never hit the 256 KiB panels.post cap
    orca.panels.post('state.changed', { updatedAt: lastUpdatedAt || Date.now() })
  }

  function broadcastStatsChanged() {
    orca.panels.post('stats.changed', {
      updatedAt: tokenStatsUpdatedAt || Date.now(),
      scanning: tokenScanning,
    })
  }

  function currentTokenStatsSnapshot(): TokenStatsSnapshot {
    return buildTokenStatsSnapshot(historySessions, tokenCache, {
      scanning: tokenScanning,
      hostErrors: tokenHostErrors,
      updatedAt: tokenStatsUpdatedAt,
    })
  }

  function refreshTokenStats(reason: string): Promise<void> {
    if (tokenScanInFlight) {
      tokenScanPending = true
      return tokenScanInFlight
    }
    const targetHosts = hosts.filter((h) => hostStoreLoadedOk.has(h.key))
    if (targetHosts.length === 0) return Promise.resolve()

    tokenScanning = true
    broadcastStatsChanged()

    tokenScanInFlight = (async () => {
      try {
        await Promise.all(
          targetHosts.map(async (host) => {
            const hostSessions = historySessions.filter((s) => s.hostKey === host.key)
            const filesBySid = hostSearchFiles.get(host.key) ?? new Map<string, TranscriptFileRef[]>()
            const sessionFiles = assignSessionTranscriptFiles(hostSessions, filesBySid)
            const res = await scanHostTokenStats(
              host,
              hostSessions,
              sessionFiles,
              tokenCache.hostAgents,
            )
            if (res.ok) {
              const nextHostAgents: StoredTokenCache['hostAgents'] = {}
              const prefix = `${host.key}::`
              for (const [k, v] of Object.entries(tokenCache.hostAgents)) {
                if (!k.startsWith(prefix)) nextHostAgents[k] = v
              }
              Object.assign(nextHostAgents, res.hostAgents)
              tokenCache = { version: 4, hostAgents: nextHostAgents }
              delete tokenHostErrors[host.key]
              tokenStatsUpdatedAt = Date.now()
              await orca.storage.set(TOKEN_CACHE_KEY, tokenCache as any).catch((err) => {
                orca.log(`tokenCache storage.set failed: ${err?.message ?? err}`)
              })
              orca.log(
                `[${reason}] token stats ${host.label}: updatedAgents=${res.updatedAgents}, cachedAgents=${res.unchangedAgents}`,
              )
              broadcastStatsChanged()
            } else if (res.error) {
              tokenHostErrors[host.key] = res.error
              orca.log(`[${reason}] token stats ${host.label} failed: ${res.error}`)
            }
          }),
        )
      } finally {
        tokenScanning = false
        tokenScanInFlight = null
        broadcastStatsChanged()
        if (tokenScanPending) {
          tokenScanPending = false
          void refreshTokenStats('queued')
        }
      }
    })()

    return tokenScanInFlight
  }

  async function persistFavorites() {
    await orca.storage.set(STORAGE_KEY, favorites as any).catch((err) => {
      orca.log(`storage.set failed: ${err?.message ?? err}`)
    })
    const pruned = pruneFolders(folders, new Set(favorites.map((f) => f.id)))
    if (pruned !== folders) {
      folders = pruned
      await persistFolders()
    }
    broadcastState()
    pushNativeStars(true)
  }

  async function persistFolders(): Promise<boolean> {
    try {
      await orca.storage.set(FOLDERS_KEY, folders as any)
      return true
    } catch (err: any) {
      orca.log(`folders storage.set failed: ${err?.message ?? err}`)
      return false
    }
  }

  // --- Compatibility health check & fault isolation ---

  const health = new PluginHealthManager({
    storage: {
      get: (key) => orca.storage.get(key),
      set: (key, value) => orca.storage.set(key, value as any),
    },
    log: (msg) => orca.log(msg),
    onChange: () => {
      if (health.isNativeStarsDisabled()) {
        nativeStars?.stop()
        nativeStarsReady = null
      }
      broadcastState()
    },
  })
  const healthReady = health.init().catch((err) => {
    orca.log(`health: init failed (${err?.message ?? err})`)
  })

  // --- Stars on Orca's own session history cards ---

  const nativeStars =
    process.platform === 'darwin'
      ? new NativeStarBridge({
          install: (expression) => runInOrcaMain([expression]),
          onToggle: toggleFromNativeCard,
          onFavoriteTab: favoriteFromTab,
          onHealth: (ev) => health.recordStarRuntimeHealth(ev),
          onTabMenuHealth: (ok) => health.recordTabMenuRuntimeHealth(ok),
          log: (msg) => orca.log(msg),
        })
      : null
  let nativeStarsReady: Promise<boolean> | null = null

  function currentStarIndex() {
    return buildStarIndex({ history: historySessions, live: liveSessions, favorites, nativeIdToParent, terminalTabs })
  }

  /** The tab was opened after the last refresh, so look again before giving up. */
  async function favoriteFromTab(target: TabTarget) {
    if (inFlightRefresh) await inFlightRefresh
    let i = resolveTabIndex(currentStarIndex(), target)
    if (i < 0) {
      await refreshAll('tab-menu')
      i = resolveTabIndex(currentStarIndex(), target)
    }
    if (i >= 0) return toggleFromNativeCard(currentStarIndex().ids[i], true)
    orca.log(`tab menu: no session for this ${target.kind} tab`)
    await orca.host
      .call('notifications.show', { title: '会话收藏', body: '没收藏成功：还没有这个会话的记录，聊过一轮后再试。' })
      .catch(() => {})
  }

  function pushNativeStars(force = false) {
    if (!nativeStars || hosts.length === 0) return
    void healthReady.then(() => {
      if (health.isNativeStarsDisabled()) {
        nativeStars.stop()
        nativeStarsReady = null
        return
      }
      nativeStarsReady ??= nativeStars.start()
      return nativeStarsReady.then((ok) => {
        if (!ok || health.isNativeStarsDisabled()) return
        return nativeStars.push(currentStarIndex(), force)
      })
    })
  }

  async function toggleFromNativeCard(id: string, want: boolean) {
    const existing = favorites.find((f) => f.id === id)
    if (want === Boolean(existing)) {
      pushNativeStars(true)
      return
    }
    if (existing) {
      favorites = favorites.filter((f) => f.id !== id)
    } else {
      const record =
        historySessions.find((s) => s.favoriteId === id) ?? liveSessions.find((s) => s.favoriteId === id)
      if (!record) {
        pushNativeStars(true)
        return
      }
      favorites = toggleFavoriteInList(favorites, record).favorites
    }
    await persistFavorites()
  }

  async function loadStoredFavorites() {
    const [rawFavs, rawHosts, rawTokenCache, rawFolders] = await Promise.all([
      orca.storage.get(STORAGE_KEY).catch(() => null),
      orca.storage.get(HOSTS_CACHE_KEY).catch(() => null),
      orca.storage.get(TOKEN_CACHE_KEY).catch(() => null),
      orca.storage.get(FOLDERS_KEY).catch(() => null),
    ])
    favorites = parseStoredFavorites(rawFavs)
    folders = parseStoredFolders(rawFolders)
    tokenCache = parseStoredTokenCache(rawTokenCache)
    if (Array.isArray(rawHosts) && rawHosts.length > 0 && hosts.length === 0) {
      hosts = rawHosts as unknown as HostInfo[]
    }
  }

  // Changes wait for this, or one made right after a start would overwrite the stored favorites and folders.
  const storageReady = loadStoredFavorites()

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

        // Seed workspace-level Bot exclusions from workspace paths (`~/.orca/bots/...`)
        const baseExcludedWorkspaces = new Set<string>()
        for (const ws of workspaces) {
          if (isBotSessionPath(ws.path, null)) {
            baseExcludedWorkspaces.add(ws.id)
          }
        }

        // Fetch automation exclusions, live sessions, index counts, installed agents, and complete stores per host in parallel
        const localHost = hosts.find((h) => h.key === 'local') ?? hosts[0]
        const [
          perHostAutoExcl,
          perHostLive,
          perHostIndexCounts,
          perHostInstalled,
          perHostStoreRead,
          localHistoryRes,
        ] = await Promise.all([
          Promise.all(hosts.map((h) => fetchAutomationExcludedIds(h))),
          Promise.all(hosts.map((h) => fetchLiveSessionsForHost(h, workspaces, undefined, baseExcludedWorkspaces))),
          Promise.all(hosts.map((h) => fetchIndexSessionCount(h))),
          Promise.all(hosts.map((h) => fetchInstalledAgentsForHost(h))),
          Promise.all(
            hosts.map((h) =>
              loadCompleteSessionsFromHostStore(h, workspaces, undefined, baseExcludedWorkspaces),
            ),
          ),
          orca.host.has('agent.listSessions')
            ? orca.host.call('agent.listSessions', { limit: 200 }).catch(() => null)
            : Promise.resolve(null),
        ])

        const perHostStore = perHostStoreRead.map((read, i) => {
          const host = hosts[i]
          if (host && read.ok) {
            if (host.kind === 'local') {
              if ((read.schemaErrors?.length ?? 0) > 0 || read.problems.length === 0) {
                health.recordLocalStoreSchemaErrors(read.schemaErrors ?? [])
              }
            } else if ((read.schemaErrors?.length ?? 0) > 0) {
              health.recordRemoteStoreSchemaErrors(host.key, read.schemaErrors ?? [])
            }
          }
          const key = host?.key ?? ''
          const { result, complete, reason: gap } = preferCompleteStore(read, lastCompleteStore.get(key))
          if (complete) lastCompleteStore.set(key, { result, at: Date.now() })
          if (gap) {
            orca.log(
              `[${reason}] incomplete list from ${hosts[i]?.label}: ${gap}; ${result === read ? 'nothing complete to fall back on' : 'keeping the last complete one'}`,
            )
          }
          return result
        })

        // Combine all structural Bot & automation exclusions and non-resumable IDs across hosts
        const nextExcludedSessions = new Set<string>()
        const nextExcludedWorkspaces = new Set<string>(baseExcludedWorkspaces)
        const nextNonResumable = new Set<string>()
        const nextBotSessionNames = new Map<string, string>()
        for (const autoEx of perHostAutoExcl) {
          for (const sid of autoEx.sessionIds) nextExcludedSessions.add(sid)
          for (const wsId of autoEx.workspaceIds) nextExcludedWorkspaces.add(wsId)
        }
        for (const storeRes of perHostStore) {
          for (const sid of storeRes.excludedSessionIds) nextExcludedSessions.add(sid)
          for (const wsId of storeRes.excludedWorkspaceIds) nextExcludedWorkspaces.add(wsId)
          for (const nid of storeRes.nonResumableIds) nextNonResumable.add(nid)
          for (const [id, name] of storeRes.botSessionNames) nextBotSessionNames.set(id, name)
        }
        botSessionNames = nextBotSessionNames
        excludedSessionIds = nextExcludedSessions
        excludedWorkspaceIds = nextExcludedWorkspaces
        nonResumableSessionIds = nextNonResumable

        // Merge per-host nativeId -> parent complete session map (scoped by hostKey::id and raw id)
        const combinedNativeMap = new Map<string, SessionRecord>()
        const nextHostSearchFiles = new Map<string, Map<string, TranscriptFileRef[]>>()
        const nextHostStoreLoadedOk = new Set<string>()
        perHostStore.forEach((res, i) => {
          const h = hosts[i]
          if (h && res.ok) {
            nextHostStoreLoadedOk.add(h.key)
            nextHostSearchFiles.set(h.key, res.searchFilesBySid)
          }
          for (const [k, v] of res.nativeIdToParent.entries()) {
            combinedNativeMap.set(`${v.hostKey}::${k}`, v)
            if (v.hostKey === 'local') combinedNativeMap.set(k, v)
          }
        })
        nativeIdToParent = combinedNativeMap
        hostSearchFiles = nextHostSearchFiles
        hostStoreLoadedOk = nextHostStoreLoadedOk

        hosts = hosts.map((h, i) => ({
          ...h,
          online: perHostLive[i]?.online ?? h.online,
          indexedSessionCount: perHostIndexCounts[i] ?? h.indexedSessionCount ?? null,
          installedAgents:
            perHostInstalled[i] && perHostInstalled[i].length > 0
              ? perHostInstalled[i]
              : h.installedAgents ?? [],
        }))

        terminalTabs = perHostLive.flatMap((r) => r.terminalTabs)
        const allStoreSessions = perHostStore.flatMap((r) => r.sessions)
        const allLive = perHostLive.flatMap((r) => r.sessions).filter(
          (s) =>
            !isExcludedSessionSource({
              sessionId: s.sessionId,
              orcaSessionId: s.orcaSessionId,
              workspaceId: s.workspaceId,
              cwd: s.cwd,
              excludedSessionIds,
              excludedWorkspaceIds,
            }),
        )

        // Query Orca official `agents.list` per active terminal workspace to obtain real provider sessionIds for live terminals
        const terminalToProviderId = new Map<string, string>()
        if (orca.host.has('agents.list')) {
          const liveWsIds = new Set<string>()
          for (const s of allLive) {
            if (s.workspaceId && s.terminalId) liveWsIds.add(s.workspaceId)
          }
          if (activeWorkspaceId) liveWsIds.add(activeWorkspaceId)
          await Promise.all(
            [...liveWsIds].map(async (workspaceId) => {
              const listed = await orca.host.call('agents.list', { workspaceId }).catch(() => null)
              for (const ag of listed?.agents ?? []) {
                if (ag.terminalId && ag.sessionId) {
                  terminalToProviderId.set(ag.terminalId, ag.sessionId)
                }
              }
            }),
          )
        }

        // Enrich live sessions across ALL hosts with real provider sessionId, turn/message counts & latest resumable nativeId
        liveSessions = deduplicateSessions(
          allLive.map((s) => {
            const liveProviderId = s.terminalId ? terminalToProviderId.get(s.terminalId) ?? null : null
            if (s.orcaSessionId && liveProviderId && s.orcaSessionId !== liveProviderId) {
              nonResumableSessionIds.add(s.orcaSessionId)
            }
            const parent =
              (liveProviderId ? nativeIdToParent.get(`${s.hostKey}::${liveProviderId}`) : undefined) ??
              nativeIdToParent.get(`${s.hostKey}::${s.sessionId}`) ??
              (s.orcaSessionId
                ? nativeIdToParent.get(`${s.hostKey}::${s.orcaSessionId}`)
                : undefined)
            const bestResumable =
              liveProviderId ?? parent?.resumableSessionId ?? s.resumableSessionId ?? null
            if (!parent) {
              return liveProviderId ? { ...s, resumableSessionId: bestResumable } : s
            }
            return {
              ...s,
              resumableSessionId: bestResumable,
              chainIds: parent.chainIds,
              messageCount: parent.messageCount ?? s.messageCount,
              turnCount: parent.turnCount ?? s.turnCount ?? null,
              createdAt: parent.createdAt ?? s.createdAt ?? null,
            }
          }),
        )

        const wsById = new Map(workspaces.map((w) => [w.id, w]))
        const cliHistory: SessionRecord[] = []
        for (const s of localHistoryRes?.sessions ?? []) {
          const agent = (s.agent || 'agent').toLowerCase()
          const ws = s.workspaceId ? wsById.get(s.workspaceId) : null
          const cwd = ws?.path ?? null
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
            cwd,
            branch: s.branch ?? ws?.branch ?? null,
            snippet: null,
            state: s.running ? 'done' : 'history',
            running: s.running,
            messageCount: s.messageCount,
            turnCount: s.messageCount > 0 ? Math.max(1, Math.ceil(s.messageCount / 2)) : null,
            createdAt: s.createdAt || null,
            updatedAt: s.updatedAt || s.createdAt || 0,
          })
        }

        // Complete conversations across ALL hosts, strictly excluding Bot/automation/temp-probe sources
        historySessions = mergeCompleteAndCliSessions(
          allStoreSessions,
          cliHistory,
          liveSessions,
          nativeIdToParent,
          excludedSessionIds,
          excludedWorkspaceIds,
          botSessionNames,
        )

        // Keep favorite metadata (terminal handles, verified resumableSessionId, workspace names, counts) fresh
        const synced = syncFavoritesWithLiveSessions(
          favorites,
          historySessions,
          nativeIdToParent,
          nonResumableSessionIds,
        )
        if (JSON.stringify(synced) !== JSON.stringify(favorites)) {
          favorites = synced
          await orca.storage.set(STORAGE_KEY, favorites as any).catch(() => {})
        }

        lastUpdatedAt = Date.now()
        await orca.storage.set(HOSTS_CACHE_KEY, hosts as any).catch(() => {})
        broadcastState()
        pushNativeStars()
        void refreshTokenStats(reason)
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
      nativeIdToParent.get(`${target.hostKey}::${target.sessionId}`) ??
      (target.orcaSessionId
        ? nativeIdToParent.get(`${target.hostKey}::${target.orcaSessionId}`)
        : undefined)
    const effectiveSessionId =
      target.resumableSessionId || parentRecord?.resumableSessionId || target.sessionId
    const host = hosts.find((h) => h.key === target.hostKey)
    const envSelector = target.envSelector ?? host?.envSelector ?? null

    const liveMatch = liveSessions.find(
      (s) =>
        s.hostKey === target.hostKey &&
        (s.sessionId === target.sessionId ||
          (target.orcaSessionId && s.orcaSessionId === target.orcaSessionId)),
    )
    const readId = target.orcaSessionId || parentRecord?.orcaSessionId || liveMatch?.orcaSessionId || null

    // 1. Read complete multi-turn transcript from host store (works on local and remote hosts, including closed standalone CLI sessions)
    if (host) {
      const storeRes = await readFullTranscriptFromHostStore(host, readId, effectiveSessionId)
      if (storeRes.ok && storeRes.messages.length > 0) {
        const preview =
          storeRes.messages.length > 6
            ? [storeRes.messages[0], ...storeRes.messages.slice(-5)]
            : storeRes.messages
        return {
          ok: true,
          messages: preview,
          cwd: storeRes.cwd ?? target.cwd ?? parentRecord?.cwd ?? liveMatch?.cwd ?? null,
          branch: storeRes.branch ?? target.branch ?? parentRecord?.branch ?? liveMatch?.branch ?? null,
          sessionId: effectiveSessionId,
        }
      }
    }

    // 2. Fallback to live `orca agent read`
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
          cwd: target.cwd ?? liveMatch?.cwd ?? null,
          branch: target.branch ?? liveMatch?.branch ?? null,
          sessionId: effectiveSessionId,
        }
      }
    }

    const fallbackMessages: TranscriptMessage[] = target.snippet
      ? [{ role: 'assistant', text: target.snippet }]
      : []

    return {
      ok: true,
      messages: fallbackMessages,
      cwd: target.cwd ?? null,
      branch: target.branch ?? null,
      sessionId: effectiveSessionId,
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

    // 2. Gather complete multi-turn conversation transcript (from host store or `orca agent read`)
    let messages: TranscriptMessage[] = []
    const parentRecord =
      nativeIdToParent.get(`${session.hostKey}::${session.sessionId}`) ??
      (session.orcaSessionId
        ? nativeIdToParent.get(`${session.hostKey}::${session.orcaSessionId}`)
        : undefined)
    const liveMatch = liveSessions.find(
      (s) =>
        s.hostKey === session.hostKey &&
        (s.sessionId === session.sessionId ||
          (session.orcaSessionId && s.orcaSessionId === session.orcaSessionId)),
    )
    const readId =
      session.orcaSessionId || parentRecord?.orcaSessionId || liveMatch?.orcaSessionId || null
    const nativeId =
      (session as any).resumableSessionId || parentRecord?.resumableSessionId || session.sessionId
    if (host) {
      const storeRes = await readFullTranscriptFromHostStore(host, readId, nativeId)
      if (storeRes.ok) messages = storeRes.messages
    }
    if (messages.length === 0 && readId) {
      const readRes = await readAgentTranscriptViaCli(readId, envSelector)
      if (readRes.ok) messages = readRes.messages
    }

    const prompt = buildHandoffPrompt({
      title: session.title,
      agent: session.agent,
      hostLabel: session.hostLabel || host?.label || session.hostKey,
      sessionId: session.sessionId,
      workspaceName: targetWs?.name ?? session.workspaceName,
      cwd: targetWs?.path ?? session.cwd,
      branch: targetWs?.branch ?? session.branch,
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

  orca.panels.handle('stats.get', async () => {
    if (hosts.length === 0 && !inFlightRefresh) {
      void refreshAll('stats-init')
    } else if (!tokenScanning && tokenStatsUpdatedAt === 0 && hostStoreLoadedOk.size > 0) {
      void refreshTokenStats('stats-get')
    }
    return currentTokenStatsSnapshot() as any
  })

  orca.panels.handle('stats.refresh', async () => {
    await refreshAll('stats-manual')
    return currentTokenStatsSnapshot() as any
  })

  orca.panels.handle('sessions.search', async (input: any): Promise<any> => {
    const query = typeof input?.query === 'string' ? input.query.trim() : ''
    const hostKey = typeof input?.hostKey === 'string' ? input.hostKey : 'all'
    if (!query) {
      const empty: SearchSessionsResponse = { query: '', hostKey, results: [] }
      return empty
    }
    const tag = parseSessionTag(input?.tag)
    const targetHosts = hosts.filter(
      (h) => (hostKey === 'all' || h.key === hostKey) && (!tag || h.key === tag.hostKey),
    )
    // Some hosts read a multi-word query as "any word", others as a phrase, so each word is also
    // searched on its own and the plugin decides: every word must appear somewhere.
    const terms = splitSearchTerms(query).slice(0, 6)
    const queries = terms.length > 1 ? [query, ...terms] : [query]
    const searchHost = (h: HostInfo, q: string) =>
      searchSessionsOnHost(
        h,
        q,
        workspaces,
        100,
        excludedSessionIds,
        excludedWorkspaceIds,
        botSessionNames,
        nativeIdToParent,
      )
    const perHost = await Promise.all(
      targetHosts.map((h) => Promise.all(queries.map((q) => searchHost(h, q)))),
    )
    const bodyHitsByTerm = new Map<string, Set<string>>()
    const rawHits: SessionRecord[] = []
    let firstErr: string | null = null
    for (const responses of perHost) {
      responses.forEach((r, qi) => {
        firstErr ??= r.error ?? null
        rawHits.push(...r.sessions)
        const termsHere = terms.length > 1 ? (qi === 0 ? [] : [terms[qi - 1]]) : terms
        for (const term of termsHere) {
          const set = bodyHitsByTerm.get(term) ?? new Set<string>()
          for (const hit of [...r.sessions, ...collapseSearchHits(r.sessions, nativeIdToParent)]) {
            for (const id of [hit.sessionId, hit.orcaSessionId, hit.resumableSessionId, ...(hit.chainIds ?? [])]) {
              if (id) set.add(`${hit.hostKey}|${id}`)
            }
          }
          bodyHitsByTerm.set(term, set)
        }
      })
    }
    const targetKeys = new Set(targetHosts.map((h) => h.key))
    const fromHistory = historySessions.filter((s) => targetKeys.has(s.hostKey))
    const candidates = [...collapseSearchHits(rawHits, nativeIdToParent), ...fromHistory].filter(
      (s) =>
        isGroupHistorySession(s.sessionId) ||
        !isExcludedSessionSource({
          sessionId: s.sessionId,
          orcaSessionId: s.orcaSessionId,
          workspaceId: s.workspaceId,
          cwd: s.cwd,
          excludedSessionIds,
          excludedWorkspaceIds,
          allowedBotSessionIds: botSessionNames,
        }),
    )
    const scoped = tag ? candidates.filter((s) => sessionHasTag(s, tag)) : candidates
    const merged = filterAndRankSearchResults(scoped, query, bodyHitsByTerm).slice(0, 200)
    const out: SearchSessionsResponse = {
      query,
      hostKey,
      results: merged.map(toPanelSession),
      error: merged.length === 0 ? firstErr : null,
    }
    return out
  })

  orca.panels.handle('favorites.toggle', async (input: any) => {
    await storageReady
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
    await storageReady
    const id = typeof input?.id === 'string' ? input.id : ''
    if (!id) return { ok: false, favorites } as any
    favorites = favorites.filter((f) => f.id !== id)
    await persistFavorites()
    return { ok: true, favorites } as any
  })

  orca.panels.handle('favorites.update', async (input: any) => {
    await storageReady
    const id = typeof input?.id === 'string' ? input.id : ''
    if (!id) return { ok: false, favorites } as any
    favorites = updateFavoriteInList(favorites, id, {
      ...(typeof input.pinned === 'boolean' ? { pinned: input.pinned } : {}),
    })
    await persistFavorites()
    return { ok: true, favorites } as any
  })

  orca.panels.handle('folders.apply', async (input: any) => {
    await storageReady
    if (!input || typeof input !== 'object') return { ok: false, folders } as any
    const before = folders
    const res = applyFolderAction(before, input as FolderAction, new Set(favorites.map((f) => f.id)), randomUUID)
    if (!res.ok) return res as any
    folders = res.folders
    if (!(await persistFolders())) {
      folders = before
      return { ok: false, folders, error: '无法在此设备上保存文件夹。' } as any
    }
    return res as any
  })

  orca.panels.handle('sessions.preview', async (input: any) => {
    if (!input || typeof input !== 'object') {
      return { ok: false, messages: [], cwd: null, branch: null, sessionId: '' } as any
    }
    return (await loadSessionPreview(input)) as any
  })

  orca.panels.handle('sessions.handoff', async (input: any) => {
    if (!input || typeof input !== 'object') {
      return { ok: false, message: '无效交接参数' } as any
    }
    return (await handoffSessionToAgent(input as HandoffRequest)) as any
  })

  orca.panels.handle('clipboard.write', async (input: any) => {
    const text = typeof input?.text === 'string' ? input.text : ''
    if (!text) return { ok: false } as any
    const ok = await writeSystemClipboard(text)
    return { ok } as any
  })

  orca.panels.handle('sessions.jumpHistory', async (input: any) => {
    const title = typeof input?.title === 'string' ? input.title : ''
    const hostKey = typeof input?.hostKey === 'string' && input.hostKey ? input.hostKey : 'local'
    const host = hosts.find((h) => h.key === hostKey) ?? null
    const hostLabel =
      typeof input?.hostLabel === 'string' && input.hostLabel ? input.hostLabel : host?.label ?? ''
    const envSelector =
      typeof input?.envSelector === 'string' && input.envSelector
        ? input.envSelector
        : host?.envSelector ?? null

    if (!title.trim()) {
      return { ok: false, reason: 'empty-title', message: '已复制，未能自动跳转' } as any
    }

    // Always guarantee exact title is written to system clipboard even if the sandboxed panel iframe blocks clipboard APIs
    await writeSystemClipboard(title)

    if (health.isHistoryJumpStaticallyDisabled()) {
      orca.log(`[jump-history] skipped due to health check (${hostKey}); copy-only`)
      return { ok: false, reason: 'disabled-by-health', message: '已复制，未能自动跳转' } as any
    }

    const favoriteId = typeof input?.favoriteId === 'string' ? input.favoriteId : ''
    const knownSession = historySessions.find((s) => s.favoriteId === favoriteId && s.hostKey === hostKey) ??
      liveSessions.find((s) => s.favoriteId === favoriteId && s.hostKey === hostKey)
    const requestedSessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
    const group = isGroupHistorySession(knownSession?.sessionId ?? requestedSessionId)
    const sessionIds = [...new Set([
      knownSession?.orcaSessionId,
      knownSession?.resumableSessionId,
      ...((group && knownSession?.chainIds) || []),
      input?.orcaSessionId,
      input?.resumableSessionId,
      group ? null : requestedSessionId,
    ].filter((id): id is string => typeof id === 'string' && id.length > 0))]
    const target = {
      title,
      hostKey,
      hostLabel,
      envSelector,
      sessionIds,
      openNative: true,
    }
    let res = await jumpToOrcaAgentHistory(target)
    if (res.reason === 'bot-page' && orca.host.has('workspace.open')) {
      // Bot and group workspaces have their own sidebar. Enter the desired project workspace,
      // or a project on the same host when the session belongs to a Bot or a group.
      const projects = workspaces.filter((w) =>
        !isBotSessionPath(w.path, null) &&
        !excludedWorkspaceIds.has(w.id) &&
        workspaceHostMatchesHostKey(w.hostId, hostKey),
      )
      const workspaceId = knownSession?.workspaceId ?? input?.workspaceId
      const workspace = projects.find((w) => w.id === workspaceId) ??
        projects.find((w) => w.id === activeWorkspaceId) ??
        projects[0] ??
        workspaces.find((w) => w.kind === 'worktree' && !excludedWorkspaceIds.has(w.id))
      if (workspace) {
        const opened = await orca.host.call('workspace.open', { workspaceId: workspace.id }).catch(() => null)
        if (opened?.opened) {
          res = await jumpToOrcaAgentHistory({ ...target, waitForVault: true })
        }
      }
    }
    health.recordJumpRuntimeResult(res)
    if (res.opened === false) {
      orca.log(`[jump-history] session not opened (${hostKey}): ${res.message ?? ''}`)
    }
    if (!res.ok) {
      orca.log(`[jump-history] fallback to copy-only (${hostKey}): ${res.reason || 'unknown'}`)
    }
    return res as any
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
    return `已刷新 ${snap.hosts.length} 台服务器：历史 ${snap.historySessions.length} 个，收藏 ${snap.favorites.length} 个。`
  })

  stopNativeStars = () => nativeStars?.stop()
  process.once('exit', () => nativeStars?.stop())

  // --- Startup ---
  void (async () => {
    await storageReady
    await refreshAll('startup')
  })()
}

export function deactivate() {
  stopNativeStars?.()
  stopNativeStars = null
}
