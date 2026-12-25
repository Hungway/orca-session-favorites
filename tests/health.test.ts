import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createConnection } from 'node:net'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import {
  buildHealthReport,
  formatPanelHealthNotice,
  hasBoundedMatch,
  hasBoundedMatchInBuffer,
  loadDepsManifest,
  mapSchemaErrorToDep,
  PluginHealthManager,
  readHealthRecipient,
  runStaticCheck,
  sanitizeOrcaSendEnv,
  type ExecSendInput,
  type OrcaDepsManifest,
} from '../src/health.ts'
import {
  buildApplyScript,
  buildMainInstallExpression,
  buildStarIndex,
  NativeStarBridge,
  STAR_UNREADABLE_MIN_MS,
  STAR_VERSION,
  type StarPayload,
} from '../src/native-stars.ts'
import { PY_LIST_SESSIONS_SCRIPT } from '../src/session-store.ts'
import { buildFavoriteId } from '../src/model.ts'
import type { SessionRecord } from '../src/types.ts'

const REPO_ROOT = new URL('..', import.meta.url).pathname

// Explicit allowlist for DOM attributes and SQLite system tables that belong to this plugin or SQLite itself.
const OWN_DATA_ATTRS = new Set(['data-fav', 'data-idx', 'data-orca-fav-star-host'])
const SQLITE_BUILTIN_TABLES = new Set(['sqlite_master'])
const VALID_KINDS = new Set(['dom', 'text', 'react', 'db', 'cli', 'main', 'css'])

describe('orca-deps.json manifest consistency (drift guard)', () => {
  const manifest = loadDepsManifest()

  it('has valid schema, unique dep ids, valid features and kinds', () => {
    assert.equal(manifest.plugin, 'hungway.session-favorites')
    assert.match(manifest.verifiedOrca, /^\d+\.\d+\.\d+/)
    assert.ok(Object.keys(manifest.features).length >= 6)
    assert.ok(manifest.deps.length > 0)

    const seenIds = new Set<string>()
    for (const dep of manifest.deps) {
      assert.ok(dep.id && !seenIds.has(dep.id), `duplicate or empty dep id: ${dep.id}`)
      seenIds.add(dep.id)
      assert.ok(manifest.features[dep.feature], `unknown feature ${dep.feature} on ${dep.id}`)
      assert.ok(VALID_KINDS.has(dep.kind), `invalid kind ${dep.kind} on ${dep.id}`)
      if (dep.severity !== undefined) {
        assert.ok(dep.severity === 'core' || dep.severity === 'minor', `invalid severity on ${dep.id}`)
      }
      assert.ok(Array.isArray(dep.needles) && dep.needles.length > 0, `empty needles on ${dep.id}`)
      assert.ok(Array.isArray(dep.usedIn) && dep.usedIn.length > 0, `empty usedIn on ${dep.id}`)
      if (dep.files.length === 0) {
        assert.ok(
          typeof dep.note === 'string' && dep.note.trim().length > 0,
          `dep "${dep.id}" has empty files[] and must provide a non-empty note`,
        )
      }
    }
    for (const libId of ['star-react-fiber-key', 'jump-scope-radio-role', 'jump-scope-aria-checked']) {
      const dep = manifest.deps.find((d) => d.id === libId)
      assert.ok(dep, `expected dep ${libId}`)
      assert.deepEqual(dep.files, [])
      assert.match(dep.note ?? '', /来自依赖库，只能在安装包里查/)
    }
  })

  it('every needle actually appears in its usedIn plugin files', () => {
    for (const dep of manifest.deps) {
      const texts = dep.usedIn.map((rel) => readFileSync(join(REPO_ROOT, rel), 'utf8'))
      const combined = texts.join('\n')
      for (const needle of dep.needles) {
        assert.ok(
          combined.includes(needle),
          `dep "${dep.id}": needle ${JSON.stringify(needle)} not found in usedIn ${JSON.stringify(dep.usedIn)}`,
        )
      }
      for (let i = 0; i < dep.usedIn.length; i++) {
        assert.ok(
          dep.needles.some((n) => texts[i].includes(n)),
          `dep "${dep.id}": usedIn file ${dep.usedIn[i]} contains none of ${JSON.stringify(dep.needles)}`,
        )
      }
    }
  })

  it('covers every Orca data-* selector, data-testid, and SQL table used in src/', () => {
    const allNeedles = manifest.deps.flatMap((d) => [...d.needles, ...(d.appNeedles ?? [])])
    const srcDir = join(REPO_ROOT, 'src')

    const foundDataAttrs = new Set<string>()
    const foundTestIds = new Set<string>()
    for (const file of readdirSync(srcDir)) {
      if (!file.endsWith('.ts') || file === 'health.ts') continue
      const content = readFileSync(join(srcDir, file), 'utf8')
      for (const m of content.matchAll(/\bdata-[a-z][a-z0-9-]*/g)) {
        if (!OWN_DATA_ATTRS.has(m[0])) foundDataAttrs.add(m[0])
      }
      for (const m of content.matchAll(/data-testid\s*=\s*["']([^"']+)["']/g)) {
        foundTestIds.add(m[1])
      }
    }

    for (const attr of foundDataAttrs) {
      assert.ok(
        allNeedles.some((n) => n.includes(attr)),
        `data-* attribute "${attr}" used in src/ is missing from orca-deps.json`,
      )
    }
    for (const testId of foundTestIds) {
      assert.ok(
        allNeedles.some((n) => n.includes(testId) && n.includes('data-testid')),
        `data-testid="${testId}" used in src/ is missing from orca-deps.json`,
      )
    }

    // Extract SQL tables from Python sqlite scripts in src/session-store.ts
    const sessionStoreSrc = readFileSync(join(srcDir, 'session-store.ts'), 'utf8')
    const sqlTables = new Set<string>()
    for (const m of sessionStoreSrc.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_]*)\b/g)) {
      const tbl = m[1]
      if (!SQLITE_BUILTIN_TABLES.has(tbl)) sqlTables.add(tbl)
    }
    assert.ok(sqlTables.size >= 8, `expected SQL tables in session-store.ts, got ${sqlTables.size}`)
    for (const tbl of sqlTables) {
      assert.ok(
        allNeedles.some((n) => n === tbl || n === `FROM ${tbl}`),
        `SQL table "${tbl}" queried in src/session-store.ts is missing from orca-deps.json`,
      )
    }
  })
})

describe('boundary matching and \\uXXXX decoding', () => {
  it('avoids prefix/suffix false matches for identifiers and hyphenated attributes', () => {
    assert.equal(hasBoundedMatch('data-usage-mode="auto"', 'data-usage-mode'), true)
    assert.equal(hasBoundedMatch('[data-usage-mode]', 'data-usage-mode'), true)
    assert.equal(hasBoundedMatch('data-usage-mode-x="auto"', 'data-usage-mode'), false)
    assert.equal(hasBoundedMatch('x-data-usage-mode="auto"', 'data-usage-mode'), false)
    assert.equal(hasBoundedMatch('data-usage-mode_extra', 'data-usage-mode'), false)
    assert.equal(hasBoundedMatch('data-usage-mode2', 'data-usage-mode'), false)
    assert.equal(hasBoundedMatch('var(--muted-foreground)', '--muted-foreground'), true)
    assert.equal(hasBoundedMatch('var(--muted-foreground-2)', '--muted-foreground'), false)
    assert.equal(hasBoundedMatch('e?.startsWith(`bot-group-member-`)', 'bot-group-member-'), true)
    assert.equal(hasBoundedMatch('"bot-group-member-demo"', 'bot-group-member-'), false)
  })

  it('matches both raw UTF-8 and \\uXXXX-escaped Chinese with CJK boundary checks', () => {
    assert.equal(hasBoundedMatch('"searchSessions":"搜索会话"', '搜索会话'), true)
    assert.equal(hasBoundedMatch('"indexComputers":"搜索会话内容"', '搜索会话'), false)
    assert.equal(hasBoundedMatch('"hostScopeAriaLabel":"会话历史主机：{{v}}"', '会话历史主机'), true)
    assert.equal(hasBoundedMatch('"\\u641c\\u7d22\\u4f1a\\u8bdd"', '搜索会话'), true)
    assert.equal(hasBoundedMatch('"\\u641C\\u7D22\\u4F1A\\u8BDD"', '搜索会话'), true)
    assert.equal(hasBoundedMatch('"\\u641c\\u7d22\\u4f1a\\u8bdd\\u5185\\u5bb9"', '搜索会话'), false)
    assert.equal(hasBoundedMatch('"\\u4f1a\\u8bdd\\u5386\\u53f2\\u4e3b\\u673a\\uff1a"', '会话历史主机'), true)
  })

  it('applies the same boundary and \\uXXXX rules on raw Buffers (app.asar scan)', () => {
    assert.equal(hasBoundedMatchInBuffer(Buffer.from('SELECT id FROM bot_groups ORDER BY rowid'), 'bot_groups'), true)
    assert.equal(hasBoundedMatchInBuffer(Buffer.from('SELECT id FROM bot_groups_v2'), 'bot_groups'), false)
    assert.equal(hasBoundedMatchInBuffer(Buffer.from('"\\u641c\\u7d22\\u4f1a\\u8bdd"'), '搜索会话'), true)
    assert.equal(hasBoundedMatchInBuffer(Buffer.from('"\\u641c\\u7d22\\u4f1a\\u8bdd\\u5185\\u5bb9"'), '搜索会话'), false)
    assert.equal(hasBoundedMatchInBuffer(Buffer.from('"搜索会话"'), '搜索会话'), true)
    assert.equal(hasBoundedMatchInBuffer(Buffer.from('"搜索会话内容"'), '搜索会话'), false)
  })
})

function createFakeOrcaBundle(opts: {
  version?: string
  rendererJs?: string
  mainJs?: string
  sharedJs?: string
  cliJs?: string
  asarContent?: string
  includeIndexHtml?: boolean
  omitOutSubdir?: string
  omitAsar?: boolean
  omitPackageJson?: boolean
} = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-bundle-fixture-'))
  const out = join(root, 'app.asar.unpacked', 'out')
  for (const sub of ['renderer', 'main', 'shared', 'cli']) {
    if (sub === opts.omitOutSubdir) continue
    mkdirSync(join(out, sub), { recursive: true })
  }
  if (!opts.omitPackageJson) {
    writeFileSync(join(out, 'package.json'), JSON.stringify({ version: opts.version ?? '1.4.322' }))
  }
  if (opts.includeIndexHtml !== false && opts.omitOutSubdir !== 'renderer') {
    writeFileSync(join(out, 'renderer', 'index.html'), '<!doctype html><html></html>')
  }
  if (opts.omitOutSubdir !== 'renderer' && opts.rendererJs !== undefined) {
    writeFileSync(join(out, 'renderer', 'app.js'), opts.rendererJs)
  }
  if (opts.omitOutSubdir !== 'main' && opts.mainJs !== undefined) {
    writeFileSync(join(out, 'main', 'index.js'), opts.mainJs)
  }
  if (opts.omitOutSubdir !== 'shared' && opts.sharedJs !== undefined) {
    writeFileSync(join(out, 'shared', 'types.js'), opts.sharedJs)
  }
  if (opts.omitOutSubdir !== 'cli' && opts.cliJs !== undefined) {
    writeFileSync(join(out, 'cli', 'specs.js'), opts.cliJs)
  }
  if (!opts.omitAsar) {
    writeFileSync(join(root, 'app.asar'), opts.asarContent ?? 'ASAR_HEADER_PLACEHOLDER')
  }
  return root
}

const SAMPLE_MANIFEST: OrcaDepsManifest = {
  plugin: 'hungway.session-favorites',
  verifiedOrca: '1.4.322',
  features: {
    'native-stars': { name: '历史卡片星标', ifBroken: '星标暂停，收藏夹不受影响。' },
    'group-history': { name: '群聊记录', ifBroken: '群聊暂不显示，其余会话不受影响。' },
    'history-jump': { name: '点击跳转原生历史', ifBroken: '点击改为仅复制标题。' },
  },
  deps: [
    {
      id: 'star-card-metadata-testid',
      feature: 'native-stars',
      kind: 'dom',
      severity: 'core',
      needles: ['data-testid="ai-vault-session-metadata"'],
      appNeedles: ['"data-testid":`ai-vault-session-metadata`'],
      files: ['src/renderer/row.tsx'],
      usedIn: ['src/native-stars.ts'],
    },
    {
      id: 'star-css-ring',
      feature: 'native-stars',
      kind: 'css',
      severity: 'minor',
      needles: ['--ring'],
      files: ['src/renderer/main.css'],
      usedIn: ['src/native-stars.ts'],
    },
    {
      id: 'db-bot-groups-table',
      feature: 'group-history',
      kind: 'db',
      severity: 'core',
      needles: ['bot_groups'],
      files: ['src/main/bots/bot-group-store-tables.ts'],
      usedIn: ['src/session-store.ts'],
    },
    {
      id: 'jump-search-input-label',
      feature: 'history-jump',
      kind: 'text',
      severity: 'core',
      needles: ['搜索会话', 'Search sessions'],
      files: ['src/renderer/header.tsx'],
      usedIn: ['src/history-jump.ts'],
    },
    {
      id: 'jump-host-all-label',
      feature: 'history-jump',
      kind: 'text',
      severity: 'minor',
      needles: ['所有主机', 'All hosts'],
      files: ['src/renderer/host.ts'],
      usedIn: ['src/history-jump.ts'],
    },
  ],
}

describe('static bundle check', () => {
  it('passes when all markers are present across unpacked out/ and app.asar (including \\uXXXX)', async () => {
    const dir = createFakeOrcaBundle({
      version: '1.4.323',
      rendererJs: 'const x = {"data-testid":`ai-vault-session-metadata`, label:"\\u641c\\u7d22\\u4f1a\\u8bdd", css:"--ring", all:"All hosts"}',
      asarContent: 'SELECT id, record FROM bot_groups ORDER BY rowid',
    })
    try {
      const res = await runStaticCheck({ manifest: SAMPLE_MANIFEST, resourcesDir: dir })
      assert.equal(res.status, 'checked')
      if (res.status === 'checked') {
        assert.equal(res.orcaVersion, '1.4.323')
        assert.equal(res.depCount, 5)
        assert.deepEqual(res.missingDepIds, [])
        assert.deepEqual(res.brokenFeatures, {})
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports exact missing deps and broken features without false-matching prefixed strings', async () => {
    const dir = createFakeOrcaBundle({
      version: '1.4.324',
      rendererJs: 'const x = {"data-testid":`ai-vault-session-metadata-v2`, label:"搜索会话内容", css:"--ring-x", all:"All hosts extra"}',
      asarContent: 'SELECT id FROM bot_groups_archive',
    })
    try {
      const res = await runStaticCheck({ manifest: SAMPLE_MANIFEST, resourcesDir: dir })
      assert.equal(res.status, 'checked')
      if (res.status === 'checked') {
        assert.deepEqual(res.missingDepIds.sort(), [
          'db-bot-groups-table',
          'jump-search-input-label',
          'star-card-metadata-testid',
          'star-css-ring',
        ])
        assert.deepEqual(Object.keys(res.brokenFeatures).sort(), [
          'group-history',
          'history-jump',
          'native-stars',
        ])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns uncheckable (never broken, never ok) when app, version, asar, or layout is missing', async () => {
    const missingRes = await runStaticCheck({
      manifest: SAMPLE_MANIFEST,
      resourcesDir: '/nonexistent/path/to/orca-resources',
    })
    assert.equal(missingRes.status, 'uncheckable')

    const noPkg = createFakeOrcaBundle({ omitPackageJson: true, rendererJs: 'x' })
    const noAsar = createFakeOrcaBundle({ omitAsar: true, rendererJs: 'x' })
    const noCli = createFakeOrcaBundle({ omitOutSubdir: 'cli', rendererJs: 'x' })
    try {
      assert.equal((await runStaticCheck({ manifest: SAMPLE_MANIFEST, resourcesDir: noPkg })).status, 'uncheckable')
      assert.equal((await runStaticCheck({ manifest: SAMPLE_MANIFEST, resourcesDir: noAsar })).status, 'uncheckable')
      assert.equal((await runStaticCheck({ manifest: SAMPLE_MANIFEST, resourcesDir: noCli })).status, 'uncheckable')
    } finally {
      rmSync(noPkg, { recursive: true, force: true })
      rmSync(noAsar, { recursive: true, force: true })
      rmSync(noCli, { recursive: true, force: true })
    }
  })

  it('handles needles split across app.asar chunk boundaries and rejects false matches at chunk edges', async () => {
    const chunkBytes = 128
    // Place `bot_groups_v2` so `bot_groups` lands right at chunk edge and `_v2` starts the next chunk
    const padBad = ' '.repeat(chunkBytes - 'bot_groups'.length)
    const badAsar = padBad + 'bot_groups_v2' + ' '.repeat(64)
    const badDir = createFakeOrcaBundle({
      version: '1.4.325',
      rendererJs: '{"data-testid":`ai-vault-session-metadata`,"label":"Search sessions","css":"--ring","all":"All hosts"}',
      asarContent: badAsar,
    })
    // Place valid `bot_groups` split right across the 128-byte boundary
    const padGood = ' '.repeat(chunkBytes - 4)
    const goodAsar = padGood + 'bot_groups' + ' '.repeat(64)
    const goodDir = createFakeOrcaBundle({
      version: '1.4.325',
      rendererJs: '{"data-testid":`ai-vault-session-metadata`,"label":"Search sessions","css":"--ring","all":"All hosts"}',
      asarContent: goodAsar,
    })
    try {
      const badRes = await runStaticCheck({ manifest: SAMPLE_MANIFEST, resourcesDir: badDir, asarChunkBytes: chunkBytes })
      assert.equal(badRes.status, 'checked')
      if (badRes.status === 'checked') {
        assert.deepEqual(badRes.missingDepIds, ['db-bot-groups-table'])
      }
      const goodRes = await runStaticCheck({ manifest: SAMPLE_MANIFEST, resourcesDir: goodDir, asarChunkBytes: chunkBytes })
      assert.equal(goodRes.status, 'checked')
      if (goodRes.status === 'checked') {
        assert.deepEqual(goodRes.missingDepIds, [])
      }
    } finally {
      rmSync(badDir, { recursive: true, force: true })
      rmSync(goodDir, { recursive: true, force: true })
    }
  })
})

function makeMemoryStorage() {
  const map = new Map<string, unknown>()
  return {
    map,
    storage: {
      async get(key: string) {
        return map.get(key)
      },
      async set(key: string, value: unknown) {
        map.set(key, JSON.parse(JSON.stringify(value)))
      },
    },
  }
}

describe('PluginHealthManager caching, reporting, dedup, and error handling', () => {
  it('logs ok on healthy Orca, sends nothing, and skips re-scanning on same Orca+plugin version', async () => {
    const dir = createFakeOrcaBundle({
      version: '1.4.322',
      rendererJs: '{"data-testid":`ai-vault-session-metadata`,"label":"Search sessions","css":"--ring","all":"All hosts"}',
      asarContent: 'bot_groups',
    })
    const { storage } = makeMemoryStorage()
    const logs: string[] = []
    let staticCalls = 0
    const sends: ExecSendInput[] = []
    try {
      const m1 = new PluginHealthManager({
        manifest: SAMPLE_MANIFEST,
        pluginName: '会话收藏',
        pluginVersion: '0.2.0',
        resourcesDir: dir,
        storage,
        log: (m) => logs.push(m),
        execSend: async (input) => {
          sends.push(input)
          return { ok: true }
        },
        staticChecker: async (opts) => {
          staticCalls += 1
          return await runStaticCheck(opts)
        },
      })
      await m1.init()
      assert.equal(staticCalls, 1)
      assert.equal(sends.length, 0)
      assert.ok(logs.includes('health: Orca 1.4.322 ok (5 deps)'))
      assert.equal(m1.getPanelNotice(), null)

      // Second startup on same Orca + plugin version reuses cached result
      const m2 = new PluginHealthManager({
        manifest: SAMPLE_MANIFEST,
        pluginName: '会话收藏',
        pluginVersion: '0.2.0',
        resourcesDir: dir,
        storage,
        log: (m) => logs.push(m),
        execSend: async (input) => {
          sends.push(input)
          return { ok: true }
        },
        staticChecker: async (opts) => {
          staticCalls += 1
          return await runStaticCheck(opts)
        },
      })
      await m2.init()
      assert.equal(staticCalls, 1, 'same Orca + plugin version must not re-scan')
      assert.equal(sends.length, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports once per (Orca version + plugin version + failure set) with sanitized env and format', async () => {
    const dir = createFakeOrcaBundle({
      version: '1.4.330',
      rendererJs: 'const x = {"label":"Search sessions","css":"--ring","all":"All hosts"}',
      asarContent: 'bot_groups',
    })
    const cfgDir = mkdtempSync(join(tmpdir(), 'orca-health-cfg-'))
    const cfgPath = join(cfgDir, 'orca-plugin-health.json')
    writeFileSync(cfgPath, JSON.stringify({ to: 'bot:demo-maintainer' }))
    const { storage } = makeMemoryStorage()
    const logs: string[] = []
    const sends: ExecSendInput[] = []

    const prevEnv = {
      ORCA_SESSION_ID: process.env.ORCA_SESSION_ID,
      ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE,
      ORCA_PANE_KEY: process.env.ORCA_PANE_KEY,
      ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID,
    }
    process.env.ORCA_SESSION_ID = 's1'
    process.env.ORCA_TERMINAL_HANDLE = 't1'
    process.env.ORCA_PANE_KEY = 'p1'
    process.env.ORCA_AGENT_SESSION_ID = 'a1'

    try {
      const m1 = new PluginHealthManager({
        manifest: SAMPLE_MANIFEST,
        pluginName: '会话收藏',
        pluginVersion: '0.2.0',
        resourcesDir: dir,
        configPath: cfgPath,
        storage,
        log: (m) => logs.push(m),
        execSend: async (input) => {
          sends.push(input)
          return { ok: true }
        },
      })
      await m1.init()
      assert.equal(sends.length, 1)
      assert.equal(m1.isNativeStarsDisabled(), true)
      assert.match(m1.getPanelNotice() ?? '', /星标暂时不可用/)

      const sent = sends[0]
      assert.equal(sent.env.ORCA_SESSION_ID, undefined)
      assert.equal(sent.env.ORCA_TERMINAL_HANDLE, undefined)
      assert.equal(sent.env.ORCA_PANE_KEY, undefined)
      assert.equal(sent.env.ORCA_AGENT_SESSION_ID, undefined)
      assert.equal(sent.args[0], 'orchestration')
      assert.equal(sent.args[1], 'send')
      assert.ok(sent.args.includes('--from') && sent.args[sent.args.indexOf('--from') + 1] === 'plugin-health')
      assert.ok(sent.args.includes('--to') && sent.args[sent.args.indexOf('--to') + 1] === 'bot:demo-maintainer')
      assert.ok(sent.args.includes('--type') && sent.args[sent.args.indexOf('--type') + 1] === 'handoff')

      const subject = sent.args[sent.args.indexOf('--subject') + 1]
      const body = sent.args[sent.args.indexOf('--body') + 1]
      assert.equal(subject, '插件体检：会话收藏 在 Orca 1.4.330 上有 1 项失效')
      assert.match(body, /hungway\.session-favorites \(v0\.2\.0\)/)
      assert.match(body, /1\.4\.330（上次验证通过：1\.4\.322）/)
      assert.match(body, /star-card-metadata-testid/)
      assert.ok(body.endsWith('plugin-health 是本机只读检查脚本，不要对它 reply'))
      assert.doesNotMatch(body, /\/Users\/|@/)

      // Restarting with same version + same failure must NOT re-send
      const m2 = new PluginHealthManager({
        manifest: SAMPLE_MANIFEST,
        pluginName: '会话收藏',
        pluginVersion: '0.2.0',
        resourcesDir: dir,
        configPath: cfgPath,
        storage,
        log: (m) => logs.push(m),
        execSend: async (input) => {
          sends.push(input)
          return { ok: true }
        },
      })
      await m2.init()
      assert.equal(sends.length, 1, 'same failure must only be reported once')
      assert.equal(m2.isNativeStarsDisabled(), true)
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      rmSync(dir, { recursive: true, force: true })
      rmSync(cfgDir, { recursive: true, force: true })
    }
  })

  it('skips sending when recipient config is missing or malformed', async () => {
    const cfgDir = mkdtempSync(join(tmpdir(), 'orca-bad-cfg-'))
    const missing = join(cfgDir, 'missing.json')
    const malformed = join(cfgDir, 'bad.json')
    const emptyTo = join(cfgDir, 'empty.json')
    writeFileSync(malformed, '{not json')
    writeFileSync(emptyTo, JSON.stringify({ to: '   ' }))
    try {
      assert.deepEqual(readHealthRecipient(missing), { ok: false, reason: 'missing' })
      assert.deepEqual(readHealthRecipient(malformed), { ok: false, reason: 'invalid' })
      assert.deepEqual(readHealthRecipient(emptyTo), { ok: false, reason: 'invalid' })

      const dir = createFakeOrcaBundle({ version: '1.4.331', rendererJs: 'Search sessions', asarContent: 'bot_groups' })
      const { storage } = makeMemoryStorage()
      const logs: string[] = []
      let sendCalls = 0
      try {
        const mgr = new PluginHealthManager({
          manifest: SAMPLE_MANIFEST,
          resourcesDir: dir,
          configPath: missing,
          storage,
          log: (m) => logs.push(m),
          execSend: async () => {
            sendCalls += 1
            return { ok: true }
          },
        })
        await mgr.init()
        assert.equal(sendCalls, 0)
        assert.ok(logs.some((l) => l.includes('skip report')))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    } finally {
      rmSync(cfgDir, { recursive: true, force: true })
    }
  })

  it('does not loop on send failure, but retries once on next startup', async () => {
    const dir = createFakeOrcaBundle({ version: '1.4.332', rendererJs: 'Search sessions', asarContent: 'bot_groups' })
    const cfgDir = mkdtempSync(join(tmpdir(), 'orca-retry-cfg-'))
    const cfgPath = join(cfgDir, 'orca-plugin-health.json')
    writeFileSync(cfgPath, JSON.stringify({ to: 'bot:demo-maintainer' }))
    const { storage } = makeMemoryStorage()
    const logs: string[] = []
    let attempts = 0
    try {
      const m1 = new PluginHealthManager({
        manifest: SAMPLE_MANIFEST,
        pluginVersion: '0.2.0',
        resourcesDir: dir,
        configPath: cfgPath,
        storage,
        log: (m) => logs.push(m),
        execSend: async () => {
          attempts += 1
          return { ok: false, error: 'daemon offline' }
        },
      })
      await m1.init()
      await m1.maybeReportCurrentIssues()
      assert.equal(attempts, 1, 'must not loop retries within the same run')

      const m2 = new PluginHealthManager({
        manifest: SAMPLE_MANIFEST,
        pluginVersion: '0.2.0',
        resourcesDir: dir,
        configPath: cfgPath,
        storage,
        log: (m) => logs.push(m),
        execSend: async () => {
          attempts += 1
          return { ok: true }
        },
      })
      await m2.init()
      assert.equal(attempts, 2, 'must retry once on next startup')

      const m3 = new PluginHealthManager({
        manifest: SAMPLE_MANIFEST,
        pluginVersion: '0.2.0',
        resourcesDir: dir,
        configPath: cfgPath,
        storage,
        log: (m) => logs.push(m),
        execSend: async () => {
          attempts += 1
          return { ok: true }
        },
      })
      await m3.init()
      assert.equal(attempts, 2, 'once succeeded, must not send again')
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(cfgDir, { recursive: true, force: true })
    }
  })

  it('never sends alerts or disables features when bundle is uncheckable', async () => {
    const { storage } = makeMemoryStorage()
    const logs: string[] = []
    let sends = 0
    const mgr = new PluginHealthManager({
      manifest: SAMPLE_MANIFEST,
      resourcesDir: '/nonexistent/orca-app/Resources',
      storage,
      log: (m) => logs.push(m),
      execSend: async () => {
        sends += 1
        return { ok: true }
      },
    })
    await mgr.init()
    assert.equal(sends, 0)
    assert.equal(mgr.isNativeStarsDisabled(), false)
    assert.equal(mgr.isHistoryJumpStaticallyDisabled(), false)
    assert.equal(mgr.getPanelNotice(), null)
    assert.ok(logs.some((l) => l.includes('uncheckable')))
  })

  it('handles minor-only missing deps by logging and reporting without disabling features or showing panel notice', async () => {
    // Only minor deps (--ring, All hosts) are missing; all core deps are present
    const dir = createFakeOrcaBundle({
      version: '1.4.333',
      rendererJs: '{"data-testid":`ai-vault-session-metadata`,"label":"Search sessions"}',
      asarContent: 'bot_groups',
    })
    const cfgDir = mkdtempSync(join(tmpdir(), 'orca-minor-cfg-'))
    const cfgPath = join(cfgDir, 'orca-plugin-health.json')
    writeFileSync(cfgPath, JSON.stringify({ to: 'bot:demo-maintainer' }))
    const { storage } = makeMemoryStorage()
    const logs: string[] = []
    const sends: ExecSendInput[] = []
    try {
      const mgr = new PluginHealthManager({
        manifest: SAMPLE_MANIFEST,
        pluginName: '会话收藏',
        pluginVersion: '0.2.0',
        resourcesDir: dir,
        configPath: cfgPath,
        storage,
        log: (m) => logs.push(m),
        execSend: async (input) => {
          sends.push(input)
          return { ok: true }
        },
      })
      await mgr.init()
      assert.equal(mgr.isNativeStarsDisabled(), false, 'minor dep missing must not disable stars')
      assert.equal(mgr.isHistoryJumpStaticallyDisabled(), false, 'minor dep missing must not disable jump')
      assert.equal(mgr.getPanelNotice(), null, 'minor-only change must not show panel notice')
      assert.ok(logs.some((l) => l.includes('minor changes')))
      assert.equal(sends.length, 1)
      const subject = sends[0].args[sends[0].args.indexOf('--subject') + 1]
      const body = sends[0].args[sends[0].args.indexOf('--body') + 1]
      assert.equal(subject, '插件体检：会话收藏 在 Orca 1.4.333 上有 2 处轻微变化')
      assert.match(body, /轻微/)
      assert.match(body, /star-css-ring/)
      assert.match(body, /jump-host-all-label/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(cfgDir, { recursive: true, force: true })
    }
  })

  it('counts only core-broken features in subject and panel notice when core and minor deps both break', () => {
    const broken = {
      'native-stars': { featureId: 'native-stars', depIds: ['star-card-metadata-testid', 'star-css-ring'], source: 'static' as const },
      'history-jump': { featureId: 'history-jump', depIds: ['jump-host-all-label'], source: 'static' as const },
    }
    const { subject, body } = buildHealthReport({
      manifest: SAMPLE_MANIFEST,
      pluginName: '会话收藏',
      pluginVersion: '0.2.0',
      orcaVersion: '1.4.334',
      brokenFeatures: broken,
    })
    assert.equal(subject, '插件体检：会话收藏 在 Orca 1.4.334 上有 1 项失效')
    assert.match(body, /失效项（1）/)
    assert.match(body, /轻微变化（1 处/)
    assert.equal(
      formatPanelHealthNotice(broken, SAMPLE_MANIFEST),
      '星标暂时不可用：Orca 更新后历史卡片有变化。其他功能不受影响。',
    )
  })
})

describe('runtime fault isolation: jump, stars, and session store', () => {
  it('ignores normal jump states (bot-page, offline host, host-switch-unconfirmed) and requires 3 consecutive identical reasons', () => {
    const { storage } = makeMemoryStorage()
    const mgr = new PluginHealthManager({
      manifest: loadDepsManifest(),
      storage,
      log: () => {},
      execSend: async () => ({ ok: true }),
    })

    for (let i = 0; i < 5; i++) {
      mgr.recordJumpRuntimeResult({ ok: false, reason: 'bot-page' })
      mgr.recordJumpRuntimeResult({ ok: false, reason: 'target-host-not-found' })
      mgr.recordJumpRuntimeResult({ ok: false, reason: 'host-switch-unconfirmed' })
      mgr.recordJumpRuntimeResult({ ok: false, reason: 'no-window' })
    }
    assert.deepEqual(mgr.getBrokenFeatures(), {})

    // Switching reason mid-streak resets count to 1
    mgr.recordJumpRuntimeResult({ ok: false, reason: 'search-input-not-found' })
    mgr.recordJumpRuntimeResult({ ok: false, reason: 'search-input-not-found' })
    mgr.recordJumpRuntimeResult({ ok: false, reason: 'scope-all-not-found' })
    mgr.recordJumpRuntimeResult({ ok: false, reason: 'scope-all-not-found' })
    mgr.recordJumpRuntimeResult({ ok: false, reason: 'vault-tab-not-found' })
    assert.deepEqual(mgr.getBrokenFeatures(), {}, 'mixed reasons must reset the streak')

    // Three consecutive failures of the SAME reason mark history-jump broken
    mgr.recordJumpRuntimeResult({ ok: false, reason: 'scope-all-not-found' })
    mgr.recordJumpRuntimeResult({ ok: false, reason: 'scope-all-not-found' })
    assert.deepEqual(mgr.getBrokenFeatures(), {})
    mgr.recordJumpRuntimeResult({ ok: false, reason: 'scope-all-not-found' })
    assert.ok(mgr.getBrokenFeatures()['history-jump'])
    assert.deepEqual(mgr.getBrokenFeatures()['history-jump'].depIds, [
      'jump-scope-all-label',
      'jump-scope-radio-role',
    ])
    assert.match(mgr.getPanelNotice() ?? '', /自动跳转暂时不可用/)

    // Recovery clears runtime notice
    mgr.recordJumpRuntimeResult({ ok: true })
    assert.equal(mgr.getPanelNotice(), null)
  })

  it('logs remote host schemaErrors once per host+error using host key without reporting or alarming', () => {
    const { storage } = makeMemoryStorage()
    const logs: string[] = []
    let sends = 0
    const mgr = new PluginHealthManager({
      manifest: loadDepsManifest(),
      storage,
      log: (m) => logs.push(m),
      execSend: async () => {
        sends += 1
        return { ok: true }
      },
    })
    const err = { part: 'groups', detail: 'no such table: bot_groups' }
    mgr.recordRemoteStoreSchemaErrors('env:remote-1', [err])
    mgr.recordRemoteStoreSchemaErrors('env:remote-1', [err])
    mgr.recordRemoteStoreSchemaErrors('env:remote-2', [err])
    assert.equal(logs.filter((l) => l.includes('env:remote-1')).length, 1)
    assert.equal(logs.filter((l) => l.includes('env:remote-2')).length, 1)
    assert.equal(sends, 0)
    assert.deepEqual(mgr.getBrokenFeatures(), {})
    assert.equal(mgr.getPanelNotice(), null)
  })

  it('distinguishes SQLite missing table/column from transient DB open errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-schema-err-'))
    try {
      mkdirSync(join(dir, 'ai-vault'))
      mkdirSync(join(dir, 'profiles', 'local-default'), { recursive: true })
      const sql = (dbPath: string, stmt: string) =>
        execFileSync('python3', [
          '-c',
          'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(sys.argv[2]); c.commit()',
          dbPath,
          stmt,
        ])

      sql(
        join(dir, 'agent-session-domain.db'),
        `CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT, adopted_native_id TEXT);
         CREATE TABLE journal_items (session_id TEXT, hidden INTEGER, subagent_row INTEGER, kind TEXT, message_role TEXT);`,
      )
      sql(
        join(dir, 'ai-vault', 'session-search.sqlite'),
        `CREATE TABLE sessions (id INTEGER PRIMARY KEY, agent TEXT, session_id TEXT, file_path TEXT, title TEXT, cwd TEXT, branch TEXT, created_at TEXT, updated_at TEXT, message_count INTEGER, content_hash TEXT, content_hash_count INTEGER);
         CREATE TABLE messages (id INTEGER PRIMARY KEY, session_row_id INTEGER, role TEXT);
         CREATE TABLE messages_fts (rowid INTEGER, user_text TEXT, assistant_text TEXT);`,
      )
      sql(
        join(dir, 'profiles', 'local-default', 'profile-state.db'),
        `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT);
         CREATE TABLE profile_state_automation_runs (run_id TEXT PRIMARY KEY, payload TEXT);`,
      )
      // orchestration.db intentionally lacks bot_groups table (schema change), while dispatch_contexts exists
      sql(
        join(dir, 'orchestration.db'),
        `CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, assignee_orca_session_id TEXT);`,
      )

      const out = JSON.parse(execFileSync('python3', ['-c', PY_LIST_SESSIONS_SCRIPT, dir]).toString())
      assert.equal(out.ok, true)
      assert.deepEqual(out.problems, [], 'missing table must not pollute transient problems')
      assert.equal(out.schemaErrors.length, 1)
      assert.equal(out.schemaErrors[0].part, 'groups')
      assert.match(out.schemaErrors[0].detail, /no such table: bot_groups/)
      assert.deepEqual(mapSchemaErrorToDep(out.schemaErrors[0]), {
        featureId: 'group-history',
        depId: 'db-bot-groups-table',
      })

      const { storage } = makeMemoryStorage()
      const mgr = new PluginHealthManager({
        manifest: loadDepsManifest(),
        storage,
        log: () => {},
        execSend: async () => ({ ok: true }),
      })
      mgr.recordLocalStoreSchemaErrors(out.schemaErrors)
      assert.ok(mgr.getBrokenFeatures()['group-history'])
      assert.equal(mgr.getBrokenFeatures()['session-store'], undefined)
      assert.match(mgr.getPanelNotice() ?? '', /群聊记录暂时不可用/)

      // Corrupt/unopenable DB produces transient problems, NOT schemaErrors
      writeFileSync(join(dir, 'profiles', 'local-default', 'profile-state.db'), 'not a database, not a database')
      const out2 = JSON.parse(execFileSync('python3', ['-c', PY_LIST_SESSIONS_SCRIPT, dir]).toString())
      assert.ok(out2.problems.some((p: string) => p.startsWith('bots: DatabaseError')))
      assert.equal(
        out2.schemaErrors.some((e: { part: string }) => e.part === 'bots'),
        false,
        'corrupt DB must not be treated as a missing table/column schema error',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bumps STAR_VERSION, ignores unmatched-only cards, requires >=5s visible unreadable cards, and recovers cleanly', () => {
    assert.ok(STAR_VERSION >= 3)
    const rec: SessionRecord = {
      favoriteId: buildFavoriteId('local', 'codex', 's-1'),
      hostKey: 'local',
      hostLabel: '本机',
      envSelector: null,
      sessionId: 's-1',
      orcaSessionId: 's-1',
      terminalId: null,
      sourceKind: 'history',
      agent: 'codex',
      title: '示例会话',
      workspaceId: null,
      workspaceName: null,
      cwd: null,
      branch: null,
      snippet: null,
      state: 'history',
      running: false,
      messageCount: 4,
      updatedAt: 1,
    }
    const payload = buildStarIndex({ history: [rec], live: [], favorites: [] })

    const makeWindowWithClock = () => {
      let now = 10_000
      let cards: any[] = []
      const makeNode = (tag: string): any => {
        const attrs = new Map<string, string>()
        const n: any = {
          tagName: tag.toUpperCase(),
          children: [],
          parent: null,
          visible: true,
          className: '',
          classList: { contains: (c: string) => n.className.split(/\s+/).includes(c) },
          getBoundingClientRect: () => (n.visible ? { width: 200, height: 20 } : { width: 0, height: 0 }),
          setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
          getAttribute: (k: string) => attrs.get(k) ?? null,
          hasAttribute: (k: string) => attrs.has(k),
          removeAttribute: (k: string) => attrs.delete(k),
          appendChild: (c: any) => {
            c.parent = n
            n.children.push(c)
            return c
          },
          remove: () => {},
          addEventListener: () => {},
          querySelector: () => null,
        }
        return n
      }
      const head = makeNode('head')
      const body = makeNode('body')
      const logs: string[] = []
      const win: any = {}
      const ctx = vm.createContext({
        window: win,
        document: {
          documentElement: body,
          head,
          body,
          createElement: makeNode,
          createElementNS: (_ns: string, t: string) => makeNode(t),
          querySelectorAll: (sel: string) => (sel.includes('ai-vault-session-metadata') ? cards : []),
          getElementById: () => null,
        },
        console: { debug: (m: string) => logs.push(m) },
        Date: { now: () => now },
        setTimeout,
        clearTimeout,
        JSON,
      })
      return {
        win,
        logs,
        makeNode,
        setCards: (next: any[]) => { cards = next },
        advance: (ms: number) => { now += ms },
        run: (code: string) => vm.runInContext(code, ctx),
      }
    }

    const MARKER = 'orca-fav-star:health-test:'
    const parsedLogs = (logs: string[]) => logs.map((l) => JSON.parse(l.slice(MARKER.length)))

    // Case 1: Only unindexed sessions visible (e.g. automations / Tidy-up / workers) -> never alarms, logs once
    {
      const w = makeWindowWithClock()
      const c = w.makeNode('div')
      c.setAttribute('data-testid', 'ai-vault-session-metadata')
      c['__reactFiber$ok'] = {
        memoizedProps: {
          session: { id: 'local:claude:auto-only:/p', agent: 'claude', sessionId: 'auto-only', executionHostId: 'local' },
        },
      }
      w.setCards([c])
      w.run(buildApplyScript(MARKER, payload))
      w.advance(3000)
      w.win.__orcaFavStars.scan()
      w.advance(4000)
      w.win.__orcaFavStars.scan()
      const msgs = parsedLogs(w.logs)
      assert.equal(msgs.filter((m) => m.op === 'health').length, 0, 'unmatched readable cards must never fail health')
      assert.equal(msgs.filter((m) => m.op === 'health-note').length, 1, 'unmatched note should be emitted only once')
    }

    // Case 2: Rapid repaints (3 scans within <5s) do NOT report; >=5s continuous visibility DOES report, and recovery clears notice
    {
      const w = makeWindowWithClock()
      const c = w.makeNode('div')
      c.setAttribute('data-testid', 'ai-vault-session-metadata')
      w.setCards([c])

      // 3 rapid scans within 400ms -> must NOT alarm
      w.run(buildApplyScript(MARKER, payload))
      w.advance(200)
      w.win.__orcaFavStars.scan()
      w.advance(200)
      w.win.__orcaFavStars.scan()
      assert.equal(w.logs.length, 0, '3 rapid scans under 5s must not alarm')

      // If cards briefly hide, the 5s window resets
      c.visible = false
      w.advance(5000)
      w.win.__orcaFavStars.scan()
      c.visible = true
      w.win.__orcaFavStars.scan() // scan 1 at new t0
      w.advance(3000)
      w.win.__orcaFavStars.scan() // scan 2 at t0 + 3s
      assert.equal(w.logs.length, 0)

      // Cross >= 5s with continuous visible unreadable cards -> reports once
      w.advance(STAR_UNREADABLE_MIN_MS - 3000)
      w.win.__orcaFavStars.scan() // scan 3 at t0 + 5s
      assert.equal(w.logs.length, 1)
      const failMsg = parsedLogs(w.logs)[0]
      assert.deepEqual(failMsg, {
        op: 'health',
        ok: false,
        cards: 1,
        extracted: 0,
        matched: 0,
        reason: 'card-session-unreadable',
      })

      // Manager shows notice on runtime failure WITHOUT disabling star channel, then clears notice on ok
      const { storage } = makeMemoryStorage()
      const mgr = new PluginHealthManager({
        manifest: loadDepsManifest(),
        storage,
        log: () => {},
        execSend: async () => ({ ok: true }),
      })
      mgr.recordStarRuntimeHealth(failMsg)
      assert.equal(mgr.isNativeStarsDisabled(), false, 'runtime star failure must not disable star bridge')
      assert.match(mgr.getPanelNotice() ?? '', /星标暂时不可用/)

      // React fiber becomes readable again -> window script still alive and emits ok -> panel notice disappears
      c['__reactFiber$ok'] = {
        memoizedProps: {
          session: { id: 'local:codex:s-1:/p', agent: 'codex', sessionId: 's-1', executionHostId: 'local' },
        },
      }
      w.win.__orcaFavStars.scan()
      assert.equal(w.logs.length, 2)
      const okMsg = parsedLogs(w.logs)[1]
      assert.equal(okMsg.op, 'health')
      assert.equal(okMsg.ok, true)
      mgr.recordStarRuntimeHealth(okMsg)
      assert.equal(mgr.getPanelNotice(), null)
    }
  })

  it('forwards renderer health messages through main hook to NativeStarBridge.onHealth', () => {
    const MARKER = 'orca-fav-star:main-health:'
    const sockets: any[] = []
    const wc = Object.assign(new EventEmitter(), {
      mainFrame: { name: 'main' },
      getURL: () => 'file:///app/out/renderer/index.html',
      executeJavaScript: async () => true,
    })
    const win = { isDestroyed: () => false, webContents: wc }
    const net = {
      createConnection: () => {
        const s: any = new EventEmitter()
        s.written = [] as string[]
        s.destroyed = false
        s.setEncoding = () => {}
        s.write = (d: string) => s.written.push(d)
        s.destroy = () => {
          s.destroyed = true
        }
        sockets.push(s)
        return s
      },
    }
    const ctx = vm.createContext({
      require: (m: string) => (m === 'net' ? net : m === 'electron' ? { BrowserWindow: { getAllWindows: () => [win] } } : null),
      globalThis: undefined as any,
      JSON,
    })
    ctx.globalThis = ctx

    vm.runInContext(buildMainInstallExpression({ sockPath: '/tmp/h.sock', marker: MARKER }), ctx)
    wc.emit('console-message', {
      message: MARKER + JSON.stringify({ op: 'health', ok: false, cards: 4, extracted: 0, matched: 0, reason: 'card-session-unreadable' }),
      frame: wc.mainFrame,
    })
    assert.equal(sockets[0].written.length, 1)
    assert.deepEqual(JSON.parse(sockets[0].written[0]), {
      type: 'health',
      ok: false,
      cards: 4,
      extracted: 0,
      matched: 0,
      reason: 'card-session-unreadable',
    })
  })

  it('NativeStarBridge delivers socket health reports to onHealth callback and logs health-note once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sfav-health-'))
    const events: unknown[] = []
    const logs: string[] = []
    const bridge = new NativeStarBridge({
      install: async () => {},
      onToggle: async () => {},
      onHealth: (ev) => events.push(ev),
      log: (m) => logs.push(m),
      sockDir: dir,
      retryMs: 0,
    })
    try {
      assert.equal(await bridge.start(), true)
      const payload: StarPayload = { v: STAR_VERSION, keys: { 'local|a': 0 }, ids: ['local::codex::a'], fav: [] }
      await bridge.push(payload)
      const client = createConnection(bridge.sockPath)
      await new Promise<void>((r) => client.once('connect', () => r()))
      client.write(
        JSON.stringify({ type: 'health-note', cards: 2, extracted: 2, matched: 0, reason: 'card-session-unmatched' }) +
          '\n',
      )
      client.write(
        JSON.stringify({ type: 'health', ok: false, cards: 3, extracted: 0, matched: 0, reason: 'card-session-unreadable' }) +
          '\n',
      )
      await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual(events, [
        { ok: false, cards: 3, extracted: 0, matched: 0, reason: 'card-session-unreadable' },
      ])
      assert.ok(logs.some((l) => l.includes('card-session-unmatched')))
      client.destroy()
    } finally {
      bridge.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('formats single and multi-feature panel health notices cleanly and hides when ok', () => {
    assert.equal(formatPanelHealthNotice({}), null)
    assert.equal(
      formatPanelHealthNotice({
        'native-stars': { featureId: 'native-stars', depIds: ['star-card-metadata-testid'], source: 'static' },
      }),
      '星标暂时不可用：Orca 更新后历史卡片有变化。其他功能不受影响。',
    )
    assert.equal(
      formatPanelHealthNotice({
        'native-stars': { featureId: 'native-stars', depIds: ['star-card-metadata-testid'], source: 'static' },
        'group-history': { featureId: 'group-history', depIds: ['db-bot-groups-table'], source: 'runtime' },
      }),
      '星标、群聊记录暂时不可用：Orca 更新后界面或数据结构有变化。其他功能不受影响。',
    )
  })
})

describe('panel health notice UI', () => {
  const html = readFileSync(join(REPO_ROOT, 'panel', 'index.html'), 'utf8')

  it('places #healthNotice directly below #viewTabs using muted secondary text without icon or fill', () => {
    assert.match(html, /<div id="viewTabs"[^>]*><\/div>\s*<div id="healthNotice" class="health-notice"[^>]*hidden><\/div>/)
    const cssMatch = html.match(/\.health-notice\s*\{([^}]*)\}/)
    assert.ok(cssMatch, '.health-notice style must exist')
    assert.match(cssMatch[1], /font-size:\s*11px/)
    assert.match(cssMatch[1], /color:\s*var\(--fg-muted\)/)
    assert.doesNotMatch(cssMatch[1], /background/)
    assert.doesNotMatch(cssMatch[1], /border/)
  })

  it('shows the notice only when snapshot carries healthNotice and hides it upon recovery', async () => {
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    assert.ok(scriptMatch)

    const makeEl = (id: string) => ({
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      placeholder: '',
      hidden: id === 'healthNotice',
      classList: {
        set: new Set<string>(),
        add(c: string) { this.set.add(c) },
        remove(c: string) { this.set.delete(c) },
        toggle(c: string, f?: boolean) { if (f ?? !this.set.has(c)) this.set.add(c); else this.set.delete(c) },
      },
      addEventListener() {},
      focus() {},
      querySelector: () => null,
    })
    const ids = ['serverBar', 'viewTabs', 'healthNotice', 'searchInput', 'searchClear', 'refreshBtn', 'list', 'menuHost', 'toast']
    const els = new Map(ids.map((id) => [id, makeEl(id)]))
    const listeners = new Map<string, (payload: any) => void>()
    let currentSnap: any = {
      hosts: [{ key: 'local', label: '本机', kind: 'local', online: true }],
      workspaces: [],
      activeHostKey: 'local',
      favorites: [],
      liveSessions: [],
      historySessions: [],
      updatedAt: Date.now(),
      healthNotice: null,
    }
    const ctx: any = {
      document: {
        hidden: false,
        getElementById: (id: string) => els.get(id) ?? null,
        addEventListener() {},
      },
      navigator: { clipboard: { writeText: async () => {} } },
      setTimeout,
      clearTimeout,
      console,
    }
    ctx.window = {
      innerWidth: 360,
      innerHeight: 800,
      orca: {
        plugin: {
          on(ev: string, fn: (p: any) => void) {
            listeners.set(ev, fn)
          },
          async request(method: string) {
            if (method === 'state.get') return currentSnap
            return {}
          },
        },
      },
    }
    vm.createContext(ctx)
    vm.runInContext(scriptMatch[1], ctx)
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))

    const noticeEl = els.get('healthNotice')!
    assert.equal(noticeEl.hidden, true)
    assert.equal(noticeEl.textContent, '')

    // Simulate failure update
    currentSnap = { ...currentSnap, healthNotice: '星标暂时不可用：Orca 更新后历史卡片有变化。其他功能不受影响。' }
    await listeners.get('state.changed')?.({})
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(noticeEl.hidden, false)
    assert.equal(noticeEl.textContent, '星标暂时不可用：Orca 更新后历史卡片有变化。其他功能不受影响。')

    // Simulate recovery
    currentSnap = { ...currentSnap, healthNotice: null }
    await listeners.get('state.changed')?.({})
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(noticeEl.hidden, true)
    assert.equal(noticeEl.textContent, '')
  })
})

describe('report content and env sanitization', () => {
  it('strips Orca caller env vars without mutating process.env', () => {
    const base = {
      PATH: '/usr/bin',
      ORCA_SESSION_ID: 'x',
      ORCA_TERMINAL_HANDLE: 'y',
      ORCA_PANE_KEY: 'z',
      ORCA_AGENT_SESSION_ID: 'w',
    }
    const cleaned = sanitizeOrcaSendEnv(base)
    assert.equal(cleaned.PATH, '/usr/bin')
    assert.equal(cleaned.ORCA_SESSION_ID, undefined)
    assert.equal(cleaned.ORCA_TERMINAL_HANDLE, undefined)
    assert.equal(cleaned.ORCA_PANE_KEY, undefined)
    assert.equal(cleaned.ORCA_AGENT_SESSION_ID, undefined)
    assert.equal(base.ORCA_SESSION_ID, 'x')
  })

  it('builds structured report with required sections and no sensitive values', () => {
    const { subject, body } = buildHealthReport({
      manifest: SAMPLE_MANIFEST,
      pluginName: '会话收藏',
      pluginVersion: '0.2.0',
      orcaVersion: '1.5.0',
      brokenFeatures: {
        'native-stars': {
          featureId: 'native-stars',
          depIds: ['star-card-metadata-testid'],
          source: 'static',
        },
      },
    })
    assert.equal(subject, '插件体检：会话收藏 在 Orca 1.5.0 上有 1 项失效')
    assert.match(body, /插件：hungway\.session-favorites \(v0\.2\.0\)/)
    assert.match(body, /Orca：1\.5\.0（上次验证通过：1\.4\.322）/)
    assert.match(body, /历史卡片星标（native-stars）/)
    assert.match(body, /src\/renderer\/row\.tsx/)
    assert.match(body, /src\/native-stars\.ts/)
    assert.ok(body.endsWith('plugin-health 是本机只读检查脚本，不要对它 reply'))
  })
})
