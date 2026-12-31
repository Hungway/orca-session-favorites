// 「加入收藏」 in the right-click menu of Orca's conversation tabs, just above the tab colors.
//
// Runs inside the window script of native-stars.ts and shares its star index and click channel.
// Every function here travels to the window as source text, so none may reference anything outside
// itself. A lookup that fails leaves Orca's menu as it was.

export const TAB_ITEM_CLASS = 'orca-fav-tab-item'
/** The strip of color dots; its row is the last one in the menu. */
export const TAB_COLOR_SELECTOR = '[data-tab-color-track]'
export const MENU_CONTENT_SELECTOR = '[data-slot="context-menu-content"]'
/** Orca's own event for closing whatever context menu is open. */
export const CLOSE_MENUS_EVENT = 'orca-close-all-context-menus'

export type TabKind = 'chat' | 'room' | 'terminal'
export interface TabTarget {
  kind: TabKind
  id: string
}

/**
 * What the tab behind an open menu shows, from React's internal props of the tab strip's row:
 * `{ item: { type, id, unifiedTabId, data: { entityId } } }`. 'none' is a tab without a
 * conversation (a plain shell), null means the structure could not be read.
 */
export function tabTargetOf(el: any): TabTarget | 'none' | null {
  try {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'))
    let fiber = key ? el[key] : null
    let agent: any
    for (let hop = 0; fiber && hop < 150; hop++, fiber = fiber.return) {
      const p = fiber.memoizedProps
      if (!p || typeof p !== 'object') continue
      if (agent === undefined && 'agent' in p && typeof p.unifiedTabId === 'string') agent = p.agent
      const item = p.item
      if (!item || typeof item !== 'object' || typeof item.type !== 'string' || typeof item.unifiedTabId !== 'string') {
        continue
      }
      if (item.type === 'terminal') {
        return typeof item.id === 'string' && item.id && agent ? { kind: 'terminal', id: item.id } : 'none'
      }
      if (item.type !== 'agent-session' && item.type !== 'room') return 'none'
      const id = item.data && item.data.entityId
      if (typeof id !== 'string' || !id) return null
      return { kind: item.type === 'room' ? 'room' : 'chat', id }
    }
  } catch (_) {
    // structure changed: no row
  }
  return null
}

/** Tab -> plugin entry index; -1 when the plugin does not know it yet, -2 when two entries claim it. */
export function resolveTabIndex(
  payload: { keys: Record<string, number>; ids: string[]; tabs?: Record<string, number> } | null,
  target: { kind: string; id: string },
): number {
  if (!payload || !payload.keys) return -1
  let found = -1
  if (target.kind === 'terminal') {
    const i = payload.tabs ? payload.tabs[target.id] : undefined
    found = typeof i === 'number' ? i : -1
  } else {
    // The tab does not say which host it is on. Conversation ids are unique across hosts.
    const suffix = '|' + target.id
    for (const k of Object.keys(payload.keys)) {
      if (!k.endsWith(suffix)) continue
      const i = payload.keys[k]
      if (i < 0 || (found >= 0 && found !== i)) return -2
      found = i
    }
  }
  return found < payload.ids.length ? found : -1
}

export interface TabMenuHost {
  payload: () => any
  isFav: (i: number) => boolean
  toggle: (i: number) => void
  emit: (msg: any) => void
}

export function installTabMenu(
  cfg: { cls: string; track: string; content: string; closeEvent: string; star: string },
  targetOf: typeof tabTargetOf,
  resolve: typeof resolveTabIndex,
  host: TabMenuHost,
) {
  const SVG_NS = 'http://www.w3.org/2000/svg'
  let reported: boolean | null = null

  const report = (ok: boolean) => {
    if (reported === ok || (ok && reported === null)) return
    reported = ok
    host.emit({ op: 'tab-health', ok })
  }

  const label = (row: any, fav: boolean) => {
    const text = fav ? '取消收藏' : '加入收藏'
    const span = row.querySelector('span')
    if (span.textContent === text) return
    span.textContent = text
    row.querySelector('path').setAttribute('fill', fav ? 'currentColor' : 'none')
  }

  const activate = (target: any) => {
    const payload = host.payload()
    const i = resolve(payload, target)
    if (i >= 0) host.toggle(i)
    // Opened since the last refresh: the plugin looks it up first.
    else host.emit({ op: 'toggle-tab', kind: target.kind, id: target.id })
    window.dispatchEvent(new Event(cfg.closeEvent))
  }

  const makeRow = (content: any, native: any, target: any) => {
    const row = document.createElement('div') as any
    // Orca's own row next to it lends its look, so themes and later restyling carry over.
    row.className = native.className + ' ' + cfg.cls
    row.setAttribute('role', 'menuitem')
    row.setAttribute('tabindex', '-1')
    const svg = document.createElementNS(SVG_NS, 'svg') as any
    svg.setAttribute('class', 'size-3.5 shrink-0')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    const path = document.createElementNS(SVG_NS, 'path') as any
    path.setAttribute('d', cfg.star)
    svg.appendChild(path)
    row.appendChild(svg)
    row.appendChild(document.createElement('span'))
    row.addEventListener('click', (e: any) => {
      e.preventDefault()
      e.stopPropagation()
      activate(target)
    })
    row.addEventListener('pointermove', () => {
      if (document.activeElement !== row) row.focus({ preventScroll: true })
    })
    row.addEventListener('pointerleave', () => {
      if (document.activeElement === row) content.focus({ preventScroll: true })
    })
    // Orca's menu does not know this row, so the keys that reach or leave it are handled here.
    content.addEventListener(
      'keydown',
      (e: any) => {
        if (!row.isConnected) return
        const on = document.activeElement
        if (on === row && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          e.stopPropagation()
          activate(target)
          return
        }
        const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
        if (!step) return
        const rows = [...content.querySelectorAll('[role="menuitem"]')].filter(
          (r: any) => !r.hasAttribute('data-disabled'),
        ) as any[]
        const at = rows.indexOf(on)
        if (at < 0) return
        const next = rows[at + step]
        if (on !== row && next !== row) return
        e.preventDefault()
        e.stopPropagation()
        if (next) next.focus()
      },
      true,
    )
    return row
  }

  /** `root` is a node that just appeared, or the document. */
  const place = (root: any) => {
    if (!root || typeof root.querySelector !== 'function' || !host.payload()) return
    const track = typeof root.matches === 'function' && root.matches(cfg.track) ? root : root.querySelector(cfg.track)
    const content = track && track.closest(cfg.content)
    if (!content) return
    const target = targetOf(content)
    report(target !== null)
    const i = target && target !== 'none' ? resolve(host.payload(), target) : -2
    let row = content.querySelector('.' + cfg.cls)
    if (i === -2) {
      if (row) row.remove()
      return
    }
    if (!row) {
      let colors = track
      while (colors.parentElement !== content) colors = colors.parentElement
      // The dots are menu items too, but sit deeper.
      const native = [...content.querySelectorAll('[role="menuitem"]')].find((r: any) => !colors.contains(r))
      if (!native) return
      row = makeRow(content, native, target)
      content.insertBefore(row, colors)
    }
    label(row, i >= 0 && host.isFav(i))
  }

  return {
    place,
    remove() {
      for (const r of [...document.querySelectorAll('.' + cfg.cls)] as any[]) r.remove()
    },
  }
}
