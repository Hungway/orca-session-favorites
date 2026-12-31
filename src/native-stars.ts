// Favorite stars on the cards of Orca's own "Agent Session History" list.
//
// Orca's plugin API has no slot for buttons in its own UI, so this injects a small script into
// Orca's window through the main process's local inspector (same route as history-jump.ts and the
// companion plugin's group card). It relies on Orca's page structure and can stop working after an
// Orca update; every lookup that fails just leaves the card without a star.
//
// Channels, none of them a network port:
// - worker -> main hook: one Unix socket in the per-user temp dir (mode 0600). The worker pushes the
//   star index over it; the hook forwards it to the window.
// - window -> main hook: a console message with a random per-run marker, accepted only from the
//   window's main frame. The hook passes the click to the worker over the same socket.
// The inspector is only used to install the hook, once per worker start.
import { chmodSync, existsSync, unlinkSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { isGroupHistorySession, normalizeHostKeyFromWorkspaceHostId } from './model.ts'
import {
  CLOSE_MENUS_EVENT,
  installTabMenu,
  MENU_CONTENT_SELECTOR,
  resolveTabIndex,
  TAB_COLOR_SELECTOR,
  TAB_ITEM_CLASS,
  tabTargetOf,
  type TabKind,
  type TabTarget,
} from './tab-menu.ts'
import type { FavoriteItem, SessionRecord, TerminalTabRef } from './types.ts'

export const STAR_VERSION = 4
export const STAR_CLASS = 'orca-fav-native-star'
export const META_SELECTOR = '[data-testid="ai-vault-session-metadata"]'
export const STAR_UNREADABLE_MIN_SCANS = 3
export const STAR_UNREADABLE_MIN_MS = 5000

/** What the window needs to draw stars: `keys` maps `<hostKey>|<id>` to an index into `ids`. */
export interface StarPayload {
  v: number
  keys: Record<string, number>
  ids: string[]
  fav: number[]
  /** Terminal tab id -> index of the conversation its agent is in */
  tabs?: Record<string, number>
}

const TAB_KINDS = new Set(['chat', 'room', 'terminal'])

/** The id a group chat's tab carries: the thread's, or the group's for its main room. */
function groupRoomId(sessionId: string): string | null {
  if (!isGroupHistorySession(sessionId)) return null
  const [, group, thread] = sessionId.split(':')
  return decodeURIComponent(thread || group || '')
}

export function hostKeyFromExecutionHostId(executionHostId: string | null | undefined): string {
  return normalizeHostKeyFromWorkspaceHostId(executionHostId ?? 'local')
}

/**
 * Every id a native card may carry (Orca session id, provider session id, older ids of a merged
 * conversation) is mapped to the plugin entry it belongs to. An id that points at two different
 * entries is marked -1 and never gets a star.
 */
export function buildStarIndex(input: {
  history: SessionRecord[]
  live: SessionRecord[]
  favorites: FavoriteItem[]
  nativeIdToParent?: Map<string, SessionRecord>
  terminalTabs?: TerminalTabRef[]
}): StarPayload {
  const ids: string[] = []
  const idxOf = new Map<string, number>()
  const keys: Record<string, number> = Object.create(null)
  const entry = (favoriteId: string) => {
    let i = idxOf.get(favoriteId)
    if (i === undefined) {
      i = ids.length
      ids.push(favoriteId)
      idxOf.set(favoriteId, i)
    }
    return i
  }
  const add = (hostKey: string, id: string | null | undefined, i: number) => {
    const v = typeof id === 'string' ? id.trim() : ''
    if (!v || !hostKey) return
    const k = `${hostKey}|${v}`
    const prev = keys[k]
    keys[k] = prev === undefined || prev === i ? i : -1
  }
  for (const s of [...input.history, ...input.live]) {
    if (!s?.favoriteId) continue
    const i = entry(s.favoriteId)
    add(s.hostKey, s.sessionId, i)
    add(s.hostKey, s.orcaSessionId, i)
    add(s.hostKey, s.resumableSessionId, i)
    for (const c of s.chainIds ?? []) add(s.hostKey, c, i)
    add(s.hostKey, groupRoomId(s.sessionId), i)
  }
  for (const [k, parent] of input.nativeIdToParent ?? []) {
    const prefix = `${parent.hostKey}::`
    if (!parent?.favoriteId || !k.startsWith(prefix)) continue
    add(parent.hostKey, k.slice(prefix.length), entry(parent.favoriteId))
  }
  for (const f of input.favorites) {
    const i = entry(f.id)
    add(f.hostKey, f.sessionId, i)
    add(f.hostKey, f.orcaSessionId, i)
    add(f.hostKey, f.resumableSessionId, i)
  }
  const favSet = new Set(input.favorites.map((f) => f.id))
  const fav = ids.flatMap((id, i) => (favSet.has(id) ? [i] : []))
  const tabs: Record<string, number> = Object.create(null)
  // Oldest first: with several agents in one tab, the one that reported last wins.
  for (const t of [...(input.terminalTabs ?? [])].sort((a, b) => a.updatedAt - b.updatedAt)) {
    const i = keys[`${t.hostKey}|${t.sessionId}`]
    if (i >= 0) tabs[t.tabId] = i
  }
  return { v: STAR_VERSION, keys, ids, fav, tabs }
}

/**
 * Card -> plugin entry index, or -1. The Orca session id is tried first, then the provider id;
 * an ambiguous first id stops the lookup instead of guessing with the second.
 * Runs inside Orca's window too, so it must not reference anything outside itself.
 */
export function resolveCardIndex(
  payload: { keys: Record<string, number>; ids: string[] } | null,
  hostKey: string,
  candidateIds: Array<string | null | undefined>,
): number {
  if (!payload || !payload.keys || !hostKey) return -1
  for (const raw of candidateIds) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id) continue
    const i = payload.keys[hostKey + '|' + id]
    if (typeof i !== 'number') continue
    return i >= 0 && i < payload.ids.length ? i : -1
  }
  return -1
}

/**
 * Reads the session a native card renders from React's internal props on the metadata row:
 * `{ id, agent, sessionId, executionHostId, structuredSession?: { sessionId } }`.
 * Runs inside Orca's window, so it must not reference anything outside itself.
 */
export function cardSessionOf(
  el: any,
): { hostId: string; sessionId: string; structuredId: string | null } | null {
  try {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'))
    let fiber = key ? el[key] : null
    for (let hop = 0; fiber && hop < 6; hop++, fiber = fiber.return) {
      const s = fiber.memoizedProps && fiber.memoizedProps.session
      if (
        s &&
        typeof s === 'object' &&
        typeof s.id === 'string' &&
        typeof s.sessionId === 'string' &&
        typeof s.agent === 'string'
      ) {
        const structured = s.structuredSession && typeof s.structuredSession.sessionId === 'string'
          ? s.structuredSession.sessionId
          : null
        return {
          hostId: typeof s.executionHostId === 'string' && s.executionHostId ? s.executionHostId : 'local',
          sessionId: s.sessionId,
          structuredId: structured,
        }
      }
    }
  } catch (_) {
    // structure changed: no star
  }
  return null
}

/** Runs inside Orca's window, so it must not reference anything outside itself. */
function installStars(
  cfg: { version: number; marker: string; cls: string; meta: string; minScans: number; minMs: number; menu: any },
  resolve: typeof resolveCardIndex,
  sessionOf: typeof cardSessionOf,
  hostKeyOf: (id: string) => string,
  tabMenuOf: typeof installTabMenu,
  tabTarget: typeof tabTargetOf,
  tabIndex: typeof resolveTabIndex,
): string {
  const w = window as any
  const old = w.__orcaFavStars
  if (old && old.version === cfg.version && old.marker === cfg.marker) return 'kept'
  if (old && typeof old.uninstall === 'function') {
    try {
      old.uninstall()
    } catch (_) {
      // ignore
    }
  }
  const HOST_ATTR = 'data-orca-fav-star-host'
  const STYLE_ID = cfg.cls + '-style'
  const PATH = 'M12 2.5l2.92 5.91 6.53.95-4.72 4.6 1.11 6.5L12 17.39 6.16 20.46l1.11-6.5-4.72-4.6 6.53-.95L12 2.5z'
  const SVG_NS = 'http://www.w3.org/2000/svg'

  let payload: any = null
  let confirmed = new Set<number>()
  const pending = new Map<number, { want: boolean; timer: any }>()
  let scheduled: any = null
  let observer: any = null
  let alive = true
  let unreadableStreak = 0
  let unreadableFirstAt = 0
  let reportedHealth: 'ok' | 'broken' | null = null
  let loggedUnmatched = false

  const emit = (msg: any) => {
    try {
      console.debug(cfg.marker + JSON.stringify(msg))
    } catch (_) {
      // ignore
    }
  }
  const isVisible = (el: any) => {
    if (!el) return false
    if (typeof el.getBoundingClientRect !== 'function') return true
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }

  const isFav = (i: number) => (pending.has(i) ? pending.get(i)!.want : confirmed.has(i))
  const ownStars = (meta: any) =>
    [...(meta.children || [])].filter((c: any) => c.classList && c.classList.contains(cfg.cls))

  const ensureStyle = () => {
    if (document.getElementById(STYLE_ID)) return
    const st = document.createElement('style')
    st.id = STYLE_ID
    st.textContent =
      '[' + HOST_ATTR + ']{position:relative;padding-right:20px}' +
      '.' + cfg.cls + '{position:absolute;right:0;bottom:0;width:16px;height:16px;display:inline-flex;' +
      'align-items:center;justify-content:center;padding:0;margin:0;border:0;border-radius:3px;background:transparent;' +
      'color:var(--muted-foreground);cursor:pointer;line-height:0}' +
      '.' + cfg.cls + ':hover{color:var(--foreground)}' +
      '.' + cfg.cls + ':focus-visible{outline:1px solid var(--ring);outline-offset:1px}' +
      '.' + cfg.cls + '[data-fav="1"],.' + cfg.cls + '[data-fav="1"]:hover{color:#d97706}' +
      'html.dark .' + cfg.cls + '[data-fav="1"],html.dark .' + cfg.cls + '[data-fav="1"]:hover{color:#f59e0b}'
    ;(document.head || document.documentElement).appendChild(st)
  }

  const paint = (btn: any, on: boolean) => {
    const v = on ? '1' : '0'
    if (btn.getAttribute('data-fav') === v) return
    btn.setAttribute('data-fav', v)
    const label = on ? '取消收藏' : '加入收藏'
    btn.setAttribute('aria-label', label)
    btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    btn.title = label
    const path = btn.querySelector('path')
    if (path) {
      path.setAttribute('fill', on ? 'currentColor' : 'none')
      path.setAttribute('stroke', on ? 'none' : 'currentColor')
    }
  }

  const swallow = (e: any) => {
    e.stopPropagation()
  }
  const onClick = (e: any) => {
    e.preventDefault()
    e.stopPropagation()
    const btn = e.currentTarget
    toggle(Number(btn.getAttribute('data-idx')))
  }
  const toggle = (i: number) => {
    if (!payload || !(i >= 0) || i >= payload.ids.length) return
    const want = !isFav(i)
    const prev = pending.get(i)
    if (prev) clearTimeout(prev.timer)
    // Falls back to the confirmed state if the plugin never answers.
    const timer = setTimeout(() => {
      pending.delete(i)
      schedule()
    }, 5000)
    pending.set(i, { want, timer })
    for (const b of [...document.querySelectorAll('.' + cfg.cls)] as any[]) {
      if (b.getAttribute('data-idx') === String(i)) paint(b, want)
    }
    emit({ op: 'toggle', id: payload.ids[i], want })
    schedule()
  }
  const onKey = (e: any) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.stopPropagation()
    }
  }

  const tabMenu = tabMenuOf({ ...cfg.menu, star: PATH }, tabTarget, tabIndex, {
    payload: () => payload,
    isFav: (i) => isFav(i),
    toggle: (i) => toggle(i),
    emit,
  })

  const makeStar = () => {
    const btn = document.createElement('button') as any
    btn.type = 'button'
    btn.className = cfg.cls
    const svg = document.createElementNS(SVG_NS, 'svg') as any
    svg.setAttribute('width', '14')
    svg.setAttribute('height', '14')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    const path = document.createElementNS(SVG_NS, 'path') as any
    path.setAttribute('d', PATH)
    path.setAttribute('stroke-width', '1.8')
    path.setAttribute('stroke-linejoin', 'round')
    svg.appendChild(path)
    btn.appendChild(svg)
    btn.addEventListener('click', onClick)
    for (const t of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'auxclick']) {
      btn.addEventListener(t, swallow)
    }
    btn.addEventListener('keydown', onKey)
    return btn
  }

  const clearMeta = (meta: any) => {
    for (const s of ownStars(meta)) s.remove()
    if (meta.hasAttribute && meta.hasAttribute(HOST_ATTR)) meta.removeAttribute(HOST_ATTR)
  }

  const scan = () => {
    scheduled = null
    if (!alive) return
    try {
      const metas = [...document.querySelectorAll(cfg.meta)]
      if (metas.length === 0) {
        unreadableStreak = 0
        unreadableFirstAt = 0
        return
      }
      ensureStyle()
      let visibleCards = 0
      let visibleExtracted = 0
      let matched = 0
      for (const meta of metas as any[]) {
        const vis = isVisible(meta)
        const s = payload ? sessionOf(meta) : null
        if (vis) {
          visibleCards += 1
          if (s) visibleExtracted += 1
        }
        const i = s ? resolve(payload, hostKeyOf(s.hostId), [s.structuredId, s.sessionId]) : -1
        if (i < 0) {
          clearMeta(meta)
          continue
        }
        matched += 1
        const stars = ownStars(meta)
        for (const extra of stars.slice(1)) extra.remove()
        let btn = stars[0]
        if (!btn) {
          btn = makeStar()
          meta.appendChild(btn)
        }
        if (!meta.hasAttribute(HOST_ATTR)) meta.setAttribute(HOST_ATTR, '')
        if (btn.getAttribute('data-idx') !== String(i)) btn.setAttribute('data-idx', String(i))
        paint(btn, isFav(i))
      }
      if (payload && Array.isArray(payload.ids) && payload.ids.length > 0) {
        if (visibleCards === 0) {
          unreadableStreak = 0
          unreadableFirstAt = 0
        } else if (visibleExtracted > 0) {
          unreadableStreak = 0
          unreadableFirstAt = 0
          if (reportedHealth === 'broken') {
            reportedHealth = 'ok'
            emit({ op: 'health', ok: true, cards: visibleCards, extracted: visibleExtracted, matched })
          }
          if (matched > 0) {
            loggedUnmatched = false
          } else if (!loggedUnmatched) {
            loggedUnmatched = true
            emit({
              op: 'health-note',
              cards: visibleCards,
              extracted: visibleExtracted,
              matched: 0,
              reason: 'card-session-unmatched',
            })
          }
        } else {
          const now = Date.now()
          if (unreadableStreak === 0) unreadableFirstAt = now
          unreadableStreak += 1
          if (
            unreadableStreak >= cfg.minScans &&
            now - unreadableFirstAt >= cfg.minMs &&
            reportedHealth !== 'broken'
          ) {
            reportedHealth = 'broken'
            emit({
              op: 'health',
              ok: false,
              cards: visibleCards,
              extracted: 0,
              matched: 0,
              reason: 'card-session-unreadable',
            })
          }
        }
      }
    } catch (_) {
      // never disturb Orca's page
    }
  }

  const schedule = () => {
    if (scheduled || !alive) return
    scheduled = setTimeout(scan, 120)
  }

  const onlyOurs = (records: any[]) =>
    records.every((r) => {
      const nodes = [...(r.addedNodes || []), ...(r.removedNodes || [])]
      return nodes.length > 0 && nodes.every((n: any) => n.classList && n.classList.contains(cfg.cls))
    })

  try {
    if (typeof MutationObserver === 'function' && document.body) {
      observer = new MutationObserver((records: any[]) => {
        // Before the next paint, so an opening menu never grows in front of the user.
        try {
          for (const r of records) for (const n of r.addedNodes || []) tabMenu.place(n)
        } catch (_) {
          // never disturb Orca's page
        }
        if (!onlyOurs(records)) schedule()
      })
      observer.observe(document.body, { childList: true, subtree: true })
    }
  } catch (_) {
    observer = null
  }

  w.__orcaFavStars = {
    version: cfg.version,
    marker: cfg.marker,
    apply(next: any) {
      if (!alive || !next || typeof next !== 'object' || !next.keys || !Array.isArray(next.ids)) return false
      payload = next
      confirmed = new Set(Array.isArray(next.fav) ? next.fav : [])
      // Indexes may shift between pushes; a pending click is settled by the confirmed state.
      for (const [, p] of pending) clearTimeout(p.timer)
      pending.clear()
      scan()
      try {
        tabMenu.place(document)
      } catch (_) {
        // never disturb Orca's page
      }
      return true
    },
    scan,
    uninstall() {
      alive = false
      try {
        if (observer) observer.disconnect()
      } catch (_) {
        // ignore
      }
      if (scheduled) clearTimeout(scheduled)
      for (const [, p] of pending) clearTimeout(p.timer)
      pending.clear()
      for (const s of [...document.querySelectorAll('.' + cfg.cls)] as any[]) s.remove()
      for (const m of [...document.querySelectorAll('[' + HOST_ATTR + ']')] as any[]) m.removeAttribute(HOST_ATTR)
      document.getElementById(STYLE_ID)?.remove()
      tabMenu.remove()
      if (w.__orcaFavStars && w.__orcaFavStars.marker === cfg.marker) delete w.__orcaFavStars
      return true
    },
  }
  return 'installed'
}

/** Inline copy of normalizeHostKeyFromWorkspaceHostId for the window side. */
export function hostKeyInWindow(id: string): string {
  if (!id || id === 'local') return 'local'
  if (id.indexOf('runtime:') === 0) return 'env:' + id.slice(8)
  return id
}

export function buildRendererInstallScript(marker: string): string {
  const cfg = {
    version: STAR_VERSION,
    marker,
    cls: STAR_CLASS,
    meta: META_SELECTOR,
    minScans: STAR_UNREADABLE_MIN_SCANS,
    minMs: STAR_UNREADABLE_MIN_MS,
    menu: {
      cls: TAB_ITEM_CLASS,
      track: TAB_COLOR_SELECTOR,
      content: MENU_CONTENT_SELECTOR,
      closeEvent: CLOSE_MENUS_EVENT,
    },
  }
  // Helpers travel as source text (no eval in the page, which its CSP may forbid).
  return `(${installStars.toString()})(${JSON.stringify(cfg)}, ${resolveCardIndex.toString()}, ${cardSessionOf.toString()}, ${hostKeyInWindow.toString()}, ${installTabMenu.toString()}, ${tabTargetOf.toString()}, ${resolveTabIndex.toString()})`
}

export function buildApplyScript(marker: string, payload: StarPayload | null): string {
  const install = buildRendererInstallScript(marker)
  if (!payload) return `(() => { const s = window.__orcaFavStars; return s ? s.uninstall() : false })()`
  return `(() => { try { ${install}; const s = window.__orcaFavStars; return s ? s.apply(${JSON.stringify(payload)}) : false } catch (_) { return false } })()`
}

/**
 * Main-process hook, evaluated through the inspector. `require` is only offered before the first
 * await, so everything is taken synchronously. Listeners delegate to `globalThis` so a reinstall
 * (new worker, new socket) swaps behaviour without stacking listeners.
 */
export function buildMainInstallExpression(opts: { sockPath: string; marker: string }): string {
  const cfg = JSON.stringify({ sock: opts.sockPath, marker: opts.marker, renderer: buildRendererInstallScript(opts.marker) })
  return `(() => {
  const net = require('net')
  const { BrowserWindow } = require('electron')
  const CFG = ${cfg}
  const S = globalThis.__orcaFavStarsMain || (globalThis.__orcaFavStarsMain = { wcs: new WeakSet(), conn: null, payload: null })
  S.cfg = CFG
  const isOrca = (w) => { try { if (w.isDestroyed()) return false; const u = w.webContents.getURL().split(/[?#]/)[0]; return u.endsWith('/out/renderer/index.html') || u.endsWith('/out/renderer/index.htm') } catch (_) { return false } }
  S.targets = () => BrowserWindow.getAllWindows().filter(isOrca).map((w) => w.webContents)
  S.run = (wc, code) => { try { wc.executeJavaScript(code, true).catch(() => {}) } catch (_) {} }
  S.inject = (wc) => {
    if (!S.payload || !S.conn) return
    S.run(wc, '(() => { try { ' + S.cfg.renderer + '; const s = window.__orcaFavStars; return s ? s.apply(' + JSON.stringify(S.payload) + ') : false } catch (_) { return false } })()')
  }
  S.removeAll = () => { for (const wc of S.targets()) S.run(wc, '(() => { const s = window.__orcaFavStars; return s ? s.uninstall() : false })()') }
  S.onConsole = (wc, e, level, message) => {
    try {
      const msg = typeof message === 'string' ? message : (e && typeof e.message === 'string' ? e.message : '')
      if (!msg || msg.indexOf(S.cfg.marker) !== 0 || !S.conn) return
      if (e && e.frame && wc.mainFrame && e.frame !== wc.mainFrame) return
      const body = JSON.parse(msg.slice(S.cfg.marker.length))
      if (!body || typeof body !== 'object') return
      if (body.op === 'health' || body.op === 'health-note') {
        S.conn.write(JSON.stringify({
          type: body.op,
          ok: body.ok === true,
          cards: typeof body.cards === 'number' ? body.cards : 0,
          extracted: typeof body.extracted === 'number' ? body.extracted : 0,
          matched: typeof body.matched === 'number' ? body.matched : 0,
          reason: typeof body.reason === 'string' ? body.reason.slice(0, 64) : '',
        }) + '\\n')
        return
      }
      if (body.op === 'tab-health') {
        S.conn.write(JSON.stringify({ type: 'tab-health', ok: body.ok === true }) + '\\n')
        return
      }
      if (body.op === 'toggle-tab') {
        if (typeof body.kind !== 'string' || typeof body.id !== 'string' || body.kind.length > 16 || body.id.length > 256) return
        S.conn.write(JSON.stringify({ type: 'toggle-tab', kind: body.kind, id: body.id }) + '\\n')
        return
      }
      if (body.op !== 'toggle' || typeof body.id !== 'string' || body.id.length > 2048) return
      S.conn.write(JSON.stringify({ type: 'toggle', id: body.id, want: body.want === true }) + '\\n')
    } catch (_) {}
  }
  S.attach = (wc) => {
    if (S.wcs.has(wc)) return
    S.wcs.add(wc)
    wc.on('console-message', (...a) => { const m = globalThis.__orcaFavStarsMain; if (m && m.onConsole) m.onConsole(wc, ...a) })
    wc.on('did-finish-load', () => { const m = globalThis.__orcaFavStarsMain; if (m && m.inject) m.inject(wc) })
  }
  if (!(S.conn && !S.conn.destroyed && S.connPath === CFG.sock)) {
    if (S.conn) { const old = S.conn; S.conn = null; try { old.destroy() } catch (_) {} }
    const c = net.createConnection(CFG.sock)
    S.conn = c
    S.connPath = CFG.sock
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d) => {
      buf += d
      if (buf.length > 8 * 1024 * 1024) { buf = ''; return }
      let i
      while ((i = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        try {
          const m = JSON.parse(line)
          if (m && m.type === 'state' && m.payload) {
            S.payload = m.payload
            for (const wc of S.targets()) { S.attach(wc); S.inject(wc) }
          }
        } catch (_) {}
      }
    })
    const gone = () => { if (S.conn !== c) return; S.conn = null; S.payload = null; S.removeAll() }
    c.on('error', gone)
    c.on('close', gone)
  }
  const wcs = S.targets()
  for (const wc of wcs) S.attach(wc)
  return { ok: true, windows: wcs.length }
})()`
}

export interface NativeStarHealthReport {
  ok: boolean
  cards: number
  extracted: number
  matched: number
  reason?: string
}

export interface NativeStarDeps {
  install: (expression: string) => Promise<unknown>
  onToggle: (id: string, want: boolean) => Promise<void>
  /** 「加入收藏」 on a tab the last index did not cover */
  onFavoriteTab?: (target: TabTarget) => Promise<void>
  onHealth?: (event: NativeStarHealthReport) => void
  onTabMenuHealth?: (ok: boolean) => void
  log: (msg: string) => void
  retryMs?: number
  sockDir?: string
}

/** Worker side: owns the socket, answers clicks, and pushes the star index. */
export class NativeStarBridge {
  readonly marker = `orca-fav-star:${randomBytes(9).toString('hex')}:`
  readonly sockPath: string
  private server: Server | null = null
  private conns = new Set<Socket>()
  private last: StarPayload | null = null
  private lastJson = ''
  private installing: Promise<void> | null = null
  private lastInstallAt = 0

  private deps: NativeStarDeps

  constructor(deps: NativeStarDeps) {
    this.deps = deps
    this.sockPath = join(deps.sockDir ?? tmpdir(), `orca-sfav-${process.pid}.sock`)
  }

  start(): Promise<boolean> {
    if (this.server) return Promise.resolve(true)
    return new Promise((resolve) => {
      try {
        if (existsSync(this.sockPath)) unlinkSync(this.sockPath)
      } catch {
        // ignore
      }
      const server = createServer((sock) => this.accept(sock))
      server.on('error', (err) => {
        this.deps.log(`native stars: socket error ${err?.message ?? err}`)
        resolve(false)
      })
      server.listen(this.sockPath, () => {
        try {
          chmodSync(this.sockPath, 0o600)
        } catch {
          // ignore
        }
        this.server = server
        resolve(true)
      })
    })
  }

  private accept(sock: Socket) {
    this.conns.add(sock)
    sock.setEncoding('utf8')
    let buf = ''
    sock.on('data', (d: string) => {
      buf += d
      if (buf.length > 64 * 1024) {
        sock.destroy()
        return
      }
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        this.handle(line)
      }
    })
    const drop = () => this.conns.delete(sock)
    sock.on('close', drop)
    sock.on('error', drop)
    if (this.last) this.write(sock, this.last)
  }

  private handle(line: string) {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg?.type === 'health-note') {
      this.deps.log(
        `native stars: ${typeof msg.cards === 'number' ? msg.cards : 0} visible card(s) readable but unmatched (${typeof msg.reason === 'string' && msg.reason ? msg.reason : 'card-session-unmatched'})`,
      )
      return
    }
    if (msg?.type === 'health') {
      this.deps.onHealth?.({
        ok: msg.ok === true,
        cards: typeof msg.cards === 'number' ? msg.cards : 0,
        extracted: typeof msg.extracted === 'number' ? msg.extracted : 0,
        matched: typeof msg.matched === 'number' ? msg.matched : 0,
        reason: typeof msg.reason === 'string' ? msg.reason : undefined,
      })
      return
    }
    if (msg?.type === 'tab-health') {
      this.deps.onTabMenuHealth?.(msg.ok === true)
      return
    }
    if (msg?.type === 'toggle-tab') {
      if (!TAB_KINDS.has(msg.kind) || typeof msg.id !== 'string' || !msg.id) return
      void this.deps.onFavoriteTab?.({ kind: msg.kind as TabKind, id: msg.id }).catch((err) => {
        this.deps.log(`tab menu: favorite failed ${err?.message ?? err}`)
      })
      return
    }
    if (msg?.type !== 'toggle' || typeof msg.id !== 'string') return
    // Only ids we handed out are accepted.
    if (!this.last || !this.last.ids.includes(msg.id)) return
    void this.deps.onToggle(msg.id, msg.want === true).catch((err) => {
      this.deps.log(`native stars: toggle failed ${err?.message ?? err}`)
      if (this.last) this.broadcast(this.last)
    })
  }

  private write(sock: Socket, payload: StarPayload) {
    try {
      sock.write(JSON.stringify({ type: 'state', payload }) + '\n')
    } catch {
      // ignore
    }
  }

  private broadcast(payload: StarPayload) {
    for (const s of this.conns) this.write(s, payload)
  }

  get connected(): boolean {
    return this.conns.size > 0
  }

  /** Sends the index when it changed (or `force`); installs the hook when nobody is listening. */
  async push(payload: StarPayload, force = false): Promise<void> {
    const json = JSON.stringify(payload)
    const changed = json !== this.lastJson
    this.last = payload
    this.lastJson = json
    if (!this.server) return
    if (this.conns.size > 0) {
      if (changed || force) this.broadcast(payload)
      return
    }
    await this.ensureInstalled()
  }

  private async ensureInstalled(): Promise<void> {
    if (this.installing) return this.installing
    const retryMs = this.deps.retryMs ?? 60_000
    if (Date.now() - this.lastInstallAt < retryMs) return
    this.lastInstallAt = Date.now()
    this.installing = (async () => {
      try {
        await this.deps.install(buildMainInstallExpression({ sockPath: this.sockPath, marker: this.marker }))
      } catch (err: any) {
        this.deps.log(`native stars: install skipped (${err?.message ?? err})`)
      } finally {
        this.installing = null
      }
    })()
    return this.installing
  }

  stop() {
    for (const s of this.conns) s.destroy()
    this.conns.clear()
    try {
      this.server?.close()
    } catch {
      // ignore
    }
    this.server = null
    try {
      if (existsSync(this.sockPath)) unlinkSync(this.sockPath)
    } catch {
      // ignore
    }
  }
}
