import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { cardSessionOf, hostKeyInWindow, META_SELECTOR } from './native-stars.ts'
import type { HistoryJumpRequest, HistoryJumpResult } from './types.ts'

export function writeSystemClipboard(text: string): Promise<boolean> {
  if (process.platform !== 'darwin' || !text) return Promise.resolve(false)
  return new Promise((resolve) => {
    // Electron/GUI workers launched on macOS often lack UTF-8 locale vars; pbcopy drops non-ASCII without them
    const child = spawn('/usr/bin/pbcopy', [], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        ...process.env,
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        LC_CTYPE: 'UTF-8',
      },
    })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(false)
    }, 1500)
    child.on('error', () => {
      clearTimeout(timer)
      finish(false)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish(code === 0)
    })
    child.stdin.write(text, 'utf8')
    child.stdin.end()
  })
}

const run = promisify(execFile)
const INSPECTOR_ORIGIN = 'http://127.0.0.1:9229'
/** How long a clicked session may take to open; sessions on another server need a few seconds. */
const OPEN_CONFIRM_MS = 6000
/** A whole jump: switching host, waiting for the card and confirming that the session opened. */
const JUMP_TIMEOUT_MS = 16_000

export function extractHostLabelFromAria(ariaLabel: string | null | undefined): string {
  const raw = typeof ariaLabel === 'string' ? ariaLabel.trim() : ''
  if (!raw) return ''
  const stripped = raw
    .replace(/^会话历史主机\s*[：:]\s*/i, '')
    .replace(/^(?:session\s+)?history\s+host\s*[：:]\s*/i, '')
    .trim()
  return stripped || raw
}

export function isAllHostsLabel(label: string | null | undefined): boolean {
  const raw = (label ?? '').trim()
  if (raw === '所有主机' || raw === '全部主机' || raw === 'All hosts') return true
  const t = raw.toLowerCase()
  return t === 'all hosts' || t === 'all'
}

export function matchesHistoryHostLabel(
  candidateText: string | null | undefined,
  target: {
    hostKey: string
    hostLabel?: string | null
    envSelector?: string | null
  },
): boolean {
  const text = (candidateText ?? '').trim()
  if (!text || isAllHostsLabel(text)) return false
  const lower = text.toLowerCase()

  if (target.hostKey === 'local') {
    return (
      text === '本地 Mac' ||
      text === 'Local Mac' ||
      lower === '本地 mac' ||
      lower === '本机 mac' ||
      lower === '本地' ||
      lower === '本机' ||
      lower === 'local mac' ||
      lower === 'local' ||
      /^(本地|本机|local)(\s|$)/.test(lower)
    )
  }

  const expected = [target.hostLabel, target.envSelector]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase())

  return expected.some((exp) => lower === exp)
}

/**
 * Builds a self-contained async script executed in Orca's renderer window to:
 * 1. Switch the right sidebar to Agent Session History ("智能体" / `vault`)
 * 2. Switch the host dropdown to the target server when needed
 * 3. Switch scope to "全部" ("All")
 * 4. Fill the exact title into the search input using React-compatible native setter + input event
 * 5. When requested, invoke the native Resume action on the card matching the session identity and
 *    wait until its tab is open or Orca shows an error
 *
 * If any step cannot locate its expected control or confirm state change, it restores the
 * previous right-sidebar tab and returns `{ ok: false, reason }` without throwing.
 */
export function buildHistoryJumpRendererScript(target: HistoryJumpRequest): string {
  const payload = {
    title: target.title,
    hostKey: target.hostKey || 'local',
    hostLabel: target.hostLabel || '',
    envSelector: target.envSelector || '',
    openNative: target.openNative === true,
    sessionIds: target.sessionIds ?? [],
    waitForVault: target.waitForVault === true,
  }

  return `(async () => {
  const TARGET = ${JSON.stringify(payload)};
  const cardSessionOf = ${cardSessionOf.toString()};
  const hostKeyOf = ${hostKeyInWindow.toString()};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const waitFor = async (getter, timeoutMs = 1000, stepMs = 40) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const val = getter();
      if (val) return val;
      await sleep(stepMs);
    }
    return getter();
  };
  const extractHost = (aria) => {
    const raw = typeof aria === 'string' ? aria.trim() : '';
    if (!raw) return '';
    return raw
      .replace(/^会话历史主机\\s*[：:]\\s*/i, '')
      .replace(/^(?:session\\s+)?history\\s+host\\s*[：:]\\s*/i, '')
      .trim() || raw;
  };
  const isAllHosts = (label) => {
    const t = String(label || '').trim().toLowerCase();
    return t === '所有主机' || t === '全部主机' || t === 'all hosts' || t === 'all';
  };
  const matchesHost = (candidate) => {
    const text = String(candidate || '').trim();
    if (!text || isAllHosts(text)) return false;
    const lower = text.toLowerCase();
    if (TARGET.hostKey === 'local') {
      return (
        lower === '本地 mac' ||
        lower === '本机 mac' ||
        lower === '本地' ||
        lower === '本机' ||
        lower === 'local mac' ||
        lower === 'local' ||
        /^(本地|本机|local)(\\s|$)/.test(lower)
      );
    }
    const expected = [TARGET.hostLabel, TARGET.envSelector]
      .filter((v) => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim().toLowerCase());
    return expected.some((exp) => lower === exp);
  };

  let prevTabId = null;
  let switchedTab = false;
  const restoreTab = () => {
    if (!switchedTab || !prevTabId || prevTabId === 'vault') return;
    try {
      const btns = [...document.querySelectorAll('button[data-activity-item-id]')];
      const prev = btns.find((b) => b.getAttribute('data-activity-item-id') === prevTabId);
      if (prev && prev.getAttribute('aria-current') !== 'page') prev.click();
    } catch (_) {}
  };
  const fail = (reason) => {
    try {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    } catch (_) {}
    restoreTab();
    return { ok: false, reason };
  };

  try {
    if (!TARGET.title || !TARGET.title.trim()) return { ok: false, reason: 'empty-title' };

    const activeActivityBtn = [...document.querySelectorAll('button[data-activity-item-id]')].find(
      (b) => b.getAttribute('aria-current') === 'page',
    );
    prevTabId = activeActivityBtn ? activeActivityBtn.getAttribute('data-activity-item-id') : null;

    // 1. Locate and activate the Agent Session History ("智能体" / vault) right-sidebar tab
    const findVaultTab = () => {
      const byId = document.querySelector('button[data-activity-item-id="vault"]');
      if (byId && isVisible(byId)) return byId;
      return [...document.querySelectorAll('button')].find((b) => {
        if (!isVisible(b)) return false;
        const al = (b.getAttribute('aria-label') || '').trim();
        return (
          al === '智能体' ||
          al === '智能体会话历史' ||
          al === 'Agent Session History' ||
          /^agents?$/i.test(al) ||
          /^agent\\s+(?:session\\s+)?history$/i.test(al)
        );
      }) || null;
    };

    let vaultTab = TARGET.waitForVault ? await waitFor(findVaultTab, 1200) : findVaultTab();
    const overflow = document.querySelector('button[data-activity-overflow-trigger]');
    if (!vaultTab && overflow && isVisible(overflow)) {
      overflow.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      vaultTab = await waitFor(() =>
        document.querySelector('[role="menuitem"][data-activity-item-id="vault"]'), 350);
      if (!vaultTab) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    if (!vaultTab) {
      // Bot pages have their own sidebar tabs (ids start with "bot-") and no session history tab.
      const onBotPage = [...document.querySelectorAll('button[data-activity-item-id]')].some((b) => {
        const id = b.getAttribute('data-activity-item-id') || '';
        return id.startsWith('bot-') || id === 'bot-chats' || id === 'bot-activity';
      });
      return { ok: false, reason: onBotPage ? 'bot-page' : 'vault-tab-not-found' };
    }
    if (vaultTab.getAttribute('aria-current') !== 'page') {
      vaultTab.click();
      switchedTab = true;
    }

    // 2. Wait for the Agent Session History search input to appear
    const findSearchInput = () => {
      const inputs = [...document.querySelectorAll('input')];
      return inputs.find((inp) => {
        if (!isVisible(inp)) return false;
        const al = (inp.getAttribute('aria-label') || '').trim();
        const ph = (inp.getAttribute('placeholder') || '').trim();
        return (
          al === '搜索会话' ||
          ph === '搜索会话' ||
          al === 'Search sessions' ||
          ph === 'Search sessions' ||
          /^search\\s+sessions?$/i.test(al) ||
          /^search\\s+sessions?$/i.test(ph) ||
          /搜索.*会话/.test(al) ||
          /搜索.*会话/.test(ph)
        );
      }) || null;
    };

    let searchInput = await waitFor(findSearchInput, 1200, 40);
    if (!searchInput) return fail('search-input-not-found');

    // 3. Switch host dropdown when target server differs from current host
    const findHostTrigger = () => {
      const btns = [...document.querySelectorAll('button')];
      return btns.find((b) => {
        if (!isVisible(b)) return false;
        const al = (b.getAttribute('aria-label') || '').trim();
        return al.includes('会话历史主机') || al.includes('Session History host') || /(?:session\\s+)?history\\s+host/i.test(al);
      }) || null;
    };

    let hostSwitched = false;
    const hostTrigger = findHostTrigger();
    if (TARGET.hostKey !== 'local' && !hostTrigger) {
      return fail('host-switcher-not-found');
    }
    if (hostTrigger) {
      const currentHostLabel = extractHost(hostTrigger.getAttribute('aria-label')) || (hostTrigger.textContent || '').trim();
      if (!matchesHost(currentHostLabel)) {
        hostTrigger.focus();
        if (typeof PointerEvent === 'function') {
          hostTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
        } else {
          hostTrigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        }

        const findMenuItems = () => {
          const items = [...document.querySelectorAll('[role="menuitemradio"], [role="menuitem"]')].filter((el) => {
            if (!isVisible(el)) return false;
            return el.getAttribute('aria-disabled') !== 'true' && !el.hasAttribute('data-disabled');
          });
          return items.length > 0 ? items : null;
        };

        let menuItems = await waitFor(findMenuItems, 350, 35);
        if (!menuItems) {
          hostTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          menuItems = await waitFor(findMenuItems, 350, 35);
        }
        if (!menuItems) return fail('host-menu-not-opened');

        const targetItem = menuItems.find((el) => matchesHost(el.innerText || el.textContent || ''));
        if (!targetItem) return fail('target-host-not-found');

        targetItem.click();
        const confirmed = await waitFor(() => {
          const t = findHostTrigger();
          if (!t) return false;
          const lbl = extractHost(t.getAttribute('aria-label')) || (t.textContent || '').trim();
          return matchesHost(lbl);
        }, 700, 40);
        if (!confirmed) return fail('host-switch-unconfirmed');
        hostSwitched = true;
        await sleep(100);
      }
    }

    // 4. Switch scope toggle to "全部" ("All") within the Agent Session History container
    searchInput = await waitFor(findSearchInput, 800, 40);
    if (!searchInput) return fail('search-input-lost');

    const findScopeAllButton = (inp) => {
      let node = inp.parentElement;
      for (let depth = 0; depth < 7 && node; depth++) {
        const radios = [...node.querySelectorAll('button[role="radio"]')].filter(isVisible);
        if (radios.length >= 2) {
          const allBtn = radios.find((b) => {
            const txt = (b.innerText || b.textContent || '').trim();
            const ttl = (b.getAttribute('title') || '').trim();
            const al = (b.getAttribute('aria-label') || '').trim();
            return (
              txt === '全部' ||
              ttl === '全部' ||
              al === '全部' ||
              txt === 'All' ||
              ttl === 'All' ||
              al === 'All' ||
              /^all$/i.test(txt) ||
              /^all$/i.test(ttl) ||
              /^all$/i.test(al)
            );
          });
          if (allBtn) return allBtn;
        }
        node = node.parentElement;
      }
      return null;
    };

    const scopeAllBtn = findScopeAllButton(searchInput);
    if (!scopeAllBtn) return fail('scope-all-not-found');
    let scopeSwitched = false;
    const isScopeSelected = (btn) =>
      btn.getAttribute('data-state') === 'on' || btn.getAttribute('aria-checked') === 'true';
    if (!isScopeSelected(scopeAllBtn)) {
      scopeAllBtn.click();
      await waitFor(() => {
        const refreshedInp = findSearchInput();
        const refreshedBtn = refreshedInp ? findScopeAllButton(refreshedInp) : scopeAllBtn;
        return refreshedBtn ? isScopeSelected(refreshedBtn) : false;
      }, 450, 35);
      scopeSwitched = true;
    }

    // 5. Fill the exact title via native HTMLInputElement value setter + input/change events for React
    searchInput = await waitFor(findSearchInput, 600, 35);
    if (!searchInput) return fail('search-input-lost');

    const proto = typeof window !== 'undefined' && window.HTMLInputElement ? window.HTMLInputElement.prototype : Object.getPrototypeOf(searchInput);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (!desc || typeof desc.set !== 'function') return fail('no-value-setter');

    searchInput.focus();
    try {
      const tracker = searchInput._valueTracker;
      if (tracker && typeof tracker.setValue === 'function') {
        tracker.setValue(searchInput.value === TARGET.title ? '' : searchInput.value);
      }
    } catch (_) {}

    desc.set.call(searchInput, TARGET.title);
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    searchInput.dispatchEvent(new Event('change', { bubbles: true }));

    await sleep(60);
    if (searchInput.value !== TARGET.title) return fail('input-value-not-applied');

    if (TARGET.openNative) {
      if (TARGET.sessionIds.length === 0) return { ok: true, hostSwitched, scopeSwitched };
      const ids = new Set(TARGET.sessionIds);
      const findNativeAction = () => {
        for (const meta of document.querySelectorAll(${JSON.stringify(META_SELECTOR)})) {
          const session = cardSessionOf(meta);
          if (!session || hostKeyOf(session.hostId) !== TARGET.hostKey ||
            (!ids.has(session.structuredId) && !ids.has(session.sessionId))) continue;
          const row = meta.closest('.ai-vault-session-row');
          const resume = row?.querySelector('button[data-testid="ai-vault-session-resume"]:enabled');
          const button = resume ??
            row?.querySelector('button[data-testid="ai-vault-session-jump-original-pane"]:enabled');
          if (button && isVisible(button)) return { button, resumes: Boolean(resume), chatId: session.structuredId };
        }
        return null;
      };
      const action = await waitFor(findNativeAction, 3500);
      if (!action) return { ok: true, hostSwitched, scopeSwitched };

      // Orca opens the session after the click and may refuse with an error toast (for example when the
      // session's project was removed), so report "opened" only once its tab is really there.
      const activeTabs = () => [...document.querySelectorAll('[data-tab-id][data-active="true"]')]
        .filter(isVisible).map((el) => el.getAttribute('data-tab-id') || '');
      const errorToasts = () => [...document.querySelectorAll('[data-sonner-toast][data-type="error"]')];
      const tabsBefore = activeTabs().join(' ');
      const toastsBefore = new Set(errorToasts());
      // A chat tab carries the chat id. Group chats and command-line sessions open under another id.
      const chatId = action.chatId && !action.chatId.startsWith('bot-group-') ? action.chatId : '';
      action.button.click();
      const outcome = await waitFor(() => {
        const refused = errorToasts().find((el) => !toastsBefore.has(el));
        if (refused) return { refused };
        const tabs = activeTabs();
        if (chatId ? tabs.some((id) => id.endsWith(chatId)) : tabs.length > 0 && tabs.join(' ') !== tabsBefore) {
          return { opened: true };
        }
        return null;
      }, chatId || action.resumes ? ${OPEN_CONFIRM_MS} : 600, 60);
      if (outcome?.opened || (!outcome && !chatId && !action.resumes)) {
        return { ok: true, hostSwitched, scopeSwitched, opened: true };
      }
      const openError = outcome?.refused
        ? String(outcome.refused.innerText || outcome.refused.textContent || '').trim().split('\\n')[0].slice(0, 80)
        : '';
      return { ok: true, hostSwitched, scopeSwitched, opened: false, openError };
    }

    return { ok: true, hostSwitched, scopeSwitched };
  } catch (err) {
    return fail('exception:' + (err && err.message ? err.message : String(err)));
  }
})()`
}

export function rendererCallExpression(code: string): string {
  return `(async () => {
  const { BrowserWindow } = require('electron')
  const isOrca = (x) => {
    try {
      const u = x.webContents.getURL().split(/[?#]/)[0]
      return u.endsWith('/out/renderer/index.html') || u.endsWith('/out/renderer/index.htm')
    } catch (_) { return false }
  }
  const focused = BrowserWindow.getFocusedWindow()
  const w = (focused && isOrca(focused) ? focused : null) || BrowserWindow.getAllWindows().find(isOrca)
  if (!w) return { ok: false, reason: 'no-window' }
  return await w.webContents.executeJavaScript(${JSON.stringify(code)}, true)
})()`
}

export async function findOrcaMainPid(start = process.ppid): Promise<number> {
  let pid = start
  for (let i = 0; i < 8 && pid > 1; i++) {
    const { stdout } = await run('ps', ['-o', 'ppid=,comm=', '-p', String(pid)])
    const line = stdout.trim()
    if (!line) break
    const [, ppid, comm] = line.match(/^(\d+)\s+(.*)$/) ?? []
    if (comm && /\/Contents\/MacOS\/Orca$/.test(comm)) return pid
    pid = Number(ppid)
  }
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,comm='])
  const mains = stdout
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => Boolean(m && m[2] === '1' && /\/Contents\/MacOS\/Orca$/.test(m[3])))
  if (mains.length === 1) return Number(mains[0][1])
  throw new Error('Orca main process not found')
}

interface InspectorTarget {
  type?: string
  title?: string
  webSocketDebuggerUrl?: string
}

async function findInspectorTarget(pid: number): Promise<InspectorTarget | null> {
  try {
    const res = await fetch(`${INSPECTOR_ORIGIN}/json/list`, { signal: AbortSignal.timeout(800) })
    const targets = (await res.json()) as InspectorTarget[]
    if (!Array.isArray(targets)) return null
    return targets.find((t) => t.type === 'node' && String(t.title).endsWith(`[${pid}]`)) ?? null
  } catch {
    return null
  }
}

interface InspectorSession {
  evaluate: (expression: string, timeoutMs?: number) => Promise<any>
  close: () => void
}

function openInspectorSession(url: string): Promise<InspectorSession> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const pending = new Map<number, (msg: any) => void>()
    let id = 0
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {
        // ignore
      }
      reject(new Error('inspector connect timeout'))
    }, 2500)
    ws.onerror = () => {
      clearTimeout(timer)
      for (const [, fn] of pending) {
        fn({ error: { message: 'inspector socket error' } })
      }
      pending.clear()
      reject(new Error('inspector socket error'))
    }
    ws.onclose = () => {
      clearTimeout(timer)
      for (const [, fn] of pending) {
        fn({ error: { message: 'inspector socket closed' } })
      }
      pending.clear()
    }
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data))
        if (msg.id && pending.has(msg.id)) {
          const fn = pending.get(msg.id)!
          pending.delete(msg.id)
          fn(msg)
        }
      } catch {
        // ignore
      }
    }
    ws.onopen = () => {
      clearTimeout(timer)
      resolve({
        evaluate(expression: string, timeoutMs = 5000) {
          return new Promise((res, rej) => {
            const reqId = ++id
            const t = setTimeout(() => {
              pending.delete(reqId)
              rej(new Error('inspector evaluate timeout'))
            }, timeoutMs)
            pending.set(reqId, (msg) => {
              clearTimeout(t)
              const r = msg.result
              if (msg.error) return rej(new Error(msg.error.message))
              if (r?.exceptionDetails) {
                return rej(new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text))
              }
              res(r?.result?.value)
            })
            ws.send(
              JSON.stringify({
                id: reqId,
                method: 'Runtime.evaluate',
                params: {
                  expression,
                  includeCommandLineAPI: true,
                  awaitPromise: true,
                  returnByValue: true,
                },
              }),
            )
          })
        },
        close() {
          try {
            ws.close()
          } catch {
            // already closed
          }
        },
      })
    }
  })
}

async function withOrcaMainOnce<T>(expressions: string[], timeoutMs?: number): Promise<T[]> {
  const mainPid = await findOrcaMainPid()
  let target = await findInspectorTarget(mainPid)
  if (!target) {
    process.kill(mainPid, 'SIGUSR1')
    for (let i = 0; i < 18 && !target; i++) {
      await new Promise((r) => setTimeout(r, 90))
      target = await findInspectorTarget(mainPid)
    }
  }
  if (!target?.webSocketDebuggerUrl) {
    throw new Error('Orca inspector unavailable')
  }
  const session = await openInspectorSession(target.webSocketDebuggerUrl)
  const results: T[] = []
  try {
    // Cancel any pending auto-close timer from a previous jump so back-to-back clicks never race
    await session
      .evaluate(
        `(() => { if (globalThis.__orcaFavJumpInspTimer) { clearTimeout(globalThis.__orcaFavJumpInspTimer); globalThis.__orcaFavJumpInspTimer = null } return true })()`,
        1500,
      )
      .catch(() => {})
    for (const expr of expressions) {
      results.push(await session.evaluate(expr, timeoutMs))
    }
    await session
      .evaluate(
        `(() => { const insp = require('inspector'); if (globalThis.__orcaFavJumpInspTimer) clearTimeout(globalThis.__orcaFavJumpInspTimer); globalThis.__orcaFavJumpInspTimer = setTimeout(() => { globalThis.__orcaFavJumpInspTimer = null; try { insp.close() } catch (_) {} }, 250); return true })()`,
        1500,
      )
      .catch(() => {})
  } finally {
    session.close()
  }
  return results
}

export { withOrcaMainOnce }

let jumpQueue: Promise<unknown> = Promise.resolve()

/**
 * Runs expressions in Orca's main process through the shared inspector queue, so jumps and
 * native-star installs never race each other on the local inspector.
 */
export function runInOrcaMain<T>(expressions: string[]): Promise<T[]> {
  const job = () => withOrcaMainOnce<T>(expressions)
  const next = jumpQueue.then(job, job)
  jumpQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

/**
 * Jumps Orca's right sidebar to Agent Session History and searches the session title.
 * Serialized so rapid clicks never collide on the local inspector port; always fails silently
 * with `{ ok: false }` so callers degrade cleanly to copy-only.
 */
export function jumpToOrcaAgentHistory(target: HistoryJumpRequest): Promise<HistoryJumpResult> {
  const runJump = async (): Promise<HistoryJumpResult> => {
    if (process.platform !== 'darwin') {
      return { ok: false, reason: 'unsupported-platform', message: '已复制，未能自动跳转' }
    }
    if (!target.title || !target.title.trim()) {
      return { ok: false, reason: 'empty-title', message: '已复制，未能自动跳转' }
    }

    const rendererScript = buildHistoryJumpRendererScript(target)
    const expr = rendererCallExpression(rendererScript)

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const [result] = await withOrcaMainOnce<HistoryJumpResult>([expr], JUMP_TIMEOUT_MS)
        if (result && result.ok === true) {
          return {
            ok: true,
            hostSwitched: result.hostSwitched,
            scopeSwitched: result.scopeSwitched,
            ...(result.opened === true ? { opened: true } : {}),
            ...(result.opened === false
              ? {
                  opened: false,
                  message: result.openError
                    ? `Orca 未能打开：${result.openError}`
                    : '已跳转到会话历史，会话暂未打开',
                }
              : {}),
          }
        }
        return {
          ok: false,
          reason: result?.reason || 'dom-action-failed',
          message:
            result?.reason === 'bot-page'
              ? '已复制，请至项目页面进行跳转'
              : '已复制，未能自动跳转',
        }
      } catch (err: any) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 260))
          continue
        }
        return {
          ok: false,
          reason: err?.message ? String(err.message) : 'inspector-failed',
          message: '已复制，未能自动跳转',
        }
      }
    }

    return { ok: false, reason: 'unknown', message: '已复制，未能自动跳转' }
  }

  const next = jumpQueue.then(runJump, runJump)
  jumpQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}
