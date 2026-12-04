import { normalizePlayerAvatar, isAvatarPhoto } from '../src/utils/playerAvatar.js'

// A room photo is a small raster image only: no external URLs, SVG or arbitrary data.
export function roomAvatar(value) {
  const normalized = normalizePlayerAvatar(value)
  if (!normalized || !isAvatarPhoto(normalized)) return normalized
  const body = normalized.slice('data:image/jpeg;base64,'.length)
  const bytes = Buffer.from(body, 'base64')
  if (bytes.toString('base64') !== body || bytes.length < 12 ||
    bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return null
  let frame = false
  for (let i = 2; i < bytes.length - 2;) {
    if (bytes[i++] !== 255) return null
    while (bytes[i] === 255) i++
    const marker = bytes[i++]
    if (marker === 218) return frame ? normalized : null
    if (i + 2 > bytes.length) return null
    const length = bytes.readUInt16BE(i)
    if (length < 2 || i + length > bytes.length) return null
    if ([192, 193, 194].includes(marker)) {
      if (frame || length < 8) return null
      const height = bytes.readUInt16BE(i + 3)
      const width = bytes.readUInt16BE(i + 5)
      if (!height || height > 160 || !width || width > 160) return null
      frame = true
    }
    i += length
  }
  return null
}
