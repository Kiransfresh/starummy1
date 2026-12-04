export const AVATAR_CHARACTERS = Object.freeze([
  { id: 'ace', name: 'The Ace' }, { id: 'ruby', name: 'Ruby' }, { id: 'royal', name: 'Royal' },
  { id: 'sage', name: 'The Sage' }, { id: 'nova', name: 'Nova' }, { id: 'mira', name: 'Mira' },
  { id: 'warrior', name: 'The Warrior' }, { id: 'phantom', name: 'The Phantom' }, { id: 'legend', name: 'The Legend' },
  { id: 'boss', name: 'The Boss' }, { id: 'luna', name: 'Luna' }, { id: 'knight', name: 'The Knight' },
])
export const MAX_AVATAR_LENGTH = 12288

export function isAvatarPhoto(value) {
  return typeof value === 'string' && value.length <= MAX_AVATAR_LENGTH
    && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(value)
}

export function normalizePlayerAvatar(value) {
  if (typeof value !== 'string') return null
  return AVATAR_CHARACTERS.some(({ id }) => id === value)
    || /^(male|female|other)-[1-6]$/.test(value) || isAvatarPhoto(value) ? value : null
}

export function readSavedAvatar(uid) {
  if (!uid) return null
  try { return normalizePlayerAvatar(localStorage.getItem('starRummyAvatar:' + uid)) }
  catch { return null }
}

export function saveAvatarLocally(uid, avatar) {
  if (!uid) return
  const value = normalizePlayerAvatar(avatar)
  try {
    if (value) localStorage.setItem('starRummyAvatar:' + uid, value)
    else localStorage.removeItem('starRummyAvatar:' + uid)
  } catch { /* Storage may be unavailable. */ }
}

export async function prepareAvatarPhoto(file) {
  if (!file || !/^image\/(jpeg|png|webp|avif|heic|heif|gif)$/.test(file.type)) {
    throw new Error('Choose a photo from your gallery.')
  }
  if (file.size > 15 * 1024 * 1024) throw new Error('Choose a photo smaller than 15 MB.')
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    try { await image.decode() } catch { throw new Error('This image could not be opened. Try a JPG or PNG.') }
    const crop = Math.min(image.naturalWidth, image.naturalHeight)
    if (!crop || image.naturalWidth * image.naturalHeight > 50_000_000) {
      throw new Error('Choose a smaller photo.')
    }
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    for (const size of [160, 128, 96]) {
      canvas.width = size
      canvas.height = size
      ctx.fillStyle = '#182033'
      ctx.fillRect(0, 0, size, size)
      ctx.drawImage(image, (image.naturalWidth - crop) / 2, (image.naturalHeight - crop) / 2,
        crop, crop, 0, 0, size, size)
      for (const quality of [.88, .72, .56]) {
        const result = canvas.toDataURL('image/jpeg', quality)
        if (isAvatarPhoto(result)) return result
      }
    }
    throw new Error('Could not make a small preview. Try a different photo.')
  } finally { URL.revokeObjectURL(url) }
}
