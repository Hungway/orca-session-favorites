import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  buildFavoriteId,
  cleanSnippet,
  cleanTitle,
  deduplicateCompleteSessions,
  isExcludedSessionSource,
  resolveDesktopWorkspaceId,
  groupHistorySessionId,
} from './model.ts'
import type {
  HostInfo,
  SessionRecord,
  TranscriptMessage,
  WorkspaceSnapshot,
} from './types.ts'

export function resolveLocalOrcaDataDir(): string {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'orca')
  }
  const xdg = join(homedir(), '.orca')
  return existsSync(xdg) ? xdg : join(homedir(), '.config', 'orca')
}

export function resolveSshAliasForHost(hostName: string): string | null {
  const sshConfigPath = join(homedir(), '.ssh', 'config')
  if (!existsSync(sshConfigPath)) return null
  try {
    const text = readFileSync(sshConfigPath, 'utf8')
    const target = hostName.trim().toLowerCase()
    if (!target) return null
    const aliases: string[] = []
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*Host\s+(.+)$/i)
      if (!m) continue
      for (const token of m[1].trim().split(/\s+/)) {
        if (!token || token.includes('*') || token.includes('?')) continue
        aliases.push(token)
      }
    }
    const exact = aliases.find((a) => a.toLowerCase() === target)
    if (exact) return exact
    const prefix = aliases.find(
      (a) => a.toLowerCase().startsWith(target + '-') || target.startsWith(a.toLowerCase() + '-'),
    )
    return prefix ?? null
  } catch {
    return null
  }
}

export const PY_LIST_SESSIONS_SCRIPT = String.raw`
import os, sys, json, sqlite3, time

def pick_orca_dir(override):
    if override and os.path.isdir(override):
        return override
    candidates = [
        os.path.expanduser("~/Library/Application Support/orca"),
        os.path.expanduser("~/.orca"),
        os.path.expanduser("~/.config/orca"),
        os.path.expanduser("~/.local/share/orca"),
    ]
    for c in candidates:
        if os.path.exists(os.path.join(c, "ai-vault", "session-search.sqlite")):
            return c
    for c in candidates:
        if os.path.exists(os.path.join(c, "agent-session-domain.db")):
            return c
    return ""

base = pick_orca_dir(sys.argv[1] if len(sys.argv) > 1 else "")
if not base:
    print(json.dumps({"ok": False, "sessions": [], "chainMap": {}}))
    sys.exit(0)

domain_db = os.path.join(base, "agent-session-domain.db")
search_db = os.path.join(base, "ai-vault", "session-search.sqlite")

parents = {}
chain_map = {}
excluded_workspaces = set()
excluded_session_ids = set()
bot_sessions = {}
group_members = {}

LOOK_AROUND_MARK = "Look around: find what is waiting on your owner"
TIDY_UP_MARK = "Tidy-up: tidy your memory"

def ro_connect(path):
    uri_path = path.replace("%", "%25").replace(" ", "%20").replace("?", "%3F").replace("#", "%23")
    con = sqlite3.connect("file:" + uri_path + "?mode=ro", uri=True, timeout=3.0)
    try:
        con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        return con
    except sqlite3.OperationalError:
        con.close()
        wal = path + "-wal"
        if os.path.exists(wal) and os.path.getsize(wal) > 0:
            raise
        # Orca closes some of its databases between uses. SQLite then refuses a plain read-only open
        # (it may not create the -shm file), although the main file holds everything.
        return sqlite3.connect("file:" + uri_path + "?mode=ro&immutable=1", uri=True, timeout=3.0)

# Reads that failed. Transient read errors go to problems so the caller keeps its last complete list;
# missing tables/columns go to schema_errors so compatibility health can report the broken part.
problems = []
schema_errors = []
started = time.time()

def is_schema_error(e):
    low = str(e).lower()
    return "no such table" in low or "no such column" in low

def note(part, e):
    text = str(e)
    if is_schema_error(e):
        schema_errors.append({"part": part, "detail": text[:160]})
    else:
        problems.append(part + ": " + type(e).__name__ + ": " + text[:160])

def load_bot_context(base_dir):
    """Read Orca's own Bot bookkeeping (read-only) so each Bot session can be classified by source."""
    ctx = {
        "ws_to_bot": {},      # "folder:<id>" -> bot name
        "group_ws": set(),    # group chat folder workspaces
        "main_chats": set(),  # each bot's current main chat
        "group_sids": set(),  # every group member session, current and former
        "rooms": [],
        "bot_names": {},
        "look_tidy": set(),   # Look around and Tidy-up runs Orca tracks
        "auto_runs": set(),   # automation run sessions
        "workers": set(),     # orchestration worker sessions
    }
    profiles_dir = os.path.join(base_dir, "profiles")
    if os.path.isdir(profiles_dir):
        for name in sorted(os.listdir(profiles_dir)):
            ppath = os.path.join(profiles_dir, name, "profile-state.db")
            if not os.path.exists(ppath):
                continue
            for attempt in range(3):
                try:
                    pcon = ro_connect(ppath)
                    for domain in ("bots", "botsNewerAgents"):
                        row = pcon.execute("SELECT payload FROM profile_state_documents WHERE domain=?", (domain,)).fetchone()
                        if not row:
                            continue
                        for b in json.loads(row[0]) or []:
                            if not isinstance(b, dict):
                                continue
                            fw = b.get("folderWorkspaceId")
                            bname = b.get("name") if isinstance(b.get("name"), str) else ""
                            if isinstance(fw, str) and fw and bname.strip():
                                ctx["ws_to_bot"]["folder:" + fw] = bname.strip()
                            if isinstance(b.get("id"), str) and bname.strip():
                                ctx["bot_names"][b["id"]] = bname.strip()
                            if isinstance(b.get("chatSessionId"), str) and b["chatSessionId"]:
                                ctx["main_chats"].add(b["chatSessionId"])
                    try:
                        for (payload,) in pcon.execute("SELECT payload FROM profile_state_automation_runs"):
                            run = json.loads(payload)
                            for k in ("chatSessionId", "terminalSessionId"):
                                v = run.get(k)
                                if isinstance(v, str) and v:
                                    ctx["auto_runs"].add(v)
                    except Exception as e:
                        note("automation runs", e)
                    pcon.close()
                    break
                except Exception as e:
                    if is_schema_error(e) or attempt == 2 or time.time() - started > 4:
                        note("bots", e)
                        break
                    time.sleep(0.3)
    odb = os.path.join(base_dir, "orchestration.db")
    if os.path.exists(odb):
        try:
            ocon = ro_connect(odb)
            try:
                for (rec,) in ocon.execute("SELECT record FROM bot_groups"):
                    g = json.loads(rec)
                    fw = g.get("folderWorkspaceId")
                    if isinstance(fw, str) and fw:
                        ctx["group_ws"].add("folder:" + fw)
                    for room in [g] + (g.get("threads") or []):
                        members = {
                            m["sessionId"]: ctx["bot_names"].get(m.get("botId"))
                            for m in (room.get("members") or [])
                            if isinstance(m, dict) and isinstance(m.get("sessionId"), str)
                        }
                        for sid in room.get("formerSessionIds") or []:
                            if isinstance(sid, str) and sid:
                                members.setdefault(sid, None)
                        ctx["group_sids"].update(members)
                        if g.get("id") and room.get("id"):
                            ctx["rooms"].append({
                                "groupId": g["id"],
                                "threadId": None if room is g else room["id"],
                                "title": g.get("name") if room is g else (room.get("title") or "新标签"),
                                "groupName": g.get("name"),
                                "workspaceId": "folder:" + fw if isinstance(fw, str) and fw else None,
                                "members": members,
                            })
            except Exception as e:
                note("groups", e)
            try:
                for (v,) in ocon.execute("SELECT assignee_orca_session_id FROM dispatch_contexts WHERE assignee_orca_session_id IS NOT NULL"):
                    if isinstance(v, str) and v:
                        ctx["workers"].add(v)
            except Exception as e:
                note("workers", e)
            ocon.close()
        except Exception as e:
            note("groups", e)
    try:
        with open(os.path.join(base_dir, "bot-look-around.json"), "r", encoding="utf-8") as fh:
            la = json.load(fh)
        for b in (la.get("bots") or {}).values():
            for part in (b, b.get("tidyUp") or {}):
                for r in part.get("runs") or []:
                    v = (r or {}).get("sessionId")
                    if isinstance(v, str) and v:
                        ctx["look_tidy"].add(v)
                for v in part.get("pastSessionIds") or []:
                    if isinstance(v, str) and v:
                        ctx["look_tidy"].add(v)
    except Exception:
        pass
    return ctx

bot_ctx = load_bot_context(base)

def is_look_or_tidy(sid, r):
    if sid in bot_ctx["look_tidy"]:
        return True
    name = r.get("conversationName") if isinstance(r.get("conversationName"), str) else ""
    prompt = (r.get("lastTurn") or {}).get("prompt") or ""
    if not isinstance(prompt, str):
        prompt = ""
    return (name == "Look around" and LOOK_AROUND_MARK in prompt) or (name == "Tidy-up" and TIDY_UP_MARK in prompt)

def is_botish(r):
    launch_dir = r.get("launchDirectory") if isinstance(r.get("launchDirectory"), str) else ""
    return "/.orca/bots/" in launch_dir or bool(r.get("instructionsKey")) or bool(r.get("botContextKeys"))

def classify_bot_record(sid, r, ws_id):
    """Returns (excluded, bot_name). Bot main chats (current and replaced) and side chats are kept;
    group member sessions, Look around, Tidy-up, automation runs and workers stay excluded."""
    bot_name = bot_ctx["ws_to_bot"].get(ws_id)
    is_group = (
        sid.startswith("bot-group-member-")
        or sid.startswith("bot-group-thread-")
        or sid in bot_ctx["group_sids"]
        or (ws_id and ws_id in bot_ctx["group_ws"])
    )
    if is_group or is_look_or_tidy(sid, r):
        return True, None
    if r.get("automationId") or r.get("automationRunId"):
        return True, None
    if sid in bot_ctx["auto_runs"] and sid not in bot_ctx["main_chats"]:
        return True, None
    if bot_name:
        if sid in bot_ctx["workers"]:
            return True, None
        return False, bot_name
    # Bot-shaped records whose Bot no longer exists cannot be attributed, so they stay hidden.
    return is_botish(r), None

if os.path.exists(domain_db):
    try:
        dcon = ro_connect(domain_db)
        turn_stats = {}
        try:
            for sid, ut, mc in dcon.execute("""
                SELECT session_id,
                       SUM(CASE WHEN message_role='user' THEN 1 ELSE 0 END),
                       COUNT(*)
                FROM journal_items
                WHERE hidden=0 AND subagent_row=0 AND kind='message'
                  AND message_role IN ('user','assistant')
                GROUP BY session_id
            """):
                turn_stats[sid] = (ut or 0, mc or 0)
        except Exception as e:
            note("journal", e)

        raw_domain_rows = []
        for sid, rj, adopted in dcon.execute("SELECT session_id, record_json, adopted_native_id FROM agent_session_records"):
            try:
                r = json.loads(rj)
            except Exception:
                continue
            loc = r.get("location") or {}
            if (loc.get("executionHostId") or "local") != "local":
                continue
            ws_id = loc.get("workspaceId") or ""
            is_excluded, bot_name = classify_bot_record(sid, r, ws_id)
            # Workspaces owned by a Bot, a group or a deleted Bot hide their other rows (search-only rows,
            # provider files); the Bot chats kept above are re-allowed by id through botSessions.
            owned_by_bot = bool(bot_ctx["ws_to_bot"].get(ws_id)) or ws_id in bot_ctx["group_ws"] or is_botish(r)
            if ws_id and owned_by_bot:
                excluded_workspaces.add(ws_id)
            raw_domain_rows.append((sid, r, adopted, ws_id, is_excluded, bot_name))

        parsed_domain = []
        for sid, r, adopted, ws_id, is_bot_or_auto, bot_name in raw_domain_rows:
            try:
                chain_ids = []
                seen_c = set()
                for link in (r.get("providerHandleChain") or []):
                    h = (link or {}).get("handle") or {}
                    for k in ("nativeId", "sessionId", "threadId"):
                        v = h.get(k)
                        if isinstance(v, str) and v.strip() and v.strip() not in seen_c:
                            seen_c.add(v.strip())
                            chain_ids.append(v.strip())
                latest_native = (adopted.strip() if isinstance(adopted, str) and adopted.strip() else (chain_ids[-1] if chain_ids else None))

                if is_bot_or_auto or (not bot_name and ws_id and ws_id in excluded_workspaces):
                    if sid in bot_ctx["group_sids"]:
                        ut, mc = turn_stats.get(sid, (0, 0))
                        last_turn = r.get("lastTurn") or {}
                        reply = last_turn.get("reply") or last_turn.get("prompt") or ""
                        group_members[sid] = {
                            "orcaSessionId": sid,
                            "agent": (r.get("provider") or "agent").lower(),
                            "createdAt": r.get("createdAt"),
                            "updatedAt": r.get("updatedAt"),
                            "resumableSessionId": latest_native,
                            "chainIds": chain_ids,
                            "messageCount": mc,
                            "turnCount": ut,
                            "snippet": reply[:160] if isinstance(reply, str) else "",
                            # The group keeps only the session id of a replaced member; its workspace still names the Bot.
                            "botName": bot_ctx["ws_to_bot"].get(ws_id),
                        }
                    excluded_session_ids.add(sid)
                    if latest_native:
                        excluded_session_ids.add(latest_native)
                    for cid in chain_ids:
                        excluded_session_ids.add(cid)
                    continue

                forked_from = r.get("forkedFrom")
                forked_from_sid = forked_from.get("sessionId").strip() if isinstance(forked_from, dict) and isinstance(forked_from.get("sessionId"), str) and forked_from.get("sessionId").strip() else None
                if bot_name:
                    bot_sessions[sid] = bot_name
                    if latest_native:
                        bot_sessions[latest_native] = bot_name
                    for cid in chain_ids:
                        bot_sessions[cid] = bot_name
                parsed_domain.append((sid, r, ws_id, chain_ids, latest_native, forked_from_sid, bot_name))
            except Exception:
                continue

        # Collapse un-started forks (forkedFrom set, no adopted native handle, empty handle chain) into their root parent
        unstarted_fork_target = {}
        all_non_excluded_sids = {sid for sid, *_ in parsed_domain}
        for sid, r, ws_id, chain_ids, latest_native, forked_from_sid, _bot_name in parsed_domain:
            if forked_from_sid and latest_native is None and len(chain_ids) == 0:
                unstarted_fork_target[sid] = forked_from_sid

        def resolve_fork_root(sid):
            cur = sid
            visited = set()
            while cur in unstarted_fork_target and cur not in visited:
                visited.add(cur)
                nxt = unstarted_fork_target[cur]
                if nxt in excluded_session_ids:
                    return None, True
                if nxt not in all_non_excluded_sids:
                    return cur, False
                cur = nxt
            return cur, False

        for sid, r, ws_id, chain_ids, latest_native, forked_from_sid, bot_name in parsed_domain:
            if sid in unstarted_fork_target:
                root_sid, is_excl = resolve_fork_root(sid)
                if is_excl:
                    excluded_session_ids.add(sid)
                    continue
                if root_sid and root_sid != sid:
                    chain_map[sid] = root_sid
                    continue
            try:
                raw_cname = r.get("conversationName")
                cname = raw_cname.strip() if isinstance(raw_cname, str) else ""
                raw_ptitle = r.get("providerConversationTitle")
                if isinstance(raw_ptitle, dict):
                    pt_val = raw_ptitle.get("title")
                    ptitle = pt_val.strip() if isinstance(pt_val, str) else ""
                elif isinstance(raw_ptitle, str):
                    ptitle = raw_ptitle.strip()
                else:
                    ptitle = ""
                best_title = cname if (cname and cname.lower() != "home") else (ptitle if (ptitle and ptitle.lower() != "home") else "")
                ut, mc = turn_stats.get(sid, (0, 0))
                last_turn = r.get("lastTurn") or {}
                snippet_raw = last_turn.get("reply") or last_turn.get("prompt") or ""
                snippet = snippet_raw[:160] if isinstance(snippet_raw, str) else ""
                created_at = r.get("createdAt") or r.get("updatedAt") or 0
                updated_at = r.get("updatedAt") or created_at or 0
                info = {
                    "orcaSessionId": sid,
                    "agent": (r.get("provider") or "agent").lower(),
                    "title": best_title,
                    "workspaceId": ws_id or None,
                    "createdAt": created_at,
                    "updatedAt": updated_at,
                    "resumableSessionId": latest_native,
                    "turnCount": ut,
                    "messageCount": mc,
                    "snippet": snippet,
                    "chainIds": chain_ids,
                    "forkedFromSessionId": forked_from_sid,
                    "botName": bot_name,
                }
                parents[sid] = info
                chain_map[sid] = sid
                for cid in chain_ids:
                    chain_map[cid] = sid
                if latest_native:
                    chain_map[latest_native] = sid
            except Exception:
                continue
        dcon.close()
    except Exception as e:
        note("sessions", e)

search_rows = []
if os.path.exists(search_db):
    try:
        scon = ro_connect(search_db)
        # Fetch latest snippet per session in one lightweight query
        last_snippets = {}
        try:
            for srid, role, utxt, atxt in scon.execute("""
                SELECT m.session_row_id, m.role, substr(f.user_text, 1, 160), substr(f.assistant_text, 1, 160)
                FROM messages m
                JOIN (SELECT session_row_id, MAX(id) AS max_id FROM messages WHERE role IN ('user','assistant') GROUP BY session_row_id) lm
                  ON lm.max_id = m.id
                JOIN messages_fts f ON f.rowid = m.id
            """):
                txt = (atxt if role == "assistant" else utxt) or utxt or atxt or ""
                if txt.strip():
                    last_snippets[srid] = txt.strip()
        except Exception as e:
            note("search messages", e)

        user_turn_counts = {}
        try:
            for srid, cnt in scon.execute("SELECT session_row_id, COUNT(*) FROM messages WHERE role='user' GROUP BY session_row_id"):
                user_turn_counts[srid] = cnt or 0
        except Exception as e:
            note("search messages", e)

        for rid, agent, sid, fp, title, cwd, branch, created_at, updated_at, mc, chash, chcnt in scon.execute("""
            SELECT id, agent, session_id, file_path, title, cwd, branch, created_at, updated_at,
                   message_count, content_hash, content_hash_count
            FROM sessions
            ORDER BY updated_at DESC
        """):
            search_rows.append({
                "rowId": rid,
                "agent": (agent or "agent").lower(),
                "sessionId": sid,
                "filePath": fp,
                "title": title,
                "cwd": cwd,
                "branch": branch,
                "createdAt": created_at,
                "updatedAt": updated_at,
                "messageCount": mc or 0,
                "turnCount": user_turn_counts.get(rid, 0),
                "contentHash": chash or "",
                "contentHashCount": chcnt or 0,
                "snippet": last_snippets.get(rid, ""),
            })
        scon.close()
    except Exception as e:
        note("search index", e)

group_rooms = []
search_by_id = {row["sessionId"]: row for row in reversed(search_rows)}
for room in bot_ctx["rooms"]:
    members = room.pop("members")
    candidates = []
    aliases = set(members)
    for sid, bot_name in members.items():
        record = group_members.get(sid)
        if not record:
            continue
        ids = [sid, record["resumableSessionId"]] + record["chainIds"]
        aliases.update(cid for cid in ids if cid)
        index_rows = [search_by_id[cid] for cid in ids if cid in search_by_id]
        index_rows = [row for row in index_rows if row["messageCount"] > 0]
        if not index_rows and record["messageCount"] <= 0:
            continue
        latest = max(index_rows, key=lambda row: (row["updatedAt"] or ""), default=None)
        candidates.append({**record, "botName": bot_name or record["botName"], "indexRow": latest})
    if candidates:
        group_rooms.append({**room, "candidates": candidates, "aliases": sorted(aliases)})

print(json.dumps({
    "ok": True,
    "parents": list(parents.values()),
    "chainMap": chain_map,
    "searchRows": search_rows,
    "excludedWorkspaces": list(excluded_workspaces),
    "excludedSessionIds": list(excluded_session_ids),
    "botSessions": bot_sessions,
    "groupRooms": group_rooms,
    "problems": problems,
    "schemaErrors": schema_errors,
}, ensure_ascii=False))
`

const PY_READ_TRANSCRIPT_SCRIPT = String.raw`
import os, sys, json, sqlite3

def pick_orca_dir(override):
    if override and os.path.isdir(override):
        return override
    for c in (
        os.path.expanduser("~/Library/Application Support/orca"),
        os.path.expanduser("~/.orca"),
        os.path.expanduser("~/.config/orca"),
        os.path.expanduser("~/.local/share/orca"),
    ):
        if os.path.exists(os.path.join(c, "ai-vault", "session-search.sqlite")) or os.path.exists(os.path.join(c, "agent-session-domain.db")):
            return c
    return ""

orca_sid = sys.argv[1] if len(sys.argv) > 1 else ""
native_sid = sys.argv[2] if len(sys.argv) > 2 else ""
base = pick_orca_dir(sys.argv[3] if len(sys.argv) > 3 else "")

messages = []
cwd = None
branch = None

def extract_blocks(pj):
    try:
        p = json.loads(pj)
        blocks = (p.get("body") or {}).get("blocks")
        if isinstance(blocks, list):
            parts = [b.get("text", "").strip() for b in blocks if isinstance(b, dict) and isinstance(b.get("text"), str) and b.get("text").strip()]
            if parts:
                return "\n".join(parts)
        txt = (p.get("body") or {}).get("text")
        if isinstance(txt, str):
            return txt.strip()
    except Exception:
        pass
    return ""

def ro_connect(path):
    uri_path = path.replace("%", "%25").replace(" ", "%20").replace("?", "%3F").replace("#", "%23")
    con = sqlite3.connect("file:" + uri_path + "?mode=ro", uri=True, timeout=3.0)
    try:
        con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        return con
    except sqlite3.OperationalError:
        con.close()
        wal = path + "-wal"
        if os.path.exists(wal) and os.path.getsize(wal) > 0:
            raise
        return sqlite3.connect("file:" + uri_path + "?mode=ro&immutable=1", uri=True, timeout=3.0)

# 1. Try complete Orca journal first (full multi-turn timeline across handle rotations)
domain_db = os.path.join(base, "agent-session-domain.db") if base else ""
if orca_sid and domain_db and os.path.exists(domain_db):
    try:
        dcon = ro_connect(domain_db)
        for role, pj in dcon.execute("""
            SELECT message_role, payload_json
            FROM journal_items
            WHERE session_id = ? AND hidden = 0 AND subagent_row = 0
              AND kind = 'message' AND message_role IN ('user', 'assistant')
            ORDER BY sequence ASC, sequence_index ASC, ordinal ASC
        """, (orca_sid,)):
            txt = extract_blocks(pj)
            if txt:
                messages.append({"role": role, "text": txt})
        dcon.close()
    except Exception:
        pass

# 2. Fallback / supplement from session-search.sqlite (works for standalone CLI sessions on local and remote hosts)
search_db = os.path.join(base, "ai-vault", "session-search.sqlite") if base else ""
if search_db and os.path.exists(search_db):
    try:
        scon = ro_connect(search_db)
        candidates = [x for x in (native_sid, orca_sid) if x]
        row = None
        for cid in candidates:
            row = scon.execute("""
                SELECT id, cwd, branch
                FROM sessions
                WHERE session_id = ?
                ORDER BY message_count DESC, updated_at DESC
                LIMIT 1
            """, (cid,)).fetchone()
            if row:
                break
        if row:
            srid, scwd, sbranch = row
            cwd = scwd
            branch = sbranch
            if not messages:
                for role, utxt, atxt in scon.execute("""
                    SELECT m.role, f.user_text, f.assistant_text
                    FROM messages m
                    JOIN messages_fts f ON f.rowid = m.id
                    WHERE m.session_row_id = ? AND m.role IN ('user', 'assistant')
                    ORDER BY m.id ASC
                """, (srid,)):
                    txt = (atxt if role == "assistant" else utxt) or utxt or atxt or ""
                    if txt.strip():
                        messages.append({"role": role, "text": txt.strip()})
        scon.close()
    except Exception:
        pass

print(json.dumps({
    "ok": True,
    "messages": messages,
    "cwd": cwd,
    "branch": branch,
}, ensure_ascii=False))
`

export function runPythonScript(
  script: string,
  args: string[],
  sshAlias: string | null,
  timeoutMs = 9000,
): Promise<{ ok: boolean; stdout: string; error?: string }> {
  return new Promise((resolve) => {
    const cmd = sshAlias ? 'ssh' : 'python3'
    const cmdArgs = sshAlias
      ? ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4', sshAlias, 'python3', '-', ...args]
      : ['-', ...args]

    const child = spawn(cmd, cmdArgs, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      resolve({ ok: false, stdout: '', error: 'timeout' })
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, stdout: '', error: err.message })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0 && stdout.trim()) {
        resolve({ ok: true, stdout: stdout.trim() })
      } else {
        resolve({ ok: false, stdout: '', error: stderr.trim() || `exit ${code}` })
      }
    })
    child.stdin.write(script)
    child.stdin.end()
  })
}

interface RawParentEntry {
  orcaSessionId: string
  agent: string
  title: string
  workspaceId: string | null
  createdAt?: number
  updatedAt: number
  resumableSessionId: string | null
  turnCount: number
  messageCount: number
  snippet: string
  chainIds: string[]
  forkedFromSessionId?: string | null
  botName?: string | null
}

interface RawSearchEntry {
  rowId: number
  agent: string
  sessionId: string
  filePath: string
  title: string
  cwd: string | null
  branch: string | null
  createdAt: string | null
  updatedAt: string | null
  messageCount: number
  turnCount: number
  contentHash: string
  contentHashCount: number
  snippet: string
}

export interface TranscriptFileRef {
  agent: string
  filePath: string
}

export interface HostStoreLoadResult {
  ok: boolean
  sessions: SessionRecord[]
  nativeIdToParent: Map<string, SessionRecord>
  excludedSessionIds: Set<string>
  excludedWorkspaceIds: Set<string>
  nonResumableIds: Set<string>
  /** Bot main chat / side chat ids (Orca id, provider ids) -> owning Bot name */
  botSessionNames: Map<string, string>
  /** Real transcript file paths indexed in session-search.sqlite keyed by session_id */
  searchFilesBySid: Map<string, TranscriptFileRef[]>
  /** Parts of Orca's records this read could not open; the list is incomplete when there are any */
  problems: string[]
  /** Missing tables or columns reported by SQLite ("no such table" / "no such column") */
  schemaErrors?: Array<{ part: string; detail: string }>
}

/** How long the last complete read may stand in for an incomplete one. */
const COMPLETE_STORE_MAX_AGE_MS = 10 * 60_000

/**
 * An incomplete read makes conversations vanish from the list and the totals (without the Bot
 * records, every Bot chat). The last complete read of the same host is used instead, for a while.
 */
export function preferCompleteStore(
  next: HostStoreLoadResult,
  last: { result: HostStoreLoadResult; at: number } | undefined,
  now = Date.now(),
): { result: HostStoreLoadResult; complete: boolean; reason: string | null } {
  const reasons = [...next.problems]
  if (next.ok && next.botSessionNames.size === 0 && (last?.result.botSessionNames.size ?? 0) > 0) {
    reasons.push('no Bot records')
  }
  if (reasons.length === 0) return { result: next, complete: next.ok, reason: null }
  const usable = last !== undefined && now - last.at <= COMPLETE_STORE_MAX_AGE_MS
  return { result: usable ? last.result : next, complete: false, reason: reasons.join('; ') }
}

function parseTimestampMs(raw: string | number | null | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function minPositiveTime(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  const av = typeof a === 'number' && Number.isFinite(a) && a > 0 ? a : null
  const bv = typeof b === 'number' && Number.isFinite(b) && b > 0 ? b : null
  if (av !== null && bv !== null) return Math.min(av, bv)
  return av ?? bv
}

export async function loadCompleteSessionsFromHostStore(
  host: HostInfo,
  workspaces: WorkspaceSnapshot[],
  extraExcludedSessionIds?: ReadonlySet<string>,
  extraExcludedWorkspaceIds?: ReadonlySet<string>,
): Promise<HostStoreLoadResult> {
  const emptyExcludedSessions = new Set<string>(extraExcludedSessionIds)
  const emptyExcludedWorkspaces = new Set<string>(extraExcludedWorkspaceIds)

  const sshAlias = host.kind === 'local' ? null : resolveSshAliasForHost(host.label)
  if (host.kind !== 'local' && !sshAlias) {
    return {
      ok: false,
      sessions: [],
      nativeIdToParent: new Map(),
      excludedSessionIds: emptyExcludedSessions,
      excludedWorkspaceIds: emptyExcludedWorkspaces,
      nonResumableIds: new Set(),
      botSessionNames: new Map(),
      searchFilesBySid: new Map(),
      problems: [],
    }
  }

  const baseArg = host.kind === 'local' ? resolveLocalOrcaDataDir() : ''
  const run = await runPythonScript(PY_LIST_SESSIONS_SCRIPT, [baseArg], sshAlias, 10000)
  if (!run.ok) {
    return {
      ok: false,
      sessions: [],
      nativeIdToParent: new Map(),
      excludedSessionIds: emptyExcludedSessions,
      excludedWorkspaceIds: emptyExcludedWorkspaces,
      nonResumableIds: new Set(),
      botSessionNames: new Map(),
      searchFilesBySid: new Map(),
      problems: host.kind === 'local' ? [`list failed: ${run.error ?? 'unknown'}`] : [],
    }
  }

  let payload: {
    ok?: boolean
    parents?: RawParentEntry[]
    chainMap?: Record<string, string>
    searchRows?: RawSearchEntry[]
    excludedWorkspaces?: string[]
    excludedSessionIds?: string[]
    botSessions?: Record<string, string>
    problems?: string[]
    schemaErrors?: Array<{ part: string; detail: string }>
    groupRooms?: Array<{
      groupId: string
      threadId: string | null
      title: string
      groupName: string
      workspaceId: string | null
      aliases: string[]
      candidates: Array<RawParentEntry & { indexRow: RawSearchEntry | null }>
    }>
  }
  try {
    payload = JSON.parse(run.stdout)
  } catch {
    return {
      ok: false,
      sessions: [],
      nativeIdToParent: new Map(),
      excludedSessionIds: emptyExcludedSessions,
      excludedWorkspaceIds: emptyExcludedWorkspaces,
      nonResumableIds: new Set(),
      botSessionNames: new Map(),
      searchFilesBySid: new Map(),
      problems: ['unreadable list'],
    }
  }
  if (!payload?.ok) {
    return {
      ok: false,
      sessions: [],
      nativeIdToParent: new Map(),
      excludedSessionIds: emptyExcludedSessions,
      excludedWorkspaceIds: emptyExcludedWorkspaces,
      nonResumableIds: new Set(),
      botSessionNames: new Map(),
      searchFilesBySid: new Map(),
      problems: [],
    }
  }

  const excludedSessionIds = new Set<string>(extraExcludedSessionIds)
  for (const id of payload.excludedSessionIds ?? []) {
    if (typeof id === 'string' && id) excludedSessionIds.add(id)
  }
  const excludedWorkspaceIds = new Set<string>(extraExcludedWorkspaceIds)
  for (const wsId of payload.excludedWorkspaces ?? []) {
    if (typeof wsId === 'string' && wsId) excludedWorkspaceIds.add(wsId)
  }
  const botSessionNames = new Map<string, string>()
  for (const [id, name] of Object.entries(payload.botSessions ?? {})) {
    if (id && typeof name === 'string' && name) botSessionNames.set(id, name)
  }

  const parentsById = new Map<string, RawParentEntry>()
  for (const p of payload.parents ?? []) {
    if (!p?.orcaSessionId) continue
    if (
      isExcludedSessionSource({
        sessionId: p.orcaSessionId,
        orcaSessionId: p.orcaSessionId,
        workspaceId: p.workspaceId,
        excludedSessionIds,
        excludedWorkspaceIds,
        allowedBotSessionIds: botSessionNames,
      })
    ) {
      excludedSessionIds.add(p.orcaSessionId)
      if (p.resumableSessionId) excludedSessionIds.add(p.resumableSessionId)
      for (const cid of p.chainIds ?? []) excludedSessionIds.add(cid)
      continue
    }
    parentsById.set(p.orcaSessionId, p)
  }
  const chainMap = payload.chainMap ?? {}

  const kept = new Map<string, SessionRecord>()
  const contentHashToKey = new Map<string, string>()
  const nativeIdToParent = new Map<string, SessionRecord>()
  const nonResumableIds = new Set<string>()
  const realProviderIds = new Set<string>()

  // Track domain internal IDs that differ from provider resumable IDs as non-resumable
  for (const p of parentsById.values()) {
    if (p.resumableSessionId) {
      realProviderIds.add(p.resumableSessionId)
      if (p.orcaSessionId !== p.resumableSessionId) {
        nonResumableIds.add(p.orcaSessionId)
      }
    } else {
      nonResumableIds.add(p.orcaSessionId)
    }
    for (const cid of p.chainIds ?? []) {
      realProviderIds.add(cid)
    }
  }

  // 1. Ingest all search-indexed sessions (parent-backed Orca sessions first so domain parents always own their groupKey)
  const rawSearchRows = payload.searchRows ?? []
  const searchFilesBySid = new Map<string, TranscriptFileRef[]>()
  for (const row of rawSearchRows) {
    if (!row?.sessionId || !row?.filePath || row.filePath.includes('#orca-journal:')) continue
    const list = searchFilesBySid.get(row.sessionId) ?? []
    if (!list.some((x) => x.filePath === row.filePath)) {
      list.push({ agent: (row.agent || 'agent').toLowerCase(), filePath: row.filePath })
      searchFilesBySid.set(row.sessionId, list)
    }
  }
  const preparedRows = rawSearchRows
    .filter((row) => Boolean(row?.sessionId))
    .map((row) => {
      const journalRefIdx = (row.filePath || '').indexOf('#orca-journal:')
      const isJournalRow = journalRefIdx >= 0
      const journalSessionId = isJournalRow
        ? row.filePath.slice(journalRefIdx + '#orca-journal:'.length)
        : null
      const parentOrcaId =
        chainMap[row.sessionId] || (journalSessionId ? chainMap[journalSessionId] : null) || null
      const parent = parentOrcaId ? parentsById.get(parentOrcaId) ?? null : null
      return { row, isJournalRow, journalSessionId, parent }
    })

  const orderedRows = [
    ...preparedRows.filter((x) => x.parent !== null),
    ...preparedRows.filter((x) => x.parent === null),
  ]

  for (const { row, isJournalRow, journalSessionId, parent } of orderedRows) {
    if (isJournalRow) {
      if (!realProviderIds.has(row.sessionId)) nonResumableIds.add(row.sessionId)
      if (journalSessionId && !realProviderIds.has(journalSessionId)) {
        nonResumableIds.add(journalSessionId)
      }
    } else {
      realProviderIds.add(row.sessionId)
      nonResumableIds.delete(row.sessionId)
    }

    const effectiveId = parent ? parent.orcaSessionId : row.sessionId

    const msgCount = Math.max(row.messageCount || 0, parent?.messageCount || 0)
    const matchedWs = resolveDesktopWorkspaceId(
      workspaces,
      host.key,
      parent?.workspaceId ?? null,
      null,
      row.cwd,
    )
    const wsId = matchedWs?.id ?? parent?.workspaceId ?? null

    if (
      isExcludedSessionSource({
        sessionId: row.sessionId,
        orcaSessionId: journalSessionId || effectiveId,
        workspaceId: wsId,
        cwd: row.cwd ?? matchedWs?.path ?? null,
        filePath: row.filePath,
        messageCount: msgCount,
        excludedSessionIds,
        excludedWorkspaceIds,
        allowedBotSessionIds: botSessionNames,
      })
    ) {
      // Record excluded row IDs so fallback APIs without cwd/filePath (e.g. agent.listSessions) never re-inject them
      excludedSessionIds.add(row.sessionId)
      if (journalSessionId && (!parent || journalSessionId !== parent.orcaSessionId)) {
        excludedSessionIds.add(journalSessionId)
      }
      continue
    }

    const agent = (row.agent || 'agent').toLowerCase()
    const effectiveTitle = cleanTitle(
      parent?.title && parent.title.toLowerCase() !== 'home' ? parent.title : row.title,
      `${agent} 会话`,
    )
    const turnCount =
      Math.max(row.turnCount || 0, parent?.turnCount || 0) ||
      (msgCount > 0 ? Math.max(1, Math.ceil(msgCount / 2)) : 0)

    const updatedAt = Math.max(parseTimestampMs(row.updatedAt), parent?.updatedAt || 0)
    const createdAt = minPositiveTime(
      parseTimestampMs(row.createdAt),
      minPositiveTime(parent?.createdAt, updatedAt),
    )
    // Never treat synthetic `#orca-journal:` rows as provider session IDs
    const rowResumableId = isJournalRow ? null : row.sessionId
    const resumableId = parent?.resumableSessionId || rowResumableId

    let groupKey = buildFavoriteId(host.key, agent, effectiveId)
    if (row.contentHash && row.contentHashCount >= 2) {
      const hashKey = `${host.key}::${agent}::${row.contentHash}`
      const existingKey = contentHashToKey.get(hashKey)
      if (parent) {
        // Domain parents always keep their canonical Orca parent key and never get hijacked into another key
        if (!existingKey) contentHashToKey.set(hashKey, groupKey)
      } else if (existingKey) {
        groupKey = existingKey
      } else {
        contentHashToKey.set(hashKey, groupKey)
      }
    }

    const candidate: SessionRecord = {
      favoriteId: groupKey,
      hostKey: host.key,
      hostLabel: host.label,
      envSelector: host.envSelector,
      sessionId: effectiveId,
      orcaSessionId: parent ? parent.orcaSessionId : null,
      resumableSessionId: resumableId,
      chainIds: parent?.chainIds,
      terminalId: null,
      sourceKind: 'history',
      agent,
      title: effectiveTitle,
      workspaceId: wsId,
      workspaceName:
        matchedWs?.name ?? (row.cwd ? row.cwd.split('/').filter(Boolean).pop() ?? null : null),
      botName:
        parent?.botName ??
        botSessionNames.get(effectiveId) ??
        botSessionNames.get(row.sessionId) ??
        null,
      cwd: row.cwd ?? matchedWs?.path ?? null,
      branch: row.branch ?? matchedWs?.branch ?? null,
      snippet: cleanSnippet(row.snippet || parent?.snippet),
      state: 'history',
      running: false,
      messageCount: msgCount,
      turnCount,
      createdAt,
      updatedAt,
    }

    const prev = kept.get(groupKey)
    if (!prev) {
      kept.set(groupKey, candidate)
    } else {
      const prevMsgs = prev.messageCount ?? 0
      const candMsgs = candidate.messageCount ?? 0
      const preferCandidate =
        (!prev.orcaSessionId && Boolean(candidate.orcaSessionId)) ||
        (Boolean(prev.orcaSessionId) === Boolean(candidate.orcaSessionId) &&
          (candMsgs > prevMsgs ||
            (candMsgs === prevMsgs && candidate.updatedAt > prev.updatedAt)))
      const primary = preferCandidate ? candidate : prev
      const secondary = preferCandidate ? prev : candidate
      const mergedResumableId =
        primary.resumableSessionId && secondary.resumableSessionId
          ? primary.updatedAt >= secondary.updatedAt
            ? primary.resumableSessionId
            : secondary.resumableSessionId
          : primary.resumableSessionId ?? secondary.resumableSessionId ?? null
      kept.set(groupKey, {
        ...primary,
        orcaSessionId: primary.orcaSessionId ?? secondary.orcaSessionId,
        resumableSessionId: mergedResumableId,
        workspaceId: primary.workspaceId ?? secondary.workspaceId,
        workspaceName: primary.workspaceName ?? secondary.workspaceName,
        botName: primary.botName ?? secondary.botName ?? null,
        cwd: primary.cwd ?? secondary.cwd,
        branch: primary.branch ?? secondary.branch,
        snippet: primary.snippet ?? secondary.snippet,
        messageCount: Math.max(prevMsgs, candMsgs),
        turnCount: Math.max(prev.turnCount ?? 0, candidate.turnCount ?? 0) || null,
        createdAt: minPositiveTime(prev.createdAt, candidate.createdAt),
        updatedAt: Math.max(prev.updatedAt, candidate.updatedAt),
      })
    }
  }

  // 2. Also include non-empty complete Orca domain conversations not yet indexed in session-search.sqlite
  for (const parent of parentsById.values()) {
    if (parent.messageCount <= 0) continue
    const groupKey = buildFavoriteId(host.key, parent.agent, parent.orcaSessionId)
    if (kept.has(groupKey)) continue

    const matchedWs = resolveDesktopWorkspaceId(
      workspaces,
      host.key,
      parent.workspaceId,
      null,
      null,
    )
    const wsId = matchedWs?.id ?? parent.workspaceId ?? null
    if (
      isExcludedSessionSource({
        sessionId: parent.orcaSessionId,
        orcaSessionId: parent.orcaSessionId,
        workspaceId: wsId,
        cwd: matchedWs?.path ?? null,
        messageCount: parent.messageCount,
        excludedSessionIds,
        excludedWorkspaceIds,
        allowedBotSessionIds: botSessionNames,
      })
    ) {
      continue
    }

    const title = cleanTitle(parent.title || matchedWs?.name, `${parent.agent} 会话`)
    kept.set(groupKey, {
      favoriteId: groupKey,
      hostKey: host.key,
      hostLabel: host.label,
      envSelector: host.envSelector,
      sessionId: parent.orcaSessionId,
      orcaSessionId: parent.orcaSessionId,
      resumableSessionId: parent.resumableSessionId,
      chainIds: parent.chainIds,
      terminalId: null,
      sourceKind: 'history',
      agent: parent.agent,
      title,
      workspaceId: wsId,
      workspaceName: matchedWs?.name ?? null,
      botName: parent.botName ?? null,
      cwd: matchedWs?.path ?? null,
      branch: matchedWs?.branch ?? null,
      snippet: cleanSnippet(parent.snippet),
      state: 'history',
      running: false,
      messageCount: parent.messageCount,
      turnCount: parent.turnCount || Math.max(1, Math.ceil(parent.messageCount / 2)),
      createdAt: minPositiveTime(parent.createdAt, parent.updatedAt),
      updatedAt: parent.updatedAt,
    })
  }

  const sessions = deduplicateCompleteSessions([...kept.values()])
  // Orca's history card is backed by one member, but Resume resolves it to the whole room.
  // Persist the room identity so a representative change never moves or duplicates a favorite.
  for (const room of payload.groupRooms ?? []) {
    const modifiedAt = (member: (typeof room.candidates)[number]) =>
      parseTimestampMs(member.indexRow?.updatedAt) || parseTimestampMs(member.updatedAt)
    const member = [...room.candidates].sort((a, b) =>
      Number(Boolean(b.indexRow)) - Number(Boolean(a.indexRow)) || modifiedAt(b) - modifiedAt(a),
    )[0]
    if (!member) continue
    const indexed = member.indexRow
    const sessionId = groupHistorySessionId(room.groupId, room.threadId)
    sessions.push({
      favoriteId: buildFavoriteId(host.key, 'group', sessionId),
      hostKey: host.key,
      hostLabel: host.label,
      envSelector: host.envSelector,
      sessionId,
      orcaSessionId: member.orcaSessionId,
      resumableSessionId: indexed?.sessionId ?? member.resumableSessionId,
      chainIds: room.aliases,
      terminalId: null,
      sourceKind: 'history',
      agent: indexed?.agent ?? member.agent,
      title: cleanTitle(room.title, '群聊'),
      workspaceId: room.workspaceId,
      workspaceName: room.threadId ? room.groupName : null,
      botName: member.botName ?? null,
      groupBotNames: [
        ...new Set(room.candidates.map((c) => c.botName).filter((name): name is string => Boolean(name))),
      ],
      cwd: null,
      branch: null,
      snippet: cleanSnippet(indexed?.snippet || member.snippet),
      state: 'history',
      running: false,
      messageCount: indexed?.messageCount ?? member.messageCount,
      turnCount: indexed?.turnCount ?? member.turnCount,
      createdAt: parseTimestampMs(indexed?.createdAt) || parseTimestampMs(member.createdAt) || null,
      updatedAt: modifiedAt(member),
    })
  }
  const byFinalKey = new Map<string, SessionRecord>()
  for (const session of sessions) {
    byFinalKey.set(session.favoriteId, session)
    nativeIdToParent.set(session.sessionId, session)
    if (session.orcaSessionId) nativeIdToParent.set(session.orcaSessionId, session)
    if (session.resumableSessionId) nativeIdToParent.set(session.resumableSessionId, session)
    for (const cid of session.chainIds ?? []) {
      nativeIdToParent.set(cid, session)
    }
  }
  for (const [nativeId, parentOrcaId] of Object.entries(chainMap)) {
    const parent = parentsById.get(parentOrcaId)
    if (!parent) continue
    const finalSession =
      byFinalKey.get(buildFavoriteId(host.key, parent.agent, parent.orcaSessionId)) ??
      nativeIdToParent.get(parent.orcaSessionId)
    if (finalSession) nativeIdToParent.set(nativeId, finalSession)
  }

  return {
    ok: true,
    sessions,
    nativeIdToParent,
    excludedSessionIds,
    excludedWorkspaceIds,
    nonResumableIds,
    botSessionNames,
    searchFilesBySid,
    problems: Array.isArray(payload.problems) ? payload.problems : [],
    schemaErrors: Array.isArray(payload.schemaErrors)
      ? payload.schemaErrors.filter(
          (x): x is { part: string; detail: string } =>
            Boolean(x && typeof x.part === 'string' && typeof x.detail === 'string'),
        )
      : [],
  }
}

export async function readFullTranscriptFromHostStore(
  host: HostInfo,
  orcaSessionId: string | null | undefined,
  nativeSessionId: string | null | undefined,
): Promise<{
  ok: boolean
  messages: TranscriptMessage[]
  cwd: string | null
  branch: string | null
}> {
  const sshAlias = host.kind === 'local' ? null : resolveSshAliasForHost(host.label)
  if (host.kind !== 'local' && !sshAlias) {
    return { ok: false, messages: [], cwd: null, branch: null }
  }
  const baseArg = host.kind === 'local' ? resolveLocalOrcaDataDir() : ''
  const run = await runPythonScript(
    PY_READ_TRANSCRIPT_SCRIPT,
    [orcaSessionId || '', nativeSessionId || '', baseArg],
    sshAlias,
    8000,
  )
  if (!run.ok) {
    return { ok: false, messages: [], cwd: null, branch: null }
  }
  try {
    const parsed = JSON.parse(run.stdout)
    const messages: TranscriptMessage[] = Array.isArray(parsed?.messages)
      ? parsed.messages.filter(
          (m: any) =>
            (m?.role === 'user' || m?.role === 'assistant') &&
            typeof m?.text === 'string' &&
            m.text.trim().length > 0,
        )
      : []
    return {
      ok: true,
      messages,
      cwd: typeof parsed?.cwd === 'string' ? parsed.cwd : null,
      branch: typeof parsed?.branch === 'string' ? parsed.branch : null,
    }
  } catch {
    return { ok: false, messages: [], cwd: null, branch: null }
  }
}

export { execFile }
