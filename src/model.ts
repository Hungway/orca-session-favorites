import type {
  FavoriteItem,
  HostInfo,
  SessionRecord,
  SessionSourceKind,
  SessionTag,
  TranscriptMessage,
  WorkspaceSnapshot,
} from './types.ts'

export function groupHistorySessionId(groupId: string, threadId: string | null): string {
  return `bot-group-room:${encodeURIComponent(groupId)}:${encodeURIComponent(threadId ?? '')}`
}

export function isGroupHistorySession(sessionId: string): boolean {
  return sessionId.startsWith('bot-group-room:')
}

export function parseSessionTag(raw: any): SessionTag | null {
  if (raw?.kind !== 'bot' && raw?.kind !== 'group') return null
  if (typeof raw.key !== 'string' || !raw.key || typeof raw.hostKey !== 'string') return null
  return { kind: raw.kind, key: raw.key, hostKey: raw.hostKey }
}

/** Keep in step with `sessionHasTag` in panel/index.html. */
export function sessionHasTag(
  s: Pick<SessionRecord, 'hostKey' | 'sessionId' | 'botName' | 'groupBotNames'>,
  tag: SessionTag,
): boolean {
  if (s.hostKey !== tag.hostKey) return false
  const inGroup = isGroupHistorySession(s.sessionId)
  // Groups may share a name, so a group is matched by its id.
  if (tag.kind === 'group') return inGroup && s.sessionId.split(':')[1] === tag.key
  return s.botName === tag.key || (inGroup && (s.groupBotNames ?? []).includes(tag.key))
}

export function buildFavoriteId(hostKey: string, agent: string, sessionId: string): string {
  return `${hostKey}::${agent.toLowerCase()}::${sessionId}`
}

export function normalizeHostKeyFromWorkspaceHostId(
  workspaceHostId: string | null | undefined,
): string {
  if (!workspaceHostId || workspaceHostId === 'local') return 'local'
  if (workspaceHostId.startsWith('runtime:')) {
    return `env:${workspaceHostId.slice('runtime:'.length)}`
  }
  if (workspaceHostId.startsWith('ssh:')) {
    return `ssh:${workspaceHostId.slice('ssh:'.length)}`
  }
  return workspaceHostId
}

export function workspaceHostMatchesHostKey(
  workspaceHostId: string | null | undefined,
  hostKey: string,
): boolean {
  return normalizeHostKeyFromWorkspaceHostId(workspaceHostId) === hostKey
}

export interface RawCliHost {
  kind: string
  name?: string
  id: string
  selector?: string
  machineName?: string
  platform?: string
  connected?: boolean
}

export function normalizeHosts(rawHosts: RawCliHost[]): HostInfo[] {
  const result: HostInfo[] = []
  const seen = new Set<string>()

  for (const h of rawHosts) {
    if (h.kind === 'local') {
      const key = 'local'
      if (seen.has(key)) continue
      seen.add(key)
      const isMac = h.platform === 'darwin'
      result.push({
        key,
        label: isMac ? '本机 Mac' : '本机',
        detail: h.machineName || null,
        kind: 'local',
        envSelector: null,
        workspaceHostId: 'local',
        online: true,
        indexedSessionCount: null,
      })
    } else if (h.kind === 'environment') {
      const key = `env:${h.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const label = (h.name || h.id).trim()
      result.push({
        key,
        label,
        detail: `远程环境 · ${label}`,
        kind: 'environment',
        envSelector: label,
        workspaceHostId: `runtime:${h.id}`,
        online: true,
        indexedSessionCount: null,
      })
    } else if (h.kind === 'ssh' && h.connected === true) {
      const key = `ssh:${h.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const label = (h.name || h.id).trim()
      result.push({
        key,
        label,
        detail: `SSH · ${label}`,
        kind: 'ssh',
        envSelector: null,
        workspaceHostId: `ssh:${h.id}`,
        online: true,
        indexedSessionCount: null,
      })
    }
  }

  if (!seen.has('local')) {
    result.unshift({
      key: 'local',
      label: process.platform === 'darwin' ? '本机 Mac' : '本机',
      detail: null,
      kind: 'local',
      envSelector: null,
      workspaceHostId: 'local',
      online: true,
      indexedSessionCount: null,
    })
  }

  return result
}

export function cleanTitle(raw: string | null | undefined, fallback = '未命名会话'): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length > 0) return trimmed
  }
  return fallback
}

export function cleanSnippet(raw: string | null | undefined): string | null {
  const s = (raw ?? '').replace(/\s+/g, ' ').trim()
  return s.length > 0 ? s.slice(0, 220) : null
}

export function isBotSessionPath(
  cwd: string | null | undefined,
  filePath: string | null | undefined,
): boolean {
  const hay = `${cwd ?? ''} ${filePath ?? ''}`.toLowerCase()
  return (
    hay.includes('/.orca/bots/') ||
    hay.includes('\\.orca\\bots\\') ||
    hay.includes('--orca-bots-')
  )
}

export function isTempProbePath(
  cwd: string | null | undefined,
  filePath: string | null | undefined,
): boolean {
  const c = (cwd ?? '').trim().toLowerCase()
  const f = (filePath ?? '').trim().toLowerCase()
  return (
    c.includes('/quota-') ||
    f.includes('/quota-') ||
    f.includes('/t/quota-') ||
    c.startsWith('/private/var/folders/') ||
    c.startsWith('/var/folders/') ||
    f.includes('-private-var-folders-') ||
    c === '/tmp' ||
    c === '/private/tmp' ||
    c.startsWith('/tmp/') ||
    c.startsWith('/private/tmp/')
  )
}

/**
 * Pure source-based exclusion (never matches user titles or message content):
 * excludes Bot background sources (group members, Look around, Tidy-up, automation runs, workers),
 * temporary probe directories, and 0-message stubs. Bot main chats and side chats pass via allowedBotSessionIds.
 */
export function isExcludedSessionSource(params: {
  sessionId?: string | null | undefined
  orcaSessionId?: string | null | undefined
  workspaceId?: string | null | undefined
  cwd?: string | null | undefined
  filePath?: string | null | undefined
  messageCount?: number | null | undefined
  excludedSessionIds?: ReadonlySet<string>
  excludedWorkspaceIds?: ReadonlySet<string>
  /** Bot main chats and side chats Orca attributes to a Bot; these skip the Bot source exclusions. */
  allowedBotSessionIds?: { has(id: string): boolean }
}): boolean {
  const sid = (params.sessionId ?? '').trim()
  const oid = (params.orcaSessionId ?? '').trim()
  const wsId = (params.workspaceId ?? '').trim()

  if (
    sid.startsWith('bot-group-member-') || oid.startsWith('bot-group-member-') ||
    sid.startsWith('bot-group-thread-') || oid.startsWith('bot-group-thread-')
  ) {
    return true
  }
  const allowedBot = Boolean(
    params.allowedBotSessionIds &&
      ((sid && params.allowedBotSessionIds.has(sid)) || (oid && params.allowedBotSessionIds.has(oid))),
  )
  if (allowedBot) {
    if (isTempProbePath(params.cwd, params.filePath)) return true
    return typeof params.messageCount === 'number' && params.messageCount <= 0
  }
  if (params.excludedSessionIds) {
    if ((sid && params.excludedSessionIds.has(sid)) || (oid && params.excludedSessionIds.has(oid))) {
      return true
    }
  }
  if (wsId && params.excludedWorkspaceIds?.has(wsId)) {
    return true
  }
  if (isBotSessionPath(params.cwd, params.filePath)) {
    return true
  }
  if (isTempProbePath(params.cwd, params.filePath)) {
    return true
  }
  if (typeof params.messageCount === 'number' && params.messageCount <= 0) {
    return true
  }
  return false
}

function extractIdTail(id: string | null | undefined): string | null {
  if (!id) return null
  const idx = id.lastIndexOf(':')
  const tail = idx >= 0 ? id.slice(idx + 1) : id
  return tail.length >= 8 ? tail : null
}

export function resolveDesktopWorkspaceId(
  workspaces: WorkspaceSnapshot[],
  hostKey: string,
  rawWorkspaceId: string | null | undefined,
  workspaceName: string | null | undefined,
  cwd: string | null | undefined,
): WorkspaceSnapshot | null {
  const hostWorkspaces = workspaces.filter((w) => workspaceHostMatchesHostKey(w.hostId, hostKey))
  if (hostWorkspaces.length === 0) return null

  if (rawWorkspaceId) {
    const exact = hostWorkspaces.find((w) => w.id === rawWorkspaceId)
    if (exact) return exact
    const tail = extractIdTail(rawWorkspaceId)
    if (tail) {
      const byTail = hostWorkspaces.find((w) => w.id.includes(tail))
      if (byTail) return byTail
    }
  }

  if (cwd) {
    const normalizedCwd = cwd.replace(/\/+$/, '')
    const exactPath = hostWorkspaces.find((w) => w.path.replace(/\/+$/, '') === normalizedCwd)
    if (exactPath) return exactPath
    // Longest prefix match (e.g. session inside a subdir of a workspace)
    let best: WorkspaceSnapshot | null = null
    for (const w of hostWorkspaces) {
      const wp = w.path.replace(/\/+$/, '')
      if (wp && normalizedCwd.startsWith(wp + '/')) {
        if (!best || wp.length > best.path.length) best = w
      }
    }
    if (best) return best
  }

  if (workspaceName) {
    const byName = hostWorkspaces.find(
      (w) => w.name.toLowerCase() === workspaceName.trim().toLowerCase(),
    )
    if (byName) return byName
  }

  return null
}

export interface RawCliTerminal {
  handle: string
  worktreeId?: string | null
  title?: string | null
  agentIdentity?: string | null
  verdict?: string | null
}

export function matchTerminalHandle(
  terminals: RawCliTerminal[],
  worktreeId: string | null | undefined,
  title: string | null | undefined,
  agent: string | null | undefined,
): string | null {
  const live = terminals.filter((t) => t.handle && t.verdict !== 'exited')
  if (live.length === 0) return null

  const normTitle = cleanTitle(title, '').toLowerCase()
  const normAgent = (agent ?? '').toLowerCase()

  const candidates = worktreeId ? live.filter((t) => t.worktreeId === worktreeId) : live
  const pool = candidates.length > 0 ? candidates : live

  if (normTitle) {
    const exact = pool.find(
      (t) =>
        cleanTitle(t.title, '').toLowerCase() === normTitle &&
        (!normAgent || !t.agentIdentity || t.agentIdentity.toLowerCase() === normAgent),
    )
    if (exact) return exact.handle

    const partial = pool.find((t) => {
      const tt = cleanTitle(t.title, '').toLowerCase()
      return (
        tt.length >= 4 &&
        (tt.includes(normTitle) || normTitle.includes(tt)) &&
        (!normAgent || !t.agentIdentity || t.agentIdentity.toLowerCase() === normAgent)
      )
    })
    if (partial) return partial.handle
  }

  return null
}

export function parseStoredFavorites(raw: unknown): FavoriteItem[] {
  if (!Array.isArray(raw)) return []
  const items: FavoriteItem[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    const hostKey = typeof e.hostKey === 'string' && e.hostKey ? e.hostKey : null
    const sessionId = typeof e.sessionId === 'string' && e.sessionId ? e.sessionId : null
    const agent = typeof e.agent === 'string' && e.agent ? e.agent : 'agent'
    if (!hostKey || !sessionId) continue
    const id =
      typeof e.id === 'string' && e.id ? e.id : buildFavoriteId(hostKey, agent, sessionId)
    if (seen.has(id)) continue
    seen.add(id)
    const sourceKind: SessionSourceKind =
      e.sourceKind === 'live-chat' || e.sourceKind === 'live-terminal' || e.sourceKind === 'history'
        ? e.sourceKind
        : 'history'
    items.push({
      id,
      hostKey,
      hostLabel:
        typeof e.hostLabel === 'string' && e.hostLabel
          ? e.hostLabel
          : hostKey === 'local'
            ? '本机 Mac'
            : hostKey,
      envSelector: typeof e.envSelector === 'string' && e.envSelector ? e.envSelector : null,
      sessionId,
      orcaSessionId:
        typeof e.orcaSessionId === 'string' && e.orcaSessionId ? e.orcaSessionId : null,
      resumableSessionId:
        typeof e.resumableSessionId === 'string' && e.resumableSessionId
          ? e.resumableSessionId
          : null,
      terminalId: typeof e.terminalId === 'string' && e.terminalId ? e.terminalId : null,
      sourceKind,
      agent,
      title: cleanTitle(typeof e.title === 'string' ? e.title : null),
      customTitle:
        typeof e.customTitle === 'string' && e.customTitle.trim() ? e.customTitle.trim() : null,
      note: typeof e.note === 'string' && e.note.trim() ? e.note.trim() : null,
      workspaceId: typeof e.workspaceId === 'string' && e.workspaceId ? e.workspaceId : null,
      workspaceName:
        typeof e.workspaceName === 'string' && e.workspaceName ? e.workspaceName : null,
      botName: typeof e.botName === 'string' && e.botName ? e.botName : null,
      groupBotNames: Array.isArray(e.groupBotNames)
        ? [...new Set(e.groupBotNames.filter((name): name is string => typeof name === 'string' && Boolean(name)))]
        : null,
      cwd: typeof e.cwd === 'string' && e.cwd ? e.cwd : null,
      branch: typeof e.branch === 'string' && e.branch ? e.branch : null,
      snippet: typeof e.snippet === 'string' && e.snippet ? e.snippet : null,
      messageCount: typeof e.messageCount === 'number' ? e.messageCount : null,
      turnCount: typeof e.turnCount === 'number' ? e.turnCount : null,
      createdAt:
        typeof e.createdAt === 'number' && Number.isFinite(e.createdAt) && e.createdAt > 0
          ? e.createdAt
          : null,
      favoritedAt: typeof e.favoritedAt === 'number' && Number.isFinite(e.favoritedAt) ? e.favoritedAt : Date.now(),
      updatedAt: typeof e.updatedAt === 'number' && Number.isFinite(e.updatedAt) ? e.updatedAt : Date.now(),
      pinned: e.pinned === true,
    })
  }
  return sortFavorites(items)
}

export function sortFavorites(items: FavoriteItem[]): FavoriteItem[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.favoritedAt - a.favoritedAt
  })
}

export function sessionToFavorite(session: SessionRecord, now = Date.now()): FavoriteItem {
  return {
    id: session.favoriteId,
    hostKey: session.hostKey,
    hostLabel: session.hostLabel,
    envSelector: session.envSelector,
    sessionId: session.sessionId,
    orcaSessionId: session.orcaSessionId,
    resumableSessionId: session.resumableSessionId ?? null,
    terminalId: session.terminalId,
    sourceKind: session.sourceKind,
    agent: session.agent,
    title: session.title,
    customTitle: null,
    note: null,
    workspaceId: session.workspaceId,
    workspaceName: session.workspaceName,
    botName: session.botName ?? null,
    groupBotNames: session.groupBotNames ?? null,
    cwd: session.cwd,
    branch: session.branch,
    snippet: session.snippet,
    messageCount: session.messageCount ?? null,
    turnCount: session.turnCount ?? null,
    createdAt: session.createdAt ?? null,
    favoritedAt: now,
    updatedAt: session.updatedAt || now,
    pinned: false,
  }
}

export function toggleFavoriteInList(
  favorites: FavoriteItem[],
  session: SessionRecord,
  now = Date.now(),
): { favorites: FavoriteItem[]; added: boolean; item: FavoriteItem } {
  const existing = favorites.find((f) => f.id === session.favoriteId)
  if (existing) {
    return {
      favorites: favorites.filter((f) => f.id !== session.favoriteId),
      added: false,
      item: existing,
    }
  }
  const created = sessionToFavorite(session, now)
  return {
    favorites: sortFavorites([created, ...favorites]),
    added: true,
    item: created,
  }
}

export function updateFavoriteInList(
  favorites: FavoriteItem[],
  id: string,
  // Titles always follow Orca and the plugin no longer keeps notes; stored legacy
  // customTitle/note values ride along untouched but are never shown or edited.
  patch: { pinned?: boolean },
): FavoriteItem[] {
  const next = favorites.map((item) => {
    if (item.id !== id) return item
    return {
      ...item,
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
    }
  })
  return sortFavorites(next)
}

function findUniqueTitleMatchInWorkspace(
  candidates: SessionRecord[],
  target: {
    hostKey: string
    agent: string
    title?: string | null
    workspaceId?: string | null
    workspaceName?: string | null
  },
): SessionRecord | null {
  const normTitle = normalizeTitleForMatch(target.title)
  if (!normTitle) return null
  const targetAgent = (target.agent || '').toLowerCase()
  const exactMatches: SessionRecord[] = []
  for (const cand of candidates) {
    if (cand.hostKey !== target.hostKey) continue
    if (cand.agent.toLowerCase() !== targetAgent) continue
    const sameWs =
      (cand.workspaceId && target.workspaceId && cand.workspaceId === target.workspaceId) ||
      (cand.workspaceName &&
        target.workspaceName &&
        cand.workspaceName.toLowerCase() === target.workspaceName.toLowerCase())
    if (!sameWs) continue
    if (normalizeTitleForMatch(cand.title) === normTitle) {
      exactMatches.push(cand)
    }
  }
  return exactMatches.length === 1 ? exactMatches[0] : null
}

function isUsableResumableId(
  id: string | null | undefined,
  opts: {
    orcaSessionId?: string | null
    sourceKind?: string
    nonResumableIds?: ReadonlySet<string>
  },
): id is string {
  const cleaned = typeof id === 'string' ? id.trim() : ''
  if (!cleaned) return false
  if (opts.nonResumableIds?.has(cleaned)) return false
  // An Orca internal session UUID is never a provider CLI resume ID unless it was proven to be a standalone CLI session
  if (opts.orcaSessionId && cleaned === opts.orcaSessionId) return false
  return true
}

/**
 * Resolves a verified provider session ID suitable for Orca's official `agent.resume`.
 * Prefers fresh Orca session store / `agents.list` mappings over stale saved favorite fields,
 * and refuses to pass Orca internal UUIDs or `#orca-journal:` snapshot IDs to agent CLIs.
 */
export function resolveVerifiedResumableSessionId(params: {
  target: {
    hostKey: string
    agent: string
    sessionId: string
    orcaSessionId?: string | null
    resumableSessionId?: string | null
    sourceKind: string
    title?: string | null
    workspaceId?: string | null
    workspaceName?: string | null
  }
  liveMatch?: SessionRecord | null
  historySessions: SessionRecord[]
  nativeIdToParent?: Map<string, SessionRecord>
  nonResumableIds?: ReadonlySet<string>
}): {
  resumableSessionId: string | null
  matchedRecord: SessionRecord | null
} {
  const { target, liveMatch, historySessions, nativeIdToParent, nonResumableIds } = params
  const agent = (target.agent || '').toLowerCase()
  const favKey = buildFavoriteId(target.hostKey, agent, target.sessionId)

  let matched: SessionRecord | null = null
  if (nativeIdToParent) {
    matched =
      nativeIdToParent.get(`${target.hostKey}::${target.sessionId}`) ??
      (target.orcaSessionId
        ? nativeIdToParent.get(`${target.hostKey}::${target.orcaSessionId}`)
        : undefined) ??
      (target.resumableSessionId && !nonResumableIds?.has(target.resumableSessionId)
        ? nativeIdToParent.get(`${target.hostKey}::${target.resumableSessionId}`)
        : undefined) ??
      (target.hostKey === 'local'
        ? nativeIdToParent.get(target.sessionId) ??
          (target.orcaSessionId ? nativeIdToParent.get(target.orcaSessionId) : undefined)
        : undefined) ??
      null
    if (matched && matched.hostKey !== target.hostKey) matched = null
    // Upgrade store record to the live-overlaid record in historySessions when available so `running` / `terminalId` stay current
    if (matched) {
      const overlaid = historySessions.find((s) => s.favoriteId === matched!.favoriteId)
      if (overlaid) matched = overlaid
    }
  }

  if (!matched) {
    matched =
      historySessions.find(
        (s) =>
          s.hostKey === target.hostKey &&
          s.agent.toLowerCase() === agent &&
          (s.favoriteId === favKey ||
            (target.orcaSessionId && s.orcaSessionId === target.orcaSessionId) ||
            (target.resumableSessionId &&
              !nonResumableIds?.has(target.resumableSessionId) &&
              s.resumableSessionId === target.resumableSessionId) ||
            Boolean(s.chainIds?.includes(target.sessionId))),
      ) ?? null
  }

  // Fallback for closed live-terminal favorites whose ephemeral Orca terminal UUID is absent from domain records:
  // only merge when the normalized title is an exact unique match in the same workspace and server.
  if (!matched) {
    const resumableCandidates = historySessions.filter(
      (s) =>
        Boolean(s.resumableSessionId) &&
        !nonResumableIds?.has(s.resumableSessionId as string),
    )
    matched =
      findUniqueTitleMatchInWorkspace(resumableCandidates, target) ??
      findUniqueTitleMatchInWorkspace(historySessions, target)
  }

  const effectiveOrcaId = matched?.orcaSessionId ?? target.orcaSessionId ?? null
  const checkOpts = {
    orcaSessionId: effectiveOrcaId,
    sourceKind: target.sourceKind,
    nonResumableIds,
  }

  if (liveMatch && isUsableResumableId(liveMatch.resumableSessionId, checkOpts)) {
    return { resumableSessionId: liveMatch.resumableSessionId, matchedRecord: matched ?? liveMatch }
  }
  if (matched && isUsableResumableId(matched.resumableSessionId, checkOpts)) {
    return { resumableSessionId: matched.resumableSessionId, matchedRecord: matched }
  }
  if (isUsableResumableId(target.resumableSessionId, checkOpts)) {
    return { resumableSessionId: target.resumableSessionId, matchedRecord: matched }
  }
  // Standalone CLI history records without an Orca domain parent use the provider session ID directly
  if (
    target.sourceKind === 'history' &&
    !effectiveOrcaId &&
    isUsableResumableId(target.sessionId, checkOpts)
  ) {
    return { resumableSessionId: target.sessionId, matchedRecord: matched }
  }

  return { resumableSessionId: null, matchedRecord: matched }
}

export function syncFavoritesWithLiveSessions(
  favorites: FavoriteItem[],
  liveSessions: SessionRecord[],
  nativeIdToParent?: Map<string, SessionRecord>,
  nonResumableIds?: ReadonlySet<string>,
): FavoriteItem[] {
  if (favorites.length === 0) return favorites

  return favorites.map((fav) => {
    const resolved = resolveVerifiedResumableSessionId({
      target: fav,
      historySessions: liveSessions,
      nativeIdToParent,
      nonResumableIds,
    })
    const live = resolved.matchedRecord
    if (!live) {
      // Even without a fresh match, clear a saved resumableSessionId known to be non-resumable (e.g., #orca-journal)
      if (fav.resumableSessionId && nonResumableIds?.has(fav.resumableSessionId)) {
        return { ...fav, resumableSessionId: null }
      }
      return fav
    }
    return {
      ...fav,
      agent: isGroupHistorySession(fav.sessionId) ? live.agent : fav.agent,
      hostLabel: live.hostLabel || fav.hostLabel,
      orcaSessionId: live.orcaSessionId ?? fav.orcaSessionId,
      resumableSessionId: resolved.resumableSessionId,
      terminalId: live.running ? live.terminalId ?? fav.terminalId : null,
      workspaceId: live.workspaceId ?? fav.workspaceId,
      workspaceName: live.workspaceName ?? fav.workspaceName,
      botName: live.botName ?? fav.botName ?? null,
      groupBotNames: live.groupBotNames ?? fav.groupBotNames ?? null,
      cwd: live.cwd ?? fav.cwd,
      branch: live.branch ?? fav.branch,
      createdAt: minPositiveTimestamp(fav.createdAt, live.createdAt),
      updatedAt: Math.max(fav.updatedAt, live.updatedAt),
      title: live.title || fav.title,
      snippet: live.snippet ?? fav.snippet,
      messageCount: live.messageCount ?? fav.messageCount ?? null,
      turnCount: live.turnCount ?? fav.turnCount ?? null,
    }
  })
}

function minPositiveTimestamp(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  const av = typeof a === 'number' && Number.isFinite(a) && a > 0 ? a : null
  const bv = typeof b === 'number' && Number.isFinite(b) && b > 0 ? b : null
  if (av !== null && bv !== null) return Math.min(av, bv)
  return av ?? bv
}

export function isMultiTurnSession(s: {
  turnCount?: number | null
  messageCount?: number | null
}): boolean {
  if (typeof s.turnCount === 'number' && s.turnCount >= 2) return true
  if (typeof s.messageCount === 'number' && s.messageCount >= 4) return true
  return false
}

/**
 * Default history inclusion rule:
 * include all Orca-managed sessions (1-turn or multi-turn) plus multi-turn standalone CLI sessions;
 * exclude single-turn standalone CLI sessions by default.
 */
export function isDefaultHistorySession(s: {
  orcaSessionId?: string | null
  turnCount?: number | null
  messageCount?: number | null
}): boolean {
  return Boolean(s.orcaSessionId) || isMultiTurnSession(s)
}

function mergeTwoSessions(a: SessionRecord, b: SessionRecord): SessionRecord {
  const preferB =
    (b.running && !a.running) ||
    (b.running === a.running && !a.orcaSessionId && Boolean(b.orcaSessionId)) ||
    (b.running === a.running &&
      Boolean(a.orcaSessionId) === Boolean(b.orcaSessionId) &&
      ((b.messageCount ?? 0) > (a.messageCount ?? 0) ||
        ((b.messageCount ?? 0) === (a.messageCount ?? 0) &&
          ((b.sourceKind !== 'history' && a.sourceKind === 'history') ||
            b.updatedAt > a.updatedAt))))
  const primary = preferB ? b : a
  const secondary = preferB ? a : b
  const chainSet = new Set<string>([...(primary.chainIds ?? []), ...(secondary.chainIds ?? [])])
  const mergedResumableId =
    primary.resumableSessionId && secondary.resumableSessionId
      ? primary.updatedAt >= secondary.updatedAt
        ? primary.resumableSessionId
        : secondary.resumableSessionId
      : primary.resumableSessionId ?? secondary.resumableSessionId ?? null
  return {
    ...primary,
    orcaSessionId: primary.orcaSessionId ?? secondary.orcaSessionId,
    resumableSessionId: mergedResumableId,
    chainIds: chainSet.size > 0 ? [...chainSet] : undefined,
    terminalId: primary.terminalId ?? secondary.terminalId,
    workspaceId: primary.workspaceId ?? secondary.workspaceId,
    workspaceName: primary.workspaceName ?? secondary.workspaceName,
    cwd: primary.cwd ?? secondary.cwd,
    branch: primary.branch ?? secondary.branch,
    snippet: primary.snippet ?? secondary.snippet,
    messageCount:
      Math.max(primary.messageCount ?? 0, secondary.messageCount ?? 0) ||
      primary.messageCount ||
      secondary.messageCount,
    turnCount:
      Math.max(primary.turnCount ?? 0, secondary.turnCount ?? 0) ||
      primary.turnCount ||
      secondary.turnCount ||
      null,
    createdAt: minPositiveTimestamp(primary.createdAt, secondary.createdAt),
    updatedAt: Math.max(primary.updatedAt, secondary.updatedAt),
  }
}

/**
 * Merges any records representing the same underlying conversation (same favoriteId,
 * same `(hostKey, agent, orcaSessionId)`, or same `(hostKey, agent, resumableSessionId)`).
 */
export function deduplicateCompleteSessions(sessions: SessionRecord[]): SessionRecord[] {
  const byKey = new Map<string, SessionRecord>()
  const byOrca = new Map<string, string>()
  const byResumable = new Map<string, string>()

  for (const s of sessions) {
    const agent = s.agent.toLowerCase()
    const orcaKey = s.orcaSessionId ? `${s.hostKey}::${agent}::${s.orcaSessionId}` : null
    const resKey = s.resumableSessionId ? `${s.hostKey}::${agent}::${s.resumableSessionId}` : null

    const matchedKeys = new Set<string>()
    if (byKey.has(s.favoriteId)) matchedKeys.add(s.favoriteId)
    if (orcaKey && byOrca.has(orcaKey)) matchedKeys.add(byOrca.get(orcaKey)!)
    if (resKey && byResumable.has(resKey)) matchedKeys.add(byResumable.get(resKey)!)

    let merged = s
    for (const k of matchedKeys) {
      const prev = byKey.get(k)
      if (prev) {
        merged = mergeTwoSessions(prev, merged)
        byKey.delete(k)
      }
    }

    const canonicalId =
      merged.orcaSessionId && merged.sessionId === merged.orcaSessionId
        ? buildFavoriteId(merged.hostKey, merged.agent, merged.orcaSessionId)
        : merged.favoriteId
    const finalRecord: SessionRecord =
      canonicalId !== merged.favoriteId
        ? { ...merged, favoriteId: canonicalId }
        : merged

    byKey.set(finalRecord.favoriteId, finalRecord)
    if (finalRecord.orcaSessionId) {
      byOrca.set(`${finalRecord.hostKey}::${finalRecord.agent.toLowerCase()}::${finalRecord.orcaSessionId}`, finalRecord.favoriteId)
    }
    if (finalRecord.resumableSessionId) {
      byResumable.set(`${finalRecord.hostKey}::${finalRecord.agent.toLowerCase()}::${finalRecord.resumableSessionId}`, finalRecord.favoriteId)
    }
    if (orcaKey) byOrca.set(orcaKey, finalRecord.favoriteId)
    if (resKey) byResumable.set(resKey, finalRecord.favoriteId)
  }

  return [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

export function deduplicateSessions(sessions: SessionRecord[]): SessionRecord[] {
  const map = new Map<string, SessionRecord>()
  for (const s of sessions) {
    const prev = map.get(s.favoriteId)
    if (!prev) {
      map.set(s.favoriteId, s)
      continue
    }
    map.set(s.favoriteId, mergeTwoSessions(prev, s))
  }
  return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

function normalizeTitleForMatch(title: string | null | undefined): string {
  return (title ?? '')
    .replace(/^[\s✦🐋🤖⚡•·-]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * Merges complete multi-turn conversations with live sessions and standalone CLI history,
 * suppressing split fragments, excluded sources, and exact unique live-vs-history duplicates.
 */
export function mergeCompleteAndCliSessions(
  completeSessions: SessionRecord[],
  cliHistorySessions: SessionRecord[],
  liveSessions: SessionRecord[],
  nativeIdToParent: Map<string, SessionRecord>,
  excludedSessionIds?: ReadonlySet<string>,
  excludedWorkspaceIds?: ReadonlySet<string>,
  allowedBotSessionIds?: { has(id: string): boolean },
): SessionRecord[] {
  const byKey = new Map<string, SessionRecord>()
  const byOrcaId = new Map<string, SessionRecord>()
  const byResumableId = new Map<string, SessionRecord>()

  const register = (s: SessionRecord) => {
    byKey.set(s.favoriteId, s)
    if (s.orcaSessionId) byOrcaId.set(`${s.hostKey}::${s.orcaSessionId}`, s)
    if (s.resumableSessionId) byResumableId.set(`${s.hostKey}::${s.resumableSessionId}`, s)
  }

  // 1. Seed with complete conversations matching the default history scope (Orca sessions + multi-turn standalone CLI sessions)
  for (const s of completeSessions) {
    if (isGroupHistorySession(s.sessionId)) continue
    if (
      isExcludedSessionSource({
        sessionId: s.sessionId,
        orcaSessionId: s.orcaSessionId,
        workspaceId: s.workspaceId,
        cwd: s.cwd,
        messageCount: s.messageCount,
        excludedSessionIds,
        excludedWorkspaceIds,
        allowedBotSessionIds,
      })
    ) {
      continue
    }
    if (!isDefaultHistorySession(s)) {
      continue
    }
    register(s)
  }

  // 2. Add standalone multi-turn CLI sessions that are NOT excluded sources and NOT split fragments of any complete conversation
  for (const cli of cliHistorySessions) {
    if (
      isExcludedSessionSource({
        sessionId: cli.sessionId,
        orcaSessionId: cli.orcaSessionId,
        workspaceId: cli.workspaceId,
        cwd: cli.cwd,
        messageCount: cli.messageCount ?? 0,
        excludedSessionIds,
        excludedWorkspaceIds,
        allowedBotSessionIds,
      })
    ) {
      continue
    }
    const parent =
      nativeIdToParent.get(`${cli.hostKey}::${cli.sessionId}`) ??
      nativeIdToParent.get(cli.sessionId) ??
      (cli.orcaSessionId
        ? nativeIdToParent.get(`${cli.hostKey}::${cli.orcaSessionId}`) ??
          nativeIdToParent.get(cli.orcaSessionId)
        : undefined)
    if (parent && parent.hostKey === cli.hostKey) {
      const cur = byKey.get(parent.favoriteId)
      if (cur) {
        register({
          ...cur,
          branch: cur.branch ?? cli.branch,
          createdAt: minPositiveTimestamp(cur.createdAt, cli.createdAt),
          updatedAt: Math.max(cur.updatedAt, cli.updatedAt),
        })
      }
      continue
    }
    if (!isDefaultHistorySession(cli)) {
      continue
    }
    if (!byKey.has(cli.favoriteId)) {
      register({
        ...cli,
        resumableSessionId: cli.resumableSessionId ?? cli.sessionId,
      })
    }
  }

  // 3. Overlay live sessions into matching history conversations:
  //    First by exact ID; only when no ID matches, require exact normalized title AND a unique candidate in the same workspace.
  for (const live of liveSessions) {
    if (
      isExcludedSessionSource({
        sessionId: live.sessionId,
        orcaSessionId: live.orcaSessionId,
        workspaceId: live.workspaceId,
        cwd: live.cwd,
        excludedSessionIds,
        excludedWorkspaceIds,
        allowedBotSessionIds,
      })
    ) {
      continue
    }

    let existing =
      byKey.get(live.favoriteId) ??
      (live.orcaSessionId ? byOrcaId.get(`${live.hostKey}::${live.orcaSessionId}`) : undefined) ??
      (live.resumableSessionId
        ? byResumableId.get(`${live.hostKey}::${live.resumableSessionId}`)
        : undefined) ??
      byResumableId.get(`${live.hostKey}::${live.sessionId}`)

    if (!existing) {
      const liveNormTitle = normalizeTitleForMatch(live.title)
      if (liveNormTitle.length > 0) {
        const exactMatches: SessionRecord[] = []
        for (const cand of byKey.values()) {
          if (cand.hostKey !== live.hostKey) continue
          if (cand.agent.toLowerCase() !== live.agent.toLowerCase()) continue
          const sameWs =
            (cand.workspaceId && live.workspaceId && cand.workspaceId === live.workspaceId) ||
            (cand.workspaceName &&
              live.workspaceName &&
              cand.workspaceName.toLowerCase() === live.workspaceName.toLowerCase())
          if (!sameWs) continue
          if (normalizeTitleForMatch(cand.title) === liveNormTitle) {
            exactMatches.push(cand)
          }
        }
        if (exactMatches.length === 1) {
          existing = exactMatches[0]
        }
      }
    }

    if (existing) {
      register({
        ...existing,
        orcaSessionId: existing.orcaSessionId ?? live.orcaSessionId,
        title: existing.title || live.title,
        terminalId: live.terminalId ?? existing.terminalId,
        workspaceId: existing.workspaceId ?? live.workspaceId,
        workspaceName: existing.workspaceName ?? live.workspaceName,
        cwd: existing.cwd ?? live.cwd,
        branch: existing.branch ?? live.branch,
        snippet: existing.snippet ?? live.snippet,
        state: live.state,
        running: true,
        createdAt: minPositiveTimestamp(existing.createdAt, live.createdAt),
        updatedAt: Math.max(existing.updatedAt, live.updatedAt),
      })
    } else if (
      // Only add an unmatched live session to history if it has actual messages/content (skip empty live shell tabs)
      (live.messageCount ?? 0) > 0 ||
      Boolean(live.snippet)
    ) {
      register(live)
    }
  }

  // A room's stable identity is independent of the representative member's ID and provider.
  return [
    ...deduplicateCompleteSessions([...byKey.values()]),
    ...completeSessions.filter((s) => isGroupHistorySession(s.sessionId)),
  ].sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * Collapses search hits that belong to the same complete parent conversation
 * (either via local `nativeIdToParent` or via `orcaSessionId` / `structuredSession.sessionId`).
 */
export function collapseSearchHits(
  hits: SessionRecord[],
  nativeIdToParent: Map<string, SessionRecord>,
): SessionRecord[] {
  const collapsed: SessionRecord[] = []
  for (const hit of hits) {
    const parent =
      hit.hostKey === 'local'
        ? nativeIdToParent.get(hit.sessionId) ??
          (hit.orcaSessionId ? nativeIdToParent.get(hit.orcaSessionId) : undefined)
        : undefined

    if (parent) {
      collapsed.push({
        ...parent,
        snippet: hit.snippet ?? parent.snippet,
        updatedAt: Math.max(parent.updatedAt, hit.updatedAt),
      })
      continue
    }

    // Remote or unstructured hit: if Orca attached a structuredSession parent id, key by parent id
    if (hit.orcaSessionId && hit.orcaSessionId !== hit.sessionId) {
      collapsed.push({
        ...hit,
        favoriteId: buildFavoriteId(hit.hostKey, hit.agent, hit.orcaSessionId),
        resumableSessionId: hit.resumableSessionId ?? hit.sessionId,
        sessionId: hit.orcaSessionId,
      })
      continue
    }

    collapsed.push({
      ...hit,
      resumableSessionId: hit.resumableSessionId ?? hit.sessionId,
    })
  }
  return deduplicateSessions(collapsed)
}

export function filterByHostAndQuery<
  T extends {
    hostKey: string
    hostLabel: string
    title: string
    agent: string
    workspaceName?: string | null
    branch?: string | null
    snippet?: string | null
  },
>(items: T[], hostFilter: string, query: string): T[] {
  const terms = splitSearchTerms(query)
  return items.filter((item) => {
    if (hostFilter !== 'all' && item.hostKey !== hostFilter) return false
    if (terms.length === 0) return true
    const haystack = normalizeSearchText(
      [item.title, item.agent, item.workspaceName, item.branch, item.hostLabel, item.snippet]
        .filter(Boolean)
        .join(' '),
    )
    return terms.every((w) => haystack.includes(w))
  })
}

export function countFavoritesByHost(favorites: FavoriteItem[]): Record<string, number> {
  const counts: Record<string, number> = { all: favorites.length }
  for (const fav of favorites) {
    counts[fav.hostKey] = (counts[fav.hostKey] ?? 0) + 1
  }
  return counts
}

export function buildCliWorktreeSelector(
  ws: WorkspaceSnapshot | null,
  rawWorkspaceId?: string | null,
  cwd?: string | null,
  workspaceName?: string | null,
): string | null {
  const candidateId = ws?.id || rawWorkspaceId || null
  if (candidateId) {
    // Strip desktop remote runtime prefix when targeting a paired environment CLI
    const folderIdx = candidateId.indexOf('folder:')
    if (folderIdx >= 0) {
      return candidateId.slice(folderIdx)
    }
    if (candidateId.startsWith('wt2:') || candidateId.startsWith('identity:')) {
      return candidateId.startsWith('identity:') ? candidateId : `identity:${candidateId}`
    }
  }
  if (ws?.path) return `path:${ws.path}`
  if (cwd && cwd.trim()) return `path:${cwd.trim()}`
  if (ws?.name) return `name:${ws.name}`
  if (workspaceName && workspaceName.trim()) return `name:${workspaceName.trim()}`
  return null
}

export function buildHandoffPrompt(params: {
  title: string
  agent: string
  hostLabel: string
  sessionId: string
  workspaceName?: string | null
  cwd?: string | null
  branch?: string | null
  snippet?: string | null
  messages?: TranscriptMessage[]
  extraInstruction?: string | null
}): string {
  const lines: string[] = [
    '请接手以下会话的上下文并继续推进：',
    '',
    `- 原会话标题：${params.title}`,
    `- 来源服务器：${params.hostLabel}`,
    `- 原智能体：${params.agent}`,
    `- 原会话 ID：${params.sessionId}`,
  ]
  if (params.workspaceName || params.cwd) {
    lines.push(
      `- 工作区：${[params.workspaceName, params.cwd].filter(Boolean).join(' · ')}`,
    )
  }
  if (params.branch) {
    lines.push(`- 分支：${params.branch}`)
  }

  const msgs = (params.messages ?? []).filter((m) => m.text.trim().length > 0)
  if (msgs.length > 0) {
    lines.push('', '### 完整会话上下文')
    const firstUser = msgs.find((m) => m.role === 'user') ?? null
    const tail = msgs.slice(-8)
    const includeOpeningSeparately = firstUser !== null && !tail.includes(firstUser)

    let budget = 5800
    const rendered: string[] = []
    if (includeOpeningSeparately && firstUser) {
      const opening = firstUser.text.replace(/\s+\n/g, '\n').trim()
      const clippedOpening = opening.length > 900 ? `${opening.slice(0, 900)}…` : opening
      const entry = `**最初提问**：${clippedOpening}`
      rendered.push(entry)
      rendered.push(`…（中间省略 ${Math.max(0, msgs.length - tail.length - 1)} 条历史消息）…`)
      budget -= entry.length
    }

    const tailRendered: string[] = []
    for (let i = tail.length - 1; i >= 0; i--) {
      const m = tail[i]
      const speaker = m.role === 'user' ? '用户' : '原智能体'
      const body = m.text.replace(/\s+\n/g, '\n').trim()
      const clipped = body.length > 1100 ? `${body.slice(0, 1100)}…` : body
      const entry = `**${speaker}**：${clipped}`
      if (budget - entry.length < 0 && tailRendered.length > 0) break
      budget -= entry.length
      tailRendered.unshift(entry)
    }
    lines.push(...rendered, ...tailRendered)
  } else if (params.snippet && params.snippet.trim()) {
    lines.push('', '### 会话摘要片段', params.snippet.trim())
  }

  if (params.extraInstruction && params.extraInstruction.trim()) {
    lines.push('', '### 本次交接要求', params.extraInstruction.trim())
  } else {
    lines.push('', '请先简短确认你已理解上述上下文，并告知下一步建议或直接继续执行。')
  }

  return lines.join('\n')
}

// --- Multi-word search: every space-separated word must appear; title hits rank first ---

/** Lowercased NFKC words, so full-width letters and digits match their ASCII forms. */
export function splitSearchTerms(query: string | null | undefined): string[] {
  const norm = String(query ?? '').normalize('NFKC').toLowerCase()
  return [...new Set(norm.split(/\s+/).filter(Boolean))]
}

export function normalizeSearchText(text: string | null | undefined): string {
  return String(text ?? '').normalize('NFKC').toLowerCase()
}

function searchHaystack(s: {
  title?: string | null
  snippet?: string | null
  agent?: string | null
  workspaceName?: string | null
  botName?: string | null
  branch?: string | null
  hostLabel?: string | null
}): string {
  return normalizeSearchText(
    [s.title, s.snippet, s.agent, s.workspaceName, s.botName, s.branch, s.hostLabel].filter(Boolean).join(' '),
  )
}

export function titleHasAllTerms(title: string | null | undefined, terms: string[]): boolean {
  const t = normalizeSearchText(title)
  return terms.length > 0 && terms.every((w) => t.includes(w))
}

function sessionIdsOf(s: SessionRecord): string[] {
  return [s.sessionId, s.orcaSessionId, s.resumableSessionId, ...(s.chainIds ?? [])].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  )
}

/**
 * Keeps sessions where every word is found in the title, summary or other card text, or where
 * the full-text index matched that word in the body (`bodyHitsByTerm`: word -> `<hostKey>|<id>`).
 * Title hits with every word come first, then newest first.
 */
export function filterAndRankSearchResults(
  candidates: SessionRecord[],
  query: string,
  bodyHitsByTerm: Map<string, Set<string>>,
): SessionRecord[] {
  const terms = splitSearchTerms(query)
  if (terms.length === 0) return candidates
  const seen = new Set<string>()
  const kept: Array<{ s: SessionRecord; tier: number; order: number }> = []
  candidates.forEach((s, order) => {
    if (seen.has(s.favoriteId)) return
    const hay = searchHaystack(s)
    const ids = sessionIdsOf(s).map((id) => `${s.hostKey}|${id}`)
    const ok = terms.every((w) => hay.includes(w) || ids.some((k) => bodyHitsByTerm.get(w)?.has(k)))
    if (!ok) return
    seen.add(s.favoriteId)
    kept.push({ s, tier: titleHasAllTerms(s.title, terms) ? 0 : 1, order })
  })
  kept.sort((a, b) => a.tier - b.tier || (b.s.updatedAt || 0) - (a.s.updatedAt || 0) || a.order - b.order)
  return kept.map((k) => k.s)
}
