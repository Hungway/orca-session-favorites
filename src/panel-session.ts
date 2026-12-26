import type { SessionRecord } from './types.ts'

// Orca validates worker replies as JSON. Keep optional metadata explicit and omit internal aliases.
export function toPanelSession(s: SessionRecord): SessionRecord {
  return {
    favoriteId: s.favoriteId,
    hostKey: s.hostKey,
    hostLabel: s.hostLabel,
    envSelector: s.envSelector,
    sessionId: s.sessionId,
    orcaSessionId: s.orcaSessionId,
    resumableSessionId: s.resumableSessionId ?? null,
    terminalId: s.terminalId,
    sourceKind: s.sourceKind,
    agent: s.agent,
    title: s.title,
    workspaceId: s.workspaceId,
    workspaceName: s.workspaceName,
    botName: s.botName ?? null,
    groupBotNames: s.groupBotNames ?? null,
    cwd: s.cwd,
    branch: s.branch,
    snippet: s.snippet && s.snippet.length > 100 ? `${s.snippet.slice(0, 100)}…` : s.snippet,
    state: s.state,
    running: s.running,
    messageCount: s.messageCount,
    turnCount: s.turnCount ?? null,
    createdAt: s.createdAt ?? null,
    updatedAt: s.updatedAt,
  }
}
