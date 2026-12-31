import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type DepKind = 'dom' | 'text' | 'react' | 'db' | 'cli' | 'main' | 'css'
export type DepSeverity = 'core' | 'minor'

export interface OrcaFeatureSpec {
  name: string
  ifBroken: string
}

export interface OrcaDepSpec {
  id: string
  feature: string
  kind: DepKind
  severity?: DepSeverity
  needles: string[]
  appNeedles?: string[]
  files: string[]
  usedIn: string[]
  note?: string
}

export interface OrcaDepsManifest {
  plugin: string
  verifiedOrca: string
  features: Record<string, OrcaFeatureSpec>
  deps: OrcaDepSpec[]
}

export interface FeatureIssue {
  featureId: string
  depIds: string[]
  source: 'static' | 'runtime' | 'both'
}

export type StaticCheckResult =
  | {
      status: 'checked'
      orcaVersion: string
      depCount: number
      missingDepIds: string[]
      brokenFeatures: Record<string, FeatureIssue>
      durationMs: number
    }
  | {
      status: 'uncheckable'
      reason: string
      durationMs: number
    }

export interface StoredHealthState {
  version: 1
  checked?: {
    orcaVersion: string
    pluginVersion: string
    checkedAt: number
    depCount: number
    brokenFeatures: Record<string, FeatureIssue>
  }
  reportedKeys: Record<string, number>
}

export interface SchemaErrorEntry {
  part: string
  detail: string
}

export interface StarRuntimeHealthEvent {
  ok: boolean
  cards: number
  extracted: number
  matched: number
  reason?: string
}

export interface ExecSendInput {
  bin: string
  args: string[]
  env: NodeJS.ProcessEnv
}

export type ExecSendFn = (input: ExecSendInput) => Promise<{ ok: boolean; error?: string }>

export const HEALTH_STORAGE_KEY = 'health.v1'
export const JUMP_RUNTIME_FAILURE_THRESHOLD = 3

const STRIPPED_ORCA_ENV_KEYS = [
  'ORCA_SESSION_ID',
  'ORCA_TERMINAL_HANDLE',
  'ORCA_PANE_KEY',
  'ORCA_AGENT_SESSION_ID',
] as const

const SCANNABLE_OUT_SUBDIRS = ['renderer', 'main', 'shared', 'cli'] as const
const SCANNABLE_EXTS = new Set(['.js', '.cjs', '.mjs', '.css', '.html', '.json'])
const READ_BATCH_SIZE = 16
const ASAR_CHUNK_BYTES = 2 * 1024 * 1024
const MAX_REPORTED_KEYS = 50

const FEATURE_SHORT_LABELS: Record<string, string> = {
  'window-hook': '星标、标签页右键收藏与自动跳转',
  'native-stars': '星标',
  'tab-menu': '标签页右键收藏',
  'history-jump': '自动跳转',
  'session-store': '部分会话读取',
  'group-history': '群聊记录',
  'token-stats': '部分统计目录',
  'orca-cli': 'Orca 命令',
}

const SINGLE_FEATURE_NOTICES: Record<string, string> = {
  'window-hook': '星标、标签页右键收藏与自动跳转暂时不可用：Orca 更新后窗口结构有变化。其他功能不受影响。',
  'native-stars': '星标暂时不可用：Orca 更新后历史卡片有变化。其他功能不受影响。',
  'tab-menu': '标签页右键的「加入收藏」暂时不可用：Orca 更新后标签页菜单有变化。其他功能不受影响。',
  'history-jump': '自动跳转暂时不可用：Orca 更新后历史页面控件有变化，点击仍会复制标题。',
  'session-store': '部分会话记录暂时无法读取：Orca 更新后数据结构有变化。其他功能不受影响。',
  'group-history': '群聊记录暂时不可用：Orca 更新后群聊表结构有变化。其他功能不受影响。',
  'token-stats': '部分托管目录用量可能未计入：Orca 更新后目录结构有变化。其他功能不受影响。',
  'orca-cli': '部分 Orca 命令暂时不可用：Orca 更新后命令行接口有变化。本地列表不受影响。',
}

/** Maps runtime jump failure reasons to specific manifest dep IDs; non-fault reasons return null. */
export const JUMP_REASON_TO_DEP_IDS: Record<string, string[]> = {
  'vault-tab-not-found': ['jump-activity-item-attr', 'jump-vault-tab-id'],
  'search-input-not-found': ['jump-search-input-label'],
  'search-input-lost': ['jump-search-input-label'],
  'no-value-setter': ['jump-search-input-label'],
  'input-value-not-applied': ['jump-search-input-label'],
  'host-switcher-not-found': ['jump-host-switcher-label'],
  'host-menu-not-opened': ['jump-host-menu-role'],
  'scope-all-not-found': ['jump-scope-all-label', 'jump-scope-radio-role'],
}

export function getDepSeverity(dep: OrcaDepSpec | undefined): DepSeverity {
  return dep?.severity === 'minor' ? 'minor' : 'core'
}

export function splitDepIdsBySeverity(
  depIds: readonly string[],
  depById: ReadonlyMap<string, OrcaDepSpec>,
): { coreDepIds: string[]; minorDepIds: string[] } {
  const coreDepIds: string[] = []
  const minorDepIds: string[] = []
  for (const id of depIds) {
    if (getDepSeverity(depById.get(id)) === 'minor') minorDepIds.push(id)
    else coreDepIds.push(id)
  }
  return { coreDepIds, minorDepIds }
}

export function hasCoreMissingDep(
  issue: FeatureIssue | undefined,
  depById: ReadonlyMap<string, OrcaDepSpec>,
): boolean {
  if (!issue || issue.depIds.length === 0) return false
  return issue.depIds.some((id) => getDepSeverity(depById.get(id)) === 'core')
}

export function resolvePluginRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)))
}

export function loadDepsManifest(manifestPath?: string): OrcaDepsManifest {
  const path = manifestPath ?? join(resolvePluginRoot(), 'orca-deps.json')
  return JSON.parse(readFileSync(path, 'utf8')) as OrcaDepsManifest
}

export function loadPluginMeta(pluginJsonPath?: string): {
  name: string
  version: string
} {
  const path = pluginJsonPath ?? join(resolvePluginRoot(), 'orca-plugin.json')
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { name?: string; version?: string }
    return {
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : '会话收藏',
      version: typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0',
    }
  } catch {
    return { name: '会话收藏', version: '0.0.0' }
  }
}

export function resolveOrcaResourcesDir(overrideDir?: string): string | null {
  if (overrideDir) {
    return existsSync(overrideDir) ? overrideDir : null
  }
  const candidates: string[] = []
  const envCli = process.env.ORCA_CLI_COMMAND
  if (typeof envCli === 'string' && envCli.includes('/Contents/Resources/bin/')) {
    candidates.push(dirname(dirname(envCli)))
  }
  const execMatch = process.execPath.match(/^(.*\.app\/Contents)\//)
  if (execMatch) {
    candidates.push(join(execMatch[1], 'Resources'))
  }
  candidates.push('/Applications/Orca.app/Contents/Resources')
  candidates.push(join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources'))

  for (const dir of candidates) {
    if (existsSync(join(dir, 'app.asar.unpacked', 'out', 'package.json'))) {
      return dir
    }
  }
  return null
}

export function resolveOrcaBinFromResources(resourcesDir?: string | null): string {
  if (resourcesDir) {
    const candidate = join(resourcesDir, 'bin', 'orca')
    if (existsSync(candidate)) return candidate
  }
  const bundled = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (existsSync(bundled)) return bundled
  return 'orca'
}

export async function readInstalledOrcaVersion(resourcesDir: string): Promise<string | null> {
  try {
    const pkgPath = join(resourcesDir, 'app.asar.unpacked', 'out', 'package.json')
    const raw = await readFile(pkgPath, 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed?.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim()
    }
    return null
  } catch {
    return null
  }
}

// --- Boundary & \uXXXX-aware needle matching ---

export function isTokenCharCode(code: number): boolean {
  // ASCII: 0-9, A-Z, a-z, _, -
  if (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 45
  ) {
    return true
  }
  // CJK Unified Ideographs + Extension A + Compatibility Ideographs
  if (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff)
  ) {
    return true
  }
  return false
}

export function toUnicodeEscaped(needle: string, upper = false): string {
  let out = ''
  for (let i = 0; i < needle.length; i++) {
    const code = needle.charCodeAt(i)
    if (code > 0x7f) {
      const hex = code.toString(16).padStart(4, '0')
      out += '\\u' + (upper ? hex.toUpperCase() : hex)
    } else {
      out += needle[i]
    }
  }
  return out
}

function parseHex4Str(str: string, start: number): number {
  if (start < 0 || start + 6 > str.length) return -1
  if (str.charCodeAt(start) !== 92 || str.charCodeAt(start + 1) !== 117) return -1 // \u
  let val = 0
  for (let i = 2; i < 6; i++) {
    const c = str.charCodeAt(start + i)
    let digit: number
    if (c >= 48 && c <= 57) digit = c - 48
    else if (c >= 97 && c <= 102) digit = c - 87
    else if (c >= 65 && c <= 70) digit = c - 55
    else return -1
    val = (val << 4) | digit
  }
  return val
}

function isTokenBeforeInString(haystack: string, pos: number): boolean {
  if (pos <= 0) return false
  const prevEsc = parseHex4Str(haystack, pos - 6)
  if (prevEsc >= 0) return isTokenCharCode(prevEsc)
  return isTokenCharCode(haystack.charCodeAt(pos - 1))
}

function isTokenAfterInString(haystack: string, end: number): boolean {
  if (end >= haystack.length) return false
  const nextEsc = parseHex4Str(haystack, end)
  if (nextEsc >= 0) return isTokenCharCode(nextEsc)
  return isTokenCharCode(haystack.charCodeAt(end))
}

function matchStringVariant(
  haystack: string,
  variant: string,
  checkLeft: boolean,
  checkRight: boolean,
): boolean {
  if (!variant) return false
  let from = 0
  while (from <= haystack.length - variant.length) {
    const pos = haystack.indexOf(variant, from)
    if (pos < 0) return false
    const end = pos + variant.length
    const leftOk = !checkLeft || !isTokenBeforeInString(haystack, pos)
    const rightOk = !checkRight || !isTokenAfterInString(haystack, end)
    if (leftOk && rightOk) return true
    from = pos + 1
  }
  return false
}

/**
 * Checks whether `needle` appears in `haystack` with token-boundary protection
 * (e.g. `data-usage-mode` never matches `data-usage-mode-x`, and CJK text never matches
 * inside a longer CJK phrase) while also matching `\uXXXX`-escaped non-ASCII forms.
 */
export function hasBoundedMatch(haystack: string, needle: string): boolean {
  if (!needle || !haystack) return false
  const checkLeft = isTokenCharCode(needle.charCodeAt(0))
  const checkRight = isTokenCharCode(needle.charCodeAt(needle.length - 1))
  if (matchStringVariant(haystack, needle, checkLeft, checkRight)) return true
  const escLower = toUnicodeEscaped(needle, false)
  if (escLower !== needle) {
    if (matchStringVariant(haystack, escLower, checkLeft, checkRight)) return true
    const escUpper = toUnicodeEscaped(needle, true)
    if (escUpper !== escLower && matchStringVariant(haystack, escUpper, checkLeft, checkRight)) {
      return true
    }
  }
  return false
}

function parseHex4Buf(buf: Buffer, start: number): number {
  if (start < 0 || start + 6 > buf.length) return -1
  if (buf[start] !== 92 || buf[start + 1] !== 117) return -1
  let val = 0
  for (let i = 2; i < 6; i++) {
    const c = buf[start + i]
    let digit: number
    if (c >= 48 && c <= 57) digit = c - 48
    else if (c >= 97 && c <= 102) digit = c - 87
    else if (c >= 65 && c <= 70) digit = c - 55
    else return -1
    val = (val << 4) | digit
  }
  return val
}

function isTokenBeforeInBuffer(buf: Buffer, pos: number): boolean {
  if (pos <= 0) return false
  const prevEsc = parseHex4Buf(buf, pos - 6)
  if (prevEsc >= 0) return isTokenCharCode(prevEsc)
  const b = buf[pos - 1]
  if (b < 0x80) return isTokenCharCode(b)
  // Walk back up to 4 bytes to decode the preceding UTF-8 codepoint.
  let start = pos - 1
  while (start > 0 && pos - start < 4 && (buf[start] & 0xc0) === 0x80) start--
  const ch = buf.subarray(start, pos).toString('utf8')
  return ch.length > 0 ? isTokenCharCode(ch.charCodeAt(0)) : false
}

function isTokenAfterInBuffer(buf: Buffer, end: number): boolean {
  if (end >= buf.length) return false
  const nextEsc = parseHex4Buf(buf, end)
  if (nextEsc >= 0) return isTokenCharCode(nextEsc)
  const b = buf[end]
  if (b < 0x80) return isTokenCharCode(b)
  const sliceEnd = Math.min(buf.length, end + 4)
  const ch = buf.subarray(end, sliceEnd).toString('utf8')
  return ch.length > 0 ? isTokenCharCode(ch.charCodeAt(0)) : false
}

interface CompiledNeedle {
  checkLeft: boolean
  checkRight: boolean
  strVariants: string[]
  bufVariants: Buffer[]
  maxByteLen: number
}

function compileNeedles(needles: string[]): CompiledNeedle[] {
  return needles
    .filter((n) => typeof n === 'string' && n.length > 0)
    .map((needle) => {
      const checkLeft = isTokenCharCode(needle.charCodeAt(0))
      const checkRight = isTokenCharCode(needle.charCodeAt(needle.length - 1))
      const strVariants = [needle]
      const escLower = toUnicodeEscaped(needle, false)
      if (escLower !== needle) {
        strVariants.push(escLower)
        const escUpper = toUnicodeEscaped(needle, true)
        if (escUpper !== escLower) strVariants.push(escUpper)
      }
      const bufVariants = strVariants.map((s) => Buffer.from(s, 'utf8'))
      const maxByteLen = bufVariants.reduce((m, b) => Math.max(m, b.length), 0)
      return { checkLeft, checkRight, strVariants, bufVariants, maxByteLen }
    })
}

function matchesCompiledInString(haystack: string, compiled: CompiledNeedle[]): boolean {
  for (const c of compiled) {
    for (const v of c.strVariants) {
      if (matchStringVariant(haystack, v, c.checkLeft, c.checkRight)) return true
    }
  }
  return false
}

function matchesCompiledInBuffer(
  buf: Buffer,
  compiled: CompiledNeedle[],
  maxEnd = buf.length,
): boolean {
  for (const c of compiled) {
    for (const v of c.bufVariants) {
      let from = 0
      while (from <= maxEnd - v.length) {
        const pos = buf.indexOf(v, from)
        if (pos < 0) break
        const end = pos + v.length
        if (end > maxEnd) break
        const leftOk = !c.checkLeft || !isTokenBeforeInBuffer(buf, pos)
        const rightOk = !c.checkRight || !isTokenAfterInBuffer(buf, end)
        if (leftOk && rightOk) return true
        from = pos + 1
      }
    }
  }
  return false
}

export function hasBoundedMatchInBuffer(buf: Buffer, needle: string): boolean {
  return matchesCompiledInBuffer(buf, compileNeedles([needle]))
}

async function collectBundleFiles(
  outDir: string,
): Promise<{ textFiles: string[]; relPaths: string[] }> {
  const textFiles: string[] = []
  const relPaths: string[] = []

  async function walk(dir: string, relPrefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const rel = `${relPrefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(full, rel)
      } else if (entry.isFile()) {
        relPaths.push(rel)
        if (SCANNABLE_EXTS.has(extname(entry.name).toLowerCase())) {
          textFiles.push(full)
        }
      }
    }
  }

  for (const sub of SCANNABLE_OUT_SUBDIRS) {
    const subDir = join(outDir, sub)
    const st = await stat(subDir)
    if (!st.isDirectory()) {
      throw new Error(`missing directory out/${sub}`)
    }
    await walk(subDir, `out/${sub}`)
  }
  return { textFiles, relPaths }
}

async function scanAsarStream(
  asarPath: string,
  remaining: Map<string, CompiledNeedle[]>,
  maxNeedleBytes: number,
  chunkBytes = ASAR_CHUNK_BYTES,
): Promise<void> {
  const fh = await open(asarPath, 'r')
  try {
    const boundaryMargin = 6
    const overlap = Math.max(32, maxNeedleBytes + boundaryMargin * 2)
    const readBuf = Buffer.allocUnsafe(Math.max(overlap + 64, chunkBytes))
    let tail: Buffer<ArrayBufferLike> = Buffer.alloc(0)

    while (remaining.size > 0) {
      const { bytesRead } = await fh.read(readBuf, 0, readBuf.length, null)
      if (bytesRead <= 0) {
        if (tail.length > 0) {
          for (const [depId, compiled] of remaining) {
            if (matchesCompiledInBuffer(tail, compiled, tail.length)) {
              remaining.delete(depId)
            }
          }
        }
        break
      }
      const isEof = bytesRead < readBuf.length
      const slice = readBuf.subarray(0, bytesRead)
      const windowBuf = tail.length > 0 ? Buffer.concat([tail, slice]) : slice
      const maxEnd = isEof ? windowBuf.length : Math.max(0, windowBuf.length - boundaryMargin)
      for (const [depId, compiled] of remaining) {
        if (matchesCompiledInBuffer(windowBuf, compiled, maxEnd)) {
          remaining.delete(depId)
        }
      }
      if (remaining.size === 0 || isEof) break
      tail =
        windowBuf.length > overlap
          ? Buffer.from(windowBuf.subarray(windowBuf.length - overlap))
          : Buffer.from(windowBuf)
    }
  } finally {
    await fh.close()
  }
}

export async function runStaticCheck(opts?: {
  manifest?: OrcaDepsManifest
  resourcesDir?: string
  asarChunkBytes?: number
}): Promise<StaticCheckResult> {
  const startedAt = Date.now()
  const manifest = opts?.manifest ?? loadDepsManifest()
  const resourcesDir = resolveOrcaResourcesDir(opts?.resourcesDir)
  if (!resourcesDir) {
    return { status: 'uncheckable', reason: 'orca-app-not-found', durationMs: Date.now() - startedAt }
  }

  const orcaVersion = await readInstalledOrcaVersion(resourcesDir)
  if (!orcaVersion) {
    return {
      status: 'uncheckable',
      reason: 'orca-version-unreadable',
      durationMs: Date.now() - startedAt,
    }
  }

  const outDir = join(resourcesDir, 'app.asar.unpacked', 'out')
  const asarPath = join(resourcesDir, 'app.asar')
  try {
    const asarStat = await stat(asarPath)
    if (!asarStat.isFile() || asarStat.size === 0) {
      return {
        status: 'uncheckable',
        reason: 'orca-asar-missing',
        durationMs: Date.now() - startedAt,
      }
    }
  } catch {
    return {
      status: 'uncheckable',
      reason: 'orca-asar-missing',
      durationMs: Date.now() - startedAt,
    }
  }

  let textFiles: string[]
  let relPaths: string[]
  try {
    const collected = await collectBundleFiles(outDir)
    textFiles = collected.textFiles
    relPaths = collected.relPaths
  } catch (err: any) {
    return {
      status: 'uncheckable',
      reason: `orca-layout-unreadable: ${err?.message ?? err}`,
      durationMs: Date.now() - startedAt,
    }
  }

  if (textFiles.length === 0) {
    return {
      status: 'uncheckable',
      reason: 'orca-bundle-empty',
      durationMs: Date.now() - startedAt,
    }
  }

  const remaining = new Map<string, CompiledNeedle[]>()
  let maxNeedleBytes = 0
  for (const dep of manifest.deps) {
    const needles =
      Array.isArray(dep.appNeedles) && dep.appNeedles.length > 0 ? dep.appNeedles : dep.needles
    const compiled = compileNeedles(needles)
    for (const c of compiled) maxNeedleBytes = Math.max(maxNeedleBytes, c.maxByteLen)
    remaining.set(dep.id, compiled)
  }

  // 1. Check unpacked relative file paths (verifies main-window HTML path existence, etc.)
  const pathManifest = relPaths.join('\n')
  for (const [depId, compiled] of remaining) {
    if (matchesCompiledInString(pathManifest, compiled)) {
      remaining.delete(depId)
    }
  }

  // 2. Scan unpacked text files asynchronously in small batches to keep memory low.
  try {
    for (let i = 0; i < textFiles.length && remaining.size > 0; i += READ_BATCH_SIZE) {
      const batch = textFiles.slice(i, i + READ_BATCH_SIZE)
      const contents = await Promise.all(batch.map((file) => readFile(file, 'utf8')))
      for (const text of contents) {
        if (remaining.size === 0) break
        for (const [depId, compiled] of remaining) {
          if (matchesCompiledInString(text, compiled)) {
            remaining.delete(depId)
          }
        }
      }
    }
  } catch (err: any) {
    return {
      status: 'uncheckable',
      reason: `orca-read-failed: ${err?.message ?? err}`,
      durationMs: Date.now() - startedAt,
    }
  }

  // 3. Scan app.asar in streaming chunks for anything not found in app.asar.unpacked.
  if (remaining.size > 0) {
    try {
      await scanAsarStream(asarPath, remaining, maxNeedleBytes, opts?.asarChunkBytes)
    } catch (err: any) {
      return {
        status: 'uncheckable',
        reason: `orca-asar-read-failed: ${err?.message ?? err}`,
        durationMs: Date.now() - startedAt,
      }
    }
  }

  const missingDepIds = [...remaining.keys()]
  const brokenFeatures: Record<string, FeatureIssue> = {}
  for (const dep of manifest.deps) {
    if (!remaining.has(dep.id)) continue
    const existing = brokenFeatures[dep.feature]
    if (existing) {
      existing.depIds.push(dep.id)
    } else {
      brokenFeatures[dep.feature] = {
        featureId: dep.feature,
        depIds: [dep.id],
        source: 'static',
      }
    }
  }

  return {
    status: 'checked',
    orcaVersion,
    depCount: manifest.deps.length,
    missingDepIds,
    brokenFeatures,
    durationMs: Date.now() - startedAt,
  }
}

// --- Recipient config & reporting ---

export function defaultHealthConfigPath(): string {
  return join(homedir(), '.config', 'orca-plugin-health.json')
}

export function readHealthRecipient(
  configPath = defaultHealthConfigPath(),
): { ok: true; to: string } | { ok: false; reason: 'missing' | 'invalid' } {
  if (!existsSync(configPath)) return { ok: false, reason: 'missing' }
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid' }
    }
    const to = typeof (parsed as Record<string, unknown>).to === 'string'
      ? ((parsed as Record<string, unknown>).to as string).trim()
      : ''
    if (!to || /[\r\n]/.test(to)) {
      return { ok: false, reason: 'invalid' }
    }
    return { ok: true, to }
  } catch {
    return { ok: false, reason: 'invalid' }
  }
}

export function sanitizeOrcaSendEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  for (const key of STRIPPED_ORCA_ENV_KEYS) {
    delete env[key]
  }
  return env
}

export function defaultExecSend(input: ExecSendInput): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      input.bin,
      input.args,
      { env: input.env, timeout: 10_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const text = (stdout || '').trim()
        if (text) {
          try {
            const parsed = JSON.parse(text)
            if (parsed && typeof parsed === 'object') {
              if (parsed.ok === true) {
                resolve({ ok: true })
                return
              }
              resolve({
                ok: false,
                error: parsed.error?.message || stderr?.trim() || err?.message || 'send failed',
              })
              return
            }
          } catch {
            // fall through
          }
        }
        if (!err) {
          resolve({ ok: true })
          return
        }
        resolve({ ok: false, error: stderr?.trim() || err.message || 'send failed' })
      },
    )
  })
}

export function buildFailureFingerprint(brokenFeatures: Record<string, FeatureIssue>): string {
  return Object.values(brokenFeatures)
    .filter((f) => f.depIds.length > 0)
    .sort((a, b) => a.featureId.localeCompare(b.featureId))
    .map((f) => `${f.featureId}:${[...new Set(f.depIds)].sort().join(',')}`)
    .join('|')
}

export function buildHealthReport(params: {
  manifest: OrcaDepsManifest
  pluginName: string
  pluginVersion: string
  orcaVersion: string
  brokenFeatures: Record<string, FeatureIssue>
}): { subject: string; body: string } {
  const { manifest, pluginName, pluginVersion, orcaVersion, brokenFeatures } = params
  const depById = new Map(manifest.deps.map((d) => [d.id, d]))
  const issues = Object.values(brokenFeatures)
    .filter((f) => f.depIds.length > 0)
    .sort((a, b) => a.featureId.localeCompare(b.featureId))

  const coreIssues: Array<{ issue: FeatureIssue; coreDepIds: string[]; minorDepIds: string[] }> = []
  const minorOnlyIssues: Array<{ issue: FeatureIssue; minorDepIds: string[] }> = []
  for (const issue of issues) {
    const { coreDepIds, minorDepIds } = splitDepIdsBySeverity(issue.depIds, depById)
    if (coreDepIds.length > 0) {
      coreIssues.push({ issue, coreDepIds, minorDepIds })
    } else if (minorDepIds.length > 0) {
      minorOnlyIssues.push({ issue, minorDepIds })
    }
  }

  const totalMinorOnlyDeps = minorOnlyIssues.reduce((sum, x) => sum + x.minorDepIds.length, 0)
  const subject =
    coreIssues.length > 0
      ? `插件体检：${pluginName} 在 Orca ${orcaVersion} 上有 ${coreIssues.length} 项失效`
      : `插件体检：${pluginName} 在 Orca ${orcaVersion} 上有 ${totalMinorOnlyDeps} 处轻微变化`

  const lines: string[] = [
    `插件：${manifest.plugin} (v${pluginVersion})`,
    `Orca：${orcaVersion}（上次验证通过：${manifest.verifiedOrca}）`,
  ]

  const formatSourceLabel = (source: FeatureIssue['source']) =>
    source === 'both'
      ? '安装包静态检查 + 运行时检查'
      : source === 'runtime'
        ? '运行时检查'
        : '安装包静态检查'

  if (coreIssues.length > 0) {
    lines.push('')
    lines.push(`失效项（${coreIssues.length}）：`)
    coreIssues.forEach(({ issue, coreDepIds, minorDepIds }, idx) => {
      const feat = manifest.features[issue.featureId]
      const featName = feat?.name ?? issue.featureId
      const ifBroken = feat?.ifBroken ?? '该项已暂停或退回安全路径，其余功能不受影响。'
      const deps = issue.depIds
        .map((id) => depById.get(id))
        .filter((d): d is OrcaDepSpec => Boolean(d))
      const needles = [...new Set(deps.flatMap((d) => d.needles))]
      const orcaFiles = [...new Set(deps.flatMap((d) => d.files))]
      const pluginFiles = [...new Set(deps.flatMap((d) => d.usedIn))]

      lines.push(`${idx + 1}. ${featName}（${issue.featureId}）`)
      lines.push(`   严重程度：核心`)
      lines.push(`   检测来源：${formatSourceLabel(issue.source)}`)
      lines.push(`   缺失依赖：${coreDepIds.join(', ')}`)
      if (minorDepIds.length > 0) lines.push(`   轻微变化依赖：${minorDepIds.join(', ')}`)
      if (needles.length > 0) lines.push(`   needles：${needles.join(' | ')}`)
      if (orcaFiles.length > 0) lines.push(`   Orca 源码：${orcaFiles.join(', ')}`)
      if (pluginFiles.length > 0) lines.push(`   插件文件：${pluginFiles.join(', ')}`)
      lines.push(`   退路处理：${ifBroken}`)
    })
  }

  if (minorOnlyIssues.length > 0) {
    lines.push('')
    lines.push(`轻微变化（${totalMinorOnlyDeps} 处，仅影响外观或小分支，未停用功能）：`)
    minorOnlyIssues.forEach(({ issue, minorDepIds }, idx) => {
      const feat = manifest.features[issue.featureId]
      const featName = feat?.name ?? issue.featureId
      const deps = minorDepIds
        .map((id) => depById.get(id))
        .filter((d): d is OrcaDepSpec => Boolean(d))
      const needles = [...new Set(deps.flatMap((d) => d.needles))]
      const orcaFiles = [...new Set(deps.flatMap((d) => d.files))]
      const pluginFiles = [...new Set(deps.flatMap((d) => d.usedIn))]

      lines.push(`${idx + 1}. ${featName}（${issue.featureId}）[轻微]`)
      lines.push(`   严重程度：轻微`)
      lines.push(`   检测来源：${formatSourceLabel(issue.source)}`)
      lines.push(`   缺失依赖：${minorDepIds.join(', ')}`)
      if (needles.length > 0) lines.push(`   needles：${needles.join(' | ')}`)
      if (orcaFiles.length > 0) lines.push(`   Orca 源码：${orcaFiles.join(', ')}`)
      if (pluginFiles.length > 0) lines.push(`   插件文件：${pluginFiles.join(', ')}`)
      lines.push(`   退路处理：轻微变化，功能未停用，面板不提示。`)
    })
  }

  lines.push('')
  lines.push('plugin-health 是本机只读检查脚本，不要对它 reply')

  return { subject, body: lines.join('\n') }
}

export async function sendHealthReport(params: {
  to: string
  subject: string
  body: string
  orcaBin: string
  execSend?: ExecSendFn
}): Promise<{ ok: boolean; error?: string }> {
  const args = [
    'orchestration',
    'send',
    '--environment',
    'local',
    '--from',
    'plugin-health',
    '--to',
    params.to,
    '--type',
    'handoff',
    '--subject',
    params.subject,
    '--body',
    params.body,
    '--json',
  ]
  const execFn = params.execSend ?? defaultExecSend
  return await execFn({
    bin: params.orcaBin,
    args,
    env: sanitizeOrcaSendEnv(),
  })
}

// --- Runtime mapping & panel notice formatting ---

export function mapSchemaErrorToDep(
  err: SchemaErrorEntry,
): { featureId: string; depId: string } | null {
  const part = (err.part || '').toLowerCase()
  const detail = (err.detail || '').toLowerCase()
  if (!detail.includes('no such table') && !detail.includes('no such column')) {
    return null
  }
  if (part === 'groups' || detail.includes('bot_groups')) {
    return { featureId: 'group-history', depId: 'db-bot-groups-table' }
  }
  if (part === 'workers' || detail.includes('dispatch_contexts') || detail.includes('assignee_orca_session_id')) {
    return {
      featureId: 'session-store',
      depId: detail.includes('assignee_orca_session_id')
        ? 'db-dispatch-assignee-session-col'
        : 'db-dispatch-contexts-table',
    }
  }
  if (part === 'bots' || detail.includes('profile_state_documents')) {
    return { featureId: 'session-store', depId: 'db-profile-state-documents-table' }
  }
  if (part === 'automation runs' || detail.includes('profile_state_automation_runs')) {
    return { featureId: 'session-store', depId: 'db-profile-automation-runs-table' }
  }
  if (part === 'journal' || detail.includes('journal_items')) {
    return {
      featureId: 'session-store',
      depId: detail.includes('subagent_row')
        ? 'db-journal-subagent-row-col'
        : detail.includes('sequence_index')
          ? 'db-journal-sequence-index-col'
          : 'db-journal-items-table',
    }
  }
  if (part === 'sessions' || detail.includes('agent_session_records') || detail.includes('adopted_native_id')) {
    return {
      featureId: 'session-store',
      depId: detail.includes('adopted_native_id')
        ? 'db-agent-session-adopted-native-col'
        : 'db-agent-session-records-table',
    }
  }
  if (part === 'search messages' || detail.includes('messages_fts')) {
    return {
      featureId: 'session-store',
      depId: detail.includes('messages_fts') || detail.includes('user_text') || detail.includes('assistant_text')
        ? 'db-search-messages-fts-table'
        : 'db-search-messages-table',
    }
  }
  if (part === 'search index' || detail.includes('sessions') || detail.includes('content_hash')) {
    return {
      featureId: 'session-store',
      depId: detail.includes('content_hash')
        ? 'db-search-content-hash-col'
        : 'db-search-sessions-table',
    }
  }
  return { featureId: 'session-store', depId: 'db-agent-session-records-table' }
}

export function formatPanelHealthNotice(
  brokenFeatures: Record<string, FeatureIssue>,
  manifest?: OrcaDepsManifest,
): string | null {
  const depById = manifest ? new Map(manifest.deps.map((d) => [d.id, d])) : null
  const ids = Object.keys(brokenFeatures).filter((id) => {
    const issue = brokenFeatures[id]
    if (!issue || issue.depIds.length === 0) return false
    return depById ? hasCoreMissingDep(issue, depById) : true
  })
  if (ids.length === 0) return null
  if (ids.length === 1) {
    return (
      SINGLE_FEATURE_NOTICES[ids[0]] ??
      `${FEATURE_SHORT_LABELS[ids[0]] ?? ids[0]}暂时不可用：Orca 更新后界面或数据结构有变化。其他功能不受影响。`
    )
  }
  const labels: string[] = []
  const effectiveIds = ids.includes('window-hook')
    ? ids.filter((id) => id !== 'native-stars' && id !== 'tab-menu' && id !== 'history-jump')
    : ids
  for (const id of effectiveIds) {
    const label = FEATURE_SHORT_LABELS[id] ?? id
    if (!labels.includes(label)) labels.push(label)
  }
  return `${labels.join('、')}暂时不可用：Orca 更新后界面或数据结构有变化。其他功能不受影响。`
}

export function parseStoredHealthState(raw: unknown): StoredHealthState {
  const empty: StoredHealthState = { version: 1, reportedKeys: {} }
  if (!raw || typeof raw !== 'object') return empty
  const obj = raw as Record<string, unknown>
  const reportedKeys: Record<string, number> = {}
  if (obj.reportedKeys && typeof obj.reportedKeys === 'object') {
    for (const [k, v] of Object.entries(obj.reportedKeys as Record<string, unknown>)) {
      if (typeof k === 'string' && typeof v === 'number' && Number.isFinite(v)) {
        reportedKeys[k] = v
      }
    }
  }
  let checked: StoredHealthState['checked']
  if (obj.checked && typeof obj.checked === 'object') {
    const c = obj.checked as Record<string, unknown>
    if (
      typeof c.orcaVersion === 'string' &&
      c.orcaVersion &&
      typeof c.pluginVersion === 'string' &&
      c.pluginVersion
    ) {
      const brokenFeatures: Record<string, FeatureIssue> = {}
      if (c.brokenFeatures && typeof c.brokenFeatures === 'object') {
        for (const [fid, val] of Object.entries(c.brokenFeatures as Record<string, unknown>)) {
          if (val && typeof val === 'object') {
            const v = val as Record<string, unknown>
            const depIds = Array.isArray(v.depIds)
              ? v.depIds.filter((d): d is string => typeof d === 'string' && d.length > 0)
              : []
            if (depIds.length > 0) {
              brokenFeatures[fid] = {
                featureId: fid,
                depIds,
                source: v.source === 'runtime' || v.source === 'both' ? v.source : 'static',
              }
            }
          }
        }
      }
      checked = {
        orcaVersion: c.orcaVersion,
        pluginVersion: c.pluginVersion,
        checkedAt: typeof c.checkedAt === 'number' ? c.checkedAt : Date.now(),
        depCount: typeof c.depCount === 'number' ? c.depCount : 0,
        brokenFeatures,
      }
    }
  }
  return { version: 1, ...(checked ? { checked } : {}), reportedKeys }
}

export interface HealthManagerOptions {
  manifest?: OrcaDepsManifest
  pluginName?: string
  pluginVersion?: string
  resourcesDir?: string
  configPath?: string
  storage: {
    get: (key: string) => Promise<unknown>
    set: (key: string, value: unknown) => Promise<void>
  }
  log: (msg: string) => void
  onChange?: () => void
  execSend?: ExecSendFn
  staticChecker?: (opts: { manifest: OrcaDepsManifest; resourcesDir?: string }) => Promise<StaticCheckResult>
}

export class PluginHealthManager {
  readonly manifest: OrcaDepsManifest
  readonly pluginName: string
  readonly pluginVersion: string
  private readonly resourcesDirOverride?: string
  private readonly configPath?: string
  private readonly storage: HealthManagerOptions['storage']
  private readonly log: (msg: string) => void
  private readonly onChange?: () => void
  private readonly execSend?: ExecSendFn
  private readonly staticChecker: NonNullable<HealthManagerOptions['staticChecker']>

  private readonly depById: Map<string, OrcaDepSpec>
  private stored: StoredHealthState = { version: 1, reportedKeys: {} }
  private orcaVersion: string | null = null
  private resolvedResourcesDir: string | null = null
  private staticBroken: Record<string, FeatureIssue> = {}
  private runtimeBroken: Record<string, FeatureIssue> = {}
  private jumpLastReason: string | null = null
  private jumpFailureStreak = 0
  private attemptedReportKeys = new Set<string>()
  private loggedRemoteSchemaErrors = new Set<string>()
  private initialized = false

  constructor(opts: HealthManagerOptions) {
    const meta = loadPluginMeta()
    this.manifest = opts.manifest ?? loadDepsManifest()
    this.depById = new Map(this.manifest.deps.map((d) => [d.id, d]))
    this.pluginName = opts.pluginName ?? meta.name
    this.pluginVersion = opts.pluginVersion ?? meta.version
    this.resourcesDirOverride = opts.resourcesDir
    this.configPath = opts.configPath
    this.storage = opts.storage
    this.log = opts.log
    this.onChange = opts.onChange
    this.execSend = opts.execSend
    this.staticChecker = opts.staticChecker ?? runStaticCheck
  }

  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true

    const rawStored = await this.storage.get(HEALTH_STORAGE_KEY).catch(() => null)
    this.stored = parseStoredHealthState(rawStored)

    const resourcesDir = resolveOrcaResourcesDir(this.resourcesDirOverride)
    this.resolvedResourcesDir = resourcesDir
    if (!resourcesDir) {
      this.log('health: uncheckable (orca-app-not-found)')
      return
    }

    const installedVersion = await readInstalledOrcaVersion(resourcesDir)
    if (!installedVersion) {
      this.log('health: uncheckable (orca-version-unreadable)')
      return
    }
    this.orcaVersion = installedVersion

    const cached = this.stored.checked
    if (
      cached &&
      cached.orcaVersion === installedVersion &&
      cached.pluginVersion === this.pluginVersion
    ) {
      this.staticBroken = cloneFeatureIssues(cached.brokenFeatures)
      if (Object.keys(this.staticBroken).length === 0) {
        this.log(`health: Orca ${installedVersion} ok (${cached.depCount || this.manifest.deps.length} deps)`)
      } else {
        this.log(
          `health: Orca ${installedVersion} cached broken features: ${Object.keys(this.staticBroken).join(', ')}`,
        )
        this.onChange?.()
        await this.maybeReportCurrentIssues()
      }
      return
    }

    const res = await this.staticChecker({
      manifest: this.manifest,
      resourcesDir,
    })
    if (res.status === 'uncheckable') {
      this.log(`health: uncheckable (${res.reason})`)
      return
    }

    this.orcaVersion = res.orcaVersion
    this.staticBroken = cloneFeatureIssues(res.brokenFeatures)
    this.stored = {
      version: 1,
      checked: {
        orcaVersion: res.orcaVersion,
        pluginVersion: this.pluginVersion,
        checkedAt: Date.now(),
        depCount: res.depCount,
        brokenFeatures: cloneFeatureIssues(res.brokenFeatures),
      },
      reportedKeys: this.stored.reportedKeys,
    }
    await this.persistStored()

    if (res.missingDepIds.length === 0) {
      this.log(`health: Orca ${res.orcaVersion} ok (${res.depCount} deps)`)
      this.onChange?.()
      return
    }

    const { coreDepIds, minorDepIds } = splitDepIdsBySeverity(res.missingDepIds, this.depById)
    if (coreDepIds.length === 0) {
      this.log(
        `health: Orca ${res.orcaVersion} minor changes (${minorDepIds.length} dep(s): ${minorDepIds.join(', ')}) in ${res.durationMs}ms`,
      )
    } else {
      this.log(
        `health: Orca ${res.orcaVersion} missing ${res.missingDepIds.length} dep(s) (${res.missingDepIds.join(', ')}) in ${res.durationMs}ms`,
      )
    }
    this.onChange?.()
    await this.maybeReportCurrentIssues()
  }

  getBrokenFeatures(): Record<string, FeatureIssue> {
    const merged: Record<string, FeatureIssue> = {}
    for (const [fid, issue] of Object.entries(this.staticBroken)) {
      merged[fid] = { featureId: fid, depIds: [...issue.depIds], source: 'static' }
    }
    for (const [fid, issue] of Object.entries(this.runtimeBroken)) {
      const existing = merged[fid]
      if (existing) {
        existing.depIds = [...new Set([...existing.depIds, ...issue.depIds])]
        existing.source = 'both'
      } else {
        merged[fid] = { featureId: fid, depIds: [...issue.depIds], source: 'runtime' }
      }
    }
    return merged
  }

  getPanelNotice(): string | null {
    return formatPanelHealthNotice(this.getBrokenFeatures(), this.manifest)
  }

  /**
   * Native stars are only disabled when static check finds missing core markers.
   * Runtime failures report and show the notice, but leave the channel open so recovery can arrive.
   */
  isNativeStarsDisabled(): boolean {
    const lost = (id: string) => hasCoreMissingDep(this.staticBroken[id], this.depById)
    // The window script also draws the tab menu's row, so it only stops when neither can work.
    const tabMenu = Boolean(this.manifest.features['tab-menu']) && !lost('tab-menu')
    return lost('window-hook') || (lost('native-stars') && !tabMenu)
  }

  isHistoryJumpStaticallyDisabled(): boolean {
    return (
      hasCoreMissingDep(this.staticBroken['window-hook'], this.depById) ||
      hasCoreMissingDep(this.staticBroken['history-jump'], this.depById)
    )
  }

  recordStarRuntimeHealth(event: StarRuntimeHealthEvent): void {
    if (event.ok) {
      if (this.runtimeBroken['native-stars']) {
        delete this.runtimeBroken['native-stars']
        this.log('health: native-stars recovered at runtime')
        this.onChange?.()
      }
      return
    }
    // Only visible cards whose React session cannot be read at all count as a star failure.
    if (event.extracted > 0) return
    this.setRuntimeIssue(
      'native-stars',
      ['star-react-fiber-key'],
      `native-stars runtime unreadable (${event.cards} cards)`,
    )
  }

  /** Whether an open tab menu could be traced back to its tab. */
  recordTabMenuRuntimeHealth(ok: boolean): void {
    if (!ok) {
      this.setRuntimeIssue('tab-menu', ['tab-menu-item-prop', 'star-react-fiber-key'], 'tab menu unreadable')
      return
    }
    if (!this.runtimeBroken['tab-menu']) return
    delete this.runtimeBroken['tab-menu']
    this.log('health: tab-menu recovered at runtime')
    this.onChange?.()
  }

  recordJumpRuntimeResult(res: { ok: boolean; reason?: string }): void {
    if (res.ok) {
      this.jumpLastReason = null
      this.jumpFailureStreak = 0
      if (this.runtimeBroken['history-jump']) {
        delete this.runtimeBroken['history-jump']
        this.log('health: history-jump recovered at runtime')
        this.onChange?.()
      }
      return
    }
    const reason = res.reason ?? ''
    const mapped = JUMP_REASON_TO_DEP_IDS[reason]
    if (!mapped) {
      // Normal states (bot-page, offline remote host, host-switch-unconfirmed, inspector hiccup) do not count.
      return
    }
    if (reason === this.jumpLastReason) {
      this.jumpFailureStreak += 1
    } else {
      this.jumpLastReason = reason
      this.jumpFailureStreak = 1
    }
    if (this.jumpFailureStreak < JUMP_RUNTIME_FAILURE_THRESHOLD) {
      this.log(`health: history-jump miss ${this.jumpFailureStreak}/${JUMP_RUNTIME_FAILURE_THRESHOLD} (${reason})`)
      return
    }
    this.setRuntimeIssue('history-jump', mapped, `history-jump runtime failed ${this.jumpFailureStreak}x (${reason})`)
  }

  recordRemoteStoreSchemaErrors(hostKey: string, errors: SchemaErrorEntry[]): void {
    if (!hostKey || errors.length === 0) return
    for (const err of errors) {
      const part = (err.part || '').trim() || 'unknown'
      const detail = (err.detail || '').trim()
      if (!detail) continue
      const key = `${hostKey}::${part}::${detail}`
      if (this.loggedRemoteSchemaErrors.has(key)) continue
      this.loggedRemoteSchemaErrors.add(key)
      this.log(`health: remote host ${hostKey} schema error (${part}): ${detail}`)
    }
  }

  recordLocalStoreSchemaErrors(errors: SchemaErrorEntry[]): void {
    const byFeature = new Map<string, Set<string>>()
    for (const err of errors) {
      const mapped = mapSchemaErrorToDep(err)
      if (!mapped) continue
      const set = byFeature.get(mapped.featureId) ?? new Set<string>()
      set.add(mapped.depId)
      byFeature.set(mapped.featureId, set)
    }

    let changed = false
    for (const fid of ['session-store', 'group-history'] as const) {
      const deps = byFeature.get(fid)
      if (!deps || deps.size === 0) {
        if (this.runtimeBroken[fid]) {
          delete this.runtimeBroken[fid]
          this.log(`health: ${fid} schema recovered at runtime`)
          changed = true
        }
      } else {
        const nextIds = [...deps].sort()
        const prev = this.runtimeBroken[fid]
        if (!prev || prev.depIds.join(',') !== nextIds.join(',')) {
          this.runtimeBroken[fid] = { featureId: fid, depIds: nextIds, source: 'runtime' }
          this.log(`health: ${fid} schema error at runtime (${nextIds.join(', ')})`)
          changed = true
        }
      }
    }

    if (changed) {
      this.onChange?.()
      if (byFeature.size > 0) {
        void this.maybeReportCurrentIssues()
      }
    }
  }

  private setRuntimeIssue(featureId: string, depIds: string[], logLine: string): void {
    const nextIds = [...new Set(depIds)].sort()
    const prev = this.runtimeBroken[featureId]
    if (prev && prev.depIds.join(',') === nextIds.join(',')) return
    this.runtimeBroken[featureId] = { featureId, depIds: nextIds, source: 'runtime' }
    this.log(`health: ${logLine}`)
    this.onChange?.()
    void this.maybeReportCurrentIssues()
  }

  async maybeReportCurrentIssues(): Promise<boolean> {
    const broken = this.getBrokenFeatures()
    const fingerprint = buildFailureFingerprint(broken)
    if (!fingerprint) return false

    const orcaVersion = this.orcaVersion ?? 'unknown'
    const dedupeKey = `${orcaVersion}::${this.pluginVersion}::${fingerprint}`
    if (this.stored.reportedKeys[dedupeKey]) return false
    if (this.attemptedReportKeys.has(dedupeKey)) return false
    this.attemptedReportKeys.add(dedupeKey)

    const recipient = readHealthRecipient(this.configPath)
    if (!recipient.ok) {
      this.log(`health: skip report (${recipient.reason} recipient config)`)
      return false
    }

    const { subject, body } = buildHealthReport({
      manifest: this.manifest,
      pluginName: this.pluginName,
      pluginVersion: this.pluginVersion,
      orcaVersion,
      brokenFeatures: broken,
    })

    const orcaBin = resolveOrcaBinFromResources(this.resolvedResourcesDir)
    const sent = await sendHealthReport({
      to: recipient.to,
      subject,
      body,
      orcaBin,
      execSend: this.execSend,
    })
    if (!sent.ok) {
      this.log(`health: report send failed (${sent.error ?? 'unknown'}), will retry on next startup`)
      return false
    }

    const nextReported: Record<string, number> = { ...this.stored.reportedKeys, [dedupeKey]: Date.now() }
    const entries = Object.entries(nextReported).sort((a, b) => b[1] - a[1]).slice(0, MAX_REPORTED_KEYS)
    this.stored = { ...this.stored, reportedKeys: Object.fromEntries(entries) }
    await this.persistStored()
    this.log(`health: report sent for Orca ${orcaVersion} (${Object.keys(broken).length} broken feature(s))`)
    return true
  }

  private async persistStored(): Promise<void> {
    await this.storage.set(HEALTH_STORAGE_KEY, this.stored).catch((err) => {
      this.log(`health: storage.set failed (${err?.message ?? err})`)
    })
  }
}

function cloneFeatureIssues(src: Record<string, FeatureIssue>): Record<string, FeatureIssue> {
  const out: Record<string, FeatureIssue> = {}
  for (const [k, v] of Object.entries(src)) {
    out[k] = { featureId: v.featureId, depIds: [...v.depIds], source: v.source }
  }
  return out
}
