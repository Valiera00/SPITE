import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { getR2Client, isRasterImage, thumbKeyFor, THUMB_WIDTH } from './r2-upload'

// Return the stored thumbnail for `key`, generating and storing it on first
// request. Returns null on any failure (missing original, undecodable image,
// R2 error) so the caller can fall back to serving the original — a
// thumbnail problem must never turn into a broken image.
export async function getOrCreateThumbnail(key: string): Promise<Buffer | null> {
  const client = getR2Client()
  const Bucket = process.env.R2_BUCKET_NAME!
  const thumbKey = thumbKeyFor(key)
  try {
    const existing = await client.send(new GetObjectCommand({ Bucket, Key: thumbKey }))
    const bytes = await existing.Body?.transformToByteArray()
    if (bytes?.length) return Buffer.from(bytes)
  } catch {
    // Not generated yet (NoSuchKey) — fall through and make it.
  }
  try {
    const original = await client.send(new GetObjectCommand({ Bucket, Key: key }))
    const bytes = await original.Body?.transformToByteArray()
    if (!bytes?.length) return null
    // Only real PNG/JPEG/WebP reaches sharp, whatever the file is named.
    // Anything else falls back to serving the original.
    if (!isRasterImage(bytes)) return null
    // fit 'outside': the SHORTER side lands on THUMB_WIDTH, so a square
    // object-cover tile stays sharp whatever the source aspect ratio.
    // rotate() with no args applies EXIF orientation before the strip.
    const thumb = await sharp(Buffer.from(bytes))
      .rotate()
      .resize(THUMB_WIDTH, THUMB_WIDTH, { fit: 'outside', withoutEnlargement: true })
      .webp({ quality: 76 })
      .toBuffer()
    await client.send(
      new PutObjectCommand({ Bucket, Key: thumbKey, Body: thumb, ContentType: 'image/webp' }),
    )
    return thumb
  } catch (err) {
    console.error('[thumbnails] failed for', key, err)
    return null
  }
}

/** The still stored beside a 3D model, or null when it has none. */
export async function getModel3dStill(key: string): Promise<Buffer | null> {
  try {
    const obj = await getR2Client().send(
      new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: thumbKeyFor(key) }),
    )
    const bytes = await obj.Body?.transformToByteArray()
    return bytes?.length ? Buffer.from(bytes) : null
  } catch {
    return null
  }
}

export interface Preview {
  data: Buffer
  /** Pixel size of the stored original. */
  width: number
  height: number
}

/**
 * A one-off JPEG rendition of a stored image, longest side at most `size`,
 * with the original's pixel size. Not stored: for views that are requested
 * rarely and at varying sizes. Null when the object is missing or isn't a
 * still image.
 */
export async function renderPreview(key: string, size: number): Promise<Preview | null> {
  try {
    const original = await getR2Client().send(
      new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: key }),
    )
    const bytes = await original.Body?.transformToByteArray()
    if (!bytes?.length || !isRasterImage(bytes)) return null
    const input = Buffer.from(bytes)
    const meta = await sharp(input).metadata()
    if (!meta.width || !meta.height) return null
    // EXIF orientations 5-8 are stored on their side: report the upright size.
    const sideways = (meta.orientation ?? 1) >= 5
    const data = await sharp(input)
      .rotate()
      .resize(size, size, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer()
    return { data, width: sideways ? meta.height : meta.width, height: sideways ? meta.width : meta.height }
  } catch (err) {
    console.error('[thumbnails] preview failed for', key, err)
    return null
  }
}

/** Pixel size of an image buffer (e.g. a stored thumbnail, which keeps the original's shape). */
export async function imageSize(buffer: Buffer): Promise<{ width: number; height: number } | null> {
  try {
    const { width, height } = await sharp(buffer).metadata()
    return width && height ? { width, height } : null
  } catch {
    return null
  }
}

/**
 * Pixel size of a stored image, read from the start of the file only (the
 * size sits in the header of PNG, WebP and GIF, and near the start of a JPEG).
 * Null when it can't be told.
 */
export async function originalSize(key: string): Promise<{ width: number; height: number } | null> {
  try {
    const head = await getR2Client().send(
      new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: key, Range: 'bytes=0-262143' }),
    )
    const bytes = await head.Body?.transformToByteArray()
    return bytes?.length ? sizeFromHeader(bytes) : null
  } catch {
    return null
  }
}

export function sizeFromHeader(b: Uint8Array): { width: number; height: number } | null {
  const u16be = (i: number) => (b[i] << 8) | b[i + 1]
  const u32be = (i: number) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3]
  const u16le = (i: number) => b[i] | (b[i + 1] << 8)
  const u24le = (i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)
  const ok = (w: number, h: number) => (w > 0 && h > 0 ? { width: w, height: h } : null)
  // PNG: width and height in the IHDR chunk.
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return ok(u32be(16), u32be(20))
  // GIF
  if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return ok(u16le(6), u16le(8))
  // WebP: lossy (VP8), lossless (VP8L) or extended (VP8X).
  if (b.length > 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const chunk = String.fromCharCode(b[12], b[13], b[14], b[15])
    if (chunk === 'VP8 ') return ok(u16le(26) & 0x3fff, u16le(28) & 0x3fff)
    if (chunk === 'VP8L') {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)
      return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
    }
    if (chunk === 'VP8X') return ok(u24le(24) + 1, u24le(27) + 1)
    return null
  }
  // JPEG: walk the markers to the first start-of-frame. EXIF rotation isn't
  // applied here; generated images don't carry it.
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue }
      const marker = b[i + 1]
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
      const len = u16be(i + 2)
      const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (sof) return ok(u16be(i + 7), u16be(i + 5))
      if (len < 2) return null
      i += 2 + len
    }
  }
  return null
}
