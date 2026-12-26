import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import {
  buildHistoryJumpRendererScript,
  extractHostLabelFromAria,
  isAllHostsLabel,
  matchesHistoryHostLabel,
} from '../src/history-jump.ts'

class MockElement {
  tagName: string
  attrs = new Map<string, string>()
  children: MockElement[] = []
  parentElement: MockElement | null = null
  visible = true
  textContent = ''
  events: string[] = []
  focused = false
  onClick?: () => void
  onPointerDown?: () => void

  constructor(tag: string, attrs: Record<string, string> = {}, text = '') {
    this.tagName = tag.toUpperCase()
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k, v)
    }
    this.textContent = text
  }

  get innerText(): string {
    return this.textContent
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this
    this.children.push(child)
    return child
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  getBoundingClientRect() {
    return this.visible ? { width: 100, height: 28 } : { width: 0, height: 0 }
  }

  focus() {
    this.focused = true
  }

  click() {
    this.events.push('click')
    this.onClick?.()
  }

  dispatchEvent(ev: { type: string }) {
    this.events.push(ev.type)
    if (ev.type === 'pointerdown') this.onPointerDown?.()
    return true
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = []
    const walk = (node: MockElement) => {
      for (const c of node.children) {
        if (matchesSimpleSelector(c, selector)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  closest(selector: string): MockElement | null {
    if (matchesSingleSelector(this, selector)) return this
    return this.parentElement?.closest(selector) ?? null
  }
}

class MockHTMLInputElement extends MockElement {
  private _value = ''
  _valueTracker = {
    last: '',
    setValue(v: string) {
      this.last = v
    },
  }
  nativeSetterCalls = 0

  constructor(attrs: Record<string, string> = {}) {
    super('input', attrs)
  }

  get value(): string {
    return this._value
  }

  set value(v: string) {
    this.nativeSetterCalls++
    this._value = String(v)
  }
}

function matchesSingleSelector(el: MockElement, sel: string): boolean {
  const s = sel.trim()
  if (s === 'button') return el.tagName === 'BUTTON'
  if (s === 'input') return el.tagName === 'INPUT'
  if (s === '.ai-vault-session-row') return el.hasAttribute('data-mock-history-row')
  if (s === '[data-testid="ai-vault-session-metadata"]') {
    return el.getAttribute('data-testid') === 'ai-vault-session-metadata'
  }
  if (s === 'button[data-testid="ai-vault-session-resume"]:enabled') {
    return el.getAttribute('data-testid') === 'ai-vault-session-resume' && !el.hasAttribute('disabled')
  }
  if (s === 'button[data-testid="ai-vault-session-jump-original-pane"]:enabled') {
    return el.getAttribute('data-testid') === 'ai-vault-session-jump-original-pane' && !el.hasAttribute('disabled')
  }
  if (s === '[data-tab-id][data-active="true"]') {
    return el.hasAttribute('data-tab-id') && el.getAttribute('data-active') === 'true'
  }
  if (s === '[data-sonner-toast][data-type="error"]') {
    return el.hasAttribute('data-sonner-toast') && el.getAttribute('data-type') === 'error'
  }
  if (s === 'button[data-activity-item-id]') {
    return el.tagName === 'BUTTON' && el.hasAttribute('data-activity-item-id')
  }
  if (s === 'button[data-activity-item-id="vault"]') {
    return el.tagName === 'BUTTON' && el.getAttribute('data-activity-item-id') === 'vault'
  }
  if (s === 'button[role="radio"]') {
    return el.tagName === 'BUTTON' && el.getAttribute('role') === 'radio'
  }
  if (s === '[role="menuitemradio"]') {
    return el.getAttribute('role') === 'menuitemradio'
  }
  if (s === '[role="menuitem"]') {
    return el.getAttribute('role') === 'menuitem'
  }
  return false
}

function matchesSimpleSelector(el: MockElement, selector: string): boolean {
  return selector.split(',').some((part) => matchesSingleSelector(el, part))
}

function createMockOrcaDom(opts: {
  initialTab?: string
  initialHost?: string
  initialScope?: '工作区' | '项目' | '全部'
  hostsInMenu?: string[]
  includeVaultTab?: boolean
  includeBotTabs?: boolean
  includeSearchInput?: boolean
  includeHostSwitcher?: boolean
} = {}) {
  const root = new MockElement('div')
  const header = root.appendChild(new MockElement('div'))
  const panel = root.appendChild(new MockElement('div'))
  const menuPortal = root.appendChild(new MockElement('div'))
  const tabStrip = root.appendChild(new MockElement('div'))

  let activeTab = opts.initialTab ?? 'plugin:demo.favorites/favorites-panel'
  let currentHost = opts.initialHost ?? '本地 Mac'
  let currentScope = opts.initialScope ?? '工作区'
  const menuHosts = opts.hostsInMenu ?? ['本地 Mac', 'RemoteBox', '所有主机']

  const favBtn = header.appendChild(
    new MockElement('button', {
      'data-activity-item-id': 'plugin:demo.favorites/favorites-panel',
      'aria-label': '会话收藏',
    }),
  )
  let vaultBtn: MockElement | null = null
  if (opts.includeVaultTab !== false) {
    vaultBtn = header.appendChild(
      new MockElement('button', {
        'data-activity-item-id': 'vault',
        'aria-label': '智能体',
      }),
    )
  }

  if (opts.includeBotTabs) {
    header.appendChild(
      new MockElement('button', { 'data-activity-item-id': 'bot-chats', 'aria-label': 'Chats' }),
    )
  }

  let hostTrigger: MockElement | null = null
  if (opts.includeHostSwitcher !== false) {
    hostTrigger = panel.appendChild(
      new MockElement(
        'button',
        {
          'data-slot': 'dropdown-menu-trigger',
          'aria-label': `会话历史主机：${currentHost}`,
          'aria-expanded': 'false',
        },
        currentHost,
      ),
    )
  }

  const scopeWrap = panel.appendChild(new MockElement('div'))
  const scopeButtons = (['工作区', '项目', '全部'] as const).map((label) => {
    const btn = scopeWrap.appendChild(
      new MockElement(
        'button',
        {
          role: 'radio',
          'data-slot': 'toggle-group-item',
          title: label,
          'data-state': currentScope === label ? 'on' : 'off',
        },
        label,
      ),
    )
    btn.onClick = () => {
      currentScope = label
      for (const b of scopeButtons) {
        b.setAttribute('data-state', b.textContent === currentScope ? 'on' : 'off')
      }
    }
    return btn
  })

  let searchInput: MockHTMLInputElement | null = null
  if (opts.includeSearchInput !== false) {
    searchInput = new MockHTMLInputElement({
      'aria-label': '搜索会话',
      placeholder: '搜索会话',
    })
    panel.appendChild(searchInput)
  }

  const syncVisibility = () => {
    const inVault = activeTab === 'vault'
    favBtn.setAttribute('aria-current', activeTab === 'plugin:demo.favorites/favorites-panel' ? 'page' : '')
    if (vaultBtn) vaultBtn.setAttribute('aria-current', inVault ? 'page' : '')
    if (hostTrigger) hostTrigger.visible = inVault
    for (const b of scopeButtons) b.visible = inVault
    if (searchInput) searchInput.visible = inVault
  }

  favBtn.onClick = () => {
    activeTab = 'plugin:demo.favorites/favorites-panel'
    syncVisibility()
  }
  if (vaultBtn) {
    vaultBtn.onClick = () => {
      activeTab = 'vault'
      syncVisibility()
    }
  }

  const closeMenu = () => {
    menuPortal.children = []
    if (hostTrigger) hostTrigger.setAttribute('aria-expanded', 'false')
  }

  if (hostTrigger) {
    hostTrigger.onPointerDown = () => {
      menuPortal.children = []
      hostTrigger!.setAttribute('aria-expanded', 'true')
      for (const h of menuHosts) {
        const item = menuPortal.appendChild(
          new MockElement(
            'div',
            {
              role: 'menuitemradio',
              'aria-checked': h === currentHost ? 'true' : 'false',
            },
            h,
          ),
        )
        item.onClick = () => {
          currentHost = h
          hostTrigger!.setAttribute('aria-label', `会话历史主机：${currentHost}`)
          hostTrigger!.textContent = currentHost
          closeMenu()
        }
      }
    }
  }

  syncVisibility()

  const document = {
    querySelector: (s: string) => root.querySelector(s),
    querySelectorAll: (s: string) => root.querySelectorAll(s),
    dispatchEvent: (ev: { type: string; key?: string }) => {
      if (ev.type === 'keydown' && ev.key === 'Escape') closeMenu()
      return true
    },
  }

  class MockEvent {
    type: string
    bubbles: boolean
    key?: string
    constructor(type: string, init: { bubbles?: boolean; key?: string } = {}) {
      this.type = type
      this.bubbles = Boolean(init.bubbles)
      this.key = init.key
    }
  }

  const windowObj = {
    HTMLInputElement: MockHTMLInputElement,
  }

  const runScript = async (script: string) => {
    const ctx = vm.createContext({
      document,
      window: windowObj,
      Event: MockEvent,
      PointerEvent: MockEvent,
      MouseEvent: MockEvent,
      KeyboardEvent: MockEvent,
      setTimeout,
      clearTimeout,
      Date,
      Promise,
    })
    return await vm.runInContext(script, ctx)
  }

  return {
    runScript,
    /** Shows `id` as the active tab, as Orca does once a session is open. */
    openTab(id: string) {
      for (const t of tabStrip.children) t.setAttribute('data-active', 'false')
      tabStrip.appendChild(new MockElement('div', { 'data-tab-id': id, 'data-active': 'true' }))
    },
    showError(text: string) {
      root.appendChild(new MockElement('li', { 'data-sonner-toast': '', 'data-type': 'error' }, text))
    },
    addNativeCard(
      sessionId: string,
      executionHostId = 'local',
      card: { chatId?: string; action?: 'resume' | 'jump-original-pane' } = {},
    ) {
      const row = panel.appendChild(new MockElement('div', { 'data-mock-history-row': '' }))
      const meta = row.appendChild(new MockElement('div', { 'data-testid': 'ai-vault-session-metadata' }))
      Object.assign(meta, {
        __reactFiber$fixture: {
          memoizedProps: {
            session: {
              id: sessionId,
              agent: 'claude',
              sessionId,
              executionHostId,
              ...(card.chatId ? { structuredSession: { sessionId: card.chatId } } : {}),
            },
          },
        },
      })
      return row.appendChild(
        new MockElement('button', { 'data-testid': `ai-vault-session-${card.action ?? 'resume'}` }),
      )
    },
    getState: () => ({
      activeTab,
      currentHost,
      currentScope,
      searchValue: searchInput?.value ?? null,
      searchEvents: searchInput?.events ?? [],
      nativeSetterCalls: searchInput?.nativeSetterCalls ?? 0,
      menuOpen: menuPortal.children.length > 0,
    }),
  }
}

describe('history jump host matching & renderer automation', () => {
  it('extracts and matches local and remote host labels generically', () => {
    assert.equal(extractHostLabelFromAria('会话历史主机：本地 Mac'), '本地 Mac')
    assert.equal(extractHostLabelFromAria('会话历史主机：RemoteBox'), 'RemoteBox')
    assert.equal(extractHostLabelFromAria('Session history host: Local Mac'), 'Local Mac')
    assert.equal(isAllHostsLabel('所有主机'), true)
    assert.equal(isAllHostsLabel('All hosts'), true)

    assert.equal(matchesHistoryHostLabel('本地 Mac', { hostKey: 'local' }), true)
    assert.equal(matchesHistoryHostLabel('Local Mac', { hostKey: 'local' }), true)
    assert.equal(matchesHistoryHostLabel('所有主机', { hostKey: 'local' }), false)
    assert.equal(matchesHistoryHostLabel('RemoteBox', { hostKey: 'local' }), false)

    assert.equal(
      matchesHistoryHostLabel('RemoteBox', {
        hostKey: 'env:node-1',
        hostLabel: 'RemoteBox',
        envSelector: 'RemoteBox',
      }),
      true,
    )
    assert.equal(
      matchesHistoryHostLabel('本地 Mac', {
        hostKey: 'env:node-1',
        hostLabel: 'RemoteBox',
        envSelector: 'RemoteBox',
      }),
      false,
    )
  })

  it('switches to Agent History, selects All scope, and sets React input value for local session', async () => {
    const dom = createMockOrcaDom({ initialHost: '本地 Mac', initialScope: '工作区' })
    const exactTitle = '排查构建缓存与依赖冲突（完整原标题）'
    const script = buildHistoryJumpRendererScript({
      title: exactTitle,
      hostKey: 'local',
      hostLabel: '本机 Mac',
    })
    const res = await dom.runScript(script)
    assert.equal(res.ok, true)
    assert.equal(res.hostSwitched, false)
    assert.equal(res.scopeSwitched, true)

    const st = dom.getState()
    assert.equal(st.activeTab, 'vault')
    assert.equal(st.currentHost, '本地 Mac')
    assert.equal(st.currentScope, '全部')
    assert.equal(st.searchValue, exactTitle)
    assert.ok(st.nativeSetterCalls >= 1)
    assert.ok(st.searchEvents.includes('input'))
  })

  it('switches host dropdown to matching remote server before setting scope and search query', async () => {
    const dom = createMockOrcaDom({
      initialHost: '本地 Mac',
      initialScope: '项目',
      hostsInMenu: ['本地 Mac', 'RemoteBox', '所有主机'],
    })
    const script = buildHistoryJumpRendererScript({
      title: 'Remote deploy audit',
      hostKey: 'env:remote-1',
      hostLabel: 'RemoteBox',
      envSelector: 'RemoteBox',
    })
    const res = await dom.runScript(script)
    assert.equal(res.ok, true)
    assert.equal(res.hostSwitched, true)
    assert.equal(res.scopeSwitched, true)

    const st = dom.getState()
    assert.equal(st.activeTab, 'vault')
    assert.equal(st.currentHost, 'RemoteBox')
    assert.equal(st.currentScope, '全部')
    assert.equal(st.searchValue, 'Remote deploy audit')
    assert.equal(st.menuOpen, false)
  })

  const openRequest = (sessionIds: string[]) =>
    buildHistoryJumpRendererScript({ title: '同名的示例会话', hostKey: 'local', openNative: true, sessionIds })

  it('opens only the exact native session on the requested host', async () => {
    const dom = createMockOrcaDom()
    const wrongId = dom.addNativeCard('other-demo-id')
    const wrongHost = dom.addNativeCard('demo-id', 'runtime:demo')
    const target = dom.addNativeCard('demo-id')
    target.onClick = () => dom.openTab('demo-terminal-tab')
    const res = await dom.runScript(openRequest(['demo-id']))
    assert.equal(res.opened, true)
    assert.deepEqual(target.events, ['click'])
    assert.deepEqual(wrongId.events, [])
    assert.deepEqual(wrongHost.events, [])
  })

  it('waits for the tab of the clicked chat, not for any other tab that becomes active', async () => {
    const dom = createMockOrcaDom()
    const target = dom.addNativeCard('native-id', 'local', { chatId: 'demo-chat' })
    target.onClick = () => {
      dom.openTab('demo-terminal-tab')
      setTimeout(() => dom.openTab('structured-agent-session-demo-chat'), 250)
    }
    const startedAt = Date.now()
    const res = await dom.runScript(openRequest(['demo-chat']))
    assert.equal(res.opened, true)
    assert.ok(Date.now() - startedAt >= 250)
  })

  it('reports the error Orca shows instead of claiming the session is open', async () => {
    const dom = createMockOrcaDom()
    dom.showError('之前的无关提示')
    const target = dom.addNativeCard('native-id', 'local', { chatId: 'demo-chat' })
    target.onClick = () => dom.showError('项目已从 Orca 中移除\n知道了')
    const res = await dom.runScript(openRequest(['demo-chat']))
    assert.equal(res.ok, true)
    assert.equal(res.opened, false)
    assert.equal(res.openError, '项目已从 Orca 中移除')
    assert.equal(dom.getState().searchValue, '同名的示例会话')
  })

  it('goes to a session that is already open and leaves the search alone when no card matches', async () => {
    const open = createMockOrcaDom()
    const pane = open.addNativeCard('demo-id', 'local', { action: 'jump-original-pane' })
    assert.equal((await open.runScript(openRequest(['demo-id']))).opened, true)
    assert.deepEqual(pane.events, ['click'])

    const none = createMockOrcaDom()
    const other = none.addNativeCard('other-demo-id')
    const res = await none.runScript(openRequest(['demo-id']))
    assert.equal(res.ok, true)
    assert.equal(res.opened, undefined)
    assert.deepEqual(other.events, [])
  })

  it('restores Favorites tab and fails silently when remote host is unavailable in dropdown', async () => {
    const dom = createMockOrcaDom({
      initialHost: '本地 Mac',
      hostsInMenu: ['本地 Mac', '所有主机'],
    })
    const script = buildHistoryJumpRendererScript({
      title: 'Missing host session',
      hostKey: 'env:remote-missing',
      hostLabel: 'MissingBox',
      envSelector: 'MissingBox',
    })
    const res = await dom.runScript(script)
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'target-host-not-found')

    const st = dom.getState()
    assert.equal(st.activeTab, 'plugin:demo.favorites/favorites-panel')
    assert.equal(st.menuOpen, false)
  })

  it('fails silently and restores tab when search input or vault tab is missing', async () => {
    const noInputDom = createMockOrcaDom({ includeSearchInput: false })
    const r1 = await noInputDom.runScript(
      buildHistoryJumpRendererScript({ title: 'Demo', hostKey: 'local' }),
    )
    assert.equal(r1.ok, false)
    assert.equal(r1.reason, 'search-input-not-found')
    assert.equal(noInputDom.getState().activeTab, 'plugin:demo.favorites/favorites-panel')

    const noVaultDom = createMockOrcaDom({ includeVaultTab: false })
    const r2 = await noVaultDom.runScript(
      buildHistoryJumpRendererScript({ title: 'Demo', hostKey: 'local' }),
    )
    assert.equal(r2.ok, false)
    assert.equal(r2.reason, 'vault-tab-not-found')
  })

  it('reports the Bot page, which has no session history tab, without leaving Favorites', async () => {
    const dom = createMockOrcaDom({ includeVaultTab: false, includeBotTabs: true })
    const res = await dom.runScript(
      buildHistoryJumpRendererScript({ title: 'Demo', hostKey: 'local' }),
    )
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'bot-page')
    assert.equal(dom.getState().activeTab, 'plugin:demo.favorites/favorites-panel')
  })
})
