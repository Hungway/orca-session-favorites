import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { isExcludedSessionSource, mergeCompleteAndCliSessions } from '../src/model.ts'
import { PY_LIST_SESSIONS_SCRIPT, preferCompleteStore, type HostStoreLoadResult } from '../src/session-store.ts'
import type { SessionRecord } from '../src/types.ts'

// Fictional Orca data dir: two Bots, one group, plus every background source the plugin must keep hiding.
const BOT_A_WS = 'folder:ws-bot-alpha'
const BOT_B_WS = 'folder:ws-bot-beta'
const GROUP_WS = 'folder:ws-group-team'
const DELETED_BOT_WS = 'folder:ws-bot-gone'
const PROJECT_WS = 'proj-1::/home/dev/project'

const fixtureSessions: Array<{
  id: string
  ws: string
  name: string
  extra?: Record<string, unknown>
  prompt?: string
}> = [
  { id: 'main-alpha', ws: BOT_A_WS, name: '示例主聊天 Alpha', extra: { botContextKeys: ['soul', 'memory'], instructionsKey: 'k1' } },
  { id: 'old-main-alpha', ws: BOT_A_WS, name: '示例旧主聊天', extra: { botContextKeys: ['soul', 'memory'], instructionsKey: 'k1', launchDirectory: '/home/dev/.orca/bots/alpha' } },
  { id: 'side-alpha', ws: BOT_A_WS, name: '示例侧聊', extra: { instructionsKey: 'k1' } },
  { id: 'main-beta', ws: BOT_B_WS, name: '示例主聊天 Beta', extra: { instructionsKey: 'k2' } },
  { id: 'bot-group-member-g1', ws: BOT_A_WS, name: '示例群聊' },
  { id: 'bot-group-member-g1-other', ws: BOT_B_WS, name: '示例群聊' },
  { id: 'former-thread-member', ws: BOT_B_WS, name: '示例历史标签' },
  { id: 'group-thread-member', ws: GROUP_WS, name: '示例群聊话题' },
  { id: 'look-1', ws: BOT_A_WS, name: 'Look around' },
  { id: 'look-old', ws: BOT_B_WS, name: 'Look around', prompt: 'Look around: find what is waiting on your owner. Check items.' },
  { id: 'tidy-1', ws: BOT_A_WS, name: 'Tidy-up' },
  { id: 'auto-new-run', ws: BOT_A_WS, name: '示例自动化 run 1' },
  { id: 'worker-in-bot', ws: BOT_A_WS, name: '示例 worker', extra: { botContextKeys: ['soul'] } },
  { id: 'flagged-auto', ws: PROJECT_WS, name: '带自动化标记', extra: { automationRunId: 'run-x' } },
  { id: 'orphan-bot', ws: DELETED_BOT_WS, name: 'Home', extra: { instructionsKey: 'k9' } },
  { id: 'normal-1', ws: PROJECT_WS, name: '普通项目会话' },
  { id: 'worker-in-project', ws: PROJECT_WS, name: '项目里的 worker' },
]

function sqlite(dbPath: string, sql: string) {
  execFileSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(sys.argv[2]); c.commit()', dbPath, sql])
}

function q(v: unknown): string {
  return `'${JSON.stringify(v).replace(/'/g, "''")}'`
}

let dir = ''
let payload: any

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'sf-bot-fixture-'))
  mkdirSync(join(dir, 'ai-vault'))
  mkdirSync(join(dir, 'profiles', 'local-default'), { recursive: true })

  const records = fixtureSessions
    .map((s, i) => {
      const rec = {
        sessionId: s.id,
        provider: 'claude',
        location: { executionHostId: 'local', workspaceId: s.ws },
        conversationName: s.name,
        conversationNameSource: 'user',
        createdAt: 1000 + i,
        updatedAt: 2000 + i,
        providerHandleChain: [{ handle: { nativeId: `native-${s.id}` } }],
        lastTurn: { prompt: s.prompt ?? '你好', reply: '好的' },
        ...(s.extra ?? {}),
      }
      return `INSERT INTO agent_session_records VALUES ('${s.id}', ${q(rec)}, NULL);`
    })
    .join('\n')
  const journal = fixtureSessions
    .map(
      (s) =>
        `INSERT INTO journal_items VALUES ('${s.id}',0,0,'message','user');INSERT INTO journal_items VALUES ('${s.id}',0,0,'message','assistant');INSERT INTO journal_items VALUES ('${s.id}',0,0,'message','user');`,
    )
    .join('\n')
  sqlite(
    join(dir, 'agent-session-domain.db'),
    `CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT, adopted_native_id TEXT);
     CREATE TABLE journal_items (session_id TEXT, hidden INTEGER, subagent_row INTEGER, kind TEXT, message_role TEXT);
     ${records}
     ${journal}`,
  )
  sqlite(
    join(dir, 'ai-vault', 'session-search.sqlite'),
    `CREATE TABLE sessions (id INTEGER PRIMARY KEY, agent TEXT, session_id TEXT, file_path TEXT, title TEXT, cwd TEXT, branch TEXT, created_at TEXT, updated_at TEXT, message_count INTEGER, content_hash TEXT, content_hash_count INTEGER);
     CREATE TABLE messages (id INTEGER PRIMARY KEY, session_row_id INTEGER, role TEXT);
     CREATE TABLE messages_fts (rowid INTEGER, user_text TEXT, assistant_text TEXT);`,
  )
  const bots = [
    { id: 'b1', name: '示例 Bot 甲', folderWorkspaceId: 'ws-bot-alpha', chatSessionId: 'main-alpha' },
  ]
  const newer = [{ id: 'b2', name: '示例 Bot 乙', folderWorkspaceId: 'ws-bot-beta', chatSessionId: 'main-beta' }]
  sqlite(
    join(dir, 'profiles', 'local-default', 'profile-state.db'),
    `CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT);
     CREATE TABLE profile_state_automation_runs (run_id TEXT PRIMARY KEY, payload TEXT);
     INSERT INTO profile_state_documents VALUES ('bots', ${q(bots)});
     INSERT INTO profile_state_documents VALUES ('botsNewerAgents', ${q(newer)});
     INSERT INTO profile_state_automation_runs VALUES ('r1', ${q({ chatSessionId: 'auto-new-run' })});
     INSERT INTO profile_state_automation_runs VALUES ('r2', ${q({ chatSessionId: 'main-alpha' })});`,
  )
  const group = {
    id: 'g1',
    name: '示例群',
    folderWorkspaceId: 'ws-group-team',
    members: [
      { botId: 'b1', sessionId: 'bot-group-member-g1' },
      { botId: 'b2', sessionId: 'bot-group-member-g1-other' },
    ],
    threads: [{ id: 't1', title: '示例历史标签', members: [], formerSessionIds: ['group-thread-member', 'former-thread-member'] }],
  }
  sqlite(
    join(dir, 'orchestration.db'),
    `CREATE TABLE bot_groups (id TEXT PRIMARY KEY, record TEXT);
     CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, assignee_orca_session_id TEXT);
     INSERT INTO bot_groups VALUES ('g1', ${q(group)});
     INSERT INTO dispatch_contexts VALUES ('d1', 'worker-in-bot');
     INSERT INTO dispatch_contexts VALUES ('d2', 'worker-in-project');`,
  )
  writeFileSync(
    join(dir, 'bot-look-around.json'),
    JSON.stringify({ bots: { b1: { runs: [{ sessionId: 'look-1' }], pastSessionIds: [], tidyUp: { runs: [{ sessionId: 'tidy-1' }] } } } }),
  )

  const out = execFileSync('python3', ['-c', PY_LIST_SESSIONS_SCRIPT, dir]).toString()
  payload = JSON.parse(out)
})

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('Bot session classification from Orca bookkeeping', () => {
  it('keeps Bot main chats (current and replaced) and side chats with their Bot name', () => {
    const parents = new Map<string, any>(payload.parents.map((p: any) => [p.orcaSessionId, p]))
    assert.equal(parents.get('main-alpha')?.botName, '示例 Bot 甲')
    assert.equal(parents.get('old-main-alpha')?.botName, '示例 Bot 甲')
    assert.equal(parents.get('side-alpha')?.botName, '示例 Bot 甲')
    assert.equal(parents.get('main-beta')?.botName, '示例 Bot 乙')
    assert.equal(payload.botSessions['native-main-alpha'], '示例 Bot 甲')
    assert.equal(parents.get('normal-1')?.botName, null)
  })

  it('keeps a main chat even when a "runs in chat" automation reused it', () => {
    assert.ok(!payload.excludedSessionIds.includes('main-alpha'))
  })

  it('still excludes group members, Look around, Tidy-up, automation runs, Bot workers and deleted Bots', () => {
    const parentIds = new Set(payload.parents.map((p: any) => p.orcaSessionId))
    for (const id of [
      'bot-group-member-g1',
      'bot-group-member-g1-other',
      'group-thread-member',
      'former-thread-member',
      'look-1',
      'look-old',
      'tidy-1',
      'auto-new-run',
      'worker-in-bot',
      'flagged-auto',
      'orphan-bot',
    ]) {
      assert.ok(!parentIds.has(id), `${id} must not be listed`)
      assert.ok(payload.excludedSessionIds.includes(id), `${id} must be excluded`)
      assert.equal(payload.botSessions[id], undefined)
    }
  })

  it('collects current and former members under exactly one room and one closed label', () => {
    const [room, thread] = payload.groupRooms
    assert.equal(payload.groupRooms.length, 2)
    assert.equal(room.title, '示例群')
    assert.equal(room.threadId, null)
    assert.equal(room.candidates.length, 2)
    assert.ok(room.aliases.includes('native-bot-group-member-g1-other'))
    assert.equal(thread.groupId, room.groupId)
    assert.equal(thread.title, '示例历史标签')
    assert.equal(thread.threadId, 't1')
    assert.ok(thread.aliases.includes('native-former-thread-member'))
    const former = thread.candidates.find((c: any) => c.orcaSessionId === 'former-thread-member')
    assert.equal(former.botName, '示例 Bot 乙', 'a replaced member is named through its own workspace')
    assert.ok(!room.aliases.includes('native-former-thread-member'))
  })

  it('leaves ordinary project sessions untouched, including workers in project worktrees', () => {
    const parentIds = new Set(payload.parents.map((p: any) => p.orcaSessionId))
    assert.ok(parentIds.has('normal-1'))
    assert.ok(parentIds.has('worker-in-project'))
    assert.ok(!payload.excludedWorkspaces.includes(PROJECT_WS))
  })

  it('hides other rows in Bot, group and deleted-Bot workspaces', () => {
    for (const ws of [BOT_A_WS, BOT_B_WS, GROUP_WS, DELETED_BOT_WS]) {
      assert.ok(payload.excludedWorkspaces.includes(ws), ws)
    }
  })
})

describe('allowedBotSessionIds', () => {
  const allowed = new Map([['bot-chat-1', '示例 Bot 甲']])

  it('lets an attributed Bot chat through workspace, id and Bot path exclusions', () => {
    assert.equal(
      isExcludedSessionSource({
        sessionId: 'bot-chat-1',
        workspaceId: BOT_A_WS,
        cwd: '/home/dev/.orca/bots/alpha',
        messageCount: 6,
        excludedSessionIds: new Set(['bot-chat-1']),
        excludedWorkspaceIds: new Set([BOT_A_WS]),
        allowedBotSessionIds: allowed,
      }),
      false,
    )
  })

  it('never lets group member sessions, empty stubs or temp probes through', () => {
    assert.equal(
      isExcludedSessionSource({ sessionId: 'bot-group-member-x', allowedBotSessionIds: new Set(['bot-group-member-x']) }),
      true,
    )
    assert.equal(isExcludedSessionSource({ sessionId: 'bot-chat-1', messageCount: 0, allowedBotSessionIds: allowed }), true)
    assert.equal(isExcludedSessionSource({ sessionId: 'bot-chat-1', cwd: '/tmp/probe', allowedBotSessionIds: allowed }), true)
  })

  it('without the allow list a Bot path is still excluded', () => {
    assert.equal(
      isExcludedSessionSource({ sessionId: 'other', cwd: '/home/dev/.orca/bots/alpha', messageCount: 4 }),
      true,
    )
  })

  it('mergeCompleteAndCliSessions keeps attributed Bot chats in history', () => {
    const botChat: SessionRecord = {
      favoriteId: 'local::claude::bot-chat-1',
      hostKey: 'local',
      hostLabel: '本机',
      envSelector: null,
      sessionId: 'bot-chat-1',
      orcaSessionId: 'bot-chat-1',
      terminalId: null,
      sourceKind: 'history',
      agent: 'claude',
      title: '示例主聊天 Alpha',
      workspaceId: BOT_A_WS,
      workspaceName: '示例 Bot 甲',
      botName: '示例 Bot 甲',
      cwd: '/home/dev/.orca/bots/alpha',
      branch: null,
      snippet: null,
      state: 'history',
      running: false,
      messageCount: 6,
      turnCount: 3,
      updatedAt: 1,
    }
    const exW = new Set([BOT_A_WS])
    assert.equal(mergeCompleteAndCliSessions([botChat], [], [], new Map(), new Set(), exW).length, 0)
    const kept = mergeCompleteAndCliSessions([botChat], [], [], new Map(), new Set(), exW, allowed)
    assert.equal(kept.length, 1)
    assert.equal(kept[0].botName, '示例 Bot 甲')
  })
})

describe('A read that misses part of Orca\'s records', () => {
  it('says which part it could not open', () => {
    assert.deepEqual(payload.problems, [])
    const broken = mkdtempSync(join(tmpdir(), 'orca-broken-'))
    try {
      cpSync(dir, broken, { recursive: true })
      const profiles = join(broken, 'profiles')
      for (const p of readdirSync(profiles)) writeFileSync(join(profiles, p, 'profile-state.db'), 'not a database, not a database')
      const out = JSON.parse(execFileSync('python3', ['-c', PY_LIST_SESSIONS_SCRIPT, broken]).toString())
      assert.equal(out.ok, true)
      assert.match(out.problems.join(), /^bots: DatabaseError/)
      assert.deepEqual(out.botSessions, {})
    } finally {
      rmSync(broken, { recursive: true, force: true })
    }
  })

  it('still reads a database Orca has closed (write-ahead log on, no -wal or -shm file)', () => {
    const closed = mkdtempSync(join(tmpdir(), 'orca-closed-'))
    try {
      cpSync(dir, closed, { recursive: true })
      const toWal = [
        'import sqlite3, sys, glob, os',
        'for p in glob.glob(sys.argv[1] + "/profiles/*/profile-state.db"):',
        '    c = sqlite3.connect(p); c.execute("PRAGMA journal_mode=WAL"); c.close()',
        '    for x in ("-wal", "-shm"):',
        '        if os.path.exists(p + x): os.remove(p + x)',
      ].join('\n')
      execFileSync('python3', ['-c', toWal, closed])
      const out = JSON.parse(execFileSync('python3', ['-c', PY_LIST_SESSIONS_SCRIPT, closed]).toString())
      assert.deepEqual(out.problems, [])
      assert.deepEqual(out.botSessions, payload.botSessions)
      assert.ok(Object.keys(out.botSessions).length > 0)
    } finally {
      rmSync(closed, { recursive: true, force: true })
    }
  })

  it('is replaced by the last complete read, but not for ever', () => {
    const store = (bots: string[], problems: string[] = [], ok = true): HostStoreLoadResult => ({
      ok, sessions: [], nativeIdToParent: new Map(), excludedSessionIds: new Set(), excludedWorkspaceIds: new Set(),
      nonResumableIds: new Set(), botSessionNames: new Map(bots.map((b) => [b, b])), searchFilesBySid: new Map(), problems,
    })
    const good = store(['main-alpha'])
    const last = { result: good, at: 1_000 }
    assert.deepEqual(preferCompleteStore(good, undefined, 1_000), { result: good, complete: true, reason: null })
    const busy = store([], ['bots: OperationalError: database is locked'])
    assert.equal(preferCompleteStore(busy, last, 60_000).result, good)
    assert.equal(preferCompleteStore(busy, last, 60_000).complete, false)
    assert.equal(preferCompleteStore(busy, last, 1_000_000).result, busy)
    assert.equal(preferCompleteStore(busy, undefined).result, busy)
    // All Bots gone at once without an error is just as suspicious.
    assert.equal(preferCompleteStore(store([]), last, 60_000).result, good)
    // A remote host that is simply offline stays offline.
    const offline = store([], [], false)
    assert.deepEqual(preferCompleteStore(offline, last, 60_000), { result: offline, complete: false, reason: null })
    // A host without Bots is complete as it is.
    assert.equal(preferCompleteStore(store([]), { result: store([]), at: 1 }, 2).complete, true)
  })
})
