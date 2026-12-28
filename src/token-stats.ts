import { classifyModel, unnamedModelFamily } from './model-family.ts'
import { isGroupHistorySession } from './model.ts'
import {
  resolveLocalOrcaDataDir,
  resolveSshAliasForHost,
  runPythonScript,
  type TranscriptFileRef,
} from './session-store.ts'
import type {
  AgentUnlistedStatsEntry,
  ForwardedUsageEntry,
  HostInfo,
  ModelFamilyInfo,
  ModelTokenNumbers,
  SessionRecord,
  SessionTokenStatsEntry,
  TokenStatsSnapshot,
  TokenUsage,
  WorkBuddyCreditSummary,
} from './types.ts'
import {
  sanitizeCreditBuckets,
  summarizeWorkBuddyCredits,
  type StoredCreditBucket,
} from './workbuddy-credits.ts'

export const TOKEN_PARSER_VERSION = 5

export const STATS_SUPPORTED_AGENTS = [
  'claude',
  'codex',
  'dsh',
  'antigravity',
  'codebuddy',
] as const

export const STATS_EXCLUDED_AGENTS = new Set(['pi'])

export function isStatsExcludedAgent(agent: string | null | undefined): boolean {
  return STATS_EXCLUDED_AGENTS.has(String(agent || '').trim().toLowerCase())
}

export interface StoredTokenNumbers {
  /** Non-cached input tokens */
  nci: number
  /** Cache write / creation input tokens */
  cw: number
  /** Cache hit read tokens */
  cr: number
  /** Output tokens */
  out: number
  /** Same tokens split by raw model name ('' = the record names no model) */
  m?: Record<string, ModelTokenNumbers>
}

export interface StoredHostAgentCache {
  /** Fingerprint of all discovered files, ownership, and parser version for this (host, agent) */
  fp: string
  /** Globally-deduped usage owned by visible history sessions for this agent */
  bySession: Record<string, StoredTokenNumbers>
  /** Globally-deduped usage owned by unlisted files (workers, automations, archived, probes, etc.) */
  unlisted: StoredTokenNumbers | null
  /** Count of unlisted files contributing non-zero tokens */
  unlistedFileCount: number
  /** WorkBuddy requests of this agent, aggregated by model, channel, time band and charge kind */
  credits?: StoredCreditBucket[]
  /** Usage this agent ran through the local Codex CLI; counted under Codex, not in any total here */
  forwarded?: StoredTokenNumbers | null
  /** Visible sessions whose usage was all forwarded, so they are not "无 token 记录" */
  forwardedOnly?: string[]
}

export interface StoredTokenCache {
  version: 4
  /** Keyed by `${hostKey}::${agent}` */
  hostAgents: Record<string, StoredHostAgentCache>
}

export interface TokenUsageSummary {
  usage: TokenUsage | null
  withDataCount: number
  noDataCount: number
  totalCount: number
}

export interface AgentGroupSessionItem {
  session: SessionRecord
  usage: TokenUsage
}

export interface AgentTokenGroup {
  agent: string
  /** Visible history sessions with token data for this agent */
  items: AgentGroupSessionItem[]
  /** Unlisted host-wide usage bucket ("其他") for this agent, if any */
  unlisted: { usage: TokenUsage; fileCount: number } | null
  /** Exact agent subtotal = sum(items) + unlisted */
  usage: TokenUsage | null
  withDataCount: number
  noDataCount: number
  totalCount: number
}

function sanitizeCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  return Math.round(raw)
}

function sanitizeIds(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
}

function sanitizeNumbers(raw: unknown): StoredTokenNumbers | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const nci = sanitizeCount(r.nci)
  const cw = sanitizeCount(r.cw)
  const cr = sanitizeCount(r.cr)
  const out = sanitizeCount(r.out)
  if (!(nci || cw || cr || out)) return null
  const nums: StoredTokenNumbers = { nci, cw, cr, out }
  if (r.m && typeof r.m === 'object') {
    const m: Record<string, ModelTokenNumbers> = {}
    for (const [raw, v] of Object.entries(r.m as Record<string, unknown>)) {
      if (!Array.isArray(v)) continue
      const t: ModelTokenNumbers = [sanitizeCount(v[0]), sanitizeCount(v[1]), sanitizeCount(v[2]), sanitizeCount(v[3])]
      if (t.some((x) => x > 0)) m[raw] = t
    }
    if (Object.keys(m).length > 0) nums.m = m
  }
  return nums
}

const AGENT_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  dsh: 'DSH',
  antigravity: 'Antigravity',
  codebuddy: 'CodeBuddy',
}

/** Raw name of the most used model of one host-agent entry: largest family first, then its largest raw name. */
function dominantModel(entry: StoredHostAgentCache | undefined): string {
  const byFamily = new Map<string, { total: number; byRaw: Map<string, number> }>()
  for (const nums of [...Object.values(entry?.bySession ?? {}), entry?.unlisted]) {
    for (const [raw, t] of Object.entries(nums?.m ?? {})) {
      if (!raw) continue
      const tokens = t[0] + t[1] + t[2] + t[3]
      const id = classifyModel(raw).id
      const fam = byFamily.get(id) ?? { total: 0, byRaw: new Map<string, number>() }
      fam.total += tokens
      fam.byRaw.set(raw, (fam.byRaw.get(raw) ?? 0) + tokens)
      byFamily.set(id, fam)
    }
  }
  const top = [...byFamily.values()].sort((a, b) => b.total - a.total)[0]
  return top ? [...top.byRaw.entries()].sort((a, b) => b[1] - a[1])[0][0] : ''
}

/**
 * Adds one stored entry to a per-family breakdown and records the family's raw names.
 * Tokens the entry does not attribute to a model go to `fallbackModel`, or to the agent's
 * "（未记录模型）" row without one, so the breakdown always adds up to the entry's own totals.
 */
function addModelBreakdown(
  target: Record<string, ModelTokenNumbers>,
  nums: StoredTokenNumbers,
  families: Record<string, ModelFamilyInfo>,
  hostKey: string,
  agent: string,
  fallbackModel: string,
): void {
  const rest: ModelTokenNumbers = [nums.nci, nums.cw, nums.cr, nums.out]
  const add = (raw: string, t: ModelTokenNumbers) => {
    const name = raw || fallbackModel
    const fam = name ? classifyModel(name) : unnamedModelFamily(AGENT_LABELS[agent] ?? agent)
    const acc = (target[fam.id] ??= [0, 0, 0, 0])
    for (let i = 0; i < 4; i++) acc[i] += t[i]
    const info = (families[fam.id] ??= { label: fam.label, recognized: fam.recognized, rawByHost: {} })
    const names = (info.rawByHost[hostKey] ??= [])
    if (raw && !names.includes(raw)) names.push(raw)
  }
  for (const [raw, t] of Object.entries(nums.m ?? {})) {
    add(raw, t)
    for (let i = 0; i < 4; i++) rest[i] = Math.max(0, rest[i] - t[i])
  }
  if (rest.some((x) => x > 0)) add('', rest)
}

/**
 * Builds the canonical TokenUsage record.
 * Policy:
 * - "缓存" = cacheReadTokens (cache hit reads only)
 * - "输入" = nonCachedInputTokens + cacheWriteTokens (cache write merged into input)
 * - "输出" = outputTokens
 * - "总计" = inputTokens + cacheReadTokens + outputTokens
 * - "缓存命中率" = cacheReadTokens / (inputTokens + cacheReadTokens)
 *   which equals cacheRead / (nonCachedInput + cacheWrite + cacheRead).
 */
export function buildTokenUsage(raw: {
  nonCachedInputTokens?: number | null
  cacheWriteTokens?: number | null
  cacheReadTokens?: number | null
  outputTokens?: number | null
}): TokenUsage {
  const nonCachedInputTokens = sanitizeCount(raw.nonCachedInputTokens)
  const cacheWriteTokens = sanitizeCount(raw.cacheWriteTokens)
  const cacheReadTokens = sanitizeCount(raw.cacheReadTokens)
  const outputTokens = sanitizeCount(raw.outputTokens)
  const inputTokens = nonCachedInputTokens + cacheWriteTokens
  const totalTokens = inputTokens + cacheReadTokens + outputTokens
  const promptDenominator = inputTokens + cacheReadTokens
  const cacheHitRate = promptDenominator > 0 ? cacheReadTokens / promptDenominator : null
  return {
    nonCachedInputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    outputTokens,
    inputTokens,
    totalTokens,
    cacheHitRate,
  }
}

export function numbersToTokenUsage(nums: StoredTokenNumbers): TokenUsage {
  return buildTokenUsage({
    nonCachedInputTokens: nums.nci,
    cacheWriteTokens: nums.cw,
    cacheReadTokens: nums.cr,
    outputTokens: nums.out,
  })
}

export function parseStoredTokenCache(raw: unknown): StoredTokenCache {
  const hostAgents: Record<string, StoredHostAgentCache> = {}
  if (!raw || typeof raw !== 'object') {
    return { version: 4, hostAgents }
  }
  const obj = raw as Record<string, unknown>
  if (obj.version !== 4 || !obj.hostAgents || typeof obj.hostAgents !== 'object') {
    return { version: 4, hostAgents }
  }
  for (const [key, val] of Object.entries(obj.hostAgents as Record<string, unknown>)) {
    if (!key || !val || typeof val !== 'object') continue
    const sep = key.lastIndexOf('::')
    if (sep <= 0) continue
    const agent = key.slice(sep + 2).toLowerCase()
    if (isStatsExcludedAgent(agent)) continue
    const e = val as Record<string, unknown>
    if (typeof e.fp !== 'string') continue
    const bySession: Record<string, StoredTokenNumbers> = {}
    if (e.bySession && typeof e.bySession === 'object') {
      for (const [favId, rawNums] of Object.entries(e.bySession as Record<string, unknown>)) {
        const nums = sanitizeNumbers(rawNums)
        if (favId && nums) bySession[favId] = nums
      }
    }
    const unlisted = sanitizeNumbers(e.unlisted)
    hostAgents[key] = {
      fp: e.fp,
      bySession,
      unlisted,
      unlistedFileCount: unlisted ? sanitizeCount(e.unlistedFileCount) : 0,
      credits: sanitizeCreditBuckets(e.credits),
      forwarded: sanitizeNumbers(e.forwarded),
      forwardedOnly: sanitizeIds(e.forwardedOnly),
    }
  }
  return { version: 4, hostAgents }
}

/**
 * Builds the UI snapshot from host-agent cache entries and visible history sessions.
 * Pi sessions and Pi host-agent entries are always omitted from stats.
 */
export function buildTokenStatsSnapshot(
  historySessions: ReadonlyArray<SessionRecord>,
  cache: StoredTokenCache,
  opts: {
    scanning: boolean
    hostErrors?: Record<string, string>
    updatedAt: number
  },
): TokenStatsSnapshot {
  const bySessionId: Record<string, SessionTokenStatsEntry> = {}
  const unlistedByHostAgent: Record<string, AgentUnlistedStatsEntry> = {}
  const modelFamilies: Record<string, ModelFamilyInfo> = {}
  const forwardedByHostAgent: Record<string, ForwardedUsageEntry> = {}
  const creditsByScope: Record<string, StoredCreditBucket[]> = {}

  // Antigravity leaves the model out of its context-compaction records. The scan already took the
  // model from the same conversation where it could; the rest goes to the host's most used model.
  const fallbackModels: Record<string, string> = {}
  for (const key of Object.keys(cache.hostAgents)) {
    if (key.endsWith('::antigravity')) fallbackModels[key] = dominantModel(cache.hostAgents[key])
  }

  const scannedHosts = new Set<string>()
  for (const [key, entry] of Object.entries(cache.hostAgents)) {
    const sep = key.lastIndexOf('::')
    if (sep <= 0) continue
    const hostKey = key.slice(0, sep)
    const agent = key.slice(sep + 2).toLowerCase()
    if (isStatsExcludedAgent(agent)) continue
    scannedHosts.add(hostKey)
    if (entry.forwarded) {
      forwardedByHostAgent[key] = { hostKey, agent, totalTokens: numbersToTokenUsage(entry.forwarded).totalTokens }
    }
    if (entry.credits?.length) {
      ;(creditsByScope.all ??= []).push(...entry.credits)
      ;(creditsByScope[hostKey] ??= []).push(...entry.credits)
    }
    if (entry.unlisted) {
      const byModel: Record<string, ModelTokenNumbers> = {}
      addModelBreakdown(byModel, entry.unlisted, modelFamilies, hostKey, agent, fallbackModels[key] ?? '')
      unlistedByHostAgent[key] = {
        hostKey,
        agent,
        usage: numbersToTokenUsage(entry.unlisted),
        fileCount: entry.unlistedFileCount,
        byModel,
      }
    }
  }

  for (const s of historySessions) {
    if (isStatsExcludedAgent(s.agent)) continue
    const byAgent: Record<string, TokenUsage> = {}
    const byModel: Record<string, ModelTokenNumbers> = {}
    let nci = 0
    let cw = 0
    let cr = 0
    let out = 0
    let count = 0

    for (const agent of STATS_SUPPORTED_AGENTS) {
      const ha = cache.hostAgents[`${s.hostKey}::${agent}`]
      const nums = ha?.bySession[s.favoriteId]
      if (!nums) continue
      byAgent[agent] = numbersToTokenUsage(nums)
      addModelBreakdown(byModel, nums, modelFamilies, s.hostKey, agent, fallbackModels[`${s.hostKey}::${agent}`] ?? '')
      nci += nums.nci
      cw += nums.cw
      cr += nums.cr
      out += nums.out
      count += 1
    }

    if (count > 0) {
      bySessionId[s.favoriteId] = {
        favoriteId: s.favoriteId,
        hasData: true,
        usage: buildTokenUsage({
          nonCachedInputTokens: nci,
          cacheWriteTokens: cw,
          cacheReadTokens: cr,
          outputTokens: out,
        }),
        byAgent,
        byModel,
      }
    } else if (!opts.scanning || scannedHosts.has(s.hostKey)) {
      bySessionId[s.favoriteId] = {
        favoriteId: s.favoriteId,
        hasData: false,
        usage: null,
        ...(STATS_SUPPORTED_AGENTS.some((ag) =>
          cache.hostAgents[`${s.hostKey}::${ag}`]?.forwardedOnly?.includes(s.favoriteId),
        )
          ? { forwardedOnly: true }
          : {}),
      }
    }
  }

  const workbuddyCredits: Record<string, WorkBuddyCreditSummary> = {}
  for (const [scope, buckets] of Object.entries(creditsByScope)) {
    const summary = summarizeWorkBuddyCredits(buckets, numbersToTokenUsage)
    if (summary) workbuddyCredits[scope] = summary
  }

  return {
    bySessionId,
    unlistedByHostAgent,
    forwardedByHostAgent,
    modelFamilies,
    workbuddyCredits,
    scanning: opts.scanning,
    hostErrors: { ...(opts.hostErrors ?? {}) },
    updatedAt: opts.updatedAt,
  }
}

/**
 * Sums token usage across entries, ignoring entries without data ("无数据").
 * Returns `usage: null` when no entry has data so callers never display a fake 0 total.
 */
export function sumTokenUsages(
  entries: ReadonlyArray<SessionTokenStatsEntry | TokenUsage | null | undefined>,
): TokenUsageSummary {
  let nci = 0
  let cw = 0
  let cr = 0
  let out = 0
  let withDataCount = 0

  for (const item of entries) {
    if (!item) continue
    let u: TokenUsage | null = null
    if ('hasData' in item) {
      u = item.hasData ? item.usage : null
    } else {
      u = item
    }
    if (!u) continue
    withDataCount += 1
    nci += sanitizeCount(u.nonCachedInputTokens)
    cw += sanitizeCount(u.cacheWriteTokens)
    cr += sanitizeCount(u.cacheReadTokens)
    out += sanitizeCount(u.outputTokens)
  }

  const totalCount = entries.length
  return {
    usage:
      withDataCount > 0
        ? buildTokenUsage({
            nonCachedInputTokens: nci,
            cacheWriteTokens: cw,
            cacheReadTokens: cr,
            outputTokens: out,
          })
        : null,
    withDataCount,
    noDataCount: Math.max(0, totalCount - withDataCount),
    totalCount,
  }
}

/**
 * Formats an exact integer token count:
 * - 0 or non-positive -> "0 B"
 * - >= 0.01 B (10,000,000 tokens) -> B with `billionDecimals` (2 for top grand total, 4 for all other numbers)
 * - < 0.01 B -> M (million tokens, 10^6) with 2 decimals, e.g. 3,500,000 -> "3.50 M" (<5,000 -> "<0.01 M")
 */
export function formatTokenCount(tokens: number, billionDecimals: 2 | 4 = 4): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0 B'
  if (tokens >= 10_000_000) {
    return `${(tokens / 1e9).toFixed(billionDecimals)} B`
  }
  if (tokens < 5_000) return '<0.01 M'
  return `${(tokens / 1e6).toFixed(2)} M`
}

export function formatBillionTokens(tokens: number, billionDecimals: 2 | 4 = 4): string {
  return formatTokenCount(tokens, billionDecimals)
}

export function formatCacheHitRate(rate: number | null | undefined): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) return '—'
  return `${(rate * 100).toFixed(1)}%`
}

export function sortSessionsByTokens(
  sessions: ReadonlyArray<SessionRecord>,
  statsById: Readonly<Record<string, SessionTokenStatsEntry | undefined>>,
  direction: 'desc' | 'asc' = 'desc',
): SessionRecord[] {
  return [...sessions]
    .filter((s) => !isStatsExcludedAgent(s.agent))
    .sort((a, b) => {
      const sa = statsById[a.favoriteId]
      const sb = statsById[b.favoriteId]
      const hasA = Boolean(sa?.hasData && sa.usage)
      const hasB = Boolean(sb?.hasData && sb.usage)
      if (hasA !== hasB) return hasA ? -1 : 1
      if (hasA && hasB) {
        const diff =
          direction === 'asc'
            ? sa!.usage!.totalTokens - sb!.usage!.totalTokens
            : sb!.usage!.totalTokens - sa!.usage!.totalTokens
        if (diff !== 0) return diff
      }
      const timeDiff = (b.updatedAt || 0) - (a.updatedAt || 0)
      if (timeDiff !== 0) return timeDiff
      return a.favoriteId.localeCompare(b.favoriteId)
    })
}

export function groupSessionsByAgentWithStats(
  sessions: ReadonlyArray<SessionRecord>,
  statsById: Readonly<Record<string, SessionTokenStatsEntry | undefined>>,
  direction: 'desc' | 'asc' = 'desc',
  unlistedEntries?: ReadonlyArray<AgentUnlistedStatsEntry>,
): AgentTokenGroup[] {
  const itemsByAgent = new Map<string, AgentGroupSessionItem[]>()
  const noDataByAgent = new Map<string, number>()
  const unlistedByAgent = new Map<string, { nci: number; cw: number; cr: number; out: number; fileCount: number }>()

  const ensureAgent = (ag: string) => {
    if (!itemsByAgent.has(ag)) itemsByAgent.set(ag, [])
    if (!noDataByAgent.has(ag)) noDataByAgent.set(ag, 0)
  }

  for (const s of sessions) {
    const primaryAgent = String(s.agent || 'other').toLowerCase()
    if (isStatsExcludedAgent(primaryAgent)) continue
    const entry = statsById[s.favoriteId]
    if (entry?.hasData && entry.usage) {
      const breakdown = entry.byAgent && Object.keys(entry.byAgent).length > 0
        ? entry.byAgent
        : { [primaryAgent]: entry.usage }
      let placed = false
      for (const [agRaw, usage] of Object.entries(breakdown)) {
        const ag = agRaw.toLowerCase()
        if (isStatsExcludedAgent(ag) || !usage || usage.totalTokens <= 0) continue
        ensureAgent(ag)
        itemsByAgent.get(ag)!.push({ session: s, usage })
        placed = true
      }
      if (!placed) {
        ensureAgent(primaryAgent)
        noDataByAgent.set(primaryAgent, (noDataByAgent.get(primaryAgent) ?? 0) + 1)
      }
    } else if (!entry?.forwardedOnly) {
      ensureAgent(primaryAgent)
      noDataByAgent.set(primaryAgent, (noDataByAgent.get(primaryAgent) ?? 0) + 1)
    }
  }

  for (const u of unlistedEntries ?? []) {
    const ag = String(u.agent || '').toLowerCase()
    if (!ag || isStatsExcludedAgent(ag) || !u.usage || u.usage.totalTokens <= 0) continue
    ensureAgent(ag)
    const acc = unlistedByAgent.get(ag) ?? { nci: 0, cw: 0, cr: 0, out: 0, fileCount: 0 }
    acc.nci += sanitizeCount(u.usage.nonCachedInputTokens)
    acc.cw += sanitizeCount(u.usage.cacheWriteTokens)
    acc.cr += sanitizeCount(u.usage.cacheReadTokens)
    acc.out += sanitizeCount(u.usage.outputTokens)
    acc.fileCount += sanitizeCount(u.fileCount)
    unlistedByAgent.set(ag, acc)
  }

  const groups: AgentTokenGroup[] = []
  for (const [agent, rawItems] of itemsByAgent.entries()) {
    const items = [...rawItems].sort((a, b) => {
      const diff =
        direction === 'asc'
          ? a.usage.totalTokens - b.usage.totalTokens
          : b.usage.totalTokens - a.usage.totalTokens
      if (diff !== 0) return diff
      const td = (b.session.updatedAt || 0) - (a.session.updatedAt || 0)
      if (td !== 0) return td
      return a.session.favoriteId.localeCompare(b.session.favoriteId)
    })
    const rawUnlisted = unlistedByAgent.get(agent)
    const unlisted = rawUnlisted
      ? {
          usage: buildTokenUsage({
            nonCachedInputTokens: rawUnlisted.nci,
            cacheWriteTokens: rawUnlisted.cw,
            cacheReadTokens: rawUnlisted.cr,
            outputTokens: rawUnlisted.out,
          }),
          fileCount: rawUnlisted.fileCount,
        }
      : null

    const usageList: TokenUsage[] = items.map((x) => x.usage)
    if (unlisted) usageList.push(unlisted.usage)
    const sum = sumTokenUsages(usageList)
    const noDataCount = noDataByAgent.get(agent) ?? 0

    groups.push({
      agent,
      items,
      unlisted,
      usage: sum.usage,
      withDataCount: items.length,
      noDataCount,
      totalCount: items.length + noDataCount,
    })
  }

  groups.sort((a, b) => {
    const hasA = Boolean(a.usage)
    const hasB = Boolean(b.usage)
    if (hasA !== hasB) return hasA ? -1 : 1
    if (hasA && hasB) {
      const diff =
        direction === 'asc'
          ? a.usage!.totalTokens - b.usage!.totalTokens
          : b.usage!.totalTokens - a.usage!.totalTokens
      if (diff !== 0) return diff
    }
    if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount
    return a.agent.localeCompare(b.agent)
  })

  return groups
}

/**
 * Assigns each indexed transcript file on a host to at most one visible session so no file is
 * double-counted across sessions (e.g. an abandoned failed-restore record sharing a nativeId with
 * the active resumed session, or a fork sharing a contentHash with its parent).
 */
export function assignSessionTranscriptFiles(
  sessions: ReadonlyArray<SessionRecord>,
  searchFilesBySid: ReadonlyMap<string, TranscriptFileRef[]>,
): Map<string, TranscriptFileRef[]> {
  const ordered = [...sessions]
    .filter((s) => !isStatsExcludedAgent(s.agent))
    .sort(
      (a, b) =>
        (b.updatedAt || 0) - (a.updatedAt || 0) ||
        (b.messageCount || 0) - (a.messageCount || 0) ||
        a.favoriteId.localeCompare(b.favoriteId),
    )
  const claimedPaths = new Set<string>()
  const assigned = new Map<string, TranscriptFileRef[]>()

  const claimForIds = (favoriteId: string, ids: Array<string | null | undefined>) => {
    const list = assigned.get(favoriteId) ?? []
    for (const rawId of ids) {
      if (!rawId) continue
      const refs = searchFilesBySid.get(rawId)
      if (!refs) continue
      for (const ref of refs) {
        if (!ref.filePath || ref.filePath.includes('#orca-journal:')) continue
        if (isStatsExcludedAgent(ref.agent)) continue
        if (claimedPaths.has(ref.filePath)) continue
        claimedPaths.add(ref.filePath)
        list.push(ref)
      }
    }
    if (list.length > 0) assigned.set(favoriteId, list)
  }

  // Pass 1: primary session handles claim their own files first
  for (const s of ordered) {
    const primaryIds = s.orcaSessionId
      ? [s.resumableSessionId]
      : [s.resumableSessionId, s.sessionId]
    claimForIds(s.favoriteId, primaryIds)
  }

  // Pass 2: remaining handle-chain segments and group-room member files
  for (const s of ordered) {
    const secondaryIds = [s.sessionId, s.orcaSessionId, ...(s.chainIds ?? [])]
    claimForIds(s.favoriteId, secondaryIds)
  }

  return assigned
}

export interface HostTokenScanManifestSession {
  favId: string
  agent: string
  isGroup: boolean
  createdAt: number
  primaryIds: string[]
  secondaryIds: string[]
  files: Array<[string, string]>
}

export interface HostTokenScanManifest {
  orcaDir: string
  useDefaultRoots: boolean
  scanRoots?: Partial<Record<string, string[]>>
  cachedAgentFps: Record<string, string>
  sessions: HostTokenScanManifestSession[]
}

const PY_SCAN_TOKENS_BODY = String.raw`
import base64, datetime, glob, hashlib, json, os, re, shutil, subprocess, sys

PARSER_VERSION = __PARSER_VERSION__
MANIFEST = json.loads(base64.b64decode("__MANIFEST_B64__").decode("utf-8"))
SUPPORTED_AGENTS = ("claude", "codex", "dsh", "antigravity", "codebuddy")
UUID_RE = re.compile(r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")

def find_zstd_bin():
    found = shutil.which("zstd")
    if found:
        return found
    for cand in ("/opt/homebrew/bin/zstd", "/usr/local/bin/zstd", "/usr/bin/zstd", "/bin/zstd"):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None

ZSTD_BIN = find_zstd_bin()
try:
    import compression.zstd as _py_zstd
except Exception:
    _py_zstd = None
try:
    import zstandard as _zstandard
except Exception:
    _zstandard = None

def iter_lines_bytes(fp):
    if fp.endswith(".zst") or fp.endswith(".zstd"):
        if ZSTD_BIN:
            proc = subprocess.Popen(
                [ZSTD_BIN, "-dc", fp],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
            try:
                if proc.stdout is not None:
                    for line in proc.stdout:
                        yield line
            finally:
                try:
                    if proc.stdout is not None:
                        proc.stdout.close()
                except Exception:
                    pass
                try:
                    proc.wait(timeout=3)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
            return
        if _py_zstd is not None:
            with _py_zstd.open(fp, "rb") as fh:
                for line in fh:
                    yield line
            return
        if _zstandard is not None:
            dctx = _zstandard.ZstdDecompressor()
            with open(fp, "rb") as raw_fh:
                with dctx.stream_reader(raw_fh) as reader:
                    buf = b""
                    while True:
                        chunk = reader.read(65536)
                        if not chunk:
                            break
                        buf += chunk
                        while True:
                            idx = buf.find(b"\n")
                            if idx < 0:
                                break
                            yield buf[:idx + 1]
                            buf = buf[idx + 1:]
                    if buf:
                        yield buf
            return
        return
    with open(fp, "rb") as fh:
        for line in fh:
            yield line

def loads_line(line):
    try:
        return json.loads(line)
    except Exception:
        try:
            return json.loads(line.decode("utf-8", "replace"))
        except Exception:
            return None

def parse_iso_ms(raw):
    if isinstance(raw, (int, float)) and raw > 0:
        return int(raw)
    if not isinstance(raw, str) or not raw.strip():
        return 0
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(s)
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0

# Item values are (nci, cw, cr, out, model, aux). aux is None, ("wb", channel, credit or None, time_ms)
# for WorkBuddy requests, or ("cxcli", time_ms) for DSH turns run through the local Codex CLI.
def merge_vals(prev, vals):
    aux = prev[5] or vals[5]
    if prev[5] and vals[5] and aux[0] == "wb":
        known = [c for c in (prev[5][2], vals[5][2]) if c is not None]
        aux = ("wb", aux[1], max(known) if known else None, aux[3])
    return (
        max(prev[0], vals[0]),
        max(prev[1], vals[1]),
        max(prev[2], vals[2]),
        max(prev[3], vals[3]),
        prev[4] or vals[4],
        aux,
    )

def merge_max(store, key, vals):
    prev = store.get(key)
    store[key] = vals if prev is None else merge_vals(prev, vals)

def as_model(raw):
    return raw.strip() if isinstance(raw, str) else ""

def as_credit(raw):
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or raw < 0:
        return None
    return float(raw)

def as_time_ms(raw):
    return int(raw) if isinstance(raw, (int, float)) and raw > 0 else 0

# DSH reaches WorkBuddy through region providers or a smart router. The router's own model id is a
# route name, so the region comes from the model that answered: "-sg" is the paid international one,
# and the plain id is free only on the international gateway.
def dsh_workbuddy_channel(provider, route_model, model, credit):
    if provider == "workbuddy":
        return "cn"
    if provider == "workbuddy-global" or model.endswith("-sg") or route_model == "deepseek-v4.1-flash-free":
        return "global"
    if route_model == "deepseek-v4.1-flash-auto" and not credit:
        return "global"
    return "cn"

def credit_band(model, time_ms):
    if "deepseek" not in model.lower() or time_ms <= 0:
        return ""
    days, hour = divmod(time_ms // 3600000 + 8, 24)
    # Day 0 was a Thursday. Weekends are charged half price all day.
    weekend = (days + 3) % 7 >= 5
    return "peak" if not weekend and (9 <= hour < 12 or 14 <= hour < 18) else "off"

def get_orca_dirs():
    dirs = []
    override = MANIFEST.get("orcaDir") or ""
    if override and os.path.isdir(override):
        dirs.append(override)
    for cand in (
        os.path.expanduser("~/Library/Application Support/orca"),
        os.path.expanduser("~/.orca"),
        os.path.expanduser("~/.config/orca"),
        os.path.expanduser("~/.local/share/orca"),
    ):
        if os.path.isdir(cand):
            rp = os.path.realpath(cand)
            if not any(os.path.realpath(d) == rp for d in dirs):
                dirs.append(cand)
    return dirs

def default_roots_for_agent(ag, orca_dirs):
    home = os.path.expanduser("~")
    roots = []
    if ag == "claude":
        roots.append(os.path.join(home, ".claude", "projects"))
        for od in orca_dirs:
            roots.extend(sorted(glob.glob(os.path.join(od, "claude-profiles", "*", "home", "projects"))))
    elif ag == "codex":
        roots.append(os.path.join(home, ".codex", "sessions"))
        roots.append(os.path.join(home, ".codex", "archived_sessions"))
        for od in orca_dirs:
            roots.extend(sorted(glob.glob(os.path.join(od, "codex-accounts", "*", "home", "sessions"))))
            roots.extend(sorted(glob.glob(os.path.join(od, "codex-accounts", "*", "home", "archived_sessions"))))
            roots.append(os.path.join(od, "codex-runtime-home", "sessions"))
            roots.append(os.path.join(od, "codex-runtime-home", "archived_sessions"))
    elif ag == "dsh":
        roots.append(os.path.join(home, ".dsh", "sessions"))
    elif ag == "antigravity":
        roots.append(os.path.join(home, ".gemini", "antigravity-cli", "brain"))
        roots.append(os.path.join(home, ".gemini", "antigravity", "brain"))
        for od in orca_dirs:
            roots.append(os.path.join(od, "agy-sessions"))
    elif ag == "codebuddy":
        roots.append(os.path.join(home, ".codebuddy", "projects"))
    return [r for r in roots if r and os.path.isdir(r)]

def normalize_agent_file_path(ag, fp):
    if ag == "antigravity" and os.path.basename(fp) == "transcript.jsonl":
        sib = os.path.join(os.path.dirname(fp), "transcript_full.jsonl")
        if os.path.isfile(sib):
            return sib
    return fp

def walk_safe(root, followlinks=False):
    seen_dirs = set()
    for dp, dns, fns in os.walk(root, followlinks=followlinks):
        try:
            st = os.stat(dp)
            key = (st.st_dev, st.st_ino)
            if key in seen_dirs:
                dns[:] = []
                continue
            seen_dirs.add(key)
        except OSError:
            dns[:] = []
            continue
        yield dp, dns, fns

def discover_files_in_root(ag, root):
    found = []
    if not os.path.isdir(root):
        return found
    if ag == "antigravity":
        for dp, dns, fns in walk_safe(root, followlinks=False):
            dns[:] = [d for d in dns if d != "chunks"]
            if "transcript_full.jsonl" in fns:
                found.append(os.path.join(dp, "transcript_full.jsonl"))
            elif "transcript.jsonl" in fns:
                found.append(os.path.join(dp, "transcript.jsonl"))
        return found
    exts = (".jsonl",)
    follow = False
    if ag == "claude":
        exts = (".jsonl",)
        follow = True
    elif ag == "codex":
        exts = (".jsonl", ".jsonl.zst")
        follow = True
    elif ag == "dsh":
        exts = (".jsonl", ".jsonl.zstd", ".jsonl.zst")
    elif ag == "codebuddy":
        exts = (".jsonl",)
    for dp, dns, fns in walk_safe(root, followlinks=follow):
        for fn in fns:
            if any(fn.endswith(ext) for ext in exts):
                found.append(os.path.join(dp, fn))
    return found

def infer_native_ids(ag, fp):
    bn = os.path.basename(fp)
    ids = []
    if ag == "claude":
        norm = fp.replace("\\", "/")
        if "/subagents/" in norm:
            parent_dir = os.path.basename(os.path.dirname(os.path.dirname(fp)))
            if parent_dir:
                ids.append(parent_dir)
        elif bn.endswith(".jsonl"):
            ids.append(bn[:-6])
    elif ag == "codex":
        for m in UUID_RE.findall(bn):
            if m not in ids:
                ids.append(m)
    elif ag == "dsh":
        parent = os.path.basename(os.path.dirname(fp))
        if parent:
            ids.append(parent)
    elif ag == "antigravity":
        parts = fp.replace("\\", "/").split("/")
        if len(parts) >= 4 and parts[-2] == "logs" and parts[-3] == ".system_generated":
            ids.append(parts[-4])
    elif ag == "codebuddy":
        if bn.endswith(".jsonl"):
            ids.append(bn[:-6])
    return ids

def parse_claude_file(fp, rp):
    items = {}
    for line in iter_lines_bytes(fp):
        if b'"usage"' not in line or b'"assistant"' not in line:
            continue
        obj = loads_line(line)
        if not isinstance(obj, dict) or obj.get("type") != "assistant":
            continue
        m = obj.get("message")
        if not isinstance(m, dict):
            continue
        u = m.get("usage")
        if not isinstance(u, dict):
            continue
        nci = max(0, int(u.get("input_tokens") or 0))
        cw = max(0, int(u.get("cache_creation_input_tokens") or 0))
        cr = max(0, int(u.get("cache_read_input_tokens") or 0))
        out = max(0, int(u.get("output_tokens") or 0))
        if not (nci or cw or cr or out):
            continue
        key = m.get("id") or obj.get("requestId") or obj.get("uuid")
        if not key:
            key = ("cl_anon", rp, obj.get("timestamp"), nci, cw, cr, out)
        merge_max(items, key, (nci, cw, cr, out, as_model(m.get("model")), None))
    return 0, items

def parse_codex_file(fp, rp):
    header_ms = 0
    meta_sid = None
    cur_model = ""
    has_last_tc = False
    tc_last_items = {}
    prev_tc_tot_tuple = None
    tc_step_idx = 0

    # Fallback monotonic segment peaks when last_token_usage is absent (legacy / synthetic)
    tc_cum_segs = []
    tc_prev_tot = -1
    tc_peak = None
    tc_peak_tot = None

    tur_cum_segs = []
    tur_prev_tot = -1
    tur_peak = None
    tur_peak_tot = None

    for line in iter_lines_bytes(fp):
        if meta_sid is None and b'"session_meta"' in line:
            obj = loads_line(line)
            if isinstance(obj, dict) and obj.get("type") == "session_meta":
                pl = obj.get("payload")
                if isinstance(pl, dict):
                    if isinstance(pl.get("id"), str) and pl["id"]:
                        meta_sid = pl["id"]
                    ts_ms = parse_iso_ms(pl.get("timestamp"))
                    if ts_ms > 0 and header_ms == 0:
                        header_ms = ts_ms
            continue

        if b'"turn_context"' in line:
            obj = loads_line(line)
            if isinstance(obj, dict) and obj.get("type") == "turn_context":
                pl = obj.get("payload")
                if isinstance(pl, dict) and as_model(pl.get("model")):
                    cur_model = as_model(pl.get("model"))
                continue

        if b'"token_count"' not in line and b'"token_usage_record"' not in line:
            continue
        obj = loads_line(line)
        if not isinstance(obj, dict):
            continue
        t = obj.get("type")
        tu = None
        lu = None
        is_tc = False
        model = cur_model
        if t == "event_msg":
            pl = obj.get("payload")
            if isinstance(pl, dict) and pl.get("type") == "token_count":
                info = pl.get("info")
                if isinstance(info, dict) and isinstance(info.get("total_token_usage"), dict):
                    tu = info["total_token_usage"]
                    lu = info.get("last_token_usage") if isinstance(info.get("last_token_usage"), dict) else None
                    is_tc = True
        elif t == "token_usage_record":
            pl = obj.get("payload")
            if isinstance(pl, dict) and isinstance(pl.get("thread_token_usage"), dict):
                tu = pl["thread_token_usage"]
                model = as_model(pl.get("model")) or cur_model
        if tu is None:
            continue

        inp = max(0, int(tu.get("input_tokens") or 0))
        cr = max(0, int(tu.get("cached_input_tokens") or 0))
        cw = max(0, int(tu.get("cache_write_input_tokens") or 0))
        out = max(0, int(tu.get("output_tokens") or 0))
        tot = max(0, int(tu.get("total_tokens") or (inp + out)))
        nci = max(0, inp - cr - cw)
        vals = (nci, cw, cr, out, model, None)
        tot_tuple = (inp, cr, cw, out, tot)

        if is_tc:
            if tot_tuple != prev_tc_tot_tuple:
                prev_tc_tot_tuple = tot_tuple
                if lu is not None:
                    has_last_tc = True
                    l_inp = max(0, int(lu.get("input_tokens") or 0))
                    l_cr = max(0, int(lu.get("cached_input_tokens") or 0))
                    l_cw = max(0, int(lu.get("cache_write_input_tokens") or 0))
                    l_out = max(0, int(lu.get("output_tokens") or 0))
                    l_nci = max(0, l_inp - l_cr - l_cw)
                    if l_nci or l_cw or l_cr or l_out:
                        l_vals = (l_nci, l_cw, l_cr, l_out)
                        l_item = l_vals + (model, None)
                        ts = obj.get("timestamp")
                        if isinstance(ts, str) and ts:
                            key = ("cx_tc", ts, tot_tuple, l_vals)
                        else:
                            key = ("cx_tc_fp", rp, tc_step_idx)
                        merge_max(tc_last_items, key, l_item)
                        tc_step_idx += 1

            if tc_prev_tot >= 0 and tot < tc_prev_tot and tc_peak is not None:
                tc_cum_segs.append((tc_peak_tot, tc_peak))
            tc_peak = vals
            tc_peak_tot = tot_tuple
            tc_prev_tot = tot
        else:
            if tur_prev_tot >= 0 and tot < tur_prev_tot and tur_peak is not None:
                tur_cum_segs.append((tur_peak_tot, tur_peak))
            tur_peak = vals
            tur_peak_tot = tot_tuple
            tur_prev_tot = tot

    if has_last_tc:
        return header_ms, tc_last_items
    if tc_peak is not None:
        tc_cum_segs.append((tc_peak_tot, tc_peak))
        items = {}
        sid_key = meta_sid or rp
        for idx, (ptot, pvals) in enumerate(tc_cum_segs):
            if any(pvals[:4]):
                items[("cx_seg", sid_key, idx, ptot)] = pvals
        return header_ms, items
    if tur_peak is not None:
        tur_cum_segs.append((tur_peak_tot, tur_peak))
        items = {}
        sid_key = meta_sid or rp
        for idx, (ptot, pvals) in enumerate(tur_cum_segs):
            if any(pvals[:4]):
                items[("cx_tur", sid_key, idx, ptot)] = pvals
        return header_ms, items
    return header_ms, {}

def parse_dsh_file(fp, rp):
    header_ms = 0
    items = {}
    first = True
    for line in iter_lines_bytes(fp):
        if first:
            first = False
            obj0 = loads_line(line)
            if isinstance(obj0, dict) and obj0.get("type") == "session":
                ca = obj0.get("createdAt")
                if isinstance(ca, (int, float)) and ca > 0:
                    header_ms = int(ca)
        if b'"usage"' not in line:
            continue
        obj = loads_line(line)
        if not isinstance(obj, dict):
            continue
        t = obj.get("type")
        if t not in ("assistant/message", "compaction/summary"):
            continue
        data = obj.get("data")
        if not isinstance(data, dict):
            continue
        u = data.get("usage")
        if not isinstance(u, dict):
            continue
        nci = max(0, int(u.get("inputTokens") or 0))
        cw = max(0, int(u.get("cacheWriteTokens") or 0))
        cr = max(0, int(u.get("cacheReadTokens") or 0))
        out = max(0, int(u.get("outputTokens") or 0))
        if not (nci or cw or cr or out):
            continue
        src = data
        if t == "assistant/message":
            msg = data.get("message")
            src = (msg.get("source") if isinstance(msg, dict) else None) or {}
            mid = msg.get("id") if isinstance(msg, dict) else None
            key = ("msg", mid) if isinstance(mid, str) and mid else ("seq", obj.get("time"), obj.get("seq"), nci, cr, out)
        else:
            cid = data.get("compactionId")
            key = ("cmp", cid) if isinstance(cid, str) and cid else ("seq", obj.get("time"), obj.get("seq"), nci, cr, out)
        provider = as_model(src.get("provider"))
        route_model = as_model(src.get("model"))
        replay = src.get("replayState")
        resp = replay.get("response") if isinstance(replay, dict) else None
        # The model named in the upstream response wins over the requested one, which may be a route alias
        model = (as_model(resp.get("model")) if isinstance(resp, dict) else "") or route_model
        aux = None
        time_ms = as_time_ms(obj.get("time"))
        if provider.startswith("workbuddy"):
            credit = as_credit(u.get("workbuddyCredits"))
            aux = ("wb", dsh_workbuddy_channel(provider, route_model, model, credit), credit, time_ms)
        elif provider == "local-codex-cli" and model == "default":
            aux = ("cxcli", time_ms)
        merge_max(items, key, (nci, cw, cr, out, model, aux))
    return header_ms, items

# DSH records turns run through the local Codex CLI as model "default", and Codex logs the same turn
# itself. A turn is matched when a Codex transcript's cumulative usage grew by exactly its tokens at
# the same moment; it is then counted under Codex only. Unmatched turns stay with DSH as "default".
def match_codex_cli_turns(targets, codex_roots):
    found = set()
    if not targets:
        return found
    day = 86400000
    lo = min(t[1] for t in targets) - 14 * day
    hi = max(t[1] for t in targets) + day
    seen = set()
    for root in codex_roots:
        for fp in discover_files_in_root("codex", root):
            rp = os.path.realpath(fp)
            if rp in seen:
                continue
            seen.add(rp)
            m = re.search(r"(\d{4}-\d{2}-\d{2})T", os.path.basename(fp))
            if m and not (lo <= parse_iso_ms(m.group(1) + "T00:00:00Z") <= hi):
                continue
            points = [(0, (0, 0, 0))]
            try:
                for line in iter_lines_bytes(fp):
                    if b'"token_count"' not in line:
                        continue
                    obj = loads_line(line)
                    pl = obj.get("payload") if isinstance(obj, dict) else None
                    if not isinstance(pl, dict):
                        continue
                    if pl.get("type") == "token_count" and isinstance(pl.get("info"), dict):
                        tu = pl["info"].get("total_token_usage")
                        if isinstance(tu, dict):
                            cum = tuple(int(tu.get(k) or 0) for k in ("input_tokens", "cached_input_tokens", "output_tokens"))
                            if cum != points[-1][1]:
                                points.append((parse_iso_ms(obj.get("timestamp")), cum))
            except Exception:
                continue
            for key, time_ms, inp, cr, out in targets:
                for j in range(1, len(points)):
                    if abs(points[j][0] - time_ms) > 120000:
                        continue
                    end = points[j][1]
                    for i in range(j):
                        start = points[i][1]
                        if (end[0] - start[0], end[1] - start[1], end[2] - start[2]) == (inp + cr, cr, out):
                            found.add(key)
    return found

def parse_agy_file(fp, rp):
    items = {}
    for line in iter_lines_bytes(fp):
        if b"input_tokens" not in line and b"output_tokens" not in line:
            continue
        obj = loads_line(line)
        if not isinstance(obj, dict):
            continue
        if "input_tokens" not in obj and "output_tokens" not in obj:
            continue
        nci = max(0, int(obj.get("input_tokens") or 0))
        cw = max(0, int(obj.get("cache_creation_tokens") or obj.get("cache_write_tokens") or 0))
        cr = max(0, int(obj.get("cache_read_tokens") or 0))
        out = max(0, int(obj.get("output_tokens") or 0))
        if not (nci or cw or cr or out):
            continue
        rid = obj.get("response_id")
        if isinstance(rid, str) and rid:
            key = ("rid", rid)
        elif obj.get("created_at"):
            key = ("ts", str(obj.get("created_at")), obj.get("step_index"), obj.get("type"), nci, cr, out)
        else:
            key = ("fp", rp, obj.get("step_index"), obj.get("type"), nci, cr, out)
        merge_max(items, key, (nci, cw, cr, out, as_model(obj.get("model")), None))
    return 0, items

def parse_cb_file(fp, rp):
    header_ms = 0
    items = {}
    for line in iter_lines_bytes(fp):
        if header_ms == 0 and b'"session-meta"' in line:
            obj0 = loads_line(line)
            if isinstance(obj0, dict) and obj0.get("type") == "session-meta":
                ts = obj0.get("timestamp")
                if isinstance(ts, (int, float)) and ts > 0:
                    header_ms = int(ts)
            continue
        if b"rawUsage" not in line and b'"usage"' not in line:
            continue
        obj = loads_line(line)
        if not isinstance(obj, dict):
            continue
        pd = obj.get("providerData")
        if not isinstance(pd, dict):
            continue
        ru = pd.get("rawUsage")
        pu = pd.get("usage")
        if isinstance(ru, dict):
            pt = max(0, int(ru.get("prompt_tokens") or 0))
            ct = max(0, int(ru.get("completion_tokens") or 0))
            tt = max(0, int(ru.get("total_tokens") or 0))
            pdet = ru.get("prompt_tokens_details")
            pdet_cached = int(pdet.get("cached_tokens") or 0) if isinstance(pdet, dict) else 0
            cr = max(0, int(ru.get("prompt_cache_hit_tokens") or ru.get("cache_read_input_tokens") or pdet_cached or 0))
            cw = max(0, int(ru.get("cache_creation_input_tokens") or ru.get("prompt_cache_write_tokens") or 0))
            miss = ru.get("prompt_cache_miss_tokens")
            if isinstance(miss, (int, float)) and int(miss) >= 0 and int(miss) + cr == pt:
                nci = int(miss)
            elif pt >= cr + cw and (tt == 0 or pt + ct == tt):
                nci = max(0, pt - cr - cw)
            else:
                nci = pt
            out = ct
        elif isinstance(pu, dict):
            pt = max(0, int(pu.get("inputTokens") or 0))
            out = max(0, int(pu.get("outputTokens") or 0))
            det = pu.get("inputTokensDetails")
            cr = sum(max(0, int(d.get("cached_tokens") or 0)) for d in det if isinstance(d, dict)) if isinstance(det, list) else 0
            cw = 0
            nci = max(0, pt - cr)
        else:
            continue
        if not (nci or cw or cr or out):
            continue
        mid = pd.get("messageId")
        if isinstance(mid, str) and mid:
            key = ("mid", mid)
        elif pd.get("conversationRequestId") is not None and pd.get("stepSeq") is not None:
            key = ("step", pd.get("conversationRequestId"), pd.get("stepSeq"))
        else:
            key = ("id", obj.get("id") or (obj.get("timestamp"), nci, cr, out))
        model = as_model(pd.get("model"))
        aux = None
        if isinstance(ru, dict):
            calls = ru.get("model_calls")
            if isinstance(calls, list) and calls and isinstance(calls[-1], dict):
                model = as_model(calls[-1].get("model")) or model
            # "custom..." models use the user's own endpoint and never spend WorkBuddy credits
            if not as_model(pd.get("requestModelId")).startswith("custom"):
                aux = ("wb", "codebuddy", as_credit(ru.get("credit")), as_time_ms(obj.get("timestamp")))
        merge_max(items, key, (nci, cw, cr, out, model, aux))
    return header_ms, items

PARSERS = {
    "claude": parse_claude_file,
    "codex": parse_codex_file,
    "dsh": parse_dsh_file,
    "antigravity": parse_agy_file,
    "codebuddy": parse_cb_file,
}

orca_dirs = get_orca_dirs() if MANIFEST.get("useDefaultRoots", True) else []
custom_roots = MANIFEST.get("scanRoots") or {}
cached_fps = MANIFEST.get("cachedAgentFps") or {}
sessions_spec = MANIFEST.get("sessions") or []

updated_agents = {}
unchanged_agents = []

for ag in SUPPORTED_AGENTS:
    owner_by_rp = {}     # rp -> (favId, createdAt)
    fp_by_rp = {}        # rp -> fp
    owner_by_nid = {}    # nativeId -> (favId, createdAt)

    # Pass 1: explicit assigned files from session-search.sqlite
    for s in sessions_spec:
        fav_id = s.get("favId") or ""
        created_at = int(s.get("createdAt") or 0)
        for pair in (s.get("files") or []):
            if not isinstance(pair, list) or len(pair) != 2:
                continue
            fag, raw_fp = str(pair[0] or "").lower(), str(pair[1] or "")
            if fag != ag or not raw_fp or "#orca-journal:" in raw_fp:
                continue
            fp = normalize_agent_file_path(ag, raw_fp)
            if not os.path.isfile(fp):
                continue
            try:
                rp = os.path.realpath(fp)
            except OSError:
                continue
            fp_by_rp.setdefault(rp, fp)
            if rp not in owner_by_rp:
                owner_by_rp[rp] = (fav_id, created_at)
            # Attach Claude subagents/*.jsonl to the same session owner
            if ag == "claude" and fp.endswith(".jsonl"):
                sdir = fp[:-6] + "/subagents"
                if os.path.isdir(sdir):
                    for sf in sorted(glob.glob(os.path.join(sdir, "*.jsonl"))):
                        if not os.path.isfile(sf):
                            continue
                        try:
                            srp = os.path.realpath(sf)
                        except OSError:
                            continue
                        fp_by_rp.setdefault(srp, sf)
                        if srp not in owner_by_rp:
                            owner_by_rp[srp] = (fav_id, created_at)

    # Pass 2: native ID fallback map (primary IDs first, then secondary/chain IDs)
    for id_field in ("primaryIds", "secondaryIds"):
        for s in sessions_spec:
            s_ag = str(s.get("agent") or "").lower()
            is_grp = bool(s.get("isGroup"))
            if not is_grp and s_ag != ag:
                continue
            fav_id = s.get("favId") or ""
            created_at = int(s.get("createdAt") or 0)
            for nid in (s.get(id_field) or []):
                if isinstance(nid, str) and nid and nid not in owner_by_nid:
                    owner_by_nid[nid] = (fav_id, created_at)

    # Pass 3: full-host disk discovery for this agent
    roots = []
    if MANIFEST.get("useDefaultRoots", True):
        roots.extend(default_roots_for_agent(ag, orca_dirs))
    extra = custom_roots.get(ag)
    if isinstance(extra, list):
        for r in extra:
            if isinstance(r, str) and r and os.path.isdir(r):
                roots.append(r)

    for root in roots:
        for dfp in discover_files_in_root(ag, root):
            if not os.path.isfile(dfp):
                continue
            try:
                rp = os.path.realpath(dfp)
            except OSError:
                continue
            fp_by_rp.setdefault(rp, dfp)
            if rp not in owner_by_rp:
                matched = None
                for nid in infer_native_ids(ag, dfp):
                    if nid in owner_by_nid:
                        matched = owner_by_nid[nid]
                        break
                owner_by_rp[rp] = matched if matched is not None else ("__other__", 0)

    # Pass 4: stat all files and compute per-(host, agent) fingerprint
    file_records = []  # (rp, fp, owner_id, created_hint, mtime_ms, btime_ms, size)
    for rp in sorted(fp_by_rp.keys()):
        fp = fp_by_rp[rp]
        try:
            st = os.stat(fp)
        except OSError:
            continue
        owner_id, created_hint = owner_by_rp.get(rp, ("__other__", 0))
        mtime_ms = int(getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9)) // 1_000_000)
        btime_raw = getattr(st, "st_birthtime_ns", None)
        if btime_raw is None:
            bt_sec = getattr(st, "st_birthtime", None)
            btime_ms = int(bt_sec * 1000) if bt_sec and bt_sec > 0 else 0
        else:
            btime_ms = int(btime_raw // 1_000_000) if btime_raw > 0 else 0
        file_records.append((rp, fp, owner_id, created_hint, mtime_ms, btime_ms, int(st.st_size)))

    sig_payload = [
        PARSER_VERSION,
        ag,
        [[rp, mt, sz, ow, ch] for rp, _fp, ow, ch, mt, _bt, sz in file_records],
    ]
    agent_fp = hashlib.sha1(
        json.dumps(sig_payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()[:20]

    if cached_fps.get(ag) == agent_fp:
        unchanged_agents.append(ag)
        continue

    # Pass 5: parse each file once, sort earliest-first, then globally dedup across the entire host for this agent
    parser_fn = PARSERS[ag]
    parsed_files = []  # (origin_ms, created_tie, mtime_ms, rp, owner_id, items)
    for rp, fp, owner_id, created_hint, mtime_ms, btime_ms, _sz in file_records:
        try:
            header_ms, items = parser_fn(fp, rp)
        except Exception:
            continue
        if not items:
            continue
        if header_ms > 0:
            origin_ms = header_ms
        else:
            origin_ms = min(btime_ms, mtime_ms) if btime_ms > 0 else mtime_ms
        created_tie = created_hint if created_hint > 0 else 10**18
        parsed_files.append((origin_ms, created_tie, mtime_ms, rp, owner_id, items))

    parsed_files.sort(key=lambda x: (x[0], x[1], x[2], x[3]))

    global_owner = {}
    global_owner_rp = {}
    global_vals = {}
    for _om, _ct, _mt, rp, owner_id, items in parsed_files:
        for k, vals in items.items():
            if k not in global_owner:
                global_owner[k] = owner_id
                global_owner_rp[k] = rp
                global_vals[k] = vals
            else:
                global_vals[k] = merge_vals(global_vals[k], vals)

    # Antigravity leaves the model out of context-compaction records. Take it from the closest named
    # record before it in the same conversation, or after it when there is none before.
    if ag == "antigravity":
        inferred = {}
        for _om, _ct, _mt, _rp, _ow, items in parsed_files:
            waiting = []
            last_model = ""
            for k in items:
                model = global_vals[k][4]
                if model:
                    last_model = model
                    for w in waiting:
                        inferred.setdefault(w, model)
                    waiting = []
                elif last_model:
                    inferred.setdefault(k, last_model)
                else:
                    waiting.append(k)
        for k, model in inferred.items():
            global_vals[k] = global_vals[k][:4] + (model, global_vals[k][5])

    forwarded = [0, 0, 0, 0]
    forwarded_owners = set()
    if ag == "dsh":
        targets = [
            (k, v[5][1], v[0] + v[1], v[2], v[3])
            for k, v in global_vals.items()
            if v[5] and v[5][0] == "cxcli" and v[3] > 0
        ]
        codex_roots = default_roots_for_agent("codex", orca_dirs) if MANIFEST.get("useDefaultRoots", True) else []
        codex_roots += [r for r in (custom_roots.get("codex") or []) if isinstance(r, str) and os.path.isdir(r)]
        for k in match_codex_cli_turns(targets, codex_roots):
            vals = global_vals.pop(k)
            for i in range(4):
                forwarded[i] += vals[i]
            forwarded_owners.add(global_owner[k])

    by_session = {}
    unlisted = {"t": [0, 0, 0, 0], "m": {}}
    unlisted_rps = set()
    credit_buckets = {}

    for k, vals in global_vals.items():
        ow = global_owner[k]
        if ow == "__other__":
            acc = unlisted
            unlisted_rps.add(global_owner_rp[k])
        else:
            acc = by_session.setdefault(ow, {"t": [0, 0, 0, 0], "m": {}})
        per_model = acc["m"].setdefault(vals[4], [0, 0, 0, 0])
        for i in range(4):
            acc["t"][i] += vals[i]
            per_model[i] += vals[i]
        aux = vals[5]
        if aux and aux[0] == "wb":
            credit = aux[2]
            kind = "none" if credit is None else ("paid" if credit > 0 else "free")
            bucket = credit_buckets.setdefault((vals[4], aux[1], credit_band(vals[4], aux[3]), kind), [0, 0.0, 0, 0, 0, 0])
            bucket[0] += 1
            bucket[1] += credit or 0
            for i in range(4):
                bucket[i + 2] += vals[i]

    def pack(acc):
        t = acc["t"]
        return {"nci": t[0], "cw": t[1], "cr": t[2], "out": t[3], "m": acc["m"]}

    by_session_out = {fav_id: pack(v) for fav_id, v in by_session.items() if any(v["t"])}
    unlisted_out = pack(unlisted) if any(unlisted["t"]) else None
    credits_out = [
        {"m": key[0], "ch": key[1], "p": key[2], "k": key[3], "n": b[0], "c": round(b[1], 4),
         "nci": b[2], "cw": b[3], "cr": b[4], "out": b[5]}
        for key, b in sorted(credit_buckets.items())
    ]
    updated_agents[ag] = {
        "fp": agent_fp,
        "bySession": by_session_out,
        "unlisted": unlisted_out,
        "unlistedFileCount": len(unlisted_rps) if unlisted_out is not None else 0,
        "credits": credits_out,
        "forwarded": {"nci": forwarded[0], "cw": forwarded[1], "cr": forwarded[2], "out": forwarded[3]},
        "forwardedOnly": sorted(forwarded_owners - set(by_session_out) - {"__other__"}),
    }

print(
    json.dumps(
        {"ok": True, "updated": updated_agents, "unchanged": unchanged_agents},
        separators=(",", ":"),
        ensure_ascii=False,
    )
)
`

export function buildTokenScanScript(manifest: HostTokenScanManifest): string {
  const manifestB64 = Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64')
  return PY_SCAN_TOKENS_BODY.replace('__PARSER_VERSION__', String(TOKEN_PARSER_VERSION)).replace(
    '__MANIFEST_B64__',
    manifestB64,
  )
}

export interface HostTokenScanResult {
  ok: boolean
  /** Keyed by `${host.key}::${agent}` */
  hostAgents: Record<string, StoredHostAgentCache>
  updatedAgents: number
  unchangedAgents: number
  error?: string
}

export interface ScanHostTokenOptions {
  timeoutMs?: number
  /** Custom roots per agent (primarily for isolated unit tests) */
  scanRoots?: Partial<Record<string, string[]>>
  /** Set false in tests to avoid scanning the developer's real home directories */
  useDefaultRoots?: boolean
  /** Optional explicit Orca data dir override */
  orcaDir?: string
}

/**
 * Incrementally scans ALL transcript files on a local or paired remote host for each supported
 * agent, applying host-wide per-agent global message deduplication and attributing duplicate
 * messages to their earliest session or file.
 */
export async function scanHostTokenStats(
  host: HostInfo,
  sessions: ReadonlyArray<SessionRecord>,
  sessionFiles: ReadonlyMap<string, TranscriptFileRef[]>,
  existingHostAgents: Readonly<Record<string, StoredHostAgentCache | undefined>>,
  opts?: ScanHostTokenOptions,
): Promise<HostTokenScanResult> {
  const sshAlias = host.kind === 'local' ? null : resolveSshAliasForHost(host.label)
  if (host.kind !== 'local' && !sshAlias) {
    return {
      ok: false,
      hostAgents: {},
      updatedAgents: 0,
      unchangedAgents: 0,
      error: `未找到 ${host.label} 的 SSH 别名`,
    }
  }

  const cachedAgentFps: Record<string, string> = {}
  for (const ag of STATS_SUPPORTED_AGENTS) {
    const prev = existingHostAgents[`${host.key}::${ag}`]
    if (prev?.fp) cachedAgentFps[ag] = prev.fp
  }

  const manifestSessions: HostTokenScanManifestSession[] = []
  for (const s of sessions) {
    if (isStatsExcludedAgent(s.agent)) continue
    const refs = sessionFiles.get(s.favoriteId) ?? []
    const primaryIds = [
      ...(s.orcaSessionId ? [s.resumableSessionId] : [s.resumableSessionId, s.sessionId]),
    ].filter((id): id is string => typeof id === 'string' && id.length > 0)
    const secondaryIds = [s.sessionId, s.orcaSessionId, ...(s.chainIds ?? [])].filter(
      (id): id is string => typeof id === 'string' && id.length > 0 && !primaryIds.includes(id),
    )
    manifestSessions.push({
      favId: s.favoriteId,
      agent: String(s.agent || '').toLowerCase(),
      isGroup: isGroupHistorySession(s.sessionId),
      createdAt: s.createdAt && s.createdAt > 0 ? Math.round(s.createdAt) : 0,
      primaryIds,
      secondaryIds,
      files: refs
        .filter((r) => !isStatsExcludedAgent(r.agent))
        .map((r) => [r.agent, r.filePath]),
    })
  }

  const manifest: HostTokenScanManifest = {
    orcaDir: opts?.orcaDir ?? (host.kind === 'local' ? resolveLocalOrcaDataDir() : ''),
    useDefaultRoots: opts?.useDefaultRoots !== false,
    scanRoots: opts?.scanRoots,
    cachedAgentFps,
    sessions: manifestSessions,
  }

  const script = buildTokenScanScript(manifest)
  const run = await runPythonScript(script, [], sshAlias, opts?.timeoutMs ?? 60_000)
  if (!run.ok) {
    return {
      ok: false,
      hostAgents: {},
      updatedAgents: 0,
      unchangedAgents: 0,
      error: run.error || `扫描 ${host.label} token 用量失败`,
    }
  }

  let parsed: {
    ok?: boolean
    updated?: Record<string, Partial<StoredHostAgentCache>>
    unchanged?: string[]
  }
  try {
    parsed = JSON.parse(run.stdout)
  } catch {
    return {
      ok: false,
      hostAgents: {},
      updatedAgents: 0,
      unchangedAgents: 0,
      error: `解析 ${host.label} token 统计结果失败`,
    }
  }

  if (!parsed?.ok) {
    return {
      ok: false,
      hostAgents: {},
      updatedAgents: 0,
      unchangedAgents: 0,
      error: `扫描 ${host.label} token 用量未返回有效结果`,
    }
  }

  const hostAgents: Record<string, StoredHostAgentCache> = {}
  let unchangedAgents = 0
  for (const ag of parsed.unchanged ?? []) {
    const key = `${host.key}::${ag}`
    const prev = existingHostAgents[key]
    if (prev) {
      hostAgents[key] = prev
      unchangedAgents += 1
    }
  }

  let updatedAgents = 0
  for (const [ag, raw] of Object.entries(parsed.updated ?? {})) {
    if (!raw || typeof raw !== 'object' || isStatsExcludedAgent(ag)) continue
    const bySession: Record<string, StoredTokenNumbers> = {}
    if (raw.bySession && typeof raw.bySession === 'object') {
      for (const [favId, rawNums] of Object.entries(raw.bySession)) {
        const nums = sanitizeNumbers(rawNums)
        if (favId && nums) bySession[favId] = nums
      }
    }
    const unlisted = sanitizeNumbers(raw.unlisted)
    hostAgents[`${host.key}::${ag}`] = {
      fp: typeof raw.fp === 'string' ? raw.fp : '',
      bySession,
      unlisted,
      unlistedFileCount: unlisted ? sanitizeCount(raw.unlistedFileCount) : 0,
      credits: sanitizeCreditBuckets(raw.credits),
      forwarded: sanitizeNumbers(raw.forwarded),
      forwardedOnly: sanitizeIds(raw.forwardedOnly),
    }
    updatedAgents += 1
  }

  return { ok: true, hostAgents, updatedAgents, unchangedAgents }
}
