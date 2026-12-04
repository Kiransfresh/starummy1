import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizePlayerAvatar, readSavedAvatar, saveAvatarLocally } from '../src/utils/playerAvatar.js'
import { roomAvatar } from '../server/roomAvatar.js'
function jpegShape(size) {
  const bytes = Buffer.from([255,216,255,192,0,11,8,size>>8,size&255,0,80,1,1,17,0,255,218,0,8,1,1,0,0,63,0,42,255,217])
  return 'data:image/jpeg;base64,' + bytes.toString('base64')
}
test('rooms accept existing avatars and small raster photos but not active formats, remote URLs or giant frames', () => {
  assert.equal(roomAvatar('ace'),'ace')
  assert.equal(roomAvatar('other-6'),'other-6')
  const photo = jpegShape(150)
  assert.equal(roomAvatar(photo),photo)
  assert.equal(roomAvatar(jpegShape(9000)),null)
  for (const item of ['data:image/svg+xml;base64,PHN2Zz4=', 'https://example.com/avatar.jpg', '/photos/a.png', 'data:image/jpeg;base64,/9j/AAAA', 'data:image/jpeg;base64,/9j/'+'A'.repeat(12300), 1]) assert.equal(roomAvatar(item),null)
})
test('gallery choice stays with its own signed-in account', () => {
  const values = new Map()
  globalThis.localStorage = {getItem: key => values.get(key), setItem: (key,value) => values.set(key,value), removeItem: key => values.delete(key)}
  saveAvatarLocally('account-one',jpegShape(96))
  saveAvatarLocally('account-two','mira')
  assert.equal(readSavedAvatar('account-one'),jpegShape(96))
  assert.equal(readSavedAvatar('account-two'),'mira')
  assert.equal(readSavedAvatar('account-three'),null)
  saveAvatarLocally('account-one','royal')
  assert.equal(readSavedAvatar('account-one'),'royal')
  assert.equal(normalizePlayerAvatar('data:text/html,example'),null)
})
