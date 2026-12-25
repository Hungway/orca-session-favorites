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
  extra: { historySessions?: unknown[]; searchResults?: unknown[]; liveSessions?: unknown[] } = {},
) {
  const ids = ['serverBar', 'viewTabs', 'searchInput', 'searchClear', 'refreshBtn', 'list', 'menuHost', 'toast']
  const els = new Map(ids.map((id) => [id, new FakeEl(id)]))
  const requests: Array<{ method: string; params: unknown }> = []
  const snapshot = {
    hosts: [{ key: 'local', label: '本机', kind: 'local', online: true }],
    workspaces: [],
    activeHostKey: 'local',
    favorites,
    liveSessions: extra.liveSessions ?? [],
    historySessions: extra.historySessions ?? [],
    updatedAt: Date.now(),
  }
  const orcaPlugin = {
    on() {},
    async request(method: string, params?: unknown) {
      requests.push({ method, params: params === undefined ? undefined : JSON.parse(JSON.stringify(params)) })
      if (method === 'state.get' || method === 'state.refresh') return snapshot
      if (method === 'sessions.jumpHistory') return { ok: true }
      if (method === 'sessions.search') return { results: extra.searchResults ?? [] }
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
    const botCard = list.split('<article class="card">')[1]
    assert.match(botCard, /class="tag tag-bot"[^>]*>[\s\S]*?<span>示例助手<\/span>/)
    assert.doesNotMatch(botCard, /示例工作区/)
    const input = els.get('searchInput')!
    input.value = '示例助手'
    await input.fire('input', {})
    const filtered = els.get('list')!.innerHTML
    assert.equal(filtered.split('<article class="card">').length - 1, 1)
    assert.match(filtered, /示例 Bot 主聊天/)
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

  it('keeps favorite and active search results as ungrouped cards', async () => {
    const { els } = await loadPanel([fixtureFavorite], { liveSessions: [letter, noise] })
    const input = els.get('searchInput')!
    const list = els.get('list')!
    input.value = '登录'
    await input.fire('input', {})
    assert.deepEqual(titles(list.innerHTML), [fixtureFavorite.title])
    assert.doesNotMatch(list.innerHTML, /data-toggle-agent-group/)

    await els.get('viewTabs')!.fire('click', target({ 'data-view': 'active' }))
    input.value = '计划书'
    await input.fire('input', {})
    assert.deepEqual(titles(list.innerHTML), [letter.title])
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
