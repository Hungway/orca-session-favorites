import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { buildFavoriteId, groupHistorySessionId } from '../src/model.ts'
import { buildMainInstallExpression, buildStarIndex, NativeStarBridge } from '../src/native-stars.ts'
import { resolveTabIndex, tabTargetOf } from '../src/tab-menu.ts'

const rec = (sessionId: string, hostKey = 'local') =>
  ({ favoriteId: buildFavoriteId(hostKey, 'codex', sessionId), hostKey, sessionId, orcaSessionId: sessionId }) as any

/** A menu whose React ancestors are the tab and the strip's row, as in Orca. */
const menu = (item: any, agent: string | null = 'codex') => {
  const row = { memoizedProps: { item }, return: null }
  const tab = { memoizedProps: { tab: {}, unifiedTabId: 'u', agent }, return: row }
  const menuProps = { memoizedProps: { tab: {}, unifiedTabId: 'u' }, return: tab }
  return { '__reactFiber$x': { memoizedProps: null, return: menuProps } }
}

describe('tab menu: which conversation a tab shows', () => {
  it('reads chats, group rooms and terminal agents', () => {
    const base = { id: 't1', unifiedTabId: 'u' }
    assert.deepEqual(tabTargetOf(menu({ ...base, type: 'agent-session', data: { entityId: 'c1' } })), { kind: 'chat', id: 'c1' })
    assert.deepEqual(tabTargetOf(menu({ ...base, type: 'room', data: { entityId: 'r1' } }, null)), { kind: 'room', id: 'r1' })
    assert.deepEqual(tabTargetOf(menu({ ...base, type: 'terminal', data: {} })), { kind: 'terminal', id: 't1' })
  })

  it('tells a tab without a conversation from one it cannot read', () => {
    const base = { id: 't1', unifiedTabId: 'u' }
    assert.equal(tabTargetOf(menu({ ...base, type: 'terminal', data: {} }, null)), 'none')
    assert.equal(tabTargetOf(menu({ ...base, type: 'browser', data: {} })), 'none')
    assert.equal(tabTargetOf(menu({ ...base, type: 'agent-session', data: {} })), null)
    assert.equal(tabTargetOf(menu({ type: 'agent-session' })), null)
    assert.equal(tabTargetOf({}), null)
  })

  it('finds the plugin entry on any host, and never guesses between two', () => {
    const p = buildStarIndex({
      history: [rec('c1'), rec('c2', 'env:demo'), rec('both'), rec('both', 'env:demo'), rec(groupHistorySessionId('g1', null)), rec(groupHistorySessionId('g1', 'th1'))],
      live: [],
      favorites: [],
      terminalTabs: [
        { hostKey: 'local', tabId: 't1', sessionId: 'c1', updatedAt: 2 },
        { hostKey: 'env:demo', tabId: 't1', sessionId: 'c2', updatedAt: 1 },
        { hostKey: 'local', tabId: 't2', sessionId: 'hidden', updatedAt: 1 },
      ],
    })
    const at = (kind: string, id: string) => p.ids[resolveTabIndex(p, { kind, id })]
    assert.equal(at('chat', 'c1'), rec('c1').favoriteId)
    assert.equal(at('chat', 'c2'), rec('c2', 'env:demo').favoriteId)
    assert.equal(at('room', 'g1'), rec(groupHistorySessionId('g1', null)).favoriteId)
    assert.equal(at('room', 'th1'), rec(groupHistorySessionId('g1', 'th1')).favoriteId)
    assert.equal(at('terminal', 't1'), rec('c1').favoriteId, 'the pane that reported last')
    assert.equal(resolveTabIndex(p, { kind: 'terminal', id: 't2' }), -1)
    assert.equal(resolveTabIndex(p, { kind: 'chat', id: 'both' }), -2)
    assert.equal(resolveTabIndex(p, { kind: 'chat', id: '1' }), -1, 'only whole ids match')
    assert.equal(resolveTabIndex(null, { kind: 'chat', id: 'c1' }), -1)
  })

  it('passes an unknown tab and the menu state on to the worker, and nothing malformed', async () => {
    assert.match(buildMainInstallExpression({ sockPath: '/tmp/x.sock', marker: 'm:' }), /toggle-tab[\s\S]*body\.id\.length > 256/)
    const dir = mkdtempSync(join(tmpdir(), 'sfav-tab-'))
    const seen: any[] = []
    const bridge = new NativeStarBridge({
      install: async () => {},
      onToggle: async () => {},
      onFavoriteTab: async (t) => void seen.push(t),
      onTabMenuHealth: (ok) => void seen.push(ok),
      log: () => {},
      sockDir: dir,
    })
    try {
      await bridge.start()
      const client = createConnection(bridge.sockPath)
      for (const m of [
        { type: 'toggle-tab', kind: 'chat', id: 'new' },
        { type: 'toggle-tab', kind: 'file', id: 'x' },
        { type: 'toggle-tab', kind: 'chat', id: '' },
        { type: 'tab-health', ok: false },
      ]) client.write(JSON.stringify(m) + '\n')
      for (let i = 0; i < 50 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 10))
      assert.deepEqual(seen, [{ kind: 'chat', id: 'new' }, false])
      client.destroy()
    } finally {
      bridge.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
