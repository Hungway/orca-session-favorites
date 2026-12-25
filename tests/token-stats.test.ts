import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { buildFavoriteId, groupHistorySessionId } from '../src/model.ts'
import type { TranscriptFileRef } from '../src/session-store.ts'
import {
  assignSessionTranscriptFiles,
  buildTokenStatsSnapshot,
  buildTokenUsage,
  formatBillionTokens,
  formatCacheHitRate,
  formatTokenCount,
  groupSessionsByAgentWithStats,
  isStatsExcludedAgent,
  parseStoredTokenCache,
  scanHostTokenStats,
  sortSessionsByTokens,
  sumTokenUsages,
} from '../src/token-stats.ts'
import type { AgentUnlistedStatsEntry, HostInfo, SessionRecord, SessionTokenStatsEntry } from '../src/types.ts'

const LOCAL_HOST: HostInfo = {
  key: 'local',
  label: '本机',
  kind: 'local',
  envSelector: null,
  workspaceHostId: 'local',
  online: true,
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  const hostKey = overrides.hostKey ?? 'local'
  const agent = overrides.agent ?? 'codex'
  const sessionId = overrides.sessionId ?? 'demo-sess-1'
  return {
    favoriteId: overrides.favoriteId ?? buildFavoriteId(hostKey, agent, sessionId),
    hostKey,
    hostLabel: hostKey === 'local' ? '本机' : 'RemoteBox',
    envSelector: hostKey === 'local' ? null : 'RemoteBox',
    sessionId,
    orcaSessionId: overrides.orcaSessionId !== undefined ? overrides.orcaSessionId : null,
    resumableSessionId: overrides.resumableSessionId ?? sessionId,
    chainIds: overrides.chainIds,
    terminalId: null,
    sourceKind: 'history',
    agent,
    title: overrides.title ?? '示例会话',
    workspaceId: null,
    workspaceName: 'demo-repo',
    cwd: '/tmp/demo-repo',
    branch: null,
    snippet: null,
    state: 'history',
    running: false,
    messageCount: overrides.messageCount ?? 6,
    turnCount: overrides.turnCount ?? 3,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
  }
}

function findZstd(): string | null {
  for (const cand of ['/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', '/usr/bin/zstd']) {
    if (existsSync(cand)) return cand
  }
  return null
}

describe('token usage math and formatting', () => {
  it('merges cache write into input and computes exact totals and hit rate', () => {
    const u = buildTokenUsage({
      nonCachedInputTokens: 100,
      cacheWriteTokens: 400,
      cacheReadTokens: 1500,
      outputTokens: 250,
    })
    assert.equal(u.inputTokens, 500)
    assert.equal(u.cacheReadTokens, 1500)
    assert.equal(u.outputTokens, 250)
    assert.equal(u.totalTokens, 2250)
    assert.equal(u.cacheHitRate, 0.75)
    assert.equal(formatCacheHitRate(u.cacheHitRate), '75.0%')
  })

  it('returns null cacheHitRate when prompt denominator is zero', () => {
    const u = buildTokenUsage({ outputTokens: 50 })
    assert.equal(u.totalTokens, 50)
    assert.equal(u.cacheHitRate, null)
    assert.equal(formatCacheHitRate(u.cacheHitRate), '—')
  })

  it('formats >= 0.01 B in B (2 decimals for grand total, 4 decimals otherwise) and < 0.01 B in M (2 decimals)', () => {
    assert.equal(formatTokenCount(0), '0 B')
    assert.equal(formatTokenCount(-10), '0 B')
    // Top grand total (2 decimals when >= 0.01 B)
    assert.equal(formatTokenCount(12_008_500_000, 2), '12.01 B')
    assert.equal(formatTokenCount(10_000_000, 2), '0.01 B')
    assert.equal(formatTokenCount(3_500_000, 2), '3.50 M')
    // All other numbers (4 decimals when >= 0.01 B)
    assert.equal(formatBillionTokens(12_008_500_000), '12.0085 B')
    assert.equal(formatBillionTokens(1_234_567_890), '1.2346 B')
    assert.equal(formatBillionTokens(10_000_000), '0.0100 B')
    // Below 0.01 B -> M with 2 decimals
    assert.equal(formatBillionTokens(3_500_000), '3.50 M')
    assert.equal(formatBillionTokens(350_000), '0.35 M')
    assert.equal(formatBillionTokens(35_000), '0.04 M')
    assert.equal(formatBillionTokens(5_442), '0.01 M')
    assert.equal(formatBillionTokens(4_999), '<0.01 M')
    assert.equal(formatBillionTokens(32), '<0.01 M')
  })

  it('excludes no-data sessions from sums and returns null usage when all lack data', () => {
    const a: SessionTokenStatsEntry = {
      favoriteId: 'a',
      hasData: true,
      usage: buildTokenUsage({
        nonCachedInputTokens: 1000,
        cacheWriteTokens: 500,
        cacheReadTokens: 8500,
        outputTokens: 200,
      }),
    }
    const b: SessionTokenStatsEntry = { favoriteId: 'b', hasData: false, usage: null }
    const sum = sumTokenUsages([a, b, null])
    assert.equal(sum.withDataCount, 1)
    assert.equal(sum.noDataCount, 2)
    assert.equal(sum.totalCount, 3)
    assert.equal(sum.usage?.totalTokens, 10200)
    assert.equal(sum.usage?.cacheHitRate, 0.85)

    const emptySum = sumTokenUsages([b, null])
    assert.equal(emptySum.withDataCount, 0)
    assert.equal(emptySum.usage, null)
  })

  it('round-trips stored v2 cache, ignores malformed entries, and drops Pi', () => {
    const parsed = parseStoredTokenCache({
      version: 2,
      hostAgents: {
        'local::claude': {
          fp: 'abc123',
          bySession: {
            'local::claude::s1': { nci: 10, cw: 20, cr: 70, out: 5 },
          },
          unlisted: { nci: 100, cw: 0, cr: 400, out: 50 },
          unlistedFileCount: 2,
        },
        'local::pi': {
          fp: 'pi-fp',
          bySession: { 'local::pi::p1': { nci: 10, cw: 0, cr: 0, out: 5 } },
          unlisted: null,
          unlistedFileCount: 0,
        },
        broken: { unlisted: { nci: 99 } },
      },
    })
    assert.deepEqual(Object.keys(parsed.hostAgents), ['local::claude'])
    assert.equal(isStatsExcludedAgent('pi'), true)
    assert.equal(isStatsExcludedAgent('PI'), true)
    assert.equal(isStatsExcludedAgent('claude'), false)

    const s1 = makeSession({ sessionId: 's1', agent: 'claude' })
    const sPi = makeSession({ sessionId: 'p1', agent: 'pi' })
    const snap = buildTokenStatsSnapshot([s1, sPi], parsed, { scanning: false, updatedAt: 1 })
    assert.equal(snap.bySessionId[s1.favoriteId]?.usage?.totalTokens, 105)
    assert.equal(snap.bySessionId[sPi.favoriteId], undefined)
    assert.equal(snap.unlistedByHostAgent['local::claude']?.usage.totalTokens, 550)
    assert.equal(snap.unlistedByHostAgent['local::claude']?.fileCount, 2)
    assert.equal(snap.unlistedByHostAgent['local::pi'], undefined)
  })
})

describe('sorting, grouping, unlisted buckets, Pi exclusion, and file ownership', () => {
  const sHigh = makeSession({ sessionId: 'high', agent: 'codex', updatedAt: 100 })
  const sMid = makeSession({ sessionId: 'mid', agent: 'claude', updatedAt: 200 })
  const sLow = makeSession({ sessionId: 'low', agent: 'codex', updatedAt: 300 })
  const sNoData = makeSession({ sessionId: 'none', agent: 'codex', updatedAt: 999 })
  const sAllNoData = makeSession({ sessionId: 'cb-none', agent: 'codebuddy', updatedAt: 500 })
  const sPi = makeSession({ sessionId: 'pi-1', agent: 'pi', updatedAt: 800 })

  const stats: Record<string, SessionTokenStatsEntry> = {
    [sHigh.favoriteId]: {
      favoriteId: sHigh.favoriteId,
      hasData: true,
      usage: buildTokenUsage({ nonCachedInputTokens: 1_000_000, cacheReadTokens: 9_000_000, outputTokens: 100_000 }),
    },
    [sMid.favoriteId]: {
      favoriteId: sMid.favoriteId,
      hasData: true,
      usage: buildTokenUsage({ nonCachedInputTokens: 500_000, cacheReadTokens: 4_500_000, outputTokens: 50_000 }),
    },
    [sLow.favoriteId]: {
      favoriteId: sLow.favoriteId,
      hasData: true,
      usage: buildTokenUsage({ nonCachedInputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 10_000 }),
    },
    [sNoData.favoriteId]: { favoriteId: sNoData.favoriteId, hasData: false, usage: null },
    [sAllNoData.favoriteId]: { favoriteId: sAllNoData.favoriteId, hasData: false, usage: null },
    [sPi.favoriteId]: {
      favoriteId: sPi.favoriteId,
      hasData: true,
      usage: buildTokenUsage({ nonCachedInputTokens: 999_999, outputTokens: 1 }),
    },
  }

  const unlisted: AgentUnlistedStatsEntry[] = [
    {
      hostKey: 'local',
      agent: 'codex',
      usage: buildTokenUsage({ nonCachedInputTokens: 2_000_000, cacheReadTokens: 8_000_000, outputTokens: 500_000 }),
      fileCount: 4,
    },
    {
      hostKey: 'local',
      agent: 'pi',
      usage: buildTokenUsage({ nonCachedInputTokens: 500_000 }),
      fileCount: 1,
    },
  ]

  it('sorts flat sessions descending and ascending, drops Pi, and keeps no-data last', () => {
    const desc = sortSessionsByTokens([sNoData, sPi, sLow, sHigh, sMid], stats, 'desc')
    assert.deepEqual(
      desc.map((s) => s.sessionId),
      ['high', 'mid', 'low', 'none'],
    )

    const asc = sortSessionsByTokens([sNoData, sPi, sHigh, sMid, sLow], stats, 'asc')
    assert.deepEqual(
      asc.map((s) => s.sessionId),
      ['low', 'mid', 'high', 'none'],
    )
  })

  it('groups by agent with unlisted bucket in subtotals, separates no-data count, and excludes Pi', () => {
    const all = [sNoData, sPi, sAllNoData, sLow, sMid, sHigh]

    const descGroups = groupSessionsByAgentWithStats(all, stats, 'desc', unlisted)
    assert.deepEqual(
      descGroups.map((g) => g.agent),
      ['codex', 'claude', 'codebuddy'],
    )
    // codex subtotal = high (10.1M) + low (0.31M) + unlisted (10.5M) = 20.91M
    assert.equal(descGroups[0].usage?.totalTokens, 10_100_000 + 310_000 + 10_500_000)
    assert.equal(descGroups[0].withDataCount, 2)
    assert.equal(descGroups[0].noDataCount, 1)
    assert.equal(descGroups[0].unlisted?.fileCount, 4)
    assert.deepEqual(
      descGroups[0].items.map((x) => x.session.sessionId),
      ['high', 'low'],
    )
    assert.equal(descGroups[2].usage, null)
    assert.equal(descGroups[2].noDataCount, 1)
    assert.equal(descGroups[2].items.length, 0)
  })

  it('assigns each transcript file to at most one session and skips Pi', () => {
    const olderFailed = makeSession({
      sessionId: 'orca-old',
      orcaSessionId: 'orca-old',
      resumableSessionId: 'empty-new-native',
      chainIds: ['shared-native', 'empty-new-native'],
      agent: 'dsh',
      updatedAt: 1000,
    })
    const activeOwner = makeSession({
      sessionId: 'orca-active',
      orcaSessionId: 'orca-active',
      resumableSessionId: 'shared-native',
      chainIds: ['shared-native'],
      agent: 'dsh',
      updatedAt: 2000,
    })
    const piSession = makeSession({ sessionId: 'pi-sess', agent: 'pi', updatedAt: 3000 })
    const searchFiles = new Map<string, TranscriptFileRef[]>([
      ['shared-native', [{ agent: 'dsh', filePath: '/tmp/shared.v4.jsonl.zstd' }]],
      ['empty-new-native', [{ agent: 'dsh', filePath: '/tmp/empty.v4.jsonl.zstd' }]],
      ['pi-sess', [{ agent: 'pi', filePath: '/tmp/pi.jsonl' }]],
      ['orca-old', [{ agent: 'dsh', filePath: '/tmp/agent-session-domain.db#orca-journal:orca-old' }]],
    ])

    const assigned = assignSessionTranscriptFiles([olderFailed, activeOwner, piSession], searchFiles)
    assert.deepEqual(
      assigned.get(activeOwner.favoriteId)?.map((f) => f.filePath),
      ['/tmp/shared.v4.jsonl.zstd'],
    )
    assert.deepEqual(
      assigned.get(olderFailed.favoriteId)?.map((f) => f.filePath),
      ['/tmp/empty.v4.jsonl.zstd'],
    )
    assert.equal(assigned.get(piSession.favoriteId), undefined)
  })
})

describe('host-wide transcript scanning, cross-file global dedup, unlisted buckets, and cache', () => {
  let dir = ''

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-tokens-v2-test-'))
  })

  after(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('dedups cross-file duplicate messages to the earliest session/file across Claude, Codex, DSH, Antigravity, CodeBuddy; puts unlisted into 其他; excludes Pi', async () => {
    const claudeRoot = join(dir, 'claude-projects')
    const codexRoot = join(dir, 'codex-sessions')
    const codexArchRoot = join(dir, 'codex-archived')
    const dshRoot = join(dir, 'dsh-sessions')
    const agyRoot = join(dir, 'agy-brain')
    const cbRoot = join(dir, 'codebuddy-projects')
    const piRoot = join(dir, 'pi-sessions')
    for (const d of [claudeRoot, codexRoot, codexArchRoot, dshRoot, agyRoot, cbRoot, piRoot]) {
      mkdirSync(d, { recursive: true })
    }

    // 1. Claude:
    // - Session C1 (earlier) has msg-shared + msg-c1 + subagent msg-sub1
    // - Session C2 (later fork) copies msg-shared + adds msg-c2 (msg-shared MUST count once on C1 only!)
    // - Unlisted worker file has msg-shared (copied again) + msg-worker (only msg-worker goes to unlisted!)
    const claudeC1 = join(claudeRoot, 'c1.jsonl')
    const claudeC1SubDir = join(claudeRoot, 'c1', 'subagents')
    mkdirSync(claudeC1SubDir, { recursive: true })
    const claudeC1Sub = join(claudeC1SubDir, 'agent-sub1.jsonl')
    const claudeC2 = join(claudeRoot, 'c2.jsonl')
    const claudeWorker = join(claudeRoot, 'worker-unlisted.jsonl')

    writeFileSync(
      claudeC1,
      [
        // Streaming chunk 1 (partial)
        JSON.stringify({
          type: 'assistant',
          uuid: 'u1',
          message: {
            id: 'msg-shared',
            usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 50 },
          },
        }),
        // Streaming chunk 2 (final)
        JSON.stringify({
          type: 'assistant',
          uuid: 'u2',
          message: {
            id: 'msg-shared',
            usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 120 },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'u3',
          message: {
            id: 'msg-c1',
            usage: { input_tokens: 5, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 80 },
          },
        }),
      ].join('\n') + '\n',
    )
    writeFileSync(
      claudeC1Sub,
      [
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg-shared',
            usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 120 },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg-sub1',
            usage: { input_tokens: 20, cache_creation_input_tokens: 300, cache_read_input_tokens: 500, output_tokens: 40 },
          },
        }),
      ].join('\n') + '\n',
    )
    writeFileSync(
      claudeC2,
      [
        // Cross-file duplicate of msg-shared from C1 (must NOT be counted on C2!)
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg-shared',
            usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 120 },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg-c2',
            usage: { input_tokens: 30, cache_creation_input_tokens: 400, cache_read_input_tokens: 1000, output_tokens: 70 },
          },
        }),
      ].join('\n') + '\n',
    )
    writeFileSync(
      claudeWorker,
      [
        // Duplicate of msg-shared + distinct worker message
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg-shared',
            usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 120 },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg-worker',
            usage: { input_tokens: 100, cache_creation_input_tokens: 500, cache_read_input_tokens: 4000, output_tokens: 200 },
          },
        }),
      ].join('\n') + '\n',
    )
    // Ensure deterministic earliest-first timestamps: C1 (1700000100) < C2 (1700000200) < Worker (1700000300)
    utimesSync(claudeC1, 1_700_000_100, 1_700_000_100)
    utimesSync(claudeC1Sub, 1_700_000_110, 1_700_000_110)
    utimesSync(claudeC2, 1_700_000_200, 1_700_000_200)
    utimesSync(claudeWorker, 1_700_000_300, 1_700_000_300)

    // 2. Codex:
    // - X1 (parent in history) with last_token_usage + duplicate rate-limit broadcast
    // - X2 (fork in history) inheriting X1's cumulative total_token_usage baseline (25,500) + adding 5,100 new
    // - Archived unlisted file in archived_sessions (must enter unlisted!)
    const codexX1 = join(codexRoot, 'rollout-2026-11-01T10-00-00-11111111-1111-1111-1111-111111111111.jsonl')
    const codexX2Fork = join(codexRoot, 'rollout-2026-11-01T10-05-00-22222222-2222-2222-2222-222222222222.jsonl')
    const codexArchived = join(codexArchRoot, 'rollout-2026-10-01T08-00-00-33333333-3333-3333-3333-333333333333.jsonl')
    writeFileSync(
      codexX1,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: '11111111-1111-1111-1111-111111111111', timestamp: '2026-11-01T10:00:00.000Z' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-11-01T10:00:01.000Z', payload: { type: 'token_count', info: null } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-11-01T10:00:10.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 10000, cached_input_tokens: 6000, output_tokens: 200, total_tokens: 10200 },
              last_token_usage: { input_tokens: 10000, cached_input_tokens: 6000, output_tokens: 200, total_tokens: 10200 },
            },
          },
        }),
        // Duplicate rate-limit broadcast
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-11-01T10:00:11.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 10000, cached_input_tokens: 6000, output_tokens: 200, total_tokens: 10200 },
              last_token_usage: { input_tokens: 10000, cached_input_tokens: 6000, output_tokens: 200, total_tokens: 10200 },
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-11-01T10:00:20.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 25000, cached_input_tokens: 20000, output_tokens: 500, total_tokens: 25500 },
              last_token_usage: { input_tokens: 15000, cached_input_tokens: 14000, output_tokens: 300, total_tokens: 15300 },
            },
          },
        }),
      ].join('\n') + '\n',
    )
    writeFileSync(
      codexX2Fork,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: {
            id: '22222222-2222-2222-2222-222222222222',
            forked_from_id: '11111111-1111-1111-1111-111111111111',
            timestamp: '2026-11-01T10:05:00.000Z',
          },
        }),
        // Inherited parent baseline 25,500 -> first total=30,600, last=5,100 (must count ONLY 5,100, NOT 30,600!)
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-11-01T10:05:10.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 30000, cached_input_tokens: 23000, output_tokens: 600, total_tokens: 30600 },
              last_token_usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 100, total_tokens: 5100 },
            },
          },
        }),
      ].join('\n') + '\n',
    )
    writeFileSync(
      codexArchived,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: '33333333-3333-3333-3333-333333333333', timestamp: '2026-10-01T08:00:00.000Z' } }),
        // Legacy format without last_token_usage (exercises fallback monotonic peak path)
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-10-01T08:00:10.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 8000, cached_input_tokens: 5000, output_tokens: 400, total_tokens: 8400 },
            },
          },
        }),
      ].join('\n') + '\n',
    )

    // 3. DSH: cross-file duplicate dsh-m1 between D1 (earlier createdAt=1000) and D2 (later createdAt=2000)
    const d1Dir = join(dshRoot, 'd1')
    const d2Dir = join(dshRoot, 'd2')
    mkdirSync(d1Dir, { recursive: true })
    mkdirSync(d2Dir, { recursive: true })
    const d1Raw = join(d1Dir, 'session.v4.jsonl')
    const d2File = join(d2Dir, 'session.v4.jsonl')
    writeFileSync(
      d1Raw,
      [
        JSON.stringify({ type: 'session', version: 4, id: 'd1', createdAt: 1_700_000_001_000 }),
        JSON.stringify({
          type: 'assistant/attempt',
          seq: 1,
          data: { stream: [{ chunk: { usage: { inputTokens: 9999, outputTokens: 999 } } }] },
        }),
        JSON.stringify({
          type: 'assistant/message',
          seq: 2,
          time: 1000,
          data: {
            message: { id: 'dsh-m1' },
            usage: { inputTokens: 400, cacheReadTokens: 1600, cacheWriteTokens: 200, outputTokens: 50 },
          },
        }),
      ].join('\n') + '\n',
    )
    const zstdBin = findZstd()
    let d1File = d1Raw
    if (zstdBin) {
      d1File = join(d1Dir, 'session.v4.jsonl.zstd')
      execFileSync(zstdBin, ['-q', '-f', d1Raw, '-o', d1File])
      rmSync(d1Raw)
    }
    writeFileSync(
      d2File,
      [
        JSON.stringify({ type: 'session', version: 4, id: 'd2', createdAt: 1_700_000_002_000 }),
        // Copied duplicate of dsh-m1 (must stay on D1, NOT D2!)
        JSON.stringify({
          type: 'assistant/message',
          seq: 2,
          time: 1000,
          data: {
            message: { id: 'dsh-m1' },
            usage: { inputTokens: 400, cacheReadTokens: 1600, cacheWriteTokens: 200, outputTokens: 50 },
          },
        }),
        JSON.stringify({
          type: 'compaction/summary',
          seq: 3,
          time: 2000,
          data: {
            compactionId: 'cmp-d2',
            usage: { inputTokens: 300, cacheReadTokens: 700, outputTokens: 40 },
          },
        }),
      ].join('\n') + '\n',
    )

    // 4. Antigravity: brain with transcript_full.jsonl + chunks/ mirror (chunks/ MUST be skipped!)
    const agyLogs = join(agyRoot, 'a1', '.system_generated', 'logs')
    const agyChunks = join(agyLogs, 'chunks', 'transcript')
    mkdirSync(agyChunks, { recursive: true })
    const agyFull = join(agyLogs, 'transcript_full.jsonl')
    const agyShort = join(agyLogs, 'transcript.jsonl')
    const agyChunk = join(agyChunks, '00000000.jsonl')
    const agyLine = JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T00:00:01Z',
      response_id: 'resp-a1',
      input_tokens: 1000,
      cache_read_tokens: 2000,
      output_tokens: 150,
    })
    writeFileSync(agyFull, agyLine + '\n')
    writeFileSync(agyShort, agyLine + '\n')
    // Chunk mirror without response_id must never be scanned or double-counted!
    writeFileSync(
      agyChunk,
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T00:00:01Z',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 150,
      }) + '\n',
    )

    // 5. CodeBuddy + Multi-agent Bot Group Room (owns a CodeBuddy file AND a Claude file)
    const cbMain = join(cbRoot, 'cb-room.jsonl')
    const claudeRoom = join(claudeRoot, 'claude-room.jsonl')
    writeFileSync(
      cbMain,
      [
        JSON.stringify({ type: 'session-meta', timestamp: 1_700_000_400_000 }),
        JSON.stringify({
          type: 'function_call',
          providerData: {
            messageId: 'cb-msg-1',
            rawUsage: {
              prompt_tokens: 10000,
              completion_tokens: 300,
              total_tokens: 10300,
              prompt_cache_hit_tokens: 8000,
              prompt_cache_miss_tokens: 2000,
            },
          },
        }),
      ].join('\n') + '\n',
    )
    writeFileSync(
      claudeRoom,
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg-room-claude',
          usage: { input_tokens: 50, cache_creation_input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 60 },
        },
      }) + '\n',
    )
    utimesSync(claudeRoom, 1_700_000_400, 1_700_000_400)

    // 6. Pi file (must NEVER be scanned or reported!)
    const piFile = join(piRoot, 'pi-1.jsonl')
    writeFileSync(
      piFile,
      JSON.stringify({
        type: 'message',
        id: 'pi-1',
        message: { role: 'assistant', usage: { input: 500, output: 100, cacheRead: 4500, cacheWrite: 0 } },
      }) + '\n',
    )

    const sC1 = makeSession({ sessionId: 'c1', agent: 'claude', createdAt: 1_700_000_100_000 })
    const sC2 = makeSession({ sessionId: 'c2', agent: 'claude', createdAt: 1_700_000_200_000 })
    const sX1 = makeSession({ sessionId: '11111111-1111-1111-1111-111111111111', agent: 'codex' })
    const sX2 = makeSession({ sessionId: '22222222-2222-2222-2222-222222222222', agent: 'codex' })
    const sD1 = makeSession({ sessionId: 'd1', agent: 'dsh' })
    const sD2 = makeSession({ sessionId: 'd2', agent: 'dsh' })
    const sA1 = makeSession({ sessionId: 'a1', agent: 'antigravity' })
    const roomSid = groupHistorySessionId('grp-1', null)
    const sRoom = makeSession({
      favoriteId: buildFavoriteId('local', 'group', roomSid),
      sessionId: roomSid,
      agent: 'claude',
      title: '演示群聊',
      chainIds: ['cb-room', 'claude-room'],
    })
    const sPi = makeSession({ sessionId: 'pi-1', agent: 'pi' })

    const sessions = [sC1, sC2, sX1, sX2, sD1, sD2, sA1, sRoom, sPi]
    const fileMap = new Map<string, TranscriptFileRef[]>([
      [sC1.favoriteId, [{ agent: 'claude', filePath: claudeC1 }]],
      [sC2.favoriteId, [{ agent: 'claude', filePath: claudeC2 }]],
      [sX1.favoriteId, [{ agent: 'codex', filePath: codexX1 }]],
      [sX2.favoriteId, [{ agent: 'codex', filePath: codexX2Fork }]],
      [sD1.favoriteId, [{ agent: 'dsh', filePath: d1File }]],
      [sD2.favoriteId, [{ agent: 'dsh', filePath: d2File }]],
      // Intentionally point session-search ref to transcript.jsonl to test auto-upgrade to transcript_full.jsonl
      [sA1.favoriteId, [{ agent: 'antigravity', filePath: agyShort }]],
      [
        sRoom.favoriteId,
        [
          { agent: 'codebuddy', filePath: cbMain },
          { agent: 'claude', filePath: claudeRoom },
        ],
      ],
      [sPi.favoriteId, [{ agent: 'pi', filePath: piFile }]],
    ])

    const scanOpts = {
      useDefaultRoots: false,
      scanRoots: {
        claude: [claudeRoot],
        codex: [codexRoot, codexArchRoot],
        dsh: [dshRoot],
        antigravity: [agyRoot],
        codebuddy: [cbRoot],
      },
    }

    const cold = await scanHostTokenStats(LOCAL_HOST, sessions, fileMap, {}, scanOpts)
    assert.equal(cold.ok, true)
    assert.equal(cold.updatedAgents, 5)
    assert.equal(cold.unchangedAgents, 0)
    assert.equal(cold.hostAgents['local::pi'], undefined)

    const snap = buildTokenStatsSnapshot(
      sessions,
      { version: 2, hostAgents: cold.hostAgents },
      { scanning: false, updatedAt: 1 },
    )

    // Claude C1 gets msg-shared (3130) + msg-c1 (3285) + msg-sub1 (860) = 7275
    assert.equal(snap.bySessionId[sC1.favoriteId]?.usage?.totalTokens, 7275)
    // Claude C2 gets ONLY msg-c2 (1500) — msg-shared was deduped to earlier C1!
    assert.equal(snap.bySessionId[sC2.favoriteId]?.usage?.totalTokens, 1500)
    // Claude unlisted gets ONLY msg-worker (4800) — msg-shared was deduped to earlier C1!
    assert.equal(snap.unlistedByHostAgent['local::claude']?.usage.totalTokens, 4800)
    assert.equal(snap.unlistedByHostAgent['local::claude']?.fileCount, 1)

    // Codex X1 = 10200 + 15300 = 25500
    assert.equal(snap.bySessionId[sX1.favoriteId]?.usage?.totalTokens, 25500)
    // Codex X2 fork = ONLY 5100 (inherited 25500 parent baseline NOT double-counted!)
    assert.equal(snap.bySessionId[sX2.favoriteId]?.usage?.totalTokens, 5100)
    // Codex archived unlisted = 8400
    assert.equal(snap.unlistedByHostAgent['local::codex']?.usage.totalTokens, 8400)
    assert.equal(snap.unlistedByHostAgent['local::codex']?.fileCount, 1)

    // DSH D1 gets dsh-m1 (2250); D2 gets ONLY cmp-d2 (1040), NOT duplicated dsh-m1!
    assert.equal(snap.bySessionId[sD1.favoriteId]?.usage?.totalTokens, 2250)
    assert.equal(snap.bySessionId[sD2.favoriteId]?.usage?.totalTokens, 1040)

    // Antigravity A1 = 3150 (chunks/ NOT double-counted, transcript.jsonl upgraded to transcript_full.jsonl)
    assert.equal(snap.bySessionId[sA1.favoriteId]?.usage?.totalTokens, 3150)
    assert.equal(snap.unlistedByHostAgent['local::antigravity'], undefined)

    // Multi-agent Bot Group Room splits cleanly across claude (1110) and codebuddy (10300)
    const roomEntry = snap.bySessionId[sRoom.favoriteId]
    assert.equal(roomEntry?.usage?.totalTokens, 11410)
    assert.equal(roomEntry?.byAgent?.claude?.totalTokens, 1110)
    assert.equal(roomEntry?.byAgent?.codebuddy?.totalTokens, 10300)

    // Grouped agent subtotals equal exact host-wide totals per agent!
    const groups = groupSessionsByAgentWithStats(
      sessions,
      snap.bySessionId,
      'desc',
      Object.values(snap.unlistedByHostAgent),
    )
    const byAg = Object.fromEntries(groups.map((g) => [g.agent, g]))
    assert.equal(byAg.pi, undefined)
    // Claude subtotal = C1(7275) + C2(1500) + Room.claude(1110) + Worker(4800) = 14685 (NO CodeBuddy leakage!)
    assert.equal(byAg.claude.usage?.totalTokens, 7275 + 1500 + 1110 + 4800)
    // CodeBuddy subtotal = Room.codebuddy(10300)
    assert.equal(byAg.codebuddy.usage?.totalTokens, 10300)
    // Codex subtotal = X1(25500) + X2(5100) + Archived(8400) = 39000
    assert.equal(byAg.codex.usage?.totalTokens, 39000)

    // Pi completely omitted
    assert.equal(snap.bySessionId[sPi.favoriteId], undefined)

    // Warm scan: 0 updated agents, 5 cached
    const warm = await scanHostTokenStats(LOCAL_HOST, sessions, fileMap, cold.hostAgents, scanOpts)
    assert.equal(warm.ok, true)
    assert.equal(warm.updatedAgents, 0)
    assert.equal(warm.unchangedAgents, 5)

    // Mutate only CodeBuddy file -> only 1 agent rescans, 4 stay cached
    writeFileSync(
      cbMain,
      [
        JSON.stringify({ type: 'session-meta', timestamp: 1_700_000_400_000 }),
        JSON.stringify({
          type: 'function_call',
          providerData: {
            messageId: 'cb-msg-1',
            rawUsage: {
              prompt_tokens: 10000,
              completion_tokens: 300,
              total_tokens: 10300,
              prompt_cache_hit_tokens: 8000,
              prompt_cache_miss_tokens: 2000,
            },
          },
        }),
        JSON.stringify({
          type: 'function_call',
          providerData: {
            messageId: 'cb-msg-2',
            rawUsage: {
              prompt_tokens: 2000,
              completion_tokens: 100,
              total_tokens: 2100,
              prompt_cache_hit_tokens: 1500,
              prompt_cache_miss_tokens: 500,
            },
          },
        }),
      ].join('\n') + '\n',
    )
    const inc = await scanHostTokenStats(LOCAL_HOST, sessions, fileMap, warm.hostAgents, scanOpts)
    assert.equal(inc.ok, true)
    assert.equal(inc.updatedAgents, 1)
    assert.equal(inc.unchangedAgents, 4)
    const snapAfter = buildTokenStatsSnapshot(
      sessions,
      { version: 2, hostAgents: inc.hostAgents },
      { scanning: false, updatedAt: 2 },
    )
    assert.equal(snapAfter.bySessionId[sRoom.favoriteId]?.byAgent?.codebuddy?.totalTokens, 12400)
  })
})
