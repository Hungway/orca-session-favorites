import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  buildFavoriteId,
  cleanSnippet,
  cleanTitle,
  resolveDesktopWorkspaceId,
} from './model.ts'
import type {
  HostInfo,
  SessionRecord,
  TranscriptMessage,
  WorkspaceSnapshot,
} from './types.ts'

export function resolveLocalAgentDomainDbPath(): string {
  return join(homedir(), 'Library', 'Application Support', 'orca', 'agent-session-domain.db')
}

function runSqliteJson<T>(dbPath: string, sql: string, timeoutMs = 8000): Promise<T[]> {
  return new Promise((resolve) => {
    if (!existsSync(dbPath)) {
      resolve([])
      return
    }
    execFile(
      'sqlite3',
      ['-readonly', '-json', dbPath, sql],
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve([])
          return
        }
        const text = (stdout || '').trim()
        if (!text) {
          resolve([])
          return
        }
        try {
          const parsed = JSON.parse(text)
          resolve(Array.isArray(parsed) ? (parsed as T[]) : [])
        } catch {
          resolve([])
        }
      },
    )
  })
}

export function extractTextFromJournalPayload(payloadJson: string | null | undefined): string {
  if (!payloadJson) return ''
  try {
    const parsed = JSON.parse(payloadJson)
    const blocks = parsed?.body?.blocks
    if (Array.isArray(blocks)) {
      const parts: string[] = []
      for (const b of blocks) {
        if (b && typeof b.text === 'string' && b.text.trim()) {
          parts.push(b.text.trim())
        }
      }
      if (parts.length > 0) return parts.join('\n')
    }
    if (typeof parsed?.body?.text === 'string') return parsed.body.text.trim()
  } catch {
    // ignore malformed payload
  }
  return ''
}

export function extractNativeIdsFromChain(chainJson: string | null | undefined): string[] {
  if (!chainJson) return []
  try {
    const chain = JSON.parse(chainJson)
    if (!Array.isArray(chain)) return []
    const ids: string[] = []
    const seen = new Set<string>()
    for (const link of chain) {
      const handle = link?.handle
      if (!handle || typeof handle !== 'object') continue
      for (const key of ['nativeId', 'sessionId', 'threadId'] as const) {
        const val = handle[key]
        if (typeof val === 'string' && val.trim() && !seen.has(val.trim())) {
          seen.add(val.trim())
          ids.push(val.trim())
        }
      }
    }
    return ids
  } catch {
    return []
  }
}

interface RawJournalSessionRow {
  session_id: string
  provider: string | null
  conversation_name: string | null
  provider_title: string | null
  workspace_id: string | null
  updated_at: number | null
  created_at: number | null
  adopted_native_id: string | null
  chain_json: string | null
  user_turns: number | null
  msg_count: number | null
  first_user_payload: string | null
  last_msg_payload: string | null
}

export interface LocalJournalLoadResult {
  sessions: SessionRecord[]
  /** Maps any provider nativeId in any providerHandleChain to its parent complete session */
  nativeIdToParent: Map<string, SessionRecord>
}

export async function loadLocalCompleteConversations(
  localHost: HostInfo,
  workspaces: WorkspaceSnapshot[],
  dbPath = resolveLocalAgentDomainDbPath(),
): Promise<LocalJournalLoadResult> {
  const sql = `
    WITH msg_stats AS (
      SELECT
        session_id,
        SUM(CASE WHEN message_role = 'user' THEN 1 ELSE 0 END) AS user_turns,
        COUNT(*) AS msg_count,
        MIN(CASE WHEN message_role = 'user' THEN printf('%010d:%06d:%06d', sequence, sequence_index, ordinal) END) AS first_user_pos,
        MAX(printf('%010d:%06d:%06d', sequence, sequence_index, ordinal)) AS last_msg_pos
      FROM journal_items
      WHERE hidden = 0
        AND subagent_row = 0
        AND kind = 'message'
        AND message_role IN ('user', 'assistant')
      GROUP BY session_id
    )
    SELECT
      r.session_id,
      json_extract(r.record_json, '$.provider') AS provider,
      json_extract(r.record_json, '$.conversationName') AS conversation_name,
      json_extract(r.record_json, '$.providerConversationTitle') AS provider_title,
      json_extract(r.record_json, '$.location.workspaceId') AS workspace_id,
      json_extract(r.record_json, '$.updatedAt') AS updated_at,
      json_extract(r.record_json, '$.createdAt') AS created_at,
      r.adopted_native_id,
      json_extract(r.record_json, '$.providerHandleChain') AS chain_json,
      ms.user_turns,
      ms.msg_count,
      (
        SELECT j.payload_json
        FROM journal_items j
        WHERE j.session_id = r.session_id
          AND j.hidden = 0 AND j.subagent_row = 0 AND j.kind = 'message' AND j.message_role = 'user'
          AND printf('%010d:%06d:%06d', j.sequence, j.sequence_index, j.ordinal) = ms.first_user_pos
        LIMIT 1
      ) AS first_user_payload,
      (
        SELECT j.payload_json
        FROM journal_items j
        WHERE j.session_id = r.session_id
          AND j.hidden = 0 AND j.subagent_row = 0 AND j.kind = 'message' AND j.message_role IN ('user', 'assistant')
          AND printf('%010d:%06d:%06d', j.sequence, j.sequence_index, j.ordinal) = ms.last_msg_pos
        LIMIT 1
      ) AS last_msg_payload
    FROM agent_session_records r
    JOIN msg_stats ms ON ms.session_id = r.session_id
    WHERE r.session_id NOT LIKE 'bot-group-member-%'
      AND COALESCE(json_extract(r.record_json, '$.location.executionHostId'), 'local') = 'local'
      AND ms.msg_count > 0
    ORDER BY COALESCE(json_extract(r.record_json, '$.updatedAt'), json_extract(r.record_json, '$.createdAt'), 0) DESC;
  `

  const rows = await runSqliteJson<RawJournalSessionRow>(dbPath, sql, 9000)
  const sessions: SessionRecord[] = []
  const nativeIdToParent = new Map<string, SessionRecord>()

  for (const row of rows) {
    if (!row.session_id) continue
    const agent = (row.provider || 'agent').toLowerCase()
    const chainIds = extractNativeIdsFromChain(row.chain_json)
    const latestNativeId =
      (row.adopted_native_id && row.adopted_native_id.trim()) ||
      chainIds[chainIds.length - 1] ||
      null

    const firstUserText = extractTextFromJournalPayload(row.first_user_payload)
    const lastMsgText = extractTextFromJournalPayload(row.last_msg_payload)

    const matchedWs = resolveDesktopWorkspaceId(
      workspaces,
      localHost.key,
      row.workspace_id,
      null,
      null,
    )

    const rawName = (row.conversation_name || '').trim()
    const rawProviderTitle = (row.provider_title || '').trim()
    const usableFirstUser =
      firstUserText && !firstUserText.startsWith('Orca: you were just created')
        ? firstUserText
        : ''
    const preferredTitle =
      rawName && rawName.toLowerCase() !== 'home'
        ? rawName
        : rawProviderTitle && rawProviderTitle.toLowerCase() !== 'home'
          ? rawProviderTitle
          : usableFirstUser || matchedWs?.name || rawName || `${agent} 会话`

    const record: SessionRecord = {
      favoriteId: buildFavoriteId(localHost.key, agent, row.session_id),
      hostKey: localHost.key,
      hostLabel: localHost.label,
      envSelector: null,
      sessionId: row.session_id,
      orcaSessionId: row.session_id,
      resumableSessionId: latestNativeId,
      chainIds,
      terminalId: null,
      sourceKind: 'history',
      agent,
      title: cleanTitle(preferredTitle, `${agent} 会话`),
      workspaceId: matchedWs?.id ?? row.workspace_id ?? null,
      workspaceName: matchedWs?.name ?? null,
      cwd: matchedWs?.path ?? null,
      branch: matchedWs?.branch ?? null,
      snippet: cleanSnippet(lastMsgText || firstUserText),
      state: 'history',
      running: false,
      messageCount: typeof row.msg_count === 'number' ? row.msg_count : null,
      turnCount: typeof row.user_turns === 'number' ? row.user_turns : null,
      updatedAt:
        typeof row.updated_at === 'number' && Number.isFinite(row.updated_at)
          ? row.updated_at
          : typeof row.created_at === 'number' && Number.isFinite(row.created_at)
            ? row.created_at
            : 0,
    }

    sessions.push(record)
    nativeIdToParent.set(row.session_id, record)
    for (const nid of chainIds) {
      nativeIdToParent.set(nid, record)
    }
    if (latestNativeId) {
      nativeIdToParent.set(latestNativeId, record)
    }
  }

  return { sessions, nativeIdToParent }
}

interface RawJournalMessageRow {
  message_role: string
  payload_json: string
}

export async function readLocalJournalTranscript(
  orcaSessionId: string,
  dbPath = resolveLocalAgentDomainDbPath(),
): Promise<TranscriptMessage[]> {
  // Strict UUID / safe id check before embedding in SQL literal
  if (!/^[A-Za-z0-9._:-]{6,128}$/.test(orcaSessionId)) return []
  const escaped = orcaSessionId.replace(/'/g, "''")
  const sql = `
    SELECT message_role, payload_json
    FROM journal_items
    WHERE session_id = '${escaped}'
      AND hidden = 0
      AND subagent_row = 0
      AND kind = 'message'
      AND message_role IN ('user', 'assistant')
    ORDER BY sequence ASC, sequence_index ASC, ordinal ASC;
  `
  const rows = await runSqliteJson<RawJournalMessageRow>(dbPath, sql, 6000)
  const out: TranscriptMessage[] = []
  for (const row of rows) {
    if (row.message_role !== 'user' && row.message_role !== 'assistant') continue
    const text = extractTextFromJournalPayload(row.payload_json)
    if (!text) continue
    out.push({ role: row.message_role, text })
  }
  return out
}
