/**
 * Merges raw model names into model families for the "按模型" statistics.
 *
 * Rules:
 * - Same vendor + same tier = same model, whatever the version ("gpt-5.6-luna" and "gpt-6-luna" → GPT Luna).
 * - Different Claude, GPT and Gemini tiers are different models (Opus / Sonnet, Sol / Astra, Neon / Carbon).
 * - DeepSeek, MiniMax, Hunyuan, Kimi, Qwen and GLM are one model each, whatever the tier.
 * - A GPT name without a tier word keeps its version ("gpt-5.5" → GPT 5.5).
 * - Reasoning effort, dates, price or route suffixes ("-high", "-1017", "-free") are not tiers.
 * - "codex-auto-review" is a server-side alias that never names the answering model, so it has its own row.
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
  /** All tiers of this vendor count as one model */
  single?: boolean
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
  { id: 'hunyuan', label: '混元', prefix: /^(?:hy(?=[-_. ]?\d)|hunyuan(?![a-z]))[-_. ]?(?:\d+(?:\.\d+)*)?/, single: true },
  { id: 'minimax', label: 'MiniMax', prefix: /^minimax[-_. ]?m\d+(?:\.\d+)*/, single: true },
  { id: 'kimi', label: 'Kimi', prefix: /^kimi[-_. ]?k\d+(?:\.\d+)*/, single: true },
  { id: 'qwen', label: 'Qwen', prefix: /^qwen[-_. ]?(?:\d+(?:\.\d+)*)?(?![a-z])/, single: true },
  { id: 'glm', label: 'GLM', prefix: /^glm[-_. ]?(?=\d)/, single: true },
]

/** Name parts that describe version, effort, price or route instead of a model tier */
const NON_TIER_TOKEN =
  /^(?:v?\d+(?:\.\d+)*|low|medium|high|xhigh|minimal|none|tiered|preview|latest|exp|free|paid|std|sg|auto|thinking|1m|max)$/
/** Aliases whose answering model the vendor picks server-side, so the records cannot name it */
const ALIAS_LABELS: Record<string, string> = {
  'codex-auto-review': 'Codex 自动审查',
}

function titleCase(token: string): string {
  return token.charAt(0).toUpperCase() + token.slice(1)
}

function unrecognized(raw: string): ModelFamily {
  return { id: `unknown:${raw}`, label: `未识别：${raw}`, recognized: false }
}

/** Row for usage whose records name no model; `agentLabel` tells which agent wrote them */
export function unnamedModelFamily(agentLabel = ''): ModelFamily {
  return {
    id: agentLabel ? `unnamed:${agentLabel.toLowerCase()}` : 'unnamed:',
    label: agentLabel ? `${agentLabel}（未记录模型）` : '未记录模型',
    recognized: false,
  }
}

export function classifyModel(rawName: string | null | undefined): ModelFamily {
  const raw = String(rawName ?? '').trim()
  if (!raw) return unnamedModelFamily()
  const name = raw
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^.*[/:]/, '')
    .trim()

  if (/(?:^|[^a-z])deepseek(?![a-z])/.test(name)) {
    return { id: 'deepseek', label: 'DeepSeek', recognized: true }
  }
  if (Object.hasOwn(ALIAS_LABELS, name)) {
    return { id: `alias:${name}`, label: ALIAS_LABELS[name], recognized: true }
  }

  for (const vendor of VENDOR_RULES) {
    const match = vendor.prefix.exec(name)
    if (!match) continue
    if (vendor.single) return { id: vendor.id, label: vendor.label, recognized: true }
    if (vendor.tiers) {
      const tier = vendor.tiers.exec(name)?.[1]
      if (!tier) return unrecognized(raw)
      return { id: `${vendor.id}:${tier}`, label: `${vendor.label} ${titleCase(tier)}`, recognized: true }
    }
    const rest = name.slice(match[0].length)
    const tier = rest.split(/[-_. ]+/).filter((t) => t && !NON_TIER_TOKEN.test(t))
    // Without a tier word the version is the only thing that tells these models apart
    const version = /^[-_. ]?(\d+(?:\.\d+)*)/.exec(rest)?.[1]
    const parts = tier.length > 0 ? tier : version ? [version] : []
    return {
      id: [vendor.id, ...parts].join(':'),
      label: [vendor.label, ...parts.map(titleCase)].join(' '),
      recognized: true,
    }
  }
  return unrecognized(raw)
}
