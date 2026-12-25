import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildFavoriteId, filterAndRankSearchResults, splitSearchTerms } from '../src/model.ts'
import { toPanelSession } from '../src/panel-session.ts'
import type { SessionRecord } from '../src/types.ts'

function rec(sessionId: string, title: string, o: Partial<SessionRecord> = {}): SessionRecord {
  const hostKey = o.hostKey ?? 'local'
  const agent = o.agent ?? 'codex'
  return {
    favoriteId: buildFavoriteId(hostKey, agent, sessionId),
    hostKey,
    hostLabel: '本机',
    envSelector: null,
    sessionId,
    orcaSessionId: null,
    terminalId: null,
    sourceKind: 'history',
    agent,
    title,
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

describe('splitting a search query', () => {
  it('splits on any whitespace, lowercases, folds full-width forms and drops repeats', () => {
    assert.deepEqual(splitSearchTerms('  GPT   旅行2031 '), ['gpt', '旅行2031'])
    assert.deepEqual(splitSearchTerms('ＧＰＴ\u3000旅行２０３１'), ['gpt', '旅行2031'])
    assert.deepEqual(splitSearchTerms('Gpt gpt GPT'), ['gpt'])
    assert.deepEqual(splitSearchTerms(''), [])
  })
})

describe('multi-word search results', () => {
  const letter = rec('letter', 'GPT 旅行2031计划书', { updatedAt: 1_000 })
  const newerNoise = rec('noise', '代理测速记录', { updatedAt: 9_000, snippet: '换成 GPT 模型后' })
  const bodyOnly = rec('body', '周报整理', { updatedAt: 5_000 })
  const titleOneWord = rec('half', '旅行2031 的预算', { updatedAt: 8_000 })

  it('keeps only sessions with every word, title hits first, whatever the order and case of the words', () => {
    const body = new Map([
      ['gpt', new Set(['local|body', 'local|noise'])],
      ['旅行2031', new Set(['local|body', 'local|letter'])],
    ])
    for (const q of ['GPT 旅行2031', 'gpt 旅行2031', '旅行2031 GPT', 'ＧＰＴ 旅行２０３１']) {
      const out = filterAndRankSearchResults([newerNoise, titleOneWord, bodyOnly, letter], q, body)
      assert.deepEqual(out.map((s) => s.sessionId), ['letter', 'body'], q)
    }
  })

  it('a word found only in the body counts when the index matched it for that session', () => {
    const out = filterAndRankSearchResults([bodyOnly], 'gpt 旅行2031', new Map([['gpt', new Set(['local|body'])]]))
    assert.deepEqual(out, [])
  })

  it('body hits are scoped to their host, and duplicates collapse to one entry', () => {
    const remote = rec('body', '周报整理', { hostKey: 'env:r1' })
    const body = new Map([
      ['gpt', new Set(['local|body'])],
      ['旅行2031', new Set(['local|body'])],
    ])
    const out = filterAndRankSearchResults([bodyOnly, remote, bodyOnly], 'GPT 旅行2031', body)
    assert.deepEqual(out.map((s) => s.favoriteId), [bodyOnly.favoriteId])
  })

  it('a single word still lists title hits before newer body hits', () => {
    const body = new Map([['旅行2031', new Set(['local|body'])]])
    const out = filterAndRankSearchResults([bodyOnly, letter], '旅行2031', body)
    assert.deepEqual(out.map((s) => s.sessionId), ['letter', 'body'])
  })
})

it('keeps broad numeric and mixed-language search results valid for the Orca JSON bridge', () => {
  const rows = Array.from({ length: 200 }, (_, i) => rec(
    `demo-${i}`,
    i < 100 ? '旅行2031 GPT \u201c计划\u201d' : '1042 周报',
    { chainIds: i % 2 ? undefined : ['internal-alias'], turnCount: undefined },
  ))
  for (const query of ['2031', '１０４２', 'GPT 旅行２０３１']) {
    const results = filterAndRankSearchResults(rows, query, new Map()).map(toPanelSession)
    const response = { query, hostKey: 'all', results, error: null }
    assert.equal(results.length, 100)
    // A strict JSON validator rejects explicit undefined even though JSON.stringify drops it.
    assert.deepEqual(JSON.parse(JSON.stringify(response)), response)
    assert.ok(results.every((s) => s.turnCount === null && !Object.hasOwn(s, 'chainIds')))
  }
})
