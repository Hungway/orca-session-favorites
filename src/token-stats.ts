import { resolveSshAliasForHost, runPythonScript, type TranscriptFileRef } from './session-store.ts'
import type {
  HostInfo,
  SessionRecord,
  SessionTokenStatsEntry,
  TokenUsage,
} from './types.ts'

export const TOKEN_PARSER_VERSION = 1

export interface StoredTokenCacheEntry {
  /** Fingerprint of all transcript files & parser version used to compute this entry */
  fp: string
  hasData: boolean
  /** Non-cached input tokens */
  nci: number
  /** Cache write / creation input tokens */
  cw: number
  /** Cache hit read tokens */
  cr: number
  /** Output tokens */
  out: number
}

export interface StoredTokenCache {
  version: 1
  entries: Record<string, StoredTokenCacheEntry>
}

export interface TokenUsageSummary {
  usage: TokenUsage | null
  withDataCount: number
  totalCount: number
}

export interface AgentTokenGroup {
  agent: string
  sessions: SessionRecord[]
  usage: TokenUsage | null
  withDataCount: number
  totalCount: number
}

function sanitizeCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  return Math.round(raw)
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

export function cacheEntryToStatsEntry(
  favoriteId: string,
  entry: StoredTokenCacheEntry | null | undefined,
): SessionTokenStatsEntry {
  if (!entry || !entry.hasData) {
    return { favoriteId, hasData: false, usage: null }
  }
  return {
    favoriteId,
    hasData: true,
    usage: buildTokenUsage({
      nonCachedInputTokens: entry.nci,
      cacheWriteTokens: entry.cw,
      cacheReadTokens: entry.cr,
      outputTokens: entry.out,
    }),
  }
}

export function parseStoredTokenCache(raw: unknown): StoredTokenCache {
  const entries: Record<string, StoredTokenCacheEntry> = {}
  if (!raw || typeof raw !== 'object') {
    return { version: 1, entries }
  }
  const obj = raw as Record<string, unknown>
  if (obj.version !== 1 || !obj.entries || typeof obj.entries !== 'object') {
    return { version: 1, entries }
  }
  for (const [key, val] of Object.entries(obj.entries as Record<string, unknown>)) {
    if (!key || !val || typeof val !== 'object') continue
    const e = val as Record<string, unknown>
    if (typeof e.fp !== 'string') continue
    entries[key] = {
      fp: e.fp,
      hasData: e.hasData === true,
      nci: sanitizeCount(e.nci),
      cw: sanitizeCount(e.cw),
      cr: sanitizeCount(e.cr),
      out: sanitizeCount(e.out),
    }
  }
  return { version: 1, entries }
}

/**
 * Sums token usage across sessions, ignoring sessions without data ("无数据").
 * Returns `usage: null` when no session has data so callers never display a fake 0 total.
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
    totalCount: entries.length,
  }
}

/**
 * Formats an exact integer token count in billion tokens ("B").
 * Always keeps unit "B" while adapting decimals so small sessions stay distinguishable
 * (e.g., 3,500,000 -> "0.0035 B", 350,000 -> "0.00035 B", 35,000 -> "0.000035 B").
 */
export function formatBillionTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0 B'
  const b = tokens / 1e9
  if (tokens >= 1_000_000) return `${b.toFixed(4)} B`
  if (tokens >= 100_000) return `${b.toFixed(5)} B`
  if (tokens >= 1_000) return `${b.toFixed(6)} B`
  return '<0.000001 B'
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
  return [...sessions].sort((a, b) => {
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
): AgentTokenGroup[] {
  const byAgent = new Map<string, SessionRecord[]>()
  for (const s of sessions) {
    const key = String(s.agent || 'other').toLowerCase()
    const list = byAgent.get(key) ?? []
    list.push(s)
    byAgent.set(key, list)
  }

  const groups: AgentTokenGroup[] = []
  for (const [agent, items] of byAgent.entries()) {
    const sorted = sortSessionsByTokens(items, statsById, direction)
    const summary = sumTokenUsages(sorted.map((s) => statsById[s.favoriteId] ?? null))
    groups.push({
      agent,
      sessions: sorted,
      usage: summary.usage,
      withDataCount: summary.withDataCount,
      totalCount: summary.totalCount,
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
  const ordered = [...sessions].sort(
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

export interface TokenScanManifestEntry {
  files: Array<[string, string]>
  cachedFp?: string | null
}

const PY_SCAN_TOKENS_BODY = String.raw`
import base64, glob, hashlib, json, os, shutil, subprocess, sys

PARSER_VERSION = __PARSER_VERSION__
MANIFEST = json.loads(base64.b64decode("__MANIFEST_B64__").decode("utf-8"))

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

def expand_session_files(raw_files):
    expanded = []
    seen = set()
    for pair in raw_files:
        if not isinstance(pair, list) or len(pair) != 2:
            continue
        ag, fp = str(pair[0] or "").lower(), str(pair[1] or "")
        if not fp or "#orca-journal:" in fp:
            continue
        if not os.path.isfile(fp):
            continue
        try:
            rp = os.path.realpath(fp)
            st = os.stat(fp)
        except OSError:
            continue
        if rp not in seen:
            seen.add(rp)
            expanded.append((ag, fp, rp, int(st.st_mtime * 1000), int(st.st_size)))
        if ag == "claude" and fp.endswith(".jsonl"):
            sdir = fp[:-6] + "/subagents"
            if os.path.isdir(sdir):
                for sf in sorted(glob.glob(os.path.join(sdir, "*.jsonl"))):
                    try:
                        srp = os.path.realpath(sf)
                        sst = os.stat(sf)
                    except OSError:
                        continue
                    if srp not in seen:
                        seen.add(srp)
                        expanded.append(("claude", sf, srp, int(sst.st_mtime * 1000), int(sst.st_size)))
    expanded.sort(key=lambda x: (x[0], x[2]))
    return expanded

def compute_fingerprint(expanded):
    if not expanded:
        return ""
    sig = json.dumps(
        [PARSER_VERSION, [[a, rp, mt, sz] for a, _fp, rp, mt, sz in expanded]],
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha1(sig.encode("utf-8")).hexdigest()[:20]

def merge_max(store, key, vals):
    prev = store.get(key)
    if prev is None:
        store[key] = vals
    else:
        store[key] = (
            max(prev[0], vals[0]),
            max(prev[1], vals[1]),
            max(prev[2], vals[2]),
            max(prev[3], vals[3]),
        )

def parse_codex_file(fp):
    # Track cumulative total_token_usage peaks across monotonic segments (handles duplicate
    # token_count events without double counting and handles mid-file resets if any occur).
    tc_sum = [0, 0, 0, 0]
    tc_prev_tot = -1
    tc_peak = None
    tur_sum = [0, 0, 0, 0]
    tur_prev_tot = -1
    tur_peak = None

    for line in iter_lines_bytes(fp):
        if b'"token_count"' not in line and b'"token_usage_record"' not in line:
            continue
        obj = loads_line(line)
        if not isinstance(obj, dict):
            continue
        t = obj.get("type")
        tu = None
        is_tc = False
        if t == "event_msg":
            pl = obj.get("payload")
            if isinstance(pl, dict) and pl.get("type") == "token_count":
                info = pl.get("info")
                if isinstance(info, dict) and isinstance(info.get("total_token_usage"), dict):
                    tu = info["total_token_usage"]
                    is_tc = True
        elif t == "token_usage_record":
            pl = obj.get("payload")
            if isinstance(pl, dict) and isinstance(pl.get("thread_token_usage"), dict):
                tu = pl["thread_token_usage"]
        if tu is None:
            continue
        inp = max(0, int(tu.get("input_tokens") or 0))
        cr = max(0, int(tu.get("cached_input_tokens") or 0))
        cw = max(0, int(tu.get("cache_write_input_tokens") or 0))
        out = max(0, int(tu.get("output_tokens") or 0))
        tot = max(0, int(tu.get("total_tokens") or (inp + out)))
        nci = max(0, inp - cr - cw)
        vals = (nci, cw, cr, out)
        if is_tc:
            if tc_prev_tot >= 0 and tot < tc_prev_tot and tc_peak is not None:
                for i in range(4):
                    tc_sum[i] += tc_peak[i]
            tc_peak = vals
            tc_prev_tot = tot
        else:
            if tur_prev_tot >= 0 and tot < tur_prev_tot and tur_peak is not None:
                for i in range(4):
                    tur_sum[i] += tur_peak[i]
            tur_peak = vals
            tur_prev_tot = tot

    if tc_peak is not None:
        for i in range(4):
            tc_sum[i] += tc_peak[i]
        return any(tc_sum), tc_sum
    if tur_peak is not None:
        for i in range(4):
            tur_sum[i] += tur_peak[i]
        return any(tur_sum), tur_sum
    return False, [0, 0, 0, 0]

def parse_session_files(expanded):
    claude_seen = {}
    agy_seen = {}
    dsh_seen = {}
    cb_seen = {}
    pi_seen = {}
    codex_tot = [0, 0, 0, 0]
    has_data = False

    for ag, fp, rp, _mt, _sz in expanded:
        try:
            if ag == "claude":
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
                        key = (rp, obj.get("timestamp"), nci, cw, cr, out)
                    has_data = True
                    merge_max(claude_seen, key, (nci, cw, cr, out))

            elif ag == "codex":
                ok_cx, vals = parse_codex_file(fp)
                if ok_cx:
                    has_data = True
                    for i in range(4):
                        codex_tot[i] += vals[i]

            elif ag == "antigravity":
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
                    has_data = True
                    rid = obj.get("response_id")
                    if isinstance(rid, str) and rid:
                        key = ("rid", rid)
                    elif obj.get("created_at"):
                        key = ("ts", str(obj.get("created_at")), obj.get("step_index"), obj.get("type"), nci, cr, out)
                    else:
                        key = ("fp", rp, obj.get("step_index"), obj.get("type"), nci, cr, out)
                    merge_max(agy_seen, key, (nci, cw, cr, out))

            elif ag == "dsh":
                for line in iter_lines_bytes(fp):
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
                    has_data = True
                    if t == "assistant/message":
                        msg = data.get("message")
                        mid = msg.get("id") if isinstance(msg, dict) else None
                        key = ("msg", mid) if isinstance(mid, str) and mid else ("seq", obj.get("time"), obj.get("seq"), nci, cr, out)
                    else:
                        cid = data.get("compactionId")
                        key = ("cmp", cid) if isinstance(cid, str) and cid else ("seq", obj.get("time"), obj.get("seq"), nci, cr, out)
                    merge_max(dsh_seen, key, (nci, cw, cr, out))

            elif ag == "codebuddy":
                for line in iter_lines_bytes(fp):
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
                    has_data = True
                    mid = pd.get("messageId")
                    if isinstance(mid, str) and mid:
                        key = ("mid", mid)
                    elif pd.get("conversationRequestId") is not None and pd.get("stepSeq") is not None:
                        key = ("step", pd.get("conversationRequestId"), pd.get("stepSeq"))
                    else:
                        key = ("id", obj.get("id") or (obj.get("timestamp"), nci, cr, out))
                    merge_max(cb_seen, key, (nci, cw, cr, out))

            elif ag == "pi":
                for line in iter_lines_bytes(fp):
                    if b'"usage"' not in line:
                        continue
                    obj = loads_line(line)
                    if not isinstance(obj, dict) or obj.get("type") != "message":
                        continue
                    m = obj.get("message")
                    if not isinstance(m, dict) or m.get("role") != "assistant":
                        continue
                    u = m.get("usage")
                    if not isinstance(u, dict):
                        continue
                    nci = max(0, int(u.get("input") or 0))
                    cw = max(0, int(u.get("cacheWrite") or 0))
                    cr = max(0, int(u.get("cacheRead") or 0))
                    out = max(0, int(u.get("output") or 0))
                    if not (nci or cw or cr or out):
                        continue
                    has_data = True
                    key = obj.get("id") or (obj.get("timestamp"), nci, cr, out)
                    merge_max(pi_seen, key, (nci, cw, cr, out))
        except Exception:
            continue

    tot = [codex_tot[0], codex_tot[1], codex_tot[2], codex_tot[3]]
    for store in (claude_seen, agy_seen, dsh_seen, cb_seen, pi_seen):
        for vals in store.values():
            for i in range(4):
                tot[i] += vals[i]
    return has_data, tot[0], tot[1], tot[2], tot[3]

updated = {}
unchanged = []

for fav_id, spec in MANIFEST.items():
    raw_files = spec.get("files") if isinstance(spec, dict) else None
    cached_fp = spec.get("cachedFp") if isinstance(spec, dict) else None
    expanded = expand_session_files(raw_files or [])
    fp = compute_fingerprint(expanded)
    if cached_fp is not None and fp == cached_fp:
        unchanged.append(fav_id)
        continue
    if not expanded:
        updated[fav_id] = {"fp": "", "hasData": False, "nci": 0, "cw": 0, "cr": 0, "out": 0}
        continue
    has_data, nci, cw, cr, out = parse_session_files(expanded)
    updated[fav_id] = {
        "fp": fp,
        "hasData": bool(has_data),
        "nci": int(nci),
        "cw": int(cw),
        "cr": int(cr),
        "out": int(out),
    }

print(json.dumps({"ok": True, "updated": updated, "unchanged": unchanged}, separators=(",", ":"), ensure_ascii=False))
`

export function buildTokenScanScript(manifest: Record<string, TokenScanManifestEntry>): string {
  const manifestB64 = Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64')
  return PY_SCAN_TOKENS_BODY.replace('__PARSER_VERSION__', String(TOKEN_PARSER_VERSION)).replace(
    '__MANIFEST_B64__',
    manifestB64,
  )
}

export interface HostTokenScanResult {
  ok: boolean
  entries: Record<string, StoredTokenCacheEntry>
  updatedCount: number
  unchangedCount: number
  error?: string
}

/**
 * Incrementally scans transcript files on a local or paired remote host.
 * Unchanged sessions (matching file realpath + mtime_ms + size + parser version) are skipped
 * without reading their transcripts; remote hosts run parsing locally over SSH and transfer
 * only the compact JSON delta.
 */
export async function scanHostTokenStats(
  host: HostInfo,
  sessions: ReadonlyArray<SessionRecord>,
  sessionFiles: ReadonlyMap<string, TranscriptFileRef[]>,
  existingCache: Readonly<Record<string, StoredTokenCacheEntry | undefined>>,
  opts?: { timeoutMs?: number },
): Promise<HostTokenScanResult> {
  const sshAlias = host.kind === 'local' ? null : resolveSshAliasForHost(host.label)
  if (host.kind !== 'local' && !sshAlias) {
    return {
      ok: false,
      entries: {},
      updatedCount: 0,
      unchangedCount: 0,
      error: `未找到 ${host.label} 的 SSH 别名`,
    }
  }

  const manifest: Record<string, TokenScanManifestEntry> = {}
  const entries: Record<string, StoredTokenCacheEntry> = {}

  for (const s of sessions) {
    const refs = sessionFiles.get(s.favoriteId) ?? []
    if (refs.length === 0) {
      entries[s.favoriteId] = { fp: '', hasData: false, nci: 0, cw: 0, cr: 0, out: 0 }
      continue
    }
    const cached = existingCache[s.favoriteId]
    manifest[s.favoriteId] = {
      files: refs.map((r) => [r.agent, r.filePath]),
      cachedFp: cached ? cached.fp : null,
    }
  }

  if (Object.keys(manifest).length === 0) {
    return { ok: true, entries, updatedCount: 0, unchangedCount: 0 }
  }

  const script = buildTokenScanScript(manifest)
  const run = await runPythonScript(script, [], sshAlias, opts?.timeoutMs ?? 45_000)
  if (!run.ok) {
    return {
      ok: false,
      entries: {},
      updatedCount: 0,
      unchangedCount: 0,
      error: run.error || `扫描 ${host.label} token 用量失败`,
    }
  }

  let parsed: {
    ok?: boolean
    updated?: Record<string, Partial<StoredTokenCacheEntry>>
    unchanged?: string[]
  }
  try {
    parsed = JSON.parse(run.stdout)
  } catch {
    return {
      ok: false,
      entries: {},
      updatedCount: 0,
      unchangedCount: 0,
      error: `解析 ${host.label} token 统计结果失败`,
    }
  }

  if (!parsed?.ok) {
    return {
      ok: false,
      entries: {},
      updatedCount: 0,
      unchangedCount: 0,
      error: `扫描 ${host.label} token 用量未返回有效结果`,
    }
  }

  let unchangedCount = 0
  for (const favId of parsed.unchanged ?? []) {
    const prev = existingCache[favId]
    if (prev) {
      entries[favId] = prev
      unchangedCount += 1
    }
  }

  let updatedCount = 0
  for (const [favId, raw] of Object.entries(parsed.updated ?? {})) {
    if (!raw || typeof raw !== 'object') continue
    entries[favId] = {
      fp: typeof raw.fp === 'string' ? raw.fp : '',
      hasData: raw.hasData === true,
      nci: sanitizeCount(raw.nci),
      cw: sanitizeCount(raw.cw),
      cr: sanitizeCount(raw.cr),
      out: sanitizeCount(raw.out),
    }
    updatedCount += 1
  }

  return { ok: true, entries, updatedCount, unchangedCount }
}
