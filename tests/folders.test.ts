import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { applyFolderAction, parseStoredFolders, pruneFolders } from '../src/folders.ts'
import type { FavoriteFolder, FolderAction } from '../src/types.ts'

const known = new Set(['a', 'b', 'c'])
let next = 0
const run = (folders: FavoriteFolder[], action: FolderAction) =>
  applyFolderAction(folders, action, known, () => `f${++next}`)
const folder = (id: string, extra: Partial<FavoriteFolder> = {}): FavoriteFolder => ({
  id,
  name: `夹 ${id}`,
  icon: 'Layers',
  color: null,
  folded: false,
  pinned: false,
  keys: [],
  ...extra,
})
const ids = (folders: FavoriteFolder[]) => folders.map((f) => f.id)

describe('favorite folders', () => {
  it('creates a folder at the top and moves the chosen sessions into it', () => {
    const res = run([folder('x', { keys: ['a', 'b'] })], { action: 'create', name: '  示例  ', keys: ['a', 'gone'] })
    assert.equal(res.ok, true)
    assert.deepEqual(res.folders.map((f) => [f.name, f.keys]), [['示例', ['a']], ['夹 x', ['b']]])
    assert.equal(res.id, res.folders[0].id)
  })

  it('refuses empty, too long, taken and reserved names', () => {
    const list = [folder('x', { name: 'Work' }), folder('y')]
    for (const name of ['', '   ', '字'.repeat(56)]) {
      assert.equal(run(list, { action: 'create', name }).error, '文件夹名称无效。')
    }
    for (const name of ['work', 'ＷＯＲＫ', '无文件夹']) {
      const res = run(list, { action: 'rename', id: 'y', name })
      assert.equal(res.error, '此名称已被使用。')
      assert.equal(res.folders, list)
    }
    assert.equal(run(list, { action: 'rename', id: 'x', name: 'WORK' }).ok, true)
  })

  it('files a session in one folder at a time, and takes it out again', () => {
    const list = [folder('x', { keys: ['a'] }), folder('y', { folded: true })]
    const moved = run(list, { action: 'move', keys: ['a', 'c'], folderId: 'y', unfold: true }).folders
    assert.deepEqual(moved.map((f) => f.keys), [[], ['a', 'c']])
    assert.equal(moved[1].folded, false)
    assert.deepEqual(run(moved, { action: 'move', keys: ['a'], folderId: null }).folders[1].keys, ['c'])
    assert.equal(run(list, { action: 'move', keys: ['a'], folderId: 'gone' }).error, '目标文件夹已不存在。')
    assert.equal(run(list, { action: 'move', keys: ['gone'], folderId: 'y' }).ok, false)
  })

  it('keeps pinned folders first and reorders within one kind only', () => {
    let list = [folder('x'), folder('y'), folder('z')]
    list = run(list, { action: 'pin', id: 'z', pinned: true }).folders
    assert.deepEqual(ids(list), ['z', 'x', 'y'])
    assert.deepEqual(ids(run(list, { action: 'reorder', id: 'x', targetId: 'y', after: true }).folders), ['z', 'y', 'x'])
    assert.deepEqual(ids(run(list, { action: 'reorder', id: 'x', targetId: 'z' }).folders), ['z', 'x', 'y'])
  })

  it('deletes only the folder', () => {
    const res = run([folder('x', { keys: ['a'] }), folder('y')], { action: 'delete', id: 'x' })
    assert.deepEqual(ids(res.folders), ['y'])
    assert.equal(run(res.folders, { action: 'delete', id: 'x' }).ok, false)
  })

  it('drops sessions that are no longer favorites, and reports no change otherwise', () => {
    const list = [folder('x', { keys: ['a', 'b'] })]
    assert.deepEqual(pruneFolders(list, new Set(['b']))[0].keys, ['b'])
    assert.equal(pruneFolders(list, known), list)
  })

  it('reads stored folders safely', () => {
    assert.deepEqual(parseStoredFolders('nonsense'), [])
    const read = parseStoredFolders([
      null,
      { id: 'x', name: '示例', icon: { type: 'image', src: 'https://example.com/a.png' }, color: 'red', keys: ['a', 'a', 5] },
      { id: 'x', name: '重复' },
      { id: 'y', name: '置顶', icon: { type: 'letters', text: 'ABC' }, color: '#22C55E', pinned: true, keys: ['a', 'b'] },
      { id: 'z', name: ' ' },
    ])
    assert.deepEqual(read, [
      folder('y', { name: '置顶', icon: { type: 'letters', text: 'AB' }, color: '#22c55e', pinned: true, keys: ['b'] }),
      folder('x', { name: '示例', keys: ['a'] }),
    ])
  })
})
