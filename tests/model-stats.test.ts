import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { classifyModel } from '../src/model-family.ts'
import {
  buildTokenStatsSnapshot,
  numbersToTokenUsage,
  parseStoredTokenCache,
  scanHostTokenStats,
} from '../src/token-stats.ts'
import type { HostInfo, SessionRecord } from '../src/types.ts'
import {
  sanitizeCreditBuckets,
  summarizeWorkBuddyCredits,
  tokensPerThousandCredits,
  type StoredCreditBucket,
} from '../src/workbuddy-credits.ts'

const HOST: HostInfo = {
  key: 'local',
  label: '本机',
  kind: 'local',
  envSelector: null,
  workspaceHostId: 'local',
  online: true,
}
const label = (raw: string) => classifyModel(raw).label

describe('model family merging', () => {
  it('merges versions of the same tier and keeps tiers apart', () => {
    assert.equal(label('gpt-5.6-luna'), 'GPT Luna')
    assert.equal(label('gpt-6-luna'), 'GPT Luna')
    assert.equal(label('gpt-6.2-sol'), 'GPT Sol')
    assert.equal(label('gpt-6.3-astra'), 'GPT Astra')
    assert.equal(label('gpt-5.5'), 'GPT 5.5')
    assert.equal(label('gpt-5.5-high'), 'GPT 5.5')
    assert.notEqual(classifyModel('gpt-5.5').id, classifyModel('gpt-5.4').id)
    for (const raw of ['claude-opus-5-5', 'opus-5-6', 'claude-opus-5-5-low', 'custom-local:claude-opus-5-5', 'claude-opus-5-6[1m]']) {
      assert.equal(label(raw), 'Claude Opus', raw)
    }
    assert.equal(label('claude-3-5-sonnet-20241022'), 'Claude Sonnet')
    assert.equal(label('claude-haiku-5-5'), 'Claude Haiku')
    assert.equal(label('claude-fable-5-1'), 'Claude Fable')
  })

  it('ignores effort, price and preview suffixes for other vendors', () => {
    assert.equal(label('gemini-4-neon-xhigh'), 'Gemini Neon')
    assert.equal(label('gemini-4-neon-medium'), 'Gemini Neon')
    assert.equal(label('gemini-4-hydrogen-tiered-high'), 'Gemini Hydrogen')
    assert.equal(label('gemini-4-carbon-low'), 'Gemini Carbon')
  })

  it('merges every tier of DeepSeek, MiniMax, Hunyuan, Kimi, Qwen and GLM into one model each', () => {
    for (const raw of [
      'deepseek-flash',
      'deepseek-v4-pro-0813',
      'deepseek-v4.1-flash-1017',
      'DeepSeek-V4.1-Flash-1214',
      'deepseek-v4-1-flash',
      'deepseek-v4.1-flash-sg',
      'vendor/deepseek-v3.2',
    ]) {
      assert.deepEqual(classifyModel(raw), { id: 'deepseek', label: 'DeepSeek', recognized: true }, raw)
    }
    const merged = {
      Hy: ['hy4flash-free', 'hy4-flash-free', 'hy4flash', 'hy4-flash', 'hy3', 'hy4std'],
      MiniMax: ['MiniMax-M3', 'minimax-m4', 'minimax-m3.1-flash'],
      Kimi: ['kimi-k3', 'kimi-k3.1-pro'],
      Qwen: ['qwen4-max', 'qwen3.8-max-preview'],
      GLM: ['glm-5', 'glm-5-air'],
    }
    for (const [family, names] of Object.entries(merged)) {
      for (const raw of names) assert.equal(label(raw), family, raw)
      assert.equal(new Set(names.map((raw) => classifyModel(raw).id)).size, 1, family)
    }
  })

  it('lists unknown names separately under their raw name instead of guessing', () => {
    for (const raw of ['default', 'claude-next', 'hybrid-model', 'my-sol']) {
      assert.deepEqual(classifyModel(raw), { id: `unknown:${raw}`, label: `未识别：${raw}`, recognized: false })
    }
    assert.equal(label(''), '未记录模型')
    assert.deepEqual(classifyModel('codex-auto-review'), classifyModel('gpt-6-luna'))
    assert.notEqual(classifyModel('foo').id, classifyModel('bar').id)
  })
})

describe('WorkBuddy credit conversion', () => {
  const bucket = (over: Partial<StoredCreditBucket>): StoredCreditBucket => ({
    m: 'deepseek-v4.1-flash', ch: 'cn', p: 'peak', k: 'paid', n: 1, c: 1, nci: 0, cw: 0, cr: 0, out: 0, ...over,
  })

  it('divides charged tokens by charged credits per region; free and unrecorded usage never enters the ratio', () => {
    const s = summarizeWorkBuddyCredits(
      [
        bucket({ n: 10, c: 20, nci: 100_000, cw: 20_000, cr: 3_000_000, out: 40_000 }),
        bucket({ n: 5, c: 5, p: 'off', nci: 80_000, cr: 1_000_000, out: 10_000 }),
        bucket({ ch: 'codebuddy', m: 'minimax-m4', p: '', n: 2, c: 15, cr: 1_000_000 }),
        bucket({ ch: 'global', m: 'deepseek-v4.1-flash-sg', p: 'off', n: 4, c: 2, nci: 10_000, cr: 1_980_000, out: 10_000 }),
        bucket({ m: 'hy4flash-free', p: '', k: 'free', n: 7, c: 0, nci: 9_000_000, out: 1 }),
        bucket({ k: 'none', n: 3, c: 0, cr: 50_000_000 }),
      ],
      numbersToTokenUsage,
    )!
    assert.equal(s.credits, 42)
    assert.equal(s.paidCalls, 21)
    // CodeBuddy spends domestic credits: (100k + 20k + 80k) / 40 * 1000, 5M / 40 * 1000, 50k / 40 * 1000
    assert.deepEqual(
      s.regions.map((r) => [r.id, r.label, r.credits, r.calls, r.per1000]),
      [
        ['cn', '国内版', 40, 17, { input: 5_000_000, cache: 125_000_000, output: 1_250_000, total: 131_250_000 }],
        ['global', '国际版', 2, 4, { input: 5_000_000, cache: 990_000_000, output: 5_000_000, total: 1_000_000_000 }],
      ],
    )
    assert.equal(s.freeUsage.totalTokens, 9_000_001)
    assert.equal(s.freeCalls, 7)
    assert.equal(s.unrecordedUsage.totalTokens, 50_000_000)
    assert.deepEqual(
      s.regions.map((x) => x.rows.map((r) => [r.label, r.credits, r.per1000?.total])),
      [[
        ['DeepSeek · DSH 国内版 · 全价时段', 20, 158_000_000],
        ['MiniMax · CodeBuddy', 15, 66_666_667],
        ['DeepSeek · DSH 国内版 · 闲时半价', 5, 218_000_000],
      ], [['DeepSeek · DSH 国际版 · 闲时半价', 2, 1_000_000_000]]],
    )
  })

  it('has no ratio without any recorded charge and drops malformed buckets', () => {
    const s = summarizeWorkBuddyCredits([bucket({ k: 'none', c: 0, cr: 10 })], numbersToTokenUsage)!
    assert.deepEqual(s.regions, [])
    assert.equal(summarizeWorkBuddyCredits([], numbersToTokenUsage), null)
    assert.equal(tokensPerThousandCredits(numbersToTokenUsage({ nci: 1, cw: 0, cr: 0, out: 0 }), 0), null)
    assert.deepEqual(
      sanitizeCreditBuckets([null, { ch: 'x', k: 'paid', c: 1 }, bucket({ c: 0 }), bucket({ k: 'free', c: 3 }), bucket({})]),
      [bucket({})],
    )
  })
})

describe('per-model scan', () => {
  let dir = ''
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-models-test-'))
  })
  after(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('attributes each message to the model that answered and reads real charges only', async () => {
    const roots: Record<string, string> = {}
    for (const ag of ['claude', 'codex', 'dsh', 'antigravity', 'codebuddy']) {
      roots[ag] = join(dir, ag)
      mkdirSync(roots[ag], { recursive: true })
    }
    const write = (file: string, rows: unknown[]) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')

    // One Claude session that switches model halfway
    const claudeMsg = (id: string, model: string, input: number) => ({
      type: 'assistant',
      message: { id, model, usage: { input_tokens: input, output_tokens: 10 } },
    })
    write(join(roots.claude, 'mixed.jsonl'), [
      claudeMsg('m1', 'claude-opus-5-5', 100),
      claudeMsg('m2', 'claude-sonnet-5-6', 200),
      claudeMsg('m3', 'claude-opus-5-6', 300),
    ])

    // One Codex session that switches model between turns; the second turn also backs a DSH "default" turn
    const turn = (model: string) => ({ type: 'turn_context', payload: { model } })
    const tokens = (ts: string, total: number[], last: number[]) => ({
      type: 'event_msg',
      timestamp: ts,
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: total[0], cached_input_tokens: total[1], output_tokens: total[2], total_tokens: total[0] + total[2] },
          last_token_usage: { input_tokens: last[0], cached_input_tokens: last[1], output_tokens: last[2], total_tokens: last[0] + last[2] },
        },
      },
    })
    write(join(roots.codex, 'rollout-2026-11-01T10-00-00-11111111-1111-1111-1111-111111111111.jsonl'), [
      { type: 'session_meta', payload: { id: '11111111-1111-1111-1111-111111111111', timestamp: '2026-11-01T10:00:00.000Z' } },
      turn('gpt-6-luna'),
      tokens('2026-11-01T10:00:10.000Z', [1000, 400, 50], [1000, 400, 50]),
      turn('gpt-6-sol'),
      tokens('2026-11-01T10:01:00.000Z', [3000, 1400, 90], [2000, 1000, 40]),
      tokens('2026-11-01T10:02:00.000Z', [6000, 3400, 150], [3000, 2000, 60]),
    ])

    const dshMsg = (id: string, time: string, provider: string, model: string, actual: string | null, usage: object) => ({
      type: 'assistant/message',
      time: Date.parse(time),
      data: {
        message: {
          id,
          source: { kind: 'model', provider, model, ...(actual ? { replayState: { response: { model: actual } } } : {}) },
        },
        usage,
      },
    })
    mkdirSync(join(roots.dsh, 'd1'))
    write(join(roots.dsh, 'd1', 'session.v4.jsonl'), [
      { type: 'session', id: 'd1', createdAt: 1_700_000_000_000 },
      // Codex CLI turn covering both gpt-6-sol steps: 5000 input (3000 cached), 100 output
      dshMsg('d-cli', '2026-11-01T10:02:05.000Z', 'local-codex-cli', 'default', null, { inputTokens: 2000, cacheReadTokens: 3000, outputTokens: 100 }),
      // Same alias, but no Codex transcript matches these tokens
      dshMsg('d-cli-unknown', '2026-11-01T10:02:05.000Z', 'local-codex-cli', 'default', null, { inputTokens: 7, cacheReadTokens: 0, outputTokens: 3 }),
      // Router alias answered by the paid international model, 23:00 Beijing time
      dshMsg('d-sg', '2026-12-24T15:00:00.000Z', 'workbuddy-smart', 'deepseek-v4.1-flash-auto', 'deepseek-v4.1-flash-sg', { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10, workbuddyCredits: 0.5 }),
      // Router alias answered by the free international model
      dshMsg('d-free', '2026-12-24T15:01:00.000Z', 'workbuddy-smart', 'deepseek-v4.1-flash-auto', 'deepseek-v4.1-flash', { inputTokens: 50, outputTokens: 5, workbuddyCredits: 0 }),
      // Domestic full price, 10:00 Beijing time
      dshMsg('d-cn', '2026-12-25T02:00:00.000Z', 'workbuddy', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', { inputTokens: 300, outputTokens: 30, workbuddyCredits: 1.25 }),
      // Weekends are half price all day: Sunday 10:00, and Monday 09:00 is full price again
      dshMsg('d-sun', '2026-12-27T02:00:00.000Z', 'workbuddy', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', { inputTokens: 20, outputTokens: 2, workbuddyCredits: 0.25 }),
      dshMsg('d-mon', '2026-12-28T01:00:00.000Z', 'workbuddy', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', { inputTokens: 10, outputTokens: 1, workbuddyCredits: 0.25 }),
      // Older record without a charge field, and one the upstream reported as null
      dshMsg('d-old', '2026-12-01T02:00:00.000Z', 'workbuddy', 'deepseek-v4.1-flash', null, { inputTokens: 1000, outputTokens: 1 }),
      dshMsg('d-null', '2026-12-25T02:00:00.000Z', 'workbuddy', 'deepseek-v4.1-flash', null, { inputTokens: 1000, outputTokens: 1, workbuddyCredits: null }),
      // Another provider never counts as WorkBuddy usage
      dshMsg('d-relay', '2026-12-25T02:00:00.000Z', 'demo-relay', 'deepseek-v4-pro-0813', null, { inputTokens: 40, outputTokens: 4 }),
    ])

    const cbMsg = (messageId: string, model: string, requestModelId: string, credit: number | undefined, prompt: number) => ({
      type: 'message',
      timestamp: Date.parse('2026-12-25T07:00:00.000Z'),
      providerData: {
        messageId,
        model,
        requestModelId,
        rawUsage: {
          prompt_tokens: prompt,
          completion_tokens: 20,
          total_tokens: prompt + 20,
          prompt_cache_hit_tokens: 0,
          prompt_cache_miss_tokens: prompt,
          ...(credit === undefined ? {} : { credit }),
          model_calls: [{ model }],
        },
      },
    })
    write(join(roots.codebuddy, 'cb.jsonl'), [
      cbMsg('c1', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 2, 500),
      cbMsg('c1', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', 2, 500),
      cbMsg('c2', 'hy4-flash-free', 'hy4flash-free', 0, 600),
      cbMsg('c3', 'claude-opus-5-5', 'custom-local:claude-opus-5-5', undefined, 700),
    ])

    mkdirSync(join(roots.antigravity, 'a1'))
    write(join(roots.antigravity, 'a1', 'transcript_full.jsonl'), [
      { type: 'PLANNER_RESPONSE', response_id: 'r1', model: 'gemini-4-neon-high', input_tokens: 10, output_tokens: 1 },
      { type: 'CHECKPOINT', response_id: 'r2', input_tokens: 20, output_tokens: 2 },
    ])

    const res = await scanHostTokenStats(HOST, [], new Map(), {}, {
      useDefaultRoots: false,
      scanRoots: Object.fromEntries(Object.entries(roots).map(([k, v]) => [k, [v]])),
    })
    assert.equal(res.ok, true, res.error)
    // Stored form survives a storage round trip
    const cache = parseStoredTokenCache(JSON.parse(JSON.stringify({ version: 4, hostAgents: res.hostAgents })))
    const snap = buildTokenStatsSnapshot([], cache, { scanning: false, updatedAt: 1 })
    const byLabel = (agent: string) => {
      const entry = snap.unlistedByHostAgent[`local::${agent}`]
      const sums = Object.fromEntries(
        Object.entries(entry.byModel!).map(([id, t]) => [snap.modelFamilies[id].label, t.reduce((a, b) => a + b, 0)]),
      )
      assert.equal(Object.values(sums).reduce((a, b) => a + b, 0), entry.usage.totalTokens, `${agent} rows add up`)
      return sums
    }
    assert.deepEqual(byLabel('claude'), { 'Claude Opus': 420, 'Claude Sonnet': 210 })
    assert.deepEqual(byLabel('codex'), { 'GPT Luna': 1050, 'GPT Sol': 5100 })
    // The matched Codex CLI turn (5100) is already in the Codex rows, so DSH only reports it as forwarded
    assert.equal(snap.forwardedByHostAgent['local::dsh'].totalTokens, 5100)
    assert.equal(snap.forwardedByHostAgent['local::codex'], undefined)
    assert.deepEqual(byLabel('dsh'), { '未识别：default': 10, DeepSeek: 1010 + 55 + 330 + 22 + 11 + 1001 + 1001 + 44 })
    assert.deepEqual(byLabel('codebuddy'), { DeepSeek: 520, Hy: 620, 'Claude Opus': 720 })
    assert.deepEqual(byLabel('antigravity'), { 'Gemini Neon': 33 })
    assert.deepEqual(snap.modelFamilies['claude:opus'].rawByHost.local.sort(), ['claude-opus-5-5', 'claude-opus-5-6'])

    const credits = snap.workbuddyCredits.local
    assert.deepEqual(snap.workbuddyCredits.all, credits)
    assert.equal(credits.credits, 4.25)
    assert.deepEqual(
      credits.regions.flatMap((x) => x.rows).map((r) => [r.label, r.credits, r.usage.totalTokens]),
      [
        ['DeepSeek · CodeBuddy · 全价时段', 2, 520],
        ['DeepSeek · DSH 国内版 · 全价时段', 1.5, 341],
        ['DeepSeek · DSH 国内版 · 闲时半价', 0.25, 22],
        ['DeepSeek · DSH 国际版 · 闲时半价', 0.5, 1010],
      ],
    )
    assert.equal(credits.freeUsage.totalTokens, 55 + 620)
    assert.equal(credits.unrecordedUsage.totalTokens, 2002)
    assert.equal(credits.unrecordedCalls, 2)
  })

  it('counts a DSH turn run through the Codex CLI once, under Codex, for listed sessions too', async () => {
    const codex = join(dir, 'fwd-codex')
    const dsh = join(dir, 'fwd-dsh')
    mkdirSync(codex)
    mkdirSync(join(dsh, 'fwd-1'), { recursive: true })
    const usage = { input_tokens: 900, cached_input_tokens: 600, output_tokens: 100, total_tokens: 1000 }
    const write = (file: string, rows: unknown[]) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    write(join(codex, 'rollout-2026-11-02T10-00-00-22222222-2222-2222-2222-222222222222.jsonl'), [
      { type: 'turn_context', payload: { model: 'gpt-6-sol' } },
      {
        type: 'event_msg',
        timestamp: '2026-11-02T10:00:10.000Z',
        payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } },
      },
    ])
    const turn = (id: string, provider: string, model: string, u: object) => ({
      type: 'assistant/message',
      time: Date.parse('2026-11-02T10:00:12.000Z'),
      data: { message: { id, source: { provider, model } }, usage: u },
    })
    write(join(dsh, 'fwd-1', 'session.v4.jsonl'), [
      { type: 'session', id: 'fwd-1', createdAt: 1_700_000_000_000 },
      turn('f1', 'local-codex-cli', 'default', { inputTokens: 300, cacheReadTokens: 600, outputTokens: 100 }),
      turn('f2', 'demo-relay', 'deepseek-v4-pro', { inputTokens: 40, outputTokens: 2 }),
    ])
    mkdirSync(join(dsh, 'fwd-2'))
    write(join(dsh, 'fwd-2', 'session.v4.jsonl'), [
      { type: 'session', id: 'fwd-2', createdAt: 1_700_000_001_000 },
      turn('f3', 'local-codex-cli', 'default', { inputTokens: 300, cacheReadTokens: 600, outputTokens: 100 }),
    ])
    const makeDsh = (id: string) =>
      ({ favoriteId: `local::dsh::${id}`, hostKey: 'local', sessionId: id, resumableSessionId: id, agent: 'dsh' }) as SessionRecord
    const session = makeDsh('fwd-1')
    const onlyForwarded = makeDsh('fwd-2')
    const scan = (codexRoots: string[]) =>
      scanHostTokenStats(HOST, [session, onlyForwarded], new Map(), {}, { useDefaultRoots: false, scanRoots: { codex: codexRoots, dsh: [dsh] } })
    const totals = async (codexRoots: string[]) => {
      const res = await scan(codexRoots)
      assert.equal(res.ok, true, res.error)
      const cache = parseStoredTokenCache(JSON.parse(JSON.stringify({ version: 4, hostAgents: res.hostAgents })))
      const snap = buildTokenStatsSnapshot([session, onlyForwarded], cache, { scanning: false, updatedAt: 1 })
      return {
        dsh: snap.bySessionId[session.favoriteId].usage?.totalTokens,
        second: snap.bySessionId[onlyForwarded.favoriteId].usage?.totalTokens,
        secondForwardedOnly: snap.bySessionId[onlyForwarded.favoriteId].forwardedOnly,
        codex: snap.unlistedByHostAgent['local::codex']?.usage.totalTokens,
        forwarded: snap.forwardedByHostAgent['local::dsh']?.totalTokens,
      }
    }
    assert.deepEqual(await totals([codex]), {
      dsh: 42, second: undefined, secondForwardedOnly: true, codex: 1000, forwarded: 2000,
    })
    // Without the Codex transcript nothing else counts the turn, so it stays with DSH
    assert.deepEqual(await totals([]), {
      dsh: 1042, second: 1000, secondForwardedOnly: undefined, codex: undefined, forwarded: undefined,
    })
  })

  it('keeps rows equal to totals when a cached entry has no or partial model data', () => {
    const cache = parseStoredTokenCache({
      version: 4,
      hostAgents: {
        'local::codex': {
          fp: 'x',
          bySession: {},
          unlisted: { nci: 100, cw: 0, cr: 50, out: 10, m: { 'gpt-6-sol': [60, 0, 50, 4], bad: 'oops' } },
          unlistedFileCount: 1,
        },
      },
    })
    const snap = buildTokenStatsSnapshot([], cache, { scanning: false, updatedAt: 1 })
    assert.deepEqual(snap.unlistedByHostAgent['local::codex'].byModel, { 'gpt:sol': [60, 0, 50, 4], 'unnamed:codex': [40, 0, 0, 6] })
    assert.equal(snap.modelFamilies['unnamed:codex'].label, 'Codex（未记录模型）')
  })

  it('gives Antigravity records without a model the model of the same conversation', async () => {
    const root = join(dir, 'agy-same')
    const rec = (response_id: string, model: string | null, input_tokens: number) => ({
      type: model ? 'PLANNER_RESPONSE' : 'CHECKPOINT', response_id, input_tokens, output_tokens: 0, ...(model ? { model } : {}),
    })
    const write = (id: string, rows: unknown[]) => {
      mkdirSync(join(root, id), { recursive: true })
      writeFileSync(join(root, id, 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    }
    // The host's most used model is Neon, but each gap follows its own conversation
    write('big', [rec('b1', 'gemini-4-neon-high', 10_000)])
    write('switched', [
      rec('s0', null, 1),
      rec('s1', 'gemini-4-carbon-low', 100),
      rec('s2', null, 2),
      rec('s3', 'gemini-4-hydrogen-medium', 200),
      rec('s4', null, 4),
    ])
    // No named record in this conversation: the host's most used model takes it
    write('nameless', [rec('n1', null, 8)])
    const res = await scanHostTokenStats(HOST, [], new Map(), {}, { useDefaultRoots: false, scanRoots: { antigravity: [root] } })
    assert.equal(res.ok, true, res.error)
    const snap = buildTokenStatsSnapshot([], { version: 4, hostAgents: res.hostAgents }, { scanning: false, updatedAt: 1 })
    const entry = snap.unlistedByHostAgent['local::antigravity']
    assert.deepEqual(entry.byModel, {
      'gemini:neon': [10_008, 0, 0, 0],
      'gemini:carbon': [103, 0, 0, 0],
      'gemini:hydrogen': [204, 0, 0, 0],
    })
    assert.equal(entry.usage.totalTokens, 10_315)
  })

  it('picks the Antigravity fallback per host by merged model, and keeps a named row without any model', () => {
    const entry = (m: Record<string, number[]>, total: number) => ({
      fp: 'x', bySession: {}, unlisted: { nci: total, cw: 0, cr: 0, out: 0, m }, unlistedFileCount: 1,
    })
    const cache = parseStoredTokenCache({
      version: 4,
      hostAgents: {
        // Neon wins as a family although no single Neon name is the largest
        'local::antigravity': entry(
          { 'gemini-4-hydrogen-low': [50, 0, 0, 0], 'gemini-4-neon-high': [40, 0, 0, 0], 'gemini-4-neon-medium': [30, 0, 0, 0], '': [5, 0, 0, 0] },
          125,
        ),
        'env:remote-1::antigravity': entry({ '': [7, 0, 0, 0] }, 7),
      },
    })
    const snap = buildTokenStatsSnapshot([], cache, { scanning: false, updatedAt: 1 })
    assert.deepEqual(snap.unlistedByHostAgent['local::antigravity'].byModel, { 'gemini:hydrogen': [50, 0, 0, 0], 'gemini:neon': [75, 0, 0, 0] })
    assert.deepEqual(snap.unlistedByHostAgent['env:remote-1::antigravity'].byModel, { 'unnamed:antigravity': [7, 0, 0, 0] })
    assert.equal(snap.modelFamilies['unnamed:antigravity'].label, 'Antigravity（未记录模型）')
  })
})
