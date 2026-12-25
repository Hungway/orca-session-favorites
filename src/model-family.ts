/**
 * Merges raw model names into model families for the "按模型" statistics.
 *
 * Rules:
 * - Same vendor + same tier = same model, whatever the version ("gpt-5.6-luna" and "gpt-6-luna" → GPT Luna).
 * - Different tiers are different models (Opus / Sonnet, Sol / Astra, Neon / Carbon).
 * - Every DeepSeek name is one model (pro, flash, dated and routed variants included).
 * - A vendor name without any tier word ("gpt-5.5", "kimi-k3") is that vendor's "（标准）" model.
 * - Reasoning effort, dates, price or route suffixes ("-high", "-1017", "-free") are not tiers.
 * - Names of no known vendor stay separate as "未识别：<raw name>" and are never guessed.
 */

export interface ModelFamily {
  id: string
  label: string
  recognized: boolean
}

interface VendorRule {
  id: string
  label: string
  /** Matches the vendor and its version prefix; the text after the match holds the tier */
  prefix: RegExp
  /** Closed tier list for vendors whose names may put the tier anywhere or drop the vendor word */
  tiers?: RegExp
}

const VENDOR_RULES: VendorRule[] = [
  {
    id: 'claude',
    label: 'Claude',
    prefix: /^(?:claude[-_. ]?|(?=(?:opus|sonnet|haiku|fable)(?![a-z])))/,
    tiers: /(?:^|[^a-z])(opus|sonnet|haiku|fable)(?![a-z])/,
  },
  { id: 'gpt', label: 'GPT', prefix: /^gpt[-_. ]?(?=\d)/ },
  { id: 'gemini', label: 'Gemini', prefix: /^gemini(?![a-z])/ },
  { id: 'hunyuan', label: '混元', prefix: /^(?:hy(?=[-_. ]?\d)|hunyuan(?![a-z]))[-_. ]?(?:\d+(?:\.\d+)*)?/ },
  { id: 'minimax', label: 'MiniMax', prefix: /^minimax[-_. ]?m\d+(?:\.\d+)*/ },
  { id: 'kimi', label: 'Kimi', prefix: /^kimi[-_. ]?k\d+(?:\.\d+)*/ },
  { id: 'qwen', label: 'Qwen', prefix: /^qwen[-_. ]?(?:\d+(?:\.\d+)*)?(?![a-z])/ },
  { id: 'glm', label: 'GLM', prefix: /^glm[-_. ]?(?=\d)/ },
]

/** Name parts that describe version, effort, price or route instead of a model tier */
const NON_TIER_TOKEN =
  /^(?:v?\d+(?:\.\d+)*|low|medium|high|xhigh|minimal|none|tiered|preview|latest|exp|free|paid|std|sg|auto|thinking|1m)$/
/** "max" is an effort level for these vendors, but a tier for others (Qwen Max) */
const MAX_IS_EFFORT = new Set(['claude', 'gpt', 'gemini'])

function titleCase(token: string): string {
  return token.charAt(0).toUpperCase() + token.slice(1)
}

function unrecognized(raw: string): ModelFamily {
  return raw
    ? { id: `unknown:${raw}`, label: `未识别：${raw}`, recognized: false }
    : { id: 'unknown:', label: '未识别：（记录无模型名）', recognized: false }
}

export function classifyModel(rawName: string | null | undefined): ModelFamily {
  const raw = String(rawName ?? '').trim()
  if (!raw) return unrecognized('')
  const name = raw
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^.*[/:]/, '')
    .trim()

  if (/(?:^|[^a-z])deepseek(?![a-z])/.test(name)) {
    return { id: 'deepseek', label: 'DeepSeek', recognized: true }
  }

  for (const vendor of VENDOR_RULES) {
    const match = vendor.prefix.exec(name)
    if (!match) continue
    if (vendor.tiers) {
      const tier = vendor.tiers.exec(name)?.[1]
      if (!tier) return unrecognized(raw)
      return { id: `${vendor.id}:${tier}`, label: `${vendor.label} ${titleCase(tier)}`, recognized: true }
    }
    const tier = name
      .slice(match[0].length)
      .split(/[-_. ]+/)
      .filter((t) => t && !NON_TIER_TOKEN.test(t) && !(t === 'max' && MAX_IS_EFFORT.has(vendor.id)))
    return {
      id: [vendor.id, ...tier].join(':'),
      label: tier.length > 0 ? [vendor.label, ...tier.map(titleCase)].join(' ') : `${vendor.label}（标准）`,
      recognized: true,
    }
  }
  return unrecognized(raw)
}
