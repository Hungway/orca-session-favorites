import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { buildFavoriteId } from '../src/model.ts'
import type { TranscriptFileRef } from '../src/session-store.ts'
import {
  assignSessionTranscriptFiles,
  buildTokenUsage,
  cacheEntryToStatsEntry,
  formatBillionTokens,
  formatCacheHitRate,
  groupSessionsByAgentWithStats,
  parseStoredTokenCache,
  scanHostTokenStats,
  sortSessionsByTokens,
  sumTokenUsages,
} from '../src/token-stats.ts'
import type { HostInfo, SessionRecord, SessionTokenStatsEntry } from '../src/types.ts'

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
    favoriteId: buildFavoriteId(hostKey, agent, sessionId),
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
    // 1500 / (100 + 400 + 1500) = 0.75
    assert.equal(u.cacheHitRate, 0.75)
    assert.equal(formatCacheHitRate(u.cacheHitRate), '75.0%')
  })

  it('returns null cacheHitRate when prompt denominator is zero', () => {
    const u = buildTokenUsage({ outputTokens: 50 })
    assert.equal(u.totalTokens, 50)
    assert.equal(u.cacheHitRate, null)
    assert.equal(formatCacheHitRate(u.cacheHitRate), '—')
  })

  it('always formats in billion tokens (B) with precision for small sessions', () => {
    assert.equal(formatBillionTokens(0), '0 B')
    assert.equal(formatBillionTokens(-10), '0 B')
    assert.equal(formatBillionTokens(1_234_567_890), '1.2346 B')
    assert.equal(formatBillionTokens(3_500_000), '0.0035 B')
    assert.equal(formatBillionTokens(350_000), '0.00035 B')
    assert.equal(formatBillionTokens(35_000), '0.000035 B')
    assert.equal(formatBillionTokens(5_442), '0.000005 B')
    assert.equal(formatBillionTokens(32), '<0.000001 B')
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
    assert.equal(sum.totalCount, 3)
    assert.equal(sum.usage?.totalTokens, 10200)
    assert.equal(sum.usage?.cacheHitRate, 0.85)

    const emptySum = sumTokenUsages([b, null])
    assert.equal(emptySum.withDataCount, 0)
    assert.equal(emptySum.usage, null)
  })

  it('round-trips stored cache and ignores malformed entries', () => {
    const parsed = parseStoredTokenCache({
      version: 1,
      entries: {
        'local::claude::s1': { fp: 'abc123', hasData: true, nci: 10, cw: 20, cr: 70, out: 5 },
        broken: { nci: 99 },
      },
    })
    assert.deepEqual(Object.keys(parsed.entries), ['local::claude::s1'])
    const entry = cacheEntryToStatsEntry('local::claude::s1', parsed.entries['local::claude::s1'])
    assert.equal(entry.hasData, true)
    assert.equal(entry.usage?.totalTokens, 105)
    assert.equal(entry.usage?.cacheHitRate, 0.7)
  })
})

describe('sorting, grouping, and file ownership', () => {
  const sHigh = makeSession({ sessionId: 'high', agent: 'codex', updatedAt: 100 })
  const sMid = makeSession({ sessionId: 'mid', agent: 'claude', updatedAt: 200 })
  const sLow = makeSession({ sessionId: 'low', agent: 'codex', updatedAt: 300 })
  const sNoData = makeSession({ sessionId: 'none', agent: 'codex', updatedAt: 999 })
  const sAllNoData = makeSession({ sessionId: 'cb-none', agent: 'codebuddy', updatedAt: 500 })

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
  }

  it('sorts flat sessions descending and ascending while keeping no-data sessions at the end', () => {
    const desc = sortSessionsByTokens([sNoData, sLow, sHigh, sMid], stats, 'desc')
    assert.deepEqual(
      desc.map((s) => s.sessionId),
      ['high', 'mid', 'low', 'none'],
    )

    const asc = sortSessionsByTokens([sNoData, sHigh, sMid, sLow], stats, 'asc')
    assert.deepEqual(
      asc.map((s) => s.sessionId),
      ['low', 'mid', 'high', 'none'],
    )
  })

  it('groups by agent with subtotals and sorts both groups and sessions within each group', () => {
    const all = [sNoData, sAllNoData, sLow, sMid, sHigh]

    const descGroups = groupSessionsByAgentWithStats(all, stats, 'desc')
    assert.deepEqual(
      descGroups.map((g) => g.agent),
      ['codex', 'claude', 'codebuddy'],
    )
    assert.equal(descGroups[0].usage?.totalTokens, 10_100_000 + 310_000)
    assert.equal(descGroups[0].withDataCount, 2)
    assert.equal(descGroups[0].totalCount, 3)
    assert.deepEqual(
      descGroups[0].sessions.map((s) => s.sessionId),
      ['high', 'low', 'none'],
    )
    assert.equal(descGroups[2].usage, null)

    const ascGroups = groupSessionsByAgentWithStats(all, stats, 'asc')
    assert.deepEqual(
      ascGroups.map((g) => g.agent),
      ['claude', 'codex', 'codebuddy'],
    )
    assert.deepEqual(
      ascGroups[1].sessions.map((s) => s.sessionId),
      ['low', 'high', 'none'],
    )
  })

  it('assigns each transcript file to at most one session to prevent cross-session double counting', () => {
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
    const searchFiles = new Map<string, TranscriptFileRef[]>([
      ['shared-native', [{ agent: 'dsh', filePath: '/tmp/shared.v4.jsonl.zstd' }]],
      ['empty-new-native', [{ agent: 'dsh', filePath: '/tmp/empty.v4.jsonl.zstd' }]],
      ['orca-old', [{ agent: 'dsh', filePath: '/tmp/agent-session-domain.db#orca-journal:orca-old' }]],
    ])

    const assigned = assignSessionTranscriptFiles([olderFailed, activeOwner], searchFiles)
    assert.deepEqual(
      assigned.get(activeOwner.favoriteId)?.map((f) => f.filePath),
      ['/tmp/shared.v4.jsonl.zstd'],
    )
    assert.deepEqual(
      assigned.get(olderFailed.favoriteId)?.map((f) => f.filePath),
      ['/tmp/empty.v4.jsonl.zstd'],
    )
  })
})

describe('transcript token parsing, deduplication, and incremental cache', () => {
  let dir = ''

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-tokens-test-'))
  })

  after(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('parses Claude, Codex, Antigravity, DSH, CodeBuddy, Pi, handles dedup, and uses incremental cache', async () => {
    // 1. Claude: streaming chunks with same message.id + multi-block duplicates + subagents/*.jsonl
    const claudeMain = join(dir, 'claude-demo.jsonl')
    const claudeSubDir = join(dir, 'claude-demo', 'subagents')
    mkdirSync(claudeSubDir, { recursive: true })
    const claudeSub = join(claudeSubDir, 'agent-sub1.jsonl')
    writeFileSync(
      claudeMain,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
        // Streaming chunk 1 (partial output_tokens)
        JSON.stringify({
          type: 'assistant',
          uuid: 'u1',
          requestId: 'req-1',
          message: {
            id: 'msg-1',
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 1000,
              cache_read_input_tokens: 2000,
              output_tokens: 50,
            },
          },
        }),
        // Streaming chunk 2 / second content block for SAME msg-1 (final output_tokens=120)
        JSON.stringify({
          type: 'assistant',
          uuid: 'u2',
          requestId: 'req-1',
          message: {
            id: 'msg-1',
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 1000,
              cache_read_input_tokens: 2000,
              output_tokens: 120,
            },
          },
        }),
        // Second distinct assistant message
        JSON.stringify({
          type: 'assistant',
          uuid: 'u3',
          requestId: 'req-2',
          message: {
            id: 'msg-2',
            usage: {
              input_tokens: 5,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 3000,
              output_tokens: 80,
            },
          },
        }),
      ].join('\n') + '\n',
    )
    writeFileSync(
      claudeSub,
      [
        // Duplicate of msg-1 must be deduped even across subagent file
        JSON.stringify({
          type: 'assistant',
          uuid: 'u-dup',
          message: {
            id: 'msg-1',
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 1000,
              cache_read_input_tokens: 2000,
              output_tokens: 120,
            },
          },
        }),
        // Distinct subagent message
        JSON.stringify({
          type: 'assistant',
          uuid: 'u-sub',
          message: {
            id: 'msg-sub-1',
            usage: {
              input_tokens: 20,
              cache_creation_input_tokens: 300,
              cache_read_input_tokens: 500,
              output_tokens: 40,
            },
          },
        }),
      ].join('\n') + '\n',
    )

    // 2. Codex: duplicate token_count events, info:null, and a mid-file cumulative reset
    const codexFile = join(dir, 'codex-demo.jsonl')
    writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 10000,
                cached_input_tokens: 6000,
                cache_write_input_tokens: 0,
                output_tokens: 200,
                total_tokens: 10200,
              },
            },
          },
        }),
        // Exact duplicate event (Codex emits repeats on rate-limit updates)
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 10000,
                cached_input_tokens: 6000,
                cache_write_input_tokens: 0,
                output_tokens: 200,
                total_tokens: 10200,
              },
            },
          },
        }),
        // Cumulative growth in segment 1
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 25000,
                cached_input_tokens: 20000,
                cache_write_input_tokens: 0,
                output_tokens: 500,
                total_tokens: 25500,
              },
            },
          },
        }),
        // Simulated mid-file reset (segment 2)
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 5000,
                cached_input_tokens: 3000,
                cache_write_input_tokens: 0,
                output_tokens: 100,
                total_tokens: 5100,
              },
            },
          },
        }),
      ].join('\n') + '\n',
    )

    // 3. Antigravity: rotated 2-file chain with one duplicated copied step
    const agy1 = join(dir, 'agy-seg1.jsonl')
    const agy2 = join(dir, 'agy-seg2.jsonl')
    writeFileSync(
      agy1,
      [
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T00:00:01Z',
          response_id: 'resp-a',
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 100,
        }),
        JSON.stringify({
          step_index: 4,
          type: 'CHECKPOINT',
          created_at: '2026-12-01T00:01:00Z',
          input_tokens: 300,
          cache_read_tokens: 1000,
          output_tokens: 50,
        }),
      ].join('\n') + '\n',
    )
    writeFileSync(
      agy2,
      [
        // Copied duplicate of resp-a across segment must be deduped
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T00:00:01Z',
          response_id: 'resp-a',
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 100,
        }),
        // New turn in segment 2
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-02T00:00:01Z',
          response_id: 'resp-b',
          input_tokens: 500,
          cache_read_tokens: 2000,
          output_tokens: 80,
        }),
      ].join('\n') + '\n',
    )

    // 4. DSH: assistant/message + compaction/summary + cacheWriteTokens + ignored assistant/attempt + fork dedup
    const dshRaw = join(dir, 'dsh-demo.jsonl')
    const dshLines =
      [
        JSON.stringify({
          type: 'assistant/attempt',
          seq: 10,
          data: { stream: [{ chunk: { usage: { inputTokens: 9999, outputTokens: 999 } } }] },
        }),
        JSON.stringify({
          type: 'assistant/message',
          seq: 11,
          time: 1000,
          data: {
            message: { id: 'dsh-m1' },
            usage: { inputTokens: 400, cacheReadTokens: 1600, cacheWriteTokens: 200, outputTokens: 50, totalTokens: 2250 },
          },
        }),
        // Duplicate of dsh-m1 must not double count
        JSON.stringify({
          type: 'assistant/message',
          seq: 11,
          time: 1000,
          data: {
            message: { id: 'dsh-m1' },
            usage: { inputTokens: 400, cacheReadTokens: 1600, cacheWriteTokens: 200, outputTokens: 50, totalTokens: 2250 },
          },
        }),
        JSON.stringify({
          type: 'compaction/summary',
          seq: 20,
          time: 2000,
          data: {
            compactionId: 'cmp-1',
            usage: { inputTokens: 300, cacheReadTokens: 700, outputTokens: 40, totalTokens: 1040 },
          },
        }),
      ].join('\n') + '\n'
    writeFileSync(dshRaw, dshLines)
    const zstdBin = findZstd()
    const dshFile = zstdBin ? join(dir, 'dsh-demo.v4.jsonl.zstd') : dshRaw
    if (zstdBin) {
      execFileSync(zstdBin, ['-q', '-f', dshRaw, '-o', dshFile])
    }

    // 5. CodeBuddy: rawUsage with prompt_cache_hit_tokens & miss + dedup by providerData.messageId
    const cbFile = join(dir, 'cb-demo.jsonl')
    writeFileSync(
      cbFile,
      [
        JSON.stringify({
          type: 'function_call',
          id: 'row-1',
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
        // Duplicate messageId must be deduped
        JSON.stringify({
          type: 'function_call',
          id: 'row-2',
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

    // 6. Pi: assistant message usage + ignored zero-usage error row
    const piFile = join(dir, 'pi-demo.jsonl')
    writeFileSync(
      piFile,
      [
        JSON.stringify({
          type: 'message',
          id: 'pi-zero',
          message: { role: 'assistant', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } },
        }),
        JSON.stringify({
          type: 'message',
          id: 'pi-1',
          message: { role: 'assistant', usage: { input: 500, output: 100, cacheRead: 4500, cacheWrite: 0, totalTokens: 5100 } },
        }),
      ].join('\n') + '\n',
    )

    // 7. Unknown agent / empty file -> hasData: false
    const unknownFile = join(dir, 'other-demo.jsonl')
    writeFileSync(unknownFile, JSON.stringify({ role: 'assistant', text: 'hello' }) + '\n')

    const sClaude = makeSession({ sessionId: 'c1', agent: 'claude' })
    const sCodex = makeSession({ sessionId: 'x1', agent: 'codex' })
    const sAgy = makeSession({ sessionId: 'a1', agent: 'antigravity' })
    const sDsh = makeSession({ sessionId: 'd1', agent: 'dsh' })
    const sCb = makeSession({ sessionId: 'b1', agent: 'codebuddy' })
    const sPi = makeSession({ sessionId: 'p1', agent: 'pi' })
    const sUnknown = makeSession({ sessionId: 'u1', agent: 'unknown-agent' })
    const sMissing = makeSession({ sessionId: 'm1', agent: 'claude' })

    const sessions = [sClaude, sCodex, sAgy, sDsh, sCb, sPi, sUnknown, sMissing]
    const fileMap = new Map<string, TranscriptFileRef[]>([
      [sClaude.favoriteId, [{ agent: 'claude', filePath: claudeMain }]],
      [sCodex.favoriteId, [{ agent: 'codex', filePath: codexFile }]],
      [
        sAgy.favoriteId,
        [
          { agent: 'antigravity', filePath: agy1 },
          { agent: 'antigravity', filePath: agy2 },
        ],
      ],
      [sDsh.favoriteId, [{ agent: 'dsh', filePath: dshFile }]],
      [sCb.favoriteId, [{ agent: 'codebuddy', filePath: cbFile }]],
      [sPi.favoriteId, [{ agent: 'pi', filePath: piFile }]],
      [sUnknown.favoriteId, [{ agent: 'unknown-agent', filePath: unknownFile }]],
    ])

    // Cold scan
    const cold = await scanHostTokenStats(LOCAL_HOST, sessions, fileMap, {})
    assert.equal(cold.ok, true)
    assert.equal(cold.updatedCount, 7)
    assert.equal(cold.unchangedCount, 0)

    const getU = (s: SessionRecord) => cacheEntryToStatsEntry(s.favoriteId, cold.entries[s.favoriteId])

    // Claude: msg-1 (10,1000,2000,120) + msg-2 (5,200,3000,80) + msg-sub-1 (20,300,500,40)
    const uClaude = getU(sClaude).usage!
    assert.equal(uClaude.nonCachedInputTokens, 35)
    assert.equal(uClaude.cacheWriteTokens, 1500)
    assert.equal(uClaude.inputTokens, 1535)
    assert.equal(uClaude.cacheReadTokens, 5500)
    assert.equal(uClaude.outputTokens, 240)
    assert.equal(uClaude.totalTokens, 7275)

    // Codex: segment 1 peak (5000 nci, 20000 cr, 500 out) + segment 2 peak (2000 nci, 3000 cr, 100 out)
    const uCodex = getU(sCodex).usage!
    assert.equal(uCodex.nonCachedInputTokens, 7000)
    assert.equal(uCodex.cacheWriteTokens, 0)
    assert.equal(uCodex.inputTokens, 7000)
    assert.equal(uCodex.cacheReadTokens, 23000)
    assert.equal(uCodex.outputTokens, 600)
    assert.equal(uCodex.totalTokens, 30600)

    // Antigravity: resp-a (1000,0,100) + checkpoint (300,1000,50) + resp-b (500,2000,80)
    const uAgy = getU(sAgy).usage!
    assert.equal(uAgy.inputTokens, 1800)
    assert.equal(uAgy.cacheReadTokens, 3000)
    assert.equal(uAgy.outputTokens, 230)
    assert.equal(uAgy.totalTokens, 5030)

    // DSH: dsh-m1 (400,200,1600,50) + cmp-1 (300,0,700,40)
    const uDsh = getU(sDsh).usage!
    assert.equal(uDsh.nonCachedInputTokens, 700)
    assert.equal(uDsh.cacheWriteTokens, 200)
    assert.equal(uDsh.inputTokens, 900)
    assert.equal(uDsh.cacheReadTokens, 2300)
    assert.equal(uDsh.outputTokens, 90)
    assert.equal(uDsh.totalTokens, 3290)

    // CodeBuddy: cb-msg-1 deduped -> nci=2000, cr=8000, out=300
    const uCb = getU(sCb).usage!
    assert.equal(uCb.inputTokens, 2000)
    assert.equal(uCb.cacheReadTokens, 8000)
    assert.equal(uCb.outputTokens, 300)
    assert.equal(uCb.totalTokens, 10300)

    // Pi: pi-1 -> nci=500, cr=4500, out=100
    const uPi = getU(sPi).usage!
    assert.equal(uPi.inputTokens, 500)
    assert.equal(uPi.cacheReadTokens, 4500)
    assert.equal(uPi.outputTokens, 100)
    assert.equal(uPi.totalTokens, 5100)

    // Unknown & missing -> hasData: false
    assert.equal(getU(sUnknown).hasData, false)
    assert.equal(getU(sUnknown).usage, null)
    assert.equal(getU(sMissing).hasData, false)
    assert.equal(getU(sMissing).usage, null)

    // Warm incremental scan: 0 updated, 7 unchanged
    const warm = await scanHostTokenStats(LOCAL_HOST, sessions, fileMap, cold.entries)
    assert.equal(warm.ok, true)
    assert.equal(warm.updatedCount, 0)
    assert.equal(warm.unchangedCount, 7)

    // Mutate only piFile -> only 1 session rescanned, 6 stay cached
    writeFileSync(
      piFile,
      [
        JSON.stringify({
          type: 'message',
          id: 'pi-1',
          message: { role: 'assistant', usage: { input: 500, output: 100, cacheRead: 4500, cacheWrite: 0, totalTokens: 5100 } },
        }),
        JSON.stringify({
          type: 'message',
          id: 'pi-2',
          message: { role: 'assistant', usage: { input: 200, output: 50, cacheRead: 800, cacheWrite: 0, totalTokens: 1050 } },
        }),
      ].join('\n') + '\n',
    )
    const incremental = await scanHostTokenStats(LOCAL_HOST, sessions, fileMap, warm.entries)
    assert.equal(incremental.ok, true)
    assert.equal(incremental.updatedCount, 1)
    assert.equal(incremental.unchangedCount, 6)
    const uPiAfter = cacheEntryToStatsEntry(sPi.favoriteId, incremental.entries[sPi.favoriteId]).usage!
    assert.equal(uPiAfter.totalTokens, 6150)
  })
})
