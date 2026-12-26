import type { FavoriteFolder, FolderAction, FolderActionResult, FolderIcon } from './types.ts'

// Folders of the 已收藏 view. Rules, names and limits follow the Bot folders in Orca's own sidebar.

export const FOLDER_NAME_MAX = 55
const DEFAULT_ICON = 'Layers'
/** Reserved: the menu offers it to take a session out of its folder. */
const NO_FOLDER_NAME = '无文件夹'
/** A 64px thumbnail stays far below this. */
const IMAGE_MAX_CHARS = 60_000

export function folderNameKey(name: string): string {
  return name.trim().normalize('NFKC').toLowerCase()
}

function readColor(raw: unknown): string | null {
  return typeof raw === 'string' && /^#[0-9a-f]{6}$/i.test(raw.trim()) ? raw.trim().toLowerCase() : null
}

export function readFolderIcon(raw: unknown): FolderIcon {
  if (typeof raw === 'string') return /^[A-Za-z0-9]{1,40}$/.test(raw) ? raw : DEFAULT_ICON
  if (!raw || typeof raw !== 'object') return DEFAULT_ICON
  const icon = raw as Record<string, unknown>
  if (icon.type === 'emoji' && typeof icon.emoji === 'string') {
    const emoji = icon.emoji.trim()
    return emoji && emoji.length <= 32 ? { type: 'emoji', emoji } : DEFAULT_ICON
  }
  if (icon.type === 'letters' && typeof icon.text === 'string') {
    const text = [...icon.text.trim()].slice(0, 2).join('')
    return text ? { type: 'letters', text } : DEFAULT_ICON
  }
  if (
    icon.type === 'image' &&
    typeof icon.src === 'string' &&
    icon.src.length <= IMAGE_MAX_CHARS &&
    /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(icon.src)
  ) {
    return { type: 'image', src: icon.src }
  }
  return DEFAULT_ICON
}

/** Reads stored folders. A session is filed in one folder at most: the first one that lists it. */
export function parseStoredFolders(raw: unknown): FavoriteFolder[] {
  if (!Array.isArray(raw)) return []
  const ids = new Set<string>()
  const filed = new Set<string>()
  const folders: FavoriteFolder[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const f = entry as Record<string, unknown>
    const name = typeof f.name === 'string' ? f.name.trim() : ''
    if (typeof f.id !== 'string' || !f.id || ids.has(f.id) || !name) continue
    ids.add(f.id)
    folders.push({
      id: f.id,
      name,
      icon: readFolderIcon(f.icon),
      color: readColor(f.color),
      folded: f.folded === true,
      pinned: f.pinned === true,
      keys: (Array.isArray(f.keys) ? f.keys : []).filter((key): key is string => {
        if (typeof key !== 'string' || !key || filed.has(key)) return false
        filed.add(key)
        return true
      }),
    })
  }
  return sortFolders(folders)
}

/** Pinned folders come first; both kinds keep the owner's order. */
function sortFolders(folders: FavoriteFolder[]): FavoriteFolder[] {
  return [...folders.filter((f) => f.pinned), ...folders.filter((f) => !f.pinned)]
}

/** Drops sessions that are no longer favorites. Returns the same array when nothing changed. */
export function pruneFolders(folders: FavoriteFolder[], favoriteIds: ReadonlySet<string>): FavoriteFolder[] {
  let changed = false
  const next = folders.map((f) => {
    const keys = f.keys.filter((key) => favoriteIds.has(key))
    if (keys.length === f.keys.length) return f
    changed = true
    return { ...f, keys }
  })
  return changed ? next : folders
}

function nameError(folders: FavoriteFolder[], name: string, exceptId?: string): string | null {
  const key = folderNameKey(name)
  if (!key || [...name.trim()].length > FOLDER_NAME_MAX) return '文件夹名称无效。'
  const taken = folders.some((f) => f.id !== exceptId && folderNameKey(f.name) === key)
  return taken || key === folderNameKey(NO_FOLDER_NAME) ? '此名称已被使用。' : null
}

function moveKeys(folders: FavoriteFolder[], keys: readonly string[], folderId: string | null): FavoriteFolder[] {
  const moving = [...new Set(keys)]
  const gone = new Set(moving)
  return folders.map((f) => {
    if (f.id === folderId) return { ...f, keys: [...f.keys.filter((key) => !gone.has(key)), ...moving] }
    return f.keys.some((key) => gone.has(key)) ? { ...f, keys: f.keys.filter((key) => !gone.has(key)) } : f
  })
}

/** Applies one change. `favoriteIds` are the sessions that may be filed; anything else is ignored. */
export function applyFolderAction(
  folders: FavoriteFolder[],
  action: FolderAction,
  favoriteIds: ReadonlySet<string>,
  newId: () => string,
): FolderActionResult {
  const fail = (error: string): FolderActionResult => ({ ok: false, folders, error })
  const done = (next: FavoriteFolder[], id: string | null = null): FolderActionResult => ({
    ok: true,
    folders: sortFolders(next),
    id,
  })
  const known = (keys: unknown): string[] =>
    (Array.isArray(keys) ? keys : []).filter((key): key is string => typeof key === 'string' && favoriteIds.has(key))

  if (action.action === 'create') {
    const name = typeof action.name === 'string' ? action.name : ''
    const error = nameError(folders, name)
    if (error) return fail(error)
    const id = newId()
    const created: FavoriteFolder = {
      id,
      name: name.trim(),
      icon: readFolderIcon(action.icon),
      color: readColor(action.color),
      folded: false,
      pinned: false,
      keys: [],
    }
    return done(moveKeys([created, ...folders], known(action.keys), id), id)
  }

  if (action.action === 'move') {
    const target = action.folderId ?? null
    if (target !== null && !folders.some((f) => f.id === target)) return fail('目标文件夹已不存在。')
    const keys = known(action.keys)
    if (keys.length === 0) return fail('无法应用更改。请重新打开文件夹后重试。')
    const next = moveKeys(folders, keys, target)
    // Sessions added to a folded folder must be visible, as in Orca.
    return done(action.unfold ? next.map((f) => (f.id === target ? { ...f, folded: false } : f)) : next, target)
  }

  const folder = folders.find((f) => f.id === action.id)
  if (!folder) return fail('无法应用更改。请重新打开文件夹后重试。')
  const patch = (value: Partial<FavoriteFolder>) =>
    done(folders.map((f) => (f.id === folder.id ? { ...f, ...value } : f)), folder.id)

  switch (action.action) {
    case 'rename': {
      const name = typeof action.name === 'string' ? action.name : ''
      const error = nameError(folders, name, folder.id)
      return error ? fail(error) : patch({ name: name.trim() })
    }
    case 'appearance':
      return patch({ icon: readFolderIcon(action.icon), color: readColor(action.color) })
    case 'fold':
      return patch({ folded: action.folded === true })
    case 'pin':
      return patch({ pinned: action.pinned === true })
    case 'reorder': {
      const target = folders.find((f) => f.id === action.targetId)
      // Pinned and unpinned folders each move among their own kind.
      if (!target || target.id === folder.id || target.pinned !== folder.pinned) return done(folders, folder.id)
      const rest = folders.filter((f) => f.id !== folder.id)
      rest.splice(rest.indexOf(target) + (action.after === true ? 1 : 0), 0, folder)
      return done(rest, folder.id)
    }
    case 'delete':
      return done(folders.filter((f) => f.id !== folder.id))
    default:
      return fail('无法应用更改。请重新打开文件夹后重试。')
  }
}
