import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildCliWorktreeSelector,
  buildFavoriteId,
  buildHandoffPrompt,
  cleanTitle,
  collapseSearchHits,
  countFavoritesByHost,
  deduplicateCompleteSessions,
  deduplicateSessions,
  filterByHostAndQuery,
  isBotSessionPath,
  isDefaultHistorySession,
  isExcludedSessionSource,
  isMultiTurnSession,
  isTempProbePath,
  matchTerminalHandle,
  mergeCompleteAndCliSessions,
  normalizeHostKeyFromWorkspaceHostId,
  groupHistorySessionId,
  normalizeHosts,
  parseSessionTag,
  parseStoredFavorites,
  resolveDesktopWorkspaceId,
  resolveVerifiedResumableSessionId,
  sessionHasTag,
  sessionToFavorite,
  syncFavoritesWithLiveSessions,
  toggleFavoriteInList,
  updateFavoriteInList,
} from '../src/model.ts'
import type { SessionRecord, WorkspaceSnapshot } from '../src/types.ts'

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  const hostKey = overrides.hostKey ?? 'local'
  const agent = overrides.agent ?? 'codex'
  const sessionId = overrides.sessionId ?? 'sess-001'
  return {
    favoriteId: buildFavoriteId(hostKey, agent, sessionId),
    hostKey,
    hostLabel: overrides.hostLabel ?? (hostKey === 'local' ? '本机 Mac' : 'LinuxBox'),
    envSelector: overrides.envSelector ?? (hostKey === 'local' ? null : 'LinuxBox'),
    sessionId,
    orcaSessionId: overrides.orcaSessionId !== undefined ? overrides.orcaSessionId : sessionId,
    resumableSessionId: overrides.resumableSessionId ?? null,
    chainIds: overrides.chainIds,
    terminalId: overrides.terminalId ?? null,
    sourceKind: overrides.sourceKind ?? 'live-chat',
    agent,
    title: overrides.title ?? '排查部署问题',
    workspaceId: overrides.workspaceId ?? 'folder:ws-1',
    workspaceName: overrides.workspaceName ?? 'tasks',
    cwd: overrides.cwd ?? '/Users/dev/project',
    branch: overrides.branch ?? null,
    snippet: overrides.snippet ?? null,
    state: overrides.state ?? 'done',
    running: overrides.running ?? true,
    messageCount: overrides.messageCount ?? null,
    turnCount: overrides.turnCount ?? null,
    createdAt: overrides.createdAt ?? null,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
  }
}

describe('host normalization & scoping', () => {
  it('normalizes local, remote environment, and connected ssh hosts', () => {
    const hosts = normalizeHosts([
      { kind: 'local', id: 'local', platform: 'darwin', machineName: 'Dev Mac' },
      { kind: 'ssh', id: 'ssh-off', name: 'offline-box', connected: false },
      { kind: 'ssh', id: 'ssh-on', name: 'build-box', connected: true },
      { kind: 'environment', id: 'env-uuid-1', name: 'LinuxBox' },
    ])
    assert.equal(hosts.length, 3)
    assert.deepEqual(
      hosts.map((h) => ({ key: h.key, label: h.label, envSelector: h.envSelector })),
      [
        { key: 'local', label: '本机 Mac', envSelector: null },
        { key: 'ssh:ssh-on', label: 'build-box', envSelector: null },
        { key: 'env:env-uuid-1', label: 'LinuxBox', envSelector: 'LinuxBox' },
      ],
    )
  })

  it('maps workspace hostIds to canonical hostKeys', () => {
    assert.equal(normalizeHostKeyFromWorkspaceHostId(null), 'local')
    assert.equal(normalizeHostKeyFromWorkspaceHostId('local'), 'local')
    assert.equal(normalizeHostKeyFromWorkspaceHostId('runtime:abc-123'), 'env:abc-123')
    assert.equal(normalizeHostKeyFromWorkspaceHostId('ssh:node-1'), 'ssh:node-1')
  })

  it('isolates identical sessionIds across different servers', () => {
    const macSession = makeSession({ hostKey: 'local', hostLabel: '本机 Mac', sessionId: 'same-id' })
    const linuxSession = makeSession({
      hostKey: 'env:remote-1',
      hostLabel: 'LinuxBox',
      envSelector: 'LinuxBox',
      sessionId: 'same-id',
    })
    assert.notEqual(macSession.favoriteId, linuxSession.favoriteId)

    let favs = toggleFavoriteInList([], macSession, 100).favorites
    favs = toggleFavoriteInList(favs, linuxSession, 200).favorites
    assert.equal(favs.length, 2)
    assert.equal(filterByHostAndQuery(favs, 'local', '').length, 1)
    assert.equal(filterByHostAndQuery(favs, 'env:remote-1', '').length, 1)
    assert.equal(filterByHostAndQuery(favs, 'all', '').length, 2)
  })
})

describe('legacy notes and custom titles', () => {
  it('keeps stored values untouched but never searches them or lets updates change them', () => {
    const base = toggleFavoriteInList([], makeSession({ sessionId: 'legacy-1', title: 'Orca 原标题' }), 1000).favorites
    const stored = parseStoredFavorites([{ ...base[0], note: '旧备注内容', customTitle: '插件改名' }])
    assert.equal(stored[0].note, '旧备注内容')
    assert.equal(stored[0].customTitle, '插件改名')
    assert.equal(filterByHostAndQuery(stored, 'all', '旧备注').length, 0)
    assert.equal(filterByHostAndQuery(stored, 'all', '插件改名').length, 0)
    const updated = updateFavoriteInList(stored, stored[0].id, { pinned: true, note: '新', customTitle: '新' } as any)
    assert.equal(updated[0].note, '旧备注内容')
    assert.equal(updated[0].customTitle, '插件改名')
    assert.equal(updated[0].pinned, true)
  })
})

describe('favorites lifecycle, pinning, and storage', () => {
  it('toggles, pins, annotates, and round-trips through storage parser', () => {
    const s1 = makeSession({ sessionId: 's1', title: '会话 A' })
    const s2 = makeSession({ sessionId: 's2', title: '会话 B' })

    const r1 = toggleFavoriteInList([], s1, 1000)
    assert.equal(r1.added, true)
    const r2 = toggleFavoriteInList(r1.favorites, s2, 2000)
    assert.equal(r2.favorites[0].sessionId, 's2')

    // Pin s1 -> moves ahead of newer s2
    const pinned = updateFavoriteInList(r2.favorites, s1.favoriteId, {
      pinned: true,
    })
    assert.equal(pinned[0].sessionId, 's1')
    assert.equal(pinned[0].pinned, true)
    // Words match anywhere on the card: "a" is also in the host label and workspace name.
    assert.equal(filterByHostAndQuery(pinned, 'all', '会话 A').length, 2)
    assert.equal(filterByHostAndQuery(pinned, 'all', '会话 B').length, 1)

    // Storage round-trip ignores corrupt entries and deduplicates
    const reparsed = parseStoredFavorites([...pinned, pinned[0], null, { bad: true }])
    assert.equal(reparsed.length, 2)
    assert.equal(reparsed[0].id, s1.favoriteId)

    // Toggle again removes s1
    const r3 = toggleFavoriteInList(reparsed, s1, 3000)
    assert.equal(r3.added, false)
    assert.equal(r3.favorites.length, 1)
    assert.equal(r3.favorites[0].sessionId, 's2')
  })

  it('syncs fresh terminal handles and titles into existing favorites', () => {
    const hist = makeSession({
      sessionId: 's1',
      sourceKind: 'history',
      terminalId: null,
      title: '旧标题',
      updatedAt: 1000,
    })
    const { favorites } = toggleFavoriteInList([], hist, 1000)
    const live = makeSession({
      sessionId: 's1',
      sourceKind: 'live-terminal',
      terminalId: 'term_xyz',
      title: '新标题',
      updatedAt: 5000,
    })
    const synced = syncFavoritesWithLiveSessions(favorites, [live])
    assert.equal(synced[0].terminalId, 'term_xyz')
    assert.equal(synced[0].title, '新标题')
    assert.equal(synced[0].updatedAt, 5000)
  })
})

describe('workspace & terminal matching', () => {
  const workspaces: WorkspaceSnapshot[] = [
    {
      id: 'folder:local-11111111',
      kind: 'folder',
      name: 'tasks',
      project: null,
      projectId: null,
      path: '/Users/dev/Orca',
      branch: null,
      hostId: 'local',
    },
    {
      id: 'runtime:env-1::folder:remote-22222222',
      kind: 'folder',
      name: 'dashboard',
      project: 'server',
      projectId: 'p-remote',
      path: '/home/dev/server',
      branch: null,
      hostId: 'runtime:env-1',
    },
  ]

  it('matches remote workspace by UUID tail, path prefix, or name within the same host only', () => {
    const byTail = resolveDesktopWorkspaceId(
      workspaces,
      'env:env-1',
      'folder:remote-22222222',
      'dashboard',
      null,
    )
    assert.equal(byTail?.id, 'runtime:env-1::folder:remote-22222222')

    const bySubPath = resolveDesktopWorkspaceId(
      workspaces,
      'env:env-1',
      null,
      null,
      '/home/dev/server/subapp',
    )
    assert.equal(bySubPath?.name, 'dashboard')

    // Never crosses host boundaries
    const wrongHost = resolveDesktopWorkspaceId(
      workspaces,
      'local',
      'folder:remote-22222222',
      'dashboard',
      '/home/dev/server',
    )
    assert.equal(wrongHost, null)
  })

  it('matches live terminal handle by worktreeId, title, and agent', () => {
    const handle = matchTerminalHandle(
      [
        {
          handle: 'term_dead',
          worktreeId: 'folder:ws-1',
          title: '会话收藏开发',
          agentIdentity: 'antigravity',
          verdict: 'exited',
        },
        {
          handle: 'term_live',
          worktreeId: 'folder:ws-1',
          title: '会话收藏开发',
          agentIdentity: 'antigravity',
          verdict: 'live',
        },
      ],
      'folder:ws-1',
      '会话收藏开发',
      'antigravity',
    )
    assert.equal(handle, 'term_live')
  })

  it('deduplicates sessions preferring live over history and counts favorites by host', () => {
    const h = makeSession({ sourceKind: 'history', running: false, terminalId: null, updatedAt: 100 })
    const l = makeSession({ sourceKind: 'live-terminal', running: true, terminalId: 'term_1', updatedAt: 90 })
    const merged = deduplicateSessions([h, l])
    assert.equal(merged.length, 1)
    assert.equal(merged[0].running, true)
    assert.equal(merged[0].terminalId, 'term_1')

    const fav1 = toggleFavoriteInList([], l, 100).favorites
    const fav2 = toggleFavoriteInList(
      fav1,
      makeSession({ hostKey: 'env:env-1', hostLabel: 'LinuxBox', sessionId: 'r-1' }),
      200,
    ).favorites
    assert.deepEqual(countFavoritesByHost(fav2), { all: 2, local: 1, 'env:env-1': 1 })
  })
})

describe('title preservation, cli worktree selector & handoff prompt', () => {
  it('preserves full verbatim Orca titles without truncating or collapsing internal characters', () => {
    const longTitle =
      '排查跨机器同步配置与日志导出问题：包含完整路径 /Users/dev/workspace/demo-project/src/config-loader.ts 以及超过九十个字符的完整标题内容...'
    assert.equal(cleanTitle(longTitle), longTitle)
    assert.equal(cleanTitle('  exact   spacing  '), 'exact   spacing')
    assert.equal(cleanTitle('   ', 'fallback'), 'fallback')
  })

  it('strips remote runtime prefix for CLI worktree selector', () => {
    const sel = buildCliWorktreeSelector(
      {
        id: 'runtime:env-1::folder:remote-22222222',
        kind: 'folder',
        name: 'dashboard',
        project: 'server',
        projectId: 'p-1',
        path: '/home/dev/server',
        branch: null,
        hostId: 'runtime:env-1',
      },
      null,
      null,
      null,
    )
    assert.equal(sel, 'folder:remote-22222222')
  })

  it('builds structured handoff prompt with recent turns and extra instruction', () => {
    const prompt = buildHandoffPrompt({
      title: '排障任务',
      agent: 'dsh',
      hostLabel: 'LinuxBox',
      sessionId: 'sess-99',
      workspaceName: 'dashboard',
      cwd: '/home/dev/server',
      messages: [
        { role: 'user', text: '帮我查一下端口' },
        { role: 'assistant', text: '已确认 8080 端口正常监听。' },
      ],
      extraInstruction: '继续优化配置文件',
    })
    assert.match(prompt, /排障任务/)
    assert.match(prompt, /LinuxBox/)
    assert.doesNotMatch(prompt, /收藏备注/)
    assert.match(prompt, /帮我查一下端口/)
    assert.match(prompt, /继续优化配置文件/)
  })

  it('collapses split provider fragments into one complete multi-turn conversation', () => {
    const complete = makeSession({
      sessionId: 'parent-conv-1',
      orcaSessionId: 'parent-conv-1',
      resumableSessionId: 'native-turn-3',
      chainIds: ['native-turn-1', 'native-turn-2', 'native-turn-3'],
      agent: 'antigravity',
      title: '完整多轮对话',
      turnCount: 15,
      messageCount: 34,
      running: false,
      sourceKind: 'history',
      updatedAt: 5000,
    })
    const nativeIdToParent = new Map<string, SessionRecord>([
      ['parent-conv-1', complete],
      ['native-turn-1', complete],
      ['native-turn-2', complete],
      ['native-turn-3', complete],
    ])

    // Raw CLI history contains two old split fragments + one unrelated standalone CLI session
    const frag1 = makeSession({
      sessionId: 'native-turn-1',
      orcaSessionId: null,
      agent: 'antigravity',
      title: '碎片1',
      messageCount: 2,
      running: false,
      sourceKind: 'history',
      updatedAt: 1000,
    })
    const frag2 = makeSession({
      sessionId: 'native-turn-2',
      orcaSessionId: null,
      agent: 'antigravity',
      title: '碎片2',
      messageCount: 4,
      running: false,
      sourceKind: 'history',
      updatedAt: 2000,
    })
    const standalone = makeSession({
      sessionId: 'cli-only-99',
      orcaSessionId: null,
      agent: 'dsh',
      title: '终端独立会话',
      messageCount: 10,
      running: false,
      sourceKind: 'history',
      updatedAt: 4000,
    })

    const merged = mergeCompleteAndCliSessions(
      [complete],
      [frag1, frag2, standalone],
      [],
      nativeIdToParent,
    )
    assert.equal(merged.length, 2)
    assert.equal(merged[0].sessionId, 'parent-conv-1')
    assert.equal(merged[0].resumableSessionId, 'native-turn-3')
    assert.equal(merged[0].turnCount, 15)
    assert.equal(merged[1].sessionId, 'cli-only-99')

    // Search hits pointing to different fragments collapse into the single parent conversation
    const searchCollapsed = collapseSearchHits([frag1, frag2], nativeIdToParent)
    assert.equal(searchCollapsed.length, 1)
    assert.equal(searchCollapsed[0].sessionId, 'parent-conv-1')
    assert.equal(searchCollapsed[0].resumableSessionId, 'native-turn-3')
  })

  it('includes opening user message and recent tail in long handoff prompts', () => {
    const messages = Array.from({ length: 12 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: idx === 0 ? '最初目标：搭建完整监控面板' : `第 ${idx + 1} 条对话内容`,
    }))
    const prompt = buildHandoffPrompt({
      title: '长对话',
      agent: 'antigravity',
      hostLabel: '本机 Mac',
      sessionId: 'parent-1',
      messages,
    })
    assert.match(prompt, /最初目标：搭建完整监控面板/)
    assert.match(prompt, /第 12 条对话内容/)
  })

  it('excludes bot, automation, and temp probe sources without matching user titles', () => {
    assert.equal(isBotSessionPath('/Users/dev/.orca/bots/helper', null), true)
    assert.equal(isBotSessionPath('/Users/dev/project', null), false)
    assert.equal(isTempProbePath('/private/var/folders/xx/T/quota-abc123', null), true)
    assert.equal(isTempProbePath('/tmp/probe', null), true)
    assert.equal(isTempProbePath('/Users/dev/project', null), false)

    // Excluded by structural source: bot path, bot-group-member, excluded session/workspace IDs, temp probe, 0 messages
    assert.equal(
      isExcludedSessionSource({
        sessionId: 'bot-group-member-123',
        cwd: '/Users/dev/project',
        messageCount: 10,
      }),
      true,
    )
    assert.equal(
      isExcludedSessionSource({
        sessionId: 'sess-a',
        cwd: '/Users/dev/.orca/bots/bot-1',
        messageCount: 10,
      }),
      true,
    )
    assert.equal(
      isExcludedSessionSource({
        sessionId: 'sess-auto',
        cwd: '/Users/dev/project',
        messageCount: 5,
        excludedSessionIds: new Set(['sess-auto']),
      }),
      true,
    )
    assert.equal(
      isExcludedSessionSource({
        sessionId: 'sess-in-bot-ws',
        workspaceId: 'folder:bot-ws-1',
        cwd: null,
        messageCount: 4,
        excludedWorkspaceIds: new Set(['folder:bot-ws-1']),
      }),
      true,
    )
    assert.equal(
      isExcludedSessionSource({
        sessionId: 'sess-quota',
        cwd: '/private/var/folders/xx/T/quota-abc123',
        messageCount: 2,
      }),
      true,
    )
    assert.equal(
      isExcludedSessionSource({
        sessionId: 'sess-empty',
        cwd: '/Users/dev/project',
        messageCount: 0,
      }),
      true,
    )

    // Normal user sessions are NEVER excluded by title or content words
    assert.equal(
      isExcludedSessionSource({
        sessionId: 'user-sess-1',
        workspaceId: 'folder:user-ws',
        cwd: '/Users/dev/project',
        messageCount: 4,
      }),
      false,
    )
  })

  it('merges live terminal into unique exact-title match, skips empty tabs, and never merges prefix-only or ambiguous titles', () => {
    // 1. Unique exact-title match merges live terminal UUID with indexed provider session
    const indexed = makeSession({
      sessionId: 'native-001',
      orcaSessionId: null,
      resumableSessionId: 'native-001',
      agent: 'antigravity',
      title: '插件开发任务',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      turnCount: 4,
      messageCount: 8,
      running: false,
      sourceKind: 'history',
      updatedAt: 2000,
    })
    const liveExact = makeSession({
      sessionId: 'term-uuid-001',
      orcaSessionId: 'term-uuid-001',
      terminalId: 'term_live_1',
      agent: 'antigravity',
      title: '插件开发任务',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      messageCount: null,
      running: true,
      sourceKind: 'live-terminal',
      updatedAt: 3000,
    })
    const emptyLiveTab = makeSession({
      sessionId: 'empty-tab-uuid',
      orcaSessionId: 'empty-tab-uuid',
      agent: 'claude',
      title: 'main',
      workspaceId: 'folder:ws-2',
      workspaceName: 'main',
      messageCount: null,
      snippet: null,
      running: true,
      sourceKind: 'live-terminal',
      updatedAt: 4000,
    })

    const mergedExact = mergeCompleteAndCliSessions(
      [indexed],
      [],
      [liveExact, emptyLiveTab],
      new Map(),
    )
    assert.equal(mergedExact.length, 1)
    assert.equal(mergedExact[0].sessionId, 'native-001')
    assert.equal(mergedExact[0].terminalId, 'term_live_1')
    assert.equal(mergedExact[0].running, true)
    assert.equal(mergedExact[0].turnCount, 4)

    // 2. Two different sessions with prefix-matching titles MUST NOT merge
    const prefixHist = makeSession({
      sessionId: 'native-prefix-a',
      orcaSessionId: null,
      resumableSessionId: 'native-prefix-a',
      agent: 'codex',
      title: '接口排查与性能优化',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      messageCount: 10,
      running: false,
      sourceKind: 'history',
      updatedAt: 2000,
    })
    const prefixLive = makeSession({
      sessionId: 'live-prefix-b',
      orcaSessionId: 'live-prefix-b',
      terminalId: 'term_live_2',
      agent: 'codex',
      title: '接口排查',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      snippet: '另一条不同会话的内容',
      messageCount: 2,
      running: true,
      sourceKind: 'live-terminal',
      updatedAt: 3000,
    })
    const mergedPrefix = mergeCompleteAndCliSessions(
      [prefixHist],
      [],
      [prefixLive],
      new Map(),
    )
    assert.equal(mergedPrefix.length, 2)
    assert.deepEqual(
      mergedPrefix.map((s) => s.sessionId).sort(),
      ['live-prefix-b', 'native-prefix-a'],
    )

    // 3. Ambiguous exact-title candidates (2 history sessions share the same title) MUST NOT merge
    const dupA = makeSession({
      sessionId: 'native-dup-a',
      orcaSessionId: null,
      resumableSessionId: 'native-dup-a',
      agent: 'claude',
      title: '默认会话',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      messageCount: 6,
      running: false,
      sourceKind: 'history',
      updatedAt: 1000,
    })
    const dupB = makeSession({
      sessionId: 'native-dup-b',
      orcaSessionId: null,
      resumableSessionId: 'native-dup-b',
      agent: 'claude',
      title: '默认会话',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      messageCount: 8,
      running: false,
      sourceKind: 'history',
      updatedAt: 2000,
    })
    const liveAmbiguous = makeSession({
      sessionId: 'live-dup-c',
      orcaSessionId: 'live-dup-c',
      terminalId: 'term_live_3',
      agent: 'claude',
      title: '默认会话',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      snippet: '新开的同名会话',
      messageCount: 2,
      running: true,
      sourceKind: 'live-terminal',
      updatedAt: 3000,
    })
    const mergedAmbiguous = mergeCompleteAndCliSessions(
      [dupA, dupB],
      [],
      [liveAmbiguous],
      new Map(),
    )
    assert.equal(mergedAmbiguous.length, 3)
  })

  it('prefers fresh provider resumable IDs and rejects Orca internal or journal-only IDs', () => {
    const freshParent = makeSession({
      sessionId: 'orca-parent-1',
      orcaSessionId: 'orca-parent-1',
      resumableSessionId: 'provider-real-99',
      chainIds: ['provider-old-1', 'provider-real-99'],
      agent: 'antigravity',
      title: '多轮架构讨论',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      messageCount: 120,
      turnCount: 60,
      running: false,
      sourceKind: 'history',
      updatedAt: 9000,
    })
    const nativeMap = new Map<string, SessionRecord>([
      ['local::orca-parent-1', freshParent],
      ['local::provider-real-99', freshParent],
    ])
    const nonResumable = new Set<string>(['orca-parent-1', 'journal-fork-only-77'])

    // Saved favorite polluted with stale journal-only fork ID must heal to fresh provider-real-99
    const resolved = resolveVerifiedResumableSessionId({
      target: {
        hostKey: 'local',
        agent: 'antigravity',
        sessionId: 'orca-parent-1',
        orcaSessionId: 'orca-parent-1',
        resumableSessionId: 'journal-fork-only-77',
        sourceKind: 'live-chat',
        title: '多轮架构讨论',
        workspaceId: 'folder:ws-1',
        workspaceName: 'workspace-a',
      },
      historySessions: [freshParent],
      nativeIdToParent: nativeMap,
      nonResumableIds: nonResumable,
    })
    assert.equal(resolved.resumableSessionId, 'provider-real-99')

    // Unstarted fork / Orca internal UUID without a real provider ID must resolve to null (never pass Orca UUID to agent.resume)
    const unresumable = resolveVerifiedResumableSessionId({
      target: {
        hostKey: 'local',
        agent: 'antigravity',
        sessionId: 'journal-fork-only-77',
        orcaSessionId: 'journal-fork-only-77',
        resumableSessionId: 'journal-fork-only-77',
        sourceKind: 'history',
        title: '未开始分支',
        workspaceId: 'folder:ws-1',
        workspaceName: 'workspace-a',
      },
      historySessions: [],
      nativeIdToParent: new Map(),
      nonResumableIds: nonResumable,
    })
    assert.equal(unresumable.resumableSessionId, null)
  })

  it('heals closed live-terminal favorites via unique exact title match and refuses ambiguous matches', () => {
    const dshHistory = makeSession({
      sessionId: 'orca-dsh-parent',
      orcaSessionId: 'orca-dsh-parent',
      resumableSessionId: 'dsh-provider-42',
      agent: 'dsh',
      title: '协议调试记录',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      messageCount: 24,
      turnCount: 12,
      running: false,
      sourceKind: 'history',
      updatedAt: 5000,
    })
    const closedTerminalFav = toggleFavoriteInList(
      [],
      makeSession({
        sessionId: 'ephemeral-term-uuid-1',
        orcaSessionId: 'ephemeral-term-uuid-1',
        resumableSessionId: null,
        terminalId: 'term_stale_1',
        agent: 'dsh',
        title: '协议调试记录',
        workspaceId: 'folder:ws-1',
        workspaceName: 'workspace-a',
        sourceKind: 'live-terminal',
        running: true,
        updatedAt: 4000,
      }),
      4000,
    ).favorites
    const annotated = updateFavoriteInList(closedTerminalFav, closedTerminalFav[0].id, {
      pinned: true,
    })

    const synced = syncFavoritesWithLiveSessions(
      annotated,
      [dshHistory],
      new Map(),
      new Set(['orca-dsh-parent']),
    )
    assert.equal(synced[0].resumableSessionId, 'dsh-provider-42')
    assert.equal(synced[0].terminalId, null)
    assert.equal(synced[0].pinned, true)

    // Prefix-only match or duplicate exact titles must NOT be resolved to a wrong provider ID
    const prefixOnly = makeSession({
      sessionId: 'orca-dsh-other',
      orcaSessionId: 'orca-dsh-other',
      resumableSessionId: 'dsh-provider-99',
      agent: 'dsh',
      title: '协议调试记录 续集',
      workspaceId: 'folder:ws-1',
      workspaceName: 'workspace-a',
      running: false,
      sourceKind: 'history',
    })
    const noPrefixHeal = resolveVerifiedResumableSessionId({
      target: annotated[0],
      historySessions: [prefixOnly],
      nativeIdToParent: new Map(),
    })
    assert.equal(noPrefixHeal.resumableSessionId, null)
  })

  it('applies default history scope (Orca sessions + multi-turn standalone CLI) and drops leaked excluded IDs', () => {
    assert.equal(isMultiTurnSession({ turnCount: 2, messageCount: 2 }), true)
    assert.equal(isMultiTurnSession({ turnCount: 1, messageCount: 6 }), true)
    assert.equal(isMultiTurnSession({ turnCount: 1, messageCount: 2 }), false)

    const orcaOneTurn = makeSession({
      sessionId: 'orca-1turn',
      orcaSessionId: 'orca-1turn',
      resumableSessionId: 'native-orca-1',
      agent: 'claude',
      title: 'Orca 单轮问答',
      turnCount: 1,
      messageCount: 2,
      sourceKind: 'history',
      running: false,
      updatedAt: 5000,
    })
    const cliMultiTurn = makeSession({
      sessionId: 'cli-multi-1',
      orcaSessionId: null,
      resumableSessionId: 'cli-multi-1',
      agent: 'codex',
      title: 'CLI 多轮排查',
      turnCount: 3,
      messageCount: 6,
      sourceKind: 'history',
      running: false,
      updatedAt: 4000,
    })
    const cliSingleTurn = makeSession({
      sessionId: 'cli-single-1',
      orcaSessionId: null,
      resumableSessionId: 'cli-single-1',
      agent: 'codex',
      title: 'CLI 单轮命令',
      turnCount: 1,
      messageCount: 2,
      sourceKind: 'history',
      running: false,
      updatedAt: 3000,
    })
    const leakedProbeFromApi = makeSession({
      sessionId: 'probe-leaked-1',
      orcaSessionId: null,
      resumableSessionId: 'probe-leaked-1',
      agent: 'claude',
      title: '探针会话',
      cwd: null,
      workspaceId: null,
      turnCount: 2,
      messageCount: 4,
      sourceKind: 'history',
      running: false,
      updatedAt: 6000,
    })

    assert.equal(isDefaultHistorySession(orcaOneTurn), true)
    assert.equal(isDefaultHistorySession(cliMultiTurn), true)
    assert.equal(isDefaultHistorySession(cliSingleTurn), false)

    const merged = mergeCompleteAndCliSessions(
      [orcaOneTurn, cliMultiTurn, cliSingleTurn],
      [cliSingleTurn, leakedProbeFromApi],
      [],
      new Map(),
      new Set(['probe-leaked-1']),
    )
    assert.deepEqual(
      merged.map((s) => s.sessionId),
      ['orca-1turn', 'cli-multi-1'],
    )
  })

  it('deduplicates same conversation sharing orcaSessionId or resumableSessionId while keeping distinct same-title sessions', () => {
    const parentMain = makeSession({
      favoriteId: buildFavoriteId('local', 'antigravity', 'orca-parent-a'),
      sessionId: 'orca-parent-a',
      orcaSessionId: 'orca-parent-a',
      resumableSessionId: 'native-latest-a',
      agent: 'antigravity',
      title: '架构重构讨论',
      turnCount: 78,
      messageCount: 158,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_100_000_000,
      sourceKind: 'history',
      running: false,
    })
    const dupUnstartedFork = makeSession({
      favoriteId: buildFavoriteId('local', 'antigravity', 'fork-copy-a'),
      sessionId: 'orca-parent-a',
      orcaSessionId: 'orca-parent-a',
      resumableSessionId: 'native-latest-a',
      agent: 'antigravity',
      title: '架构重构讨论',
      turnCount: 78,
      messageCount: 158,
      createdAt: 1_700_050_000_000,
      updatedAt: 1_700_100_000_000,
      sourceKind: 'history',
      running: false,
    })
    const distinctSameTitle = makeSession({
      favoriteId: buildFavoriteId('local', 'antigravity', 'orca-parent-b'),
      sessionId: 'orca-parent-b',
      orcaSessionId: 'orca-parent-b',
      resumableSessionId: 'native-distinct-b',
      agent: 'antigravity',
      title: '架构重构讨论',
      turnCount: 5,
      messageCount: 10,
      createdAt: 1_700_200_000_000,
      updatedAt: 1_700_210_000_000,
      sourceKind: 'history',
      running: false,
    })

    const deduped = deduplicateCompleteSessions([parentMain, dupUnstartedFork, distinctSameTitle])
    assert.equal(deduped.length, 2)
    const mergedA = deduped.find((s) => s.orcaSessionId === 'orca-parent-a')
    assert.ok(mergedA)
    assert.equal(mergedA.favoriteId, buildFavoriteId('local', 'antigravity', 'orca-parent-a'))
    assert.equal(mergedA.createdAt, 1_700_000_000_000)
    const distinctB = deduped.find((s) => s.orcaSessionId === 'orca-parent-b')
    assert.ok(distinctB)
    assert.equal(distinctB.createdAt, 1_700_200_000_000)
  })
})

describe('Bot and group tags', () => {
  const room = (groupId: string, hostKey = 'local') =>
    makeSession({ hostKey, sessionId: groupHistorySessionId(groupId, 't:1') })

  it('matches a Bot by its own chats and the groups it is in, on the same server only', () => {
    const tag = { kind: 'bot' as const, key: '示例助手', hostKey: 'local' }
    const own = { ...makeSession(), botName: '示例助手' }
    assert.equal(sessionHasTag(own, tag), true)
    assert.equal(sessionHasTag({ ...own, hostKey: 'env:demo' }, tag), false)
    assert.equal(sessionHasTag({ ...makeSession(), botName: '示例顾问' }, tag), false)
    const joined = { ...room('g1'), botName: '示例顾问', groupBotNames: ['示例顾问', '示例助手'] }
    assert.equal(sessionHasTag(joined, tag), true)
    // Favorites saved before 0.4.0 know only one member.
    assert.equal(sessionHasTag({ ...room('g1'), botName: '示例助手' }, tag), true)
    assert.equal(sessionHasTag({ ...room('g1'), botName: '示例顾问' }, tag), false)
  })

  it('matches a group by its encoded id', () => {
    const id = '组 1:甲'
    const tag = { kind: 'group' as const, key: encodeURIComponent(id), hostKey: 'local' }
    assert.equal(sessionHasTag(room(id), tag), true)
    assert.equal(sessionHasTag(room('组 1'), tag), false)
    assert.equal(sessionHasTag(makeSession(), tag), false)
  })

  it('refuses malformed tags and keeps the member names of a favorite', () => {
    assert.equal(parseSessionTag(undefined), null)
    assert.equal(parseSessionTag({ kind: 'other', key: 'a', hostKey: 'local' }), null)
    assert.equal(parseSessionTag({ kind: 'bot', key: '', hostKey: 'local' }), null)
    const fav = sessionToFavorite({ ...room('g1'), groupBotNames: ['示例助手'] })
    assert.deepEqual(parseStoredFavorites(JSON.parse(JSON.stringify([fav])))[0].groupBotNames, ['示例助手'])
  })
})
