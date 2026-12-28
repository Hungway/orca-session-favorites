import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import vm from 'node:vm'

const html = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8')

function extractInlineScript(source: string): string {
  const m = source.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(m, 'panel must contain an inline script')
  return m[1]
}

type Handler = (e: unknown) => unknown

class FakeClassList {
  set = new Set<string>()
  add(c: string) {
    this.set.add(c)
  }
  remove(c: string) {
    this.set.delete(c)
  }
  contains(c: string) {
    return this.set.has(c)
  }
  toggle(c: string, force?: boolean) {
    const on = force === undefined ? !this.set.has(c) : force
    if (on) this.set.add(c)
    else this.set.delete(c)
    return on
  }
}

class FakeEl {
  id: string
  innerHTML = ''
  textContent = ''
  value = ''
  placeholder = ''
  classList = new FakeClassList()
  handlers = new Map<string, Handler[]>()
  constructor(id: string) {
    this.id = id
  }
  addEventListener(type: string, fn: Handler) {
    const list = this.handlers.get(type) ?? []
    list.push(fn)
    this.handlers.set(type, list)
  }
  async fire(type: string, event: unknown) {
    for (const fn of this.handlers.get(type) ?? []) await fn(event)
  }
  focus() {}
  querySelector() {
    return null
  }
}

/** A click target that answers `closest('[data-x]')` for the attributes it carries. */
function target(attrs: Record<string, string>) {
  const node = {
    getAttribute: (name: string) => attrs[name] ?? null,
    getBoundingClientRect: () => ({ left: 200, bottom: 40, top: 20, right: 226 }),
    closest(selector: string) {
      const m = selector.match(/^\[([a-z-]+)\]$/)
      return m && m[1] in attrs ? node : null
    },
  }
  return { target: node, preventDefault() {} }
}

const fixtureFavorite = {
  id: 'local::codex::demo-session-001',
  hostKey: 'local',
  hostLabel: '本机',
  agent: 'codex',
  sessionId: 'demo-session-001',
  title: '示例会话：重构登录模块',
  workspaceName: 'demo-project',
  favoritedAt: Date.now() - 3600_000,
  updatedAt: Date.now() - 3600_000,
  turnCount: 6,
}

async function loadPanel(
  favorites: unknown[] = [fixtureFavorite],
  extra: {
    hosts?: unknown[]
    historySessions?: unknown[]
    searchResults?: unknown[]
    liveSessions?: unknown[]
    tokenStats?: Record<string, unknown>
    tokenUnlisted?: Record<string, unknown>
    forwarded?: Record<string, unknown>
    modelFamilies?: Record<string, unknown>
    workbuddyCredits?: Record<string, unknown>
    statsScanning?: boolean
    jumpResult?: Record<string, unknown>
    folders?: unknown[]
  } = {},
) {
  const ids = ['serverBar', 'viewTabs', 'searchInput', 'searchClear', 'refreshBtn', 'list', 'menuHost', 'dialogHost', 'newFolderBtn', 'toast']
  const els = new Map(ids.map((id) => [id, new FakeEl(id)]))
  const requests: Array<{ method: string; params: unknown }> = []
  const snapshot = {
    hosts: extra.hosts ?? [{ key: 'local', label: '本机', kind: 'local', online: true }],
    workspaces: [],
    activeHostKey: 'local',
    favorites,
    folders: extra.folders ?? [],
    liveSessions: extra.liveSessions ?? [],
    historySessions: extra.historySessions ?? [],
    updatedAt: Date.now(),
  }
  const orcaPlugin = {
    on() {},
    async request(method: string, params?: unknown) {
      requests.push({ method, params: params === undefined ? undefined : JSON.parse(JSON.stringify(params)) })
      if (method === 'state.get' || method === 'state.refresh') return snapshot
      if (method === 'sessions.jumpHistory') return extra.jumpResult ?? { ok: true }
      if (method === 'folders.apply') return { ok: true, folders: extra.folders ?? [], id: null }
      if (method === 'sessions.search') return { results: extra.searchResults ?? [] }
      if (method === 'stats.get' || method === 'stats.refresh') {
        return {
          bySessionId: extra.tokenStats ?? {},
          unlistedByHostAgent: extra.tokenUnlisted ?? {},
          forwardedByHostAgent: extra.forwarded ?? {},
          modelFamilies: extra.modelFamilies ?? {},
          workbuddyCredits: extra.workbuddyCredits ?? {},
          scanning: extra.statsScanning === true,
          hostErrors: {},
          updatedAt: Date.now(),
        }
      }
      return {}
    },
  }
  const documentHandlers = new Map<string, Handler[]>()
  const context: Record<string, unknown> = {
    document: {
      hidden: false,
      getElementById: (id: string) => els.get(id) ?? null,
      addEventListener(type: string, fn: Handler) {
        documentHandlers.set(type, [...(documentHandlers.get(type) ?? []), fn])
      },
      createElement: () => ({ style: {}, select() {}, remove() {} }),
      body: { appendChild() {} },
      execCommand: () => true,
    },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    clearTimeout,
    console,
  }
  context.window = { orca: { plugin: orcaPlugin }, innerWidth: 360, innerHeight: 800 }
  vm.createContext(context)
  vm.runInContext(extractInlineScript(html), context)
  // Let init() await state.get and render.
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
  return { els, requests }
}

function cardActionsHtml(listHtml: string): string {
  const m = listHtml.match(/<div class="card-actions">([\s\S]*?)<\/div>/)
  assert.ok(m, 'card must render a card-actions block')
  return m[1]
}

describe('panel search clear control', () => {
  it('renders exactly one clear button and hides the native search cancel glyph', () => {
    assert.equal(html.match(/class="search-clear"/g)?.length, 1)
    assert.match(html, /\.search-input::-webkit-search-cancel-button[\s\S]*?display:\s*none/)
  })

  it('uses a thin grey stroke glyph that darkens on hover', () => {
    const btn = html.match(/<button id="searchClear"[\s\S]*?<\/button>/)?.[0] ?? ''
    assert.match(btn, /stroke-width="1\.8"/)
    assert.match(btn, /width="13" height="13"/)
    assert.match(html, /\.search-clear\s*{[^}]*color:\s*var\(--fg-muted\)/)
    assert.match(html, /\.search-clear:hover\s*{[^}]*color:\s*var\(--fg\)/)
  })

  it('shows the clear button only while the query is non-empty', async () => {
    const { els } = await loadPanel()
    const input = els.get('searchInput')!
    const clear = els.get('searchClear')!
    assert.equal(clear.classList.contains('visible'), false)
    input.value = '登录'
    await input.fire('input', {})
    assert.equal(clear.classList.contains('visible'), true)
    await clear.fire('click', {})
    assert.equal(input.value, '')
    assert.equal(clear.classList.contains('visible'), false)
  })
})

describe('panel card actions', () => {
  it('shows a play button that opens Orca session history instead of the handoff button', async () => {
    const { els } = await loadPanel()
    const actions = cardActionsHtml(els.get('list')!.innerHTML)
    assert.match(actions, /title="在 Orca 会话历史中打开"/)
    assert.match(actions, /aria-label="在 Orca 会话历史中打开"/)
    assert.match(actions, /<svg [^>]+><path d="M5 5a2 2 0 0 1 3\.008-1\.728/)
    assert.doesNotMatch(actions, /data-handoff-open/)
    assert.doesNotMatch(actions, /交接给智能体/)
  })

  it('play button triggers exactly the same copy-and-jump request as the title', async () => {
    const titleRun = await loadPanel()
    const key = 'fav:' + fixtureFavorite.id
    await titleRun.els.get('list')!.fire('click', target({ 'data-copy-title': key }))
    const titleJump = titleRun.requests.filter((r) => r.method === 'sessions.jumpHistory')

    const playRun = await loadPanel()
    const actions = cardActionsHtml(playRun.els.get('list')!.innerHTML)
    const playKey = actions.match(/data-copy-title="([^"]+)" title="在 Orca 会话历史中打开"/)?.[1]
    assert.equal(playKey, key)
    await playRun.els.get('list')!.fire('click', target({ 'data-copy-title': playKey! }))
    const playJump = playRun.requests.filter((r) => r.method === 'sessions.jumpHistory')

    assert.equal(titleJump.length, 1)
    assert.deepEqual(playJump, titleJump)
    assert.deepEqual(titleJump[0].params, {
      title: fixtureFavorite.title,
      favoriteId: fixtureFavorite.id,
      sessionId: fixtureFavorite.sessionId,
      orcaSessionId: null,
      resumableSessionId: null,
      workspaceId: null,
      hostKey: 'local',
      hostLabel: '本机',
      envSelector: null,
    })
  })

  it('says why Orca did not open a session instead of claiming it is open', async () => {
    const { els } = await loadPanel([fixtureFavorite], {
      jumpResult: { ok: true, opened: false, message: 'Orca 未能打开：项目已从 Orca 中移除' },
    })
    await els.get('list')!.fire('click', target({ 'data-copy-title': 'fav:' + fixtureFavorite.id }))
    assert.equal(els.get('toast')!.textContent, 'Orca 未能打开：项目已从 Orca 中移除')
  })

  it('keeps handoff available from the more menu', async () => {
    const { els } = await loadPanel()
    const key = 'fav:' + fixtureFavorite.id
    await els.get('list')!.fire('click', target({ 'data-menu-open': key }))
    const menu = els.get('menuHost')!.innerHTML
    assert.match(menu, /data-menu-act="handoff"[\s\S]*?交接给智能体/)
    await els.get('menuHost')!.fire('click', target({ 'data-menu-act': 'handoff' }))
    assert.match(els.get('list')!.innerHTML, /data-handoff-form=/)
  })
})

describe('panel Bot tag', () => {
  it('labels Bot chats with the Bot name instead of the workspace tag, and matches it in search', async () => {
    const botFavorite = {
      ...fixtureFavorite,
      id: 'local::antigravity::demo-bot-chat',
      sessionId: 'demo-bot-chat',
      agent: 'antigravity',
      title: '示例 Bot 主聊天',
      workspaceName: '示例工作区',
      botName: '示例助手',
    }
    const { els } = await loadPanel([botFavorite, fixtureFavorite])
    const list = els.get('list')!.innerHTML
    const botCard = list.split('<article class="card"')[1]
    assert.match(botCard, /class="tag tag-link tag-bot"[^>]*>[\s\S]*?<span>示例助手<\/span>/)
    assert.doesNotMatch(botCard, /示例工作区/)
    const input = els.get('searchInput')!
    input.value = '示例助手'
    await input.fire('input', {})
    const filtered = els.get('list')!.innerHTML
    assert.equal(filtered.split('<article class="card"').length - 1, 1)
    assert.match(filtered, /示例 Bot 主聊天/)
  })
})

describe('panel Bot and group filter', () => {
  const hosts = [
    { key: 'local', label: '本机', kind: 'local', online: true },
    { key: 'env:demo', label: '示例服务器', kind: 'environment', online: true },
  ]
  const now = Date.now()
  const session = (id: string, title: string, minutesAgo: number, extra: Record<string, unknown> = {}) => ({
    favoriteId: 'local::claude::' + id,
    hostKey: 'local',
    hostLabel: '本机',
    agent: 'claude',
    sessionId: id,
    title,
    updatedAt: now - minutesAgo * 60_000,
    turnCount: 5,
    ...extra,
  })
  const room = (groupId: string, threadId: string, title: string, minutesAgo: number, members: string[]) =>
    session(`bot-group-room:${groupId}:${threadId}`, title, minutesAgo, {
      workspaceName: threadId ? '示例群' : null,
      botName: members[0],
      groupBotNames: members,
    })
  const historySessions = [
    session('chat-now', '示例主聊天', 1, { botName: '示例助手', turnCount: 1, messageCount: 1 }),
    room('g1', '', '示例群', 2, ['示例顾问', '示例助手']),
    session('plain', '普通会话', 3),
    room('g1', 't1', '示例标签一', 4, ['示例顾问']),
    room('g2', 't1', '同名群的标签', 5, ['示例顾问']),
    session('chat-side', '示例侧聊', 6, { botName: '示例助手' }),
    session('remote', '远程聊天', 7, { hostKey: 'env:demo', hostLabel: '示例服务器', botName: '示例助手' }),
    session('chat-old-1', '2026-12示例归档', 8, { botName: '示例助手' }),
    session('other-old', '2026-12别人的归档', 9, { botName: '示例顾问' }),
    room('g1', 't2', '旧标签归档', 10, ['示例顾问', '示例助手']),
    session('chat-old-2', '2026-11示例归档 ', 11, { botName: '示例助手' }),
  ]
  const favorites = [{ ...historySessions[0], id: 'local::claude::chat-now', favoritedAt: now }]
  const tag = (kind: string, key: string, label = key, hostKey = 'local') =>
    target({ 'data-tag-kind': kind, 'data-tag-key': key, 'data-tag-host': hostKey, 'data-tag-label': label })
  const titles = (html: string) => [...html.matchAll(/<span class="card-title-text">([^<]*)</g)].map((m) => m[1].trim())
  const heads = (html: string) =>
    [...html.matchAll(/data-toggle-tag-section="[^"]*"[^>]*><span>([^<]*)<\/span>.*?num">(\d+)</g)].map((m) => m[1] + ' ' + m[2])

  it('lists every chat of a Bot: archived first, then open ones, then its group chats', async () => {
    const { els, requests } = await loadPanel(favorites, { hosts, historySessions })
    const list = els.get('list')!
    await list.fire('click', tag('bot', '示例助手'))
    assert.deepEqual(heads(list.innerHTML), ['已归档 3', '未归档 2', '参与的群聊 1'])
    assert.deepEqual(titles(list.innerHTML), [
      '2026-12示例归档', '旧标签归档', '2026-11示例归档', '示例主聊天', '示例侧聊', '示例群',
    ])
    assert.match(list.innerHTML, /data-tag-clear[^>]*>.*?<span>示例助手<\/span>/)
    assert.match(list.innerHTML, /共 6 个/)
    assert.match(els.get('viewTabs')!.innerHTML, /class="view-tab active"[^>]*data-view="history"/)
    assert.match(els.get('serverBar')!.innerHTML, /data-host="local">.*?seg-count num">6</)
    assert.equal(requests.some((r) => r.method === 'sessions.jumpHistory'), false)

    await list.fire('click', target({ 'data-toggle-tag-section': 'archived', 'aria-expanded': 'true' }))
    assert.deepEqual(titles(list.innerHTML), ['示例主聊天', '示例侧聊', '示例群'])
  })

  it('matches a group by its id, not by its name', async () => {
    const { els } = await loadPanel(favorites, { hosts, historySessions })
    const list = els.get('list')!
    await list.fire('click', tag('group', 'g1', '示例群'))
    assert.deepEqual(heads(list.innerHTML), ['已归档 1', '未归档 2'])
    assert.deepEqual(titles(list.innerHTML), ['旧标签归档', '示例群', '示例标签一'])
    await list.fire('click', tag('group', 'g2', '示例群'))
    assert.deepEqual(heads(list.innerHTML), [], 'a single open section needs no heading')
    assert.deepEqual(titles(list.innerHTML), ['同名群的标签'])
  })

  it('goes back to the tab, search and scroll position it was opened from', async () => {
    const { els } = await loadPanel(favorites, { hosts, historySessions })
    const list = els.get('list')! as FakeEl & { scrollTop: number }
    const input = els.get('searchInput')!
    input.value = '示例'
    await input.fire('input', {})
    list.scrollTop = 240
    await list.fire('click', tag('bot', '示例助手'))
    assert.equal(input.value, '')
    assert.equal(list.scrollTop, 0)
    await list.fire('click', tag('group', 'g1', '示例群'))
    await list.fire('click', target({ 'data-tag-clear': '' }))
    assert.match(els.get('viewTabs')!.innerHTML, /class="view-tab active"[^>]*data-view="favorites"/)
    assert.equal(input.value, '示例')
    assert.equal(list.scrollTop, 240)

    await list.fire('click', tag('bot', '示例助手'))
    await list.fire('click', tag('bot', '示例助手'))
    assert.match(els.get('viewTabs')!.innerHTML, /class="view-tab active"[^>]*data-view="favorites"/)
  })

  it('searches inside the filter, and drops the filter when another tab is chosen', async () => {
    const { els, requests } = await loadPanel(favorites, { hosts, historySessions, searchResults: historySessions })
    const list = els.get('list')!
    await list.fire('click', tag('bot', '示例助手'))
    const input = els.get('searchInput')!
    assert.equal(input.placeholder, '搜索「示例助手」的会话…')
    input.value = '归档'
    await input.fire('input', {})
    assert.deepEqual(titles(list.innerHTML), ['2026-12示例归档', '旧标签归档', '2026-11示例归档'])
    await input.fire('keydown', { key: 'Enter' })
    await new Promise((r) => setTimeout(r, 0))
    const search = requests.find((r) => r.method === 'sessions.search')
    assert.deepEqual((search!.params as { tag: unknown }).tag, { kind: 'bot', key: '示例助手', hostKey: 'local' })
    assert.equal(titles(list.innerHTML).includes('普通会话'), false)

    await els.get('viewTabs')!.fire('click', target({ 'data-view': 'history' }))
    assert.doesNotMatch(list.innerHTML, /data-tag-clear/)
  })
})

describe('panel without plugin notes or custom titles', () => {
  const legacy = { ...fixtureFavorite, note: '旧备注内容', customTitle: '插件里的改名' }

  it('never shows a note or a plugin-only title, and the title jump uses the Orca title', async () => {
    const { els, requests } = await loadPanel([legacy])
    const list = els.get('list')!.innerHTML
    assert.doesNotMatch(list, /旧备注内容|备注/)
    assert.doesNotMatch(list, /插件里的改名/)
    assert.match(list, /<span class="card-title-text">示例会话：重构登录模块<\/span>/)
    await els.get('list')!.fire('click', target({ 'data-copy-title': 'fav:' + legacy.id }))
    const jump = requests.find((r) => r.method === 'sessions.jumpHistory')
    assert.equal((jump?.params as any).title, fixtureFavorite.title)
  })

  it('more menu has no add or edit note action', async () => {
    const { els } = await loadPanel([legacy])
    await els.get('list')!.fire('click', target({ 'data-menu-open': 'fav:' + legacy.id }))
    const menu = els.get('menuHost')!.innerHTML
    assert.doesNotMatch(menu, /备注|data-menu-act="note"/)
    assert.match(menu, /data-menu-act="pin"/)
  })

  it('search does not match note text or plugin-only titles', async () => {
    const { els } = await loadPanel([legacy])
    const input = els.get('searchInput')!
    for (const q of ['旧备注', '插件里的改名']) {
      input.value = q
      await input.fire('input', {})
      assert.doesNotMatch(els.get('list')!.innerHTML, /<article class="card">/)
    }
  })
})

describe('panel multi-word search', () => {
  const now = Date.now()
  const hist = (id: string, agent: string, title: string, ago: number, snippet: string | null = null) => ({
    favoriteId: 'local::' + agent + '::' + id,
    hostKey: 'local',
    hostLabel: '本机',
    agent,
    sessionId: id,
    title,
    snippet,
    sourceKind: 'history',
    state: 'history',
    messageCount: 4,
    turnCount: 2,
    updatedAt: now - ago,
  })
  const letter = hist('letter', 'codex', 'GPT 旅行2031计划书', 86_400_000)
  const noise = hist('noise', 'claude', '代理测速记录', 1_000, '换成 GPT 模型后速度变化')
  const half = hist('half', 'claude', '旅行2031 的预算', 2_000)
  const titles = (listHtml: string) =>
    [...listHtml.matchAll(/<span class="card-title-text">([^<]*)<\/span>/g)].map((m) => m[1])

  async function historyPanel(searchResults: unknown[]) {
    const run = await loadPanel([], { historySessions: [noise, half, letter], searchResults })
    await run.els.get('viewTabs')!.fire('click', target({ 'data-view': 'history' }))
    return run
  }

  it('instant filter needs every word, in any order and case, with title hits first', async () => {
    const { els } = await historyPanel([])
    const input = els.get('searchInput')!
    for (const q of ['GPT 旅行2031', 'gpt 旅行2031', '旅行2031 GPT', 'ＧＰＴ 旅行２０３１']) {
      input.value = q
      await input.fire('input', {})
      assert.deepEqual(titles(els.get('list')!.innerHTML), ['GPT 旅行2031计划书'], q)
    }
    input.value = '旅行2031'
    await input.fire('input', {})
    assert.deepEqual(titles(els.get('list')!.innerHTML).sort(), ['GPT 旅行2031计划书', '旅行2031 的预算'].sort())
  })

  it('collapses and reopens a history group during search and keeps its state when results arrive', async () => {
    const { els, requests } = await historyPanel([letter, half])
    const input = els.get('searchInput')!
    const list = els.get('list')!
    const toggleCodex = (expanded: boolean) => list.fire('click', target({
      'data-toggle-agent-group': 'codex',
      'aria-expanded': String(expanded),
    }))

    input.value = '旅行2031'
    await input.fire('input', {})
    assert.match(list.innerHTML, /data-toggle-agent-group="codex" aria-expanded="true"/)
    await toggleCodex(true)
    assert.match(list.innerHTML, /data-toggle-agent-group="codex" aria-expanded="false"/)
    assert.deepEqual(titles(list.innerHTML), [half.title])

    await new Promise((r) => setTimeout(r, 320))
    assert.equal(requests.filter((r) => r.method === 'sessions.search').length, 1)
    assert.deepEqual(titles(list.innerHTML), [half.title])
    await toggleCodex(false)
    assert.deepEqual(titles(list.innerHTML).sort(), [letter.title, half.title].sort())

    input.value = '计划书'
    await input.fire('input', {})
    assert.deepEqual(titles(list.innerHTML), [letter.title])
    await toggleCodex(true)
    assert.deepEqual(titles(list.innerHTML), [])
    await els.get('searchClear')!.fire('click', {})
    assert.match(list.innerHTML, /data-toggle-agent-group="claude" aria-expanded="false"/)
    assert.deepEqual(titles(list.innerHTML), [])
  })

  it('keeps favorite search results as ungrouped cards', async () => {
    const { els } = await loadPanel([fixtureFavorite])
    const input = els.get('searchInput')!
    const list = els.get('list')!
    input.value = '登录'
    await input.fire('input', {})
    assert.deepEqual(titles(list.innerHTML), [fixtureFavorite.title])
    assert.doesNotMatch(list.innerHTML, /data-toggle-agent-group/)
  })

  it('full-store results keep the ranked order, so the title hit leads even from an older agent group', async () => {
    const bodyHit = hist('body', 'claude', '周报整理', 500)
    const { els, requests } = await historyPanel([letter, bodyHit])
    const input = els.get('searchInput')!
    input.value = 'GPT 旅行2031'
    await input.fire('input', {})
    await new Promise((r) => setTimeout(r, 320))
    assert.equal(requests.filter((r) => r.method === 'sessions.search').length, 1)
    assert.deepEqual(titles(els.get('list')!.innerHTML), ['GPT 旅行2031计划书', '周报整理'])
  })
})

describe('panel tabs and token stats view', () => {
  const now = Date.now()
  const makeHist = (
    id: string,
    hostKey: string,
    hostLabel: string,
    agent: string,
    title: string,
    ago: number,
  ) => ({
    favoriteId: `${hostKey}::${agent}::${id}`,
    hostKey,
    hostLabel,
    envSelector: hostKey === 'local' ? null : hostLabel,
    agent,
    sessionId: id,
    title,
    workspaceName: 'demo-app',
    sourceKind: 'history',
    state: 'history',
    messageCount: 10,
    turnCount: 5,
    updatedAt: now - ago,
  })

  const sBig = makeHist('s-big', 'local', '本机 Mac', 'codex', '架构重构与压测', 1_000)
  const sSmall = makeHist('s-small', 'local', '本机 Mac', 'codex', '修复小图标偏移', 2_000)
  const sRemote = makeHist('s-rem', 'env:remote-1', 'RemoteBox', 'claude', '远程构建脚本排查', 3_000)
  const sNoData = makeHist('s-none', 'local', '本机 Mac', 'codebuddy', '早期无用量记录会话', 4_000)
  const sCodexNoData = makeHist('s-cx-none', 'local', '本机 Mac', 'codex', '未产生回复的探针', 4_500)
  const sPi = makeHist('s-pi', 'env:remote-1', 'RemoteBox', 'pi', 'Pi 单次任务', 5_000)

  const makeUsage = (nci: number, cw: number, cr: number, out: number) => {
    const inputTokens = nci + cw
    const totalTokens = inputTokens + cr + out
    const denom = inputTokens + cr
    return {
      nonCachedInputTokens: nci,
      cacheWriteTokens: cw,
      cacheReadTokens: cr,
      outputTokens: out,
      inputTokens,
      totalTokens,
      cacheHitRate: denom > 0 ? cr / denom : null,
    }
  }

  const usageEntry = (
    favoriteId: string,
    agent: string,
    nci: number,
    cw: number,
    cr: number,
    out: number,
  ) => {
    const usage = makeUsage(nci, cw, cr, out)
    return {
      favoriteId,
      hasData: true,
      usage,
      byAgent: { [agent]: usage },
    }
  }

  const tokenStats = {
    [sBig.favoriteId]: usageEntry(sBig.favoriteId, 'codex', 10_000_000, 0, 190_000_000, 2_000_000),
    [sSmall.favoriteId]: usageEntry(sSmall.favoriteId, 'codex', 400_000, 0, 3_000_000, 100_000),
    [sRemote.favoriteId]: usageEntry(sRemote.favoriteId, 'claude', 100_000, 900_000, 49_000_000, 500_000),
    [sNoData.favoriteId]: { favoriteId: sNoData.favoriteId, hasData: false, usage: null },
    [sCodexNoData.favoriteId]: { favoriteId: sCodexNoData.favoriteId, hasData: false, usage: null },
    [sPi.favoriteId]: usageEntry(sPi.favoriteId, 'pi', 50_000_000, 0, 0, 0),
  }

  const tokenUnlisted = {
    'local::codex': {
      hostKey: 'local',
      agent: 'codex',
      usage: makeUsage(4_000_000, 0, 95_000_000, 1_000_000),
      fileCount: 12,
    },
    'env:remote-1::pi': {
      hostKey: 'env:remote-1',
      agent: 'pi',
      usage: makeUsage(10_000_000, 0, 0, 0),
      fileCount: 1,
    },
  }

  const hosts = [
    { key: 'local', label: '本机 Mac', kind: 'local', online: true },
    { key: 'env:remote-1', label: 'RemoteBox', kind: 'environment', envSelector: 'RemoteBox', online: true },
  ]

  const titles = (listHtml: string) =>
    [...listHtml.matchAll(/<span class="card-title-text">([^<]*)<\/span>/g)].map((m) => m[1])

  it('renders exactly three tabs in order (已收藏 / 历史会话 / 统计) without 活跃会话', async () => {
    const { els } = await loadPanel([], { hosts, historySessions: [sBig, sRemote] })
    const tabLabels = [...els.get('viewTabs')!.innerHTML.matchAll(/data-view="([^"]+)"><span>([^<]+)<\/span>/g)].map(
      (m) => [m[1], m[2]],
    )
    assert.deepEqual(tabLabels, [
      ['favorites', '已收藏'],
      ['history', '历史会话'],
      ['stats', '统计'],
    ])
    assert.doesNotMatch(els.get('viewTabs')!.innerHTML, /活跃会话/)
    assert.doesNotMatch(els.get('list')!.innerHTML, /查看活跃会话/)
    assert.match(els.get('list')!.innerHTML, /⌘⇧D/)
  })

  it('shows 2-decimal top grand total, 4-decimal subtotals, M below 0.01 B, unlisted 其他 rows, no-data note, and hides Pi', async () => {
    const { els, requests } = await loadPanel([], {
      hosts,
      historySessions: [sBig, sSmall, sRemote, sNoData, sCodexNoData, sPi],
      tokenStats,
      tokenUnlisted,
    })
    await els.get('viewTabs')!.fire('click', target({ 'data-view': 'stats' }))
    await new Promise((r) => setTimeout(r, 0))

    assert.equal(requests.filter((r) => r.method === 'stats.get').length, 1)
    const listEl = els.get('list')!

    // Grand total = 202M + 3.5M + 100M (codex unlisted) + 50.5M (claude) = 356M = 0.36 B (Pi excluded!)
    assert.match(
      listEl.innerHTML,
      /<span class="stats-total num" title="总计：356,000,000 tokens[^"]*">0\.36 B<\/span>/,
    )
    assert.match(listEl.innerHTML, />3 个历史会话</)
    // Output = 2M + 0.1M + 1M + 0.5M = 3.6M -> below 0.01 B -> "3.60 M"
    assert.match(listEl.innerHTML, />3\.60 M</)

    // Pi must never appear in stats groups or rows
    const groupOrder = [...listEl.innerHTML.matchAll(/data-toggle-stats-group="([^"]+)"/g)].map((m) => m[1])
    assert.deepEqual(groupOrder, ['codex', 'claude', 'codebuddy'])
    assert.doesNotMatch(listEl.innerHTML, /Pi 单次任务/)
    // Subtotals keep 4 decimals: codex = 305.5M -> 0.3055 B; claude = 50.5M -> 0.0505 B
    assert.match(listEl.innerHTML, /0\.3055 B/)
    assert.match(listEl.innerHTML, /0\.0505 B/)
    // No-data sessions appear as small text on agent subtotals, never as individual cards
    assert.match(listEl.innerHTML, /1 个会话无 token 记录/)
    assert.doesNotMatch(listEl.innerHTML, /早期无用量记录会话/)
    assert.doesNotMatch(listEl.innerHTML, /未产生回复的探针/)

    // Expand codex group -> desc order: sBig (0.2020 B), sSmall (3.50 M), plus 其他 (0.1000 B, 12 份记录)
    await listEl.fire('click', target({ 'data-toggle-stats-group': 'codex', 'aria-expanded': 'false' }))
    assert.deepEqual(titles(listEl.innerHTML), ['架构重构与压测', '修复小图标偏移'])
    assert.match(listEl.innerHTML, /0\.2020 B/)
    assert.match(listEl.innerHTML, /3\.50 M/)
    assert.match(listEl.innerHTML, /其他（worker、自动化、已归档等，未在历史中列出）/)
    assert.match(listEl.innerHTML, /0\.1000 B/)
    assert.match(listEl.innerHTML, /12 份记录/)

    // Switch sort to asc inside agent groups -> groups flip to claude, codex, codebuddy; codex items flip to sSmall, sBig
    await listEl.fire('click', target({ 'data-stats-sort': 'asc' }))
    const ascGroupOrder = [...listEl.innerHTML.matchAll(/data-toggle-stats-group="([^"]+)"/g)].map((m) => m[1])
    assert.deepEqual(ascGroupOrder, ['claude', 'codex', 'codebuddy'])
    assert.deepEqual(titles(listEl.innerHTML), ['修复小图标偏移', '架构重构与压测'])

    // Switch to flat (不分组) asc -> only sessions with data (no-data hidden into 2-session strip, Pi hidden) + unlisted row
    await listEl.fire('click', target({ 'data-stats-group': 'flat' }))
    assert.deepEqual(titles(listEl.innerHTML), [
      '修复小图标偏移',
      '远程构建脚本排查',
      '架构重构与压测',
    ])
    assert.match(listEl.innerHTML, /2 个会话无 token 记录/)
    assert.match(listEl.innerHTML, /其他（worker、自动化、已归档等，未在历史中列出）/)
    assert.doesNotMatch(listEl.innerHTML, /早期无用量记录会话/)

    // Switch flat to desc -> big -> remote -> small
    await listEl.fire('click', target({ 'data-stats-sort': 'desc' }))
    assert.deepEqual(titles(listEl.innerHTML), [
      '架构重构与压测',
      '远程构建脚本排查',
      '修复小图标偏移',
    ])

    // Clicking a stats card triggers the exact same sessions.jumpHistory request as history cards
    await listEl.fire('click', target({ 'data-copy-title': 'stats:' + sRemote.favoriteId }))
    const jump = requests.find((r) => r.method === 'sessions.jumpHistory')
    assert.equal((jump?.params as any)?.title, sRemote.title)
    assert.equal((jump?.params as any)?.hostKey, 'env:remote-1')

    // Host switch to RemoteBox scopes totals to RemoteBox only (0.05 B top total, 0.0505 B card, Pi excluded)
    await els.get('serverBar')!.fire('click', target({ 'data-host': 'env:remote-1' }))
    assert.match(listEl.innerHTML, />0\.05 B</)
    assert.match(listEl.innerHTML, /0\.0505 B/)
    assert.deepEqual(titles(listEl.innerHTML), ['远程构建脚本排查'])
    assert.doesNotMatch(listEl.innerHTML, /其他（worker、自动化、已归档等，未在历史中列出）/)
  })

  it('按模型 shows one row per model that adds up to the total, and follows host and sort', async () => {
    const withModels = {
      [sBig.favoriteId]: {
        ...tokenStats[sBig.favoriteId],
        byModel: { 'gpt:sol': [10_000_000, 0, 150_000_000, 1_500_000], 'gpt:luna': [0, 0, 40_000_000, 500_000] },
      },
      [sSmall.favoriteId]: { ...tokenStats[sSmall.favoriteId], byModel: { 'gpt:luna': [400_000, 0, 3_000_000, 100_000] } },
      [sRemote.favoriteId]: {
        ...tokenStats[sRemote.favoriteId],
        byModel: { 'claude:opus': [100_000, 900_000, 49_000_000, 500_000] },
      },
    }
    const modelFamilies = {
      'gpt:sol': { label: 'GPT Sol', recognized: true, rawByHost: { local: ['gpt-6-sol', 'gpt-5.6-sol'] } },
      'gpt:luna': { label: 'GPT Luna', recognized: true, rawByHost: { local: ['gpt-6-luna'] } },
      'claude:opus': { label: 'Claude Opus', recognized: true, rawByHost: { 'env:remote-1': ['claude-opus-5-5'] } },
    }
    const creditUsage = (totalTokens: number) => ({ totalTokens })
    const workbuddyCredits = {
      all: {
        credits: 12.5,
        regions: [
          { id: 'cn', label: '国内版', credits: 10, per1000: { input: 8_000_000, cache: 190_000_000, output: 2_000_000, total: 200_000_000 }, rows: [] },
          { id: 'global', label: '国际版', credits: 2.5, per1000: { input: 8_000_000, cache: 890_000_000, output: 2_000_000, total: 900_000_000 }, rows: [] },
        ],
        freeUsage: creditUsage(30_000_000),
        unrecordedUsage: creditUsage(0),
      },
    }
    const { els } = await loadPanel([], {
      hosts,
      // sNoData's usage all went through the Codex CLI, so it is not a session without records
      historySessions: [sBig, sSmall, sRemote, sNoData],
      tokenStats: {
        ...withModels,
        [sNoData.favoriteId]: { favoriteId: sNoData.favoriteId, hasData: false, usage: null, forwardedOnly: true },
      },
      tokenUnlisted,
      modelFamilies,
      workbuddyCredits,
      forwarded: { 'local::codex': { hostKey: 'local', agent: 'codex', totalTokens: 14_000_000 } },
    })
    await els.get('viewTabs')!.fire('click', target({ 'data-view': 'stats' }))
    await new Promise((r) => setTimeout(r, 0))
    const listEl = els.get('list')!
    const groupModes = () => [...listEl.innerHTML.matchAll(/data-stats-group="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]])
    assert.deepEqual(groupModes(), [['flat', '不分组'], ['agent', '按智能体'], ['model', '按模型']])

    assert.match(listEl.innerHTML, /WorkBuddy 每 1000 积分/)
    assert.match(listEl.innerHTML, /data-credit-region="cn"[\s\S]*?国内版<[\s\S]*?≈ 0\.2000 B[\s\S]*?data-credit-region="global"[\s\S]*?国际版<[\s\S]*?≈ 0\.9000 B/)
    assert.match(listEl.innerHTML, /国内版 10\.00、国际版 2\.50 积分/)
    assert.match(listEl.innerHTML, /免费 0\.0300 B 不计入/)

    assert.doesNotMatch(listEl.innerHTML, /个会话无 token 记录/)
    assert.match(listEl.innerHTML, /经 Codex 转发 14\.00 M，已计入 Codex/)

    await listEl.fire('click', target({ 'data-stats-group': 'model' }))
    assert.doesNotMatch(listEl.innerHTML, /经 Codex 转发/)
    const rows = () =>
      [...listEl.innerHTML.matchAll(/data-stats-model="([^"]*)"[\s\S]*?总计：([\d,]+) tokens/g)].map(
        (m) => [m[1], Number(m[2].replaceAll(',', ''))] as const,
      )
    // The codex unlisted bucket (100M) has no model data, so it lands in the row without a model
    assert.deepEqual(rows(), [
      ['gpt:sol', 161_500_000],
      ['unnamed:', 100_000_000],
      ['claude:opus', 50_500_000],
      ['gpt:luna', 44_000_000],
    ])
    assert.equal(rows().reduce((a, r) => a + r[1], 0), 356_000_000)
    assert.match(listEl.innerHTML, /未记录模型/)
    assert.match(listEl.innerHTML, /包含：gpt-5\.6-sol、gpt-6-sol/)
    assert.deepEqual(titles(listEl.innerHTML), [], 'the model view lists no sessions')
    assert.doesNotMatch(listEl.innerHTML, /data-toggle-stats-group/)

    await listEl.fire('click', target({ 'data-stats-sort': 'asc' }))
    assert.deepEqual(rows().map((r) => r[0]), ['gpt:luna', 'claude:opus', 'unnamed:', 'gpt:sol'])

    await els.get('serverBar')!.fire('click', target({ 'data-host': 'env:remote-1' }))
    assert.deepEqual(rows(), [['claude:opus', 50_500_000]])
    assert.doesNotMatch(listEl.innerHTML, /WorkBuddy 每 1000 积分/, 'a host without WorkBuddy usage has no card')
  })
})

describe('panel folders', () => {
  const second = {
    ...fixtureFavorite,
    id: 'local::claude::demo-session-002',
    sessionId: 'demo-session-002',
    agent: 'claude',
    title: '示例会话：整理报表',
  }
  const remote = { ...second, id: 'demo-host::claude::demo-003', sessionId: 'demo-003', hostKey: 'demo-host', title: '示例会话：服务器任务' }
  const folder = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    icon: 'Layers',
    color: null,
    folded: false,
    pinned: false,
    keys: [],
    ...extra,
  })
  const order = (listHtml: string) => [...listHtml.matchAll(/data-(?:folder|favorite)="([^"]+)"/g)].map((m) => m[1])

  it('lists pinned folders, pinned sessions, folders with their sessions, then the rest', async () => {
    const pinnedLoose = { ...second, id: 'local::claude::demo-pinned', pinned: true }
    const { els } = await loadPanel([fixtureFavorite, pinnedLoose, second], {
      folders: [
        folder('f-top', '置顶夹', { pinned: true }),
        folder('f-work', '示例夹', { keys: [second.id] }),
      ],
    })
    const list = els.get('list')!.innerHTML
    assert.deepEqual(order(list), ['f-top', pinnedLoose.id, 'f-work', second.id, fixtureFavorite.id])
    assert.match(list, /1 个会话/)
    assert.match(list, /data-folder-add="f-top"[\s\S]*?添加会话/)
  })

  it('hides the sessions of a folded folder, and opens it while searching', async () => {
    const { els } = await loadPanel([fixtureFavorite, second], {
      folders: [folder('f-work', '示例夹', { keys: [second.id], folded: true }), folder('f-empty', '空夹')],
    })
    assert.doesNotMatch(els.get('list')!.innerHTML, /整理报表/)
    const input = els.get('searchInput')!
    input.value = '报表'
    await input.fire('input', {})
    assert.deepEqual(order(els.get('list')!.innerHTML), ['f-work', second.id])
  })

  it('hides a folder whose sessions are all on another server, but keeps an empty one', async () => {
    const { els } = await loadPanel([fixtureFavorite, remote], {
      hosts: [
        { key: 'local', label: '本机', kind: 'local', online: true },
        { key: 'demo-host', label: '示例服务器', kind: 'remote', online: true },
      ],
      folders: [folder('f-remote', '服务器夹', { keys: [remote.id] }), folder('f-empty', '空夹')],
    })
    assert.deepEqual(order(els.get('list')!.innerHTML), ['f-remote', remote.id, 'f-empty', fixtureFavorite.id])
    await els.get('serverBar')!.fire('click', target({ 'data-host': 'local' }))
    assert.deepEqual(order(els.get('list')!.innerHTML), ['f-empty', fixtureFavorite.id])
  })

  it('saves folding, and moves a session from its more menu', async () => {
    const { els, requests } = await loadPanel([fixtureFavorite, second], {
      folders: [folder('f-work', '示例夹', { keys: [second.id] })],
    })
    await els.get('list')!.fire('click', target({ 'data-folder-row': 'f-work' }))
    await els.get('list')!.fire('click', target({ 'data-menu-open': 'fav:' + fixtureFavorite.id }))
    await els.get('menuHost')!.fire('click', target({ 'data-menu-act': 'move' }))
    const menu = els.get('menuHost')!.innerHTML
    assert.match(menu, /新建文件夹[\s\S]*?示例夹/)
    assert.doesNotMatch(menu, /无文件夹/)
    await els.get('menuHost')!.fire('click', target({ 'data-menu-act': 'move-to', 'data-folder-id': 'f-work' }))
    assert.deepEqual(
      requests.filter((r) => r.method === 'folders.apply').map((r) => r.params),
      [
        { action: 'fold', id: 'f-work', folded: true },
        { action: 'move', keys: [fixtureFavorite.id], folderId: 'f-work' },
      ],
    )
  })

  it('offers the folder actions in the order of the Bot folders in Orca', async () => {
    const { els } = await loadPanel([fixtureFavorite], { folders: [folder('f-a', '甲'), folder('f-b', '乙')] })
    await els.get('list')!.fire('click', target({ 'data-folder-menu': 'f-a' }))
    const menu = els.get('menuHost')!.innerHTML
    assert.deepEqual(
      [...menu.matchAll(/<span>([^<]+)<\/span>/g)].map((m) => m[1]),
      ['置顶', '添加会话', '更改图标', '重命名文件夹', '上移', '下移', '删除文件夹'],
    )
    assert.match(menu, /data-menu-act="folder-up" disabled/)
    assert.doesNotMatch(menu, /data-menu-act="folder-down" disabled/)
  })
})
