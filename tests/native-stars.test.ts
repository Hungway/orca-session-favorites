import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import {
  buildApplyScript,
  buildMainInstallExpression,
  buildStarIndex,
  cardSessionOf,
  NativeStarBridge,
  resolveCardIndex,
  STAR_CLASS,
  type StarPayload,
} from '../src/native-stars.ts'
import { buildFavoriteId, groupHistorySessionId } from '../src/model.ts'
import type { FavoriteItem, SessionRecord } from '../src/types.ts'

function rec(o: Partial<SessionRecord> & { sessionId: string }): SessionRecord {
  const hostKey = o.hostKey ?? 'local'
  const agent = o.agent ?? 'codex'
  return {
    favoriteId: buildFavoriteId(hostKey, agent, o.sessionId),
    hostKey,
    hostLabel: hostKey === 'local' ? '本机' : '远程',
    envSelector: null,
    orcaSessionId: null,
    terminalId: null,
    sourceKind: 'history',
    agent,
    title: '示例会话',
    workspaceId: null,
    workspaceName: null,
    cwd: null,
    branch: null,
    snippet: null,
    state: 'history',
    running: false,
    messageCount: 4,
    updatedAt: 1_700_000_000_000,
    ...o,
  }
}

function fav(r: SessionRecord): FavoriteItem {
  return {
    id: r.favoriteId,
    hostKey: r.hostKey,
    hostLabel: r.hostLabel,
    envSelector: null,
    sessionId: r.sessionId,
    orcaSessionId: r.orcaSessionId,
    resumableSessionId: r.resumableSessionId ?? null,
    terminalId: null,
    sourceKind: r.sourceKind,
    agent: r.agent,
    title: r.title,
    customTitle: null,
    note: null,
    workspaceId: null,
    workspaceName: null,
    cwd: null,
    branch: null,
    snippet: null,
    favoritedAt: 1,
    updatedAt: 1,
    pinned: false,
  }
}

const A = rec({ sessionId: 'orca-a', orcaSessionId: 'orca-a', resumableSessionId: 'native-a2', chainIds: ['native-a1', 'native-a2'] })
const B = rec({ sessionId: 'native-b', agent: 'claude' })
const R = rec({ sessionId: 'orca-r', orcaSessionId: 'orca-r', hostKey: 'env:remote-1' })

describe('star index: card ids map to the right plugin entry', () => {
  const payload = buildStarIndex({ history: [A, B, R], live: [], favorites: [fav(B)] })
  const at = (host: string, ids: Array<string | null>) => {
    const i = resolveCardIndex(payload, host, ids)
    return i >= 0 ? payload.ids[i] : null
  }

  it('matches by Orca session id, provider id and older ids of a merged conversation', () => {
    assert.equal(at('local', ['orca-a', 'whatever']), A.favoriteId)
    assert.equal(at('local', [null, 'native-a1']), A.favoriteId)
    assert.equal(at('local', [null, 'native-a2']), A.favoriteId)
    assert.equal(at('local', [null, 'native-b']), B.favoriteId)
  })

  it('keeps hosts apart and leaves unknown cards without a star', () => {
    assert.equal(at('env:remote-1', ['orca-r', null]), R.favoriteId)
    assert.equal(at('local', ['orca-r', null]), null)
    assert.equal(at('env:remote-1', ['orca-a', null]), null)
    assert.equal(at('local', ['nope', 'also-nope']), null)
    assert.equal(at('local', [null, null]), null)
    assert.equal(resolveCardIndex(null, 'local', ['orca-a']), -1)
  })

  it('lists favourites by index', () => {
    assert.deepEqual(payload.fav.map((i) => payload.ids[i]), [B.favoriteId])
  })

  it('keeps the favorite on the group card when Orca chooses a different representative', () => {
    const sessionId = groupHistorySessionId('demo-group', 'demo-label')
    const room = rec({
      sessionId,
      favoriteId: buildFavoriteId('local', 'group', sessionId),
      orcaSessionId: 'bot-group-member-demo-current',
      chainIds: ['bot-group-member-demo-current', 'bot-group-member-demo-former'],
    })
    const saved = fav({ ...room, orcaSessionId: 'bot-group-member-demo-former' })
    const p = buildStarIndex({ history: [room], live: [], favorites: [saved] })
    assert.equal(p.ids.length, 1)
    assert.equal(resolveCardIndex(p, 'local', ['bot-group-member-demo-current']), 0)
    assert.equal(resolveCardIndex(p, 'local', ['bot-group-member-demo-former']), 0)
    assert.deepEqual(p.fav, [0])
  })

  it('never guesses when one id belongs to two entries', () => {
    const X = rec({ sessionId: 'x', chainIds: ['shared'] })
    const Y = rec({ sessionId: 'y', chainIds: ['shared'] })
    const p = buildStarIndex({ history: [X, Y], live: [], favorites: [] })
    assert.equal(resolveCardIndex(p, 'local', ['shared', 'x']), -1)
    assert.equal(p.ids[resolveCardIndex(p, 'local', [null, 'x'])], X.favoriteId)
  })

  it('uses the native-id -> parent map and favourites that are no longer in history', () => {
    const gone = rec({ sessionId: 'old-fav' })
    const p = buildStarIndex({
      history: [],
      live: [],
      favorites: [fav(gone)],
      nativeIdToParent: new Map([['local::child-native', A]]),
    })
    assert.equal(p.ids[resolveCardIndex(p, 'local', [null, 'child-native'])], A.favoriteId)
    assert.equal(p.ids[resolveCardIndex(p, 'local', ['old-fav'])], gone.favoriteId)
  })
})

describe('reading the session from a native card', () => {
  it('walks up React props to the session the row renders', () => {
    const session = {
      id: 'local:codex:native-b:/p',
      agent: 'codex',
      sessionId: 'native-b',
      executionHostId: 'runtime:remote-1',
      structuredSession: { sessionId: 'orca-b', workspaceId: 'w' },
    }
    const el = { '__reactFiber$abc': { memoizedProps: { className: 'x' }, return: { memoizedProps: { session } } } }
    assert.deepEqual(cardSessionOf(el), { hostId: 'runtime:remote-1', sessionId: 'native-b', structuredId: 'orca-b' })
  })

  it('returns null when the structure is not what it expects', () => {
    assert.equal(cardSessionOf({}), null)
    assert.equal(cardSessionOf({ '__reactFiber$z': { memoizedProps: { session: { id: 1 } } } }), null)
    const throwing = { get '__reactFiber$q'() { throw new Error('boom') } }
    assert.equal(cardSessionOf(throwing), null)
  })
})

// --- A small DOM, enough for the window script ---

class Node {
  tagName: string
  attrs = new Map<string, string>()
  children: Node[] = []
  parent: Node | null = null
  listeners = new Map<string, Array<(e: any) => void>>()
  textContent = ''
  type = ''
  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }
  get id() {
    return this.attrs.get('id') ?? ''
  }
  set id(v: string) {
    this.attrs.set('id', v)
  }
  get className() {
    return this.attrs.get('class') ?? ''
  }
  set className(v: string) {
    this.attrs.set('class', v)
  }
  get title() {
    return this.attrs.get('title') ?? ''
  }
  set title(v: string) {
    this.attrs.set('title', v)
  }
  get classList() {
    return { contains: (c: string) => this.className.split(/\s+/).includes(c) }
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
  }
  getAttribute(k: string) {
    return this.attrs.has(k) ? this.attrs.get(k)! : null
  }
  hasAttribute(k: string) {
    return this.attrs.has(k)
  }
  removeAttribute(k: string) {
    this.attrs.delete(k)
  }
  appendChild(c: Node) {
    c.remove()
    c.parent = this
    this.children.push(c)
    return c
  }
  remove() {
    if (!this.parent) return
    this.parent.children = this.parent.children.filter((x) => x !== this)
    this.parent = null
  }
  addEventListener(t: string, fn: (e: any) => void) {
    this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn])
  }
  dispatch(t: string) {
    const e = {
      type: t,
      currentTarget: this,
      stopped: false,
      prevented: false,
      stopPropagation() {
        this.stopped = true
      },
      preventDefault() {
        this.prevented = true
      },
    }
    for (const fn of this.listeners.get(t) ?? []) fn(e)
    return e
  }
  matches(sel: string): boolean {
    let m = sel.match(/^\[([\w-]+)="([^"]*)"\]$/)
    if (m) return this.getAttribute(m[1]) === m[2]
    m = sel.match(/^\[([\w-]+)\]$/)
    if (m) return this.hasAttribute(m[1])
    m = sel.match(/^\.([\w-]+)$/)
    if (m) return this.classList.contains(m[1])
    if (/^[a-z]+$/.test(sel)) return this.tagName === sel.toUpperCase()
    return false
  }
  all(): Node[] {
    return this.children.flatMap((c) => [c, ...c.all()])
  }
  querySelectorAll(sel: string) {
    return this.all().filter((n) => n.matches(sel))
  }
  querySelector(sel: string) {
    return this.querySelectorAll(sel)[0] ?? null
  }
}

function makeWindow() {
  const root = new Node('html')
  const head = root.appendChild(new Node('head'))
  const body = root.appendChild(new Node('body'))
  const logs: string[] = []
  const document = {
    documentElement: root,
    head,
    body,
    createElement: (t: string) => new Node(t),
    createElementNS: (_ns: string, t: string) => new Node(t),
    querySelectorAll: (s: string) => root.querySelectorAll(s),
    getElementById: (id: string) => root.all().find((n) => n.id === id) ?? null,
  }
  const window: any = {}
  const ctx = vm.createContext({
    window,
    document,
    console: { debug: (m: string) => logs.push(m) },
    setTimeout,
    clearTimeout,
    JSON,
  })
  const addCard = (session: any) => {
    const row = body.appendChild(new Node('div'))
    const meta = row.appendChild(new Node('div'))
    meta.setAttribute('data-testid', 'ai-vault-session-metadata')
    ;(meta as any)['__reactFiber$k1'] = { memoizedProps: {}, return: { memoizedProps: { session } } }
    return meta
  }
  const run = (code: string) => vm.runInContext(code, ctx)
  return { root, body, window, logs, addCard, run }
}

const card = (sessionId: string, structured?: string, host = 'local') => ({
  id: `${host}:codex:${sessionId}:/f`,
  agent: 'codex',
  sessionId,
  executionHostId: host,
  ...(structured ? { structuredSession: { sessionId: structured, workspaceId: 'w' } } : {}),
})

const stars = (meta: Node) => meta.children.filter((c) => c.classList.contains(STAR_CLASS))

describe('window script', () => {
  const MARKER = 'orca-fav-star:test:'
  const payload = buildStarIndex({ history: [A, B, R], live: [], favorites: [fav(B)] })

  it('adds one star to each card it can match, and none to the rest', () => {
    const w = makeWindow()
    const a = w.addCard(card('native-a1', 'orca-a'))
    const b = w.addCard(card('native-b'))
    const unknown = w.addCard(card('stranger'))
    const remote = w.addCard(card('x', 'orca-r', 'runtime:remote-1'))
    assert.equal(w.run(buildApplyScript(MARKER, payload)), true)
    assert.equal(stars(a).length, 1)
    assert.equal(stars(a)[0].getAttribute('data-fav'), '0')
    assert.equal(stars(b)[0].getAttribute('data-fav'), '1')
    assert.equal(stars(b)[0].getAttribute('aria-label'), '取消收藏')
    assert.equal(stars(unknown).length, 0)
    assert.equal(unknown.hasAttribute('data-orca-fav-star-host'), false)
    assert.equal(stars(remote).length, 1)
  })

  it('injecting again never stacks stars', () => {
    const w = makeWindow()
    const a = w.addCard(card('native-a1', 'orca-a'))
    for (let i = 0; i < 4; i++) w.run(buildApplyScript(MARKER, payload))
    w.run(buildApplyScript('orca-fav-star:other-run:', payload)) // a new worker run reinstalls
    assert.equal(stars(a).length, 1)
    assert.equal(w.root.querySelectorAll('style').length, 1)
    // A stray duplicate (e.g. left by a race) is cleaned up on the next pass.
    const stray = new Node('button')
    stray.className = STAR_CLASS
    a.appendChild(stray)
    w.window.__orcaFavStars.scan()
    assert.equal(stars(a).length, 1)
  })

  it('stays quiet when the page does not look like it expects', () => {
    const w = makeWindow()
    const odd = w.body.appendChild(new Node('div'))
    odd.setAttribute('data-testid', 'ai-vault-session-metadata') // no React data
    const throwing = w.body.appendChild(new Node('div'))
    throwing.setAttribute('data-testid', 'ai-vault-session-metadata')
    Object.defineProperty(throwing, '__reactFiber$x', { enumerable: true, get() { throw new Error('boom') } })
    assert.doesNotThrow(() => w.run(buildApplyScript(MARKER, payload)))
    assert.equal(w.root.querySelectorAll('.' + STAR_CLASS).length, 0)
    // No cards at all: nothing is added, not even the style.
    const empty = makeWindow()
    assert.doesNotThrow(() => empty.run(buildApplyScript(MARKER, payload)))
    assert.equal(empty.root.querySelectorAll('style').length, 0)
    // Bad payloads are ignored.
    assert.equal(w.run(`window.__orcaFavStars.apply({ nope: 1 })`), false)
  })

  it('a click reports the toggle, keeps the card from seeing it, and shows the new state at once', () => {
    const w = makeWindow()
    const a = w.addCard(card('native-a1', 'orca-a'))
    w.run(buildApplyScript(MARKER, payload))
    const btn = stars(a)[0]
    for (const t of ['pointerdown', 'mousedown', 'dblclick']) assert.equal(btn.dispatch(t).stopped, true)
    const e = btn.dispatch('click')
    assert.equal(e.stopped, true)
    assert.equal(e.prevented, true)
    assert.equal(btn.getAttribute('data-fav'), '1')
    assert.equal(w.logs.length, 1)
    assert.ok(w.logs[0].startsWith(MARKER))
    assert.deepEqual(JSON.parse(w.logs[0].slice(MARKER.length)), { op: 'toggle', id: A.favoriteId, want: true })
  })

  it('follows favourite changes made in the plugin panel', () => {
    const w = makeWindow()
    const b = w.addCard(card('native-b'))
    w.run(buildApplyScript(MARKER, payload))
    assert.equal(stars(b)[0].getAttribute('data-fav'), '1')
    const unfav = buildStarIndex({ history: [A, B, R], live: [], favorites: [] })
    w.run(buildApplyScript(MARKER, unfav))
    assert.equal(stars(b)[0].getAttribute('data-fav'), '0')
    assert.equal(stars(b)[0].getAttribute('aria-label'), '加入收藏')
  })

  it('uninstall removes every star and leaves the cards as Orca drew them', () => {
    const w = makeWindow()
    const a = w.addCard(card('native-a1', 'orca-a'))
    w.run(buildApplyScript(MARKER, payload))
    w.run(buildApplyScript(MARKER, null))
    assert.equal(stars(a).length, 0)
    assert.equal(a.hasAttribute('data-orca-fav-star-host'), false)
    assert.equal(w.root.querySelectorAll('style').length, 0)
    assert.equal(w.window.__orcaFavStars, undefined)
  })
})

describe('main-process hook', () => {
  function fakeMain() {
    const executed: string[] = []
    const sockets: any[] = []
    const wc = Object.assign(new EventEmitter(), {
      mainFrame: { name: 'main' },
      getURL: () => 'file:///app/out/renderer/index.html',
      executeJavaScript: async (code: string) => {
        executed.push(code)
        return true
      },
    })
    const win = { isDestroyed: () => false, webContents: wc }
    const net = {
      createConnection: () => {
        const s: any = new EventEmitter()
        s.written = [] as string[]
        s.destroyed = false
        s.setEncoding = () => {}
        s.write = (d: string) => s.written.push(d)
        s.destroy = () => {
          s.destroyed = true
        }
        sockets.push(s)
        return s
      },
    }
    const electron = { BrowserWindow: { getAllWindows: () => [win] } }
    const ctx = vm.createContext({
      require: (m: string) => (m === 'net' ? net : m === 'electron' ? electron : null),
      globalThis: undefined as any,
      JSON,
    })
    ctx.globalThis = ctx
    return { ctx, wc, executed, sockets }
  }

  const MARKER = 'orca-fav-star:main:'
  const payload: StarPayload = { v: 1, keys: { 'local|a': 0 }, ids: ['local::codex::a'], fav: [] }

  it('pushes state to the window and passes clicks from the main frame to the worker', () => {
    const m = fakeMain()
    const res = vm.runInContext(buildMainInstallExpression({ sockPath: '/tmp/x.sock', marker: MARKER }), m.ctx)
    assert.equal(res.ok, true)
    assert.equal(m.sockets.length, 1)
    m.sockets[0].emit('data', JSON.stringify({ type: 'state', payload }) + '\n')
    assert.equal(m.executed.length, 1)
    assert.match(m.executed[0], /__orcaFavStars/)

    m.wc.emit('console-message', { message: MARKER + JSON.stringify({ op: 'toggle', id: 'local::codex::a', want: true }), frame: m.wc.mainFrame })
    assert.deepEqual(JSON.parse(m.sockets[0].written[0]), { type: 'toggle', id: 'local::codex::a', want: true })

    // Other frames, other markers and junk are ignored.
    m.wc.emit('console-message', { message: MARKER + '{"op":"toggle","id":"x","want":true}', frame: { name: 'iframe' } })
    m.wc.emit('console-message', { message: 'orca-fav-star:forged:{"op":"toggle","id":"x"}', frame: m.wc.mainFrame })
    m.wc.emit('console-message', { message: MARKER + 'not json', frame: m.wc.mainFrame })
    assert.equal(m.sockets[0].written.length, 1)
  })

  it('reinstalling keeps one set of listeners, and a closed socket removes the stars', () => {
    const m = fakeMain()
    const expr = buildMainInstallExpression({ sockPath: '/tmp/x.sock', marker: MARKER })
    vm.runInContext(expr, m.ctx)
    vm.runInContext(expr, m.ctx)
    assert.equal(m.wc.listenerCount('console-message'), 1)
    assert.equal(m.sockets.length, 1) // same socket path: connection reused
    vm.runInContext(buildMainInstallExpression({ sockPath: '/tmp/y.sock', marker: 'orca-fav-star:new:' }), m.ctx)
    assert.equal(m.sockets.length, 2)
    assert.equal(m.sockets[0].destroyed, true)
    assert.equal(m.wc.listenerCount('console-message'), 1)
    m.sockets[1].emit('close')
    assert.match(m.executed.at(-1)!, /uninstall/)
  })
})

describe('worker socket bridge', () => {
  it('serves the index over a private socket and accepts only ids it handed out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sfav-'))
    const toggles: Array<[string, boolean]> = []
    const installs: string[] = []
    const bridge = new NativeStarBridge({
      install: async (e) => {
        installs.push(e)
      },
      onToggle: async (id, want) => {
        toggles.push([id, want])
      },
      log: () => {},
      sockDir: dir,
      retryMs: 0,
    })
    try {
      assert.equal(await bridge.start(), true)
      assert.equal(statSync(bridge.sockPath).mode & 0o777, 0o600)
      const payload: StarPayload = { v: 1, keys: { 'local|a': 0 }, ids: ['local::codex::a'], fav: [] }
      await bridge.push(payload)
      assert.equal(installs.length, 1, 'installs the hook when nobody listens')
      assert.match(installs[0], new RegExp(bridge.sockPath.replace(/[/.]/g, '\\$&')))

      const client = createConnection(bridge.sockPath)
      client.setEncoding('utf8')
      const first = await new Promise<string>((r) => client.once('data', (d) => r(String(d))))
      assert.deepEqual(JSON.parse(first.trim()), { type: 'state', payload })

      client.write(JSON.stringify({ type: 'toggle', id: 'local::codex::forged', want: true }) + '\n')
      client.write(JSON.stringify({ type: 'toggle', id: 'local::codex::a', want: true }) + '\n')
      await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual(toggles, [['local::codex::a', true]])

      const next = { ...payload, fav: [0] }
      const got = new Promise<string>((r) => client.once('data', (d) => r(String(d))))
      await bridge.push(next)
      assert.deepEqual(JSON.parse((await got).trim()).payload.fav, [0])
      assert.equal(installs.length, 1, 'no reinstall while connected')
      client.destroy()
    } finally {
      bridge.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
