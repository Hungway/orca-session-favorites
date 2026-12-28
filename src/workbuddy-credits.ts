import { classifyModel } from './model-family.ts'
import type { TokenUsage, WorkBuddyCreditRow, WorkBuddyCreditSummary } from './types.ts'

/**
 * One aggregate of WorkBuddy requests sharing model, channel, time band and charge kind.
 * `credit` is only ever the amount the upstream reported per request, never a price-list estimate.
 */
export interface StoredCreditBucket {
  /** Raw model name that actually served the requests */
  m: string
  /** Billing channel */
  ch: 'cn' | 'global' | 'codebuddy'
  /** DeepSeek time band in Beijing time: peak = Mon-Fri 9-12 and 14-18, off = the rest; '' for other models */
  p: 'peak' | 'off' | ''
  /** paid: reported charge > 0; free: reported charge = 0; none: no charge was recorded */
  k: 'paid' | 'free' | 'none'
  /** Request count */
  n: number
  /** Sum of reported credits */
  c: number
  nci: number
  cw: number
  cr: number
  out: number
}

const CHANNEL_LABEL: Record<StoredCreditBucket['ch'], string> = {
  cn: 'DSH 国内版',
  global: 'DSH 国际版',
  codebuddy: 'CodeBuddy',
}
/** Whose credits a channel spends; CodeBuddy is charged at the domestic price. */
const CHANNEL_REGION: Record<StoredCreditBucket['ch'], 'cn' | 'global'> = { cn: 'cn', codebuddy: 'cn', global: 'global' }
const REGION_LABEL = { cn: '国内版', global: '国际版' } as const
const BAND_LABEL: Record<StoredCreditBucket['p'], string> = { peak: '全价时段', off: '闲时半价', '': '' }

function count(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0
}

export function sanitizeCreditBuckets(raw: unknown): StoredCreditBucket[] {
  if (!Array.isArray(raw)) return []
  const out: StoredCreditBucket[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    if (r.ch !== 'cn' && r.ch !== 'global' && r.ch !== 'codebuddy') continue
    if (r.k !== 'paid' && r.k !== 'free' && r.k !== 'none') continue
    const c = typeof r.c === 'number' && Number.isFinite(r.c) && r.c > 0 ? r.c : 0
    if ((r.k === 'paid') !== c > 0) continue
    out.push({
      m: typeof r.m === 'string' ? r.m : '',
      ch: r.ch,
      p: r.p === 'peak' || r.p === 'off' ? r.p : '',
      k: r.k,
      n: count(r.n),
      c,
      nci: count(r.nci),
      cw: count(r.cw),
      cr: count(r.cr),
      out: count(r.out),
    })
  }
  return out
}

/** Tokens per 1000 credits; the three parts always add up to `total`. */
export function tokensPerThousandCredits(
  usage: Pick<TokenUsage, 'inputTokens' | 'cacheReadTokens' | 'outputTokens'>,
  credits: number,
): WorkBuddyCreditRow['per1000'] {
  if (!(credits > 0)) return null
  const input = Math.round((usage.inputTokens / credits) * 1000)
  const cache = Math.round((usage.cacheReadTokens / credits) * 1000)
  const output = Math.round((usage.outputTokens / credits) * 1000)
  return { input, cache, output, total: input + cache + output }
}

/**
 * Converts recorded WorkBuddy charges to "1000 credits ≈ X tokens", apart for domestic and
 * international credits: an international credit buys several times as much, so one ratio for both
 * would only follow the mix.
 * Free requests and requests without a recorded charge never enter the ratio; both are listed separately.
 */
export function summarizeWorkBuddyCredits(
  buckets: ReadonlyArray<StoredCreditBucket>,
  toUsage: (nums: { nci: number; cw: number; cr: number; out: number }) => TokenUsage,
): WorkBuddyCreditSummary | null {
  if (buckets.length === 0) return null
  const zero = () => ({ n: 0, c: 0, nci: 0, cw: 0, cr: 0, out: 0 })
  type Sum = ReturnType<typeof zero>
  const byKind = { paid: zero(), free: zero(), none: zero() }
  const paid = { cn: { sum: zero(), rows: new Map<string, Sum>() }, global: { sum: zero(), rows: new Map<string, Sum>() } }
  const add = (acc: Sum, b: StoredCreditBucket) => {
    acc.n += b.n
    acc.c += b.c
    acc.nci += b.nci
    acc.cw += b.cw
    acc.cr += b.cr
    acc.out += b.out
  }
  for (const b of buckets) {
    add(byKind[b.k], b)
    if (b.k !== 'paid') continue
    const region = paid[CHANNEL_REGION[b.ch]]
    add(region.sum, b)
    const label = [classifyModel(b.m).label, CHANNEL_LABEL[b.ch], BAND_LABEL[b.p]].filter(Boolean).join(' · ')
    const acc = region.rows.get(label) ?? zero()
    add(acc, b)
    region.rows.set(label, acc)
  }

  const rowOf = (label: string, acc: Sum) => {
    const usage = toUsage(acc)
    return { label, credits: acc.c, calls: acc.n, usage, per1000: tokensPerThousandCredits(usage, acc.c) }
  }
  return {
    credits: byKind.paid.c,
    paidCalls: byKind.paid.n,
    freeCalls: byKind.free.n,
    freeUsage: toUsage(byKind.free),
    unrecordedCalls: byKind.none.n,
    unrecordedUsage: toUsage(byKind.none),
    regions: (['cn', 'global'] as const)
      .filter((id) => paid[id].sum.c > 0)
      .map((id) => ({
        id,
        ...rowOf(REGION_LABEL[id], paid[id].sum),
        rows: [...paid[id].rows.entries()]
          .map(([label, acc]) => rowOf(label, acc))
          .sort((a, b) => b.credits - a.credits || a.label.localeCompare(b.label)),
      })),
  }
}
