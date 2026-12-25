// Pictures for a 3D model. Hunyuan 3D takes 128 to 5000 px per side, under
// 10 MB as sent and under 6 MB once turned into a PNG. A 4K still breaks the
// last one easily, so anything that isn't plainly inside the limits is sent as
// a smaller PNG copy, kept beside the original's thumbnail and deleted with it
// (deleteThumbFor in lib/r2-upload.ts).

import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { getR2Client, input3dKeyFor, isRasterImage, toFalFetchableUrl } from './r2-upload'

/** A picture that can't be used, in words for the person who picked it. */
export class Input3dError extends Error {}

const PROXY = '/api/r2-image/'
const MIN_SIDE = 128
const MAX_PNG_BYTES = 5.5 * 1024 * 1024
const SIZES = [2048, 1600, 1280, 1024, 768]

/** An address fal can fetch for this picture, within the 3D model's limits. */
export async function prepare3dImage(url: string): Promise<string> {
  const at = url.indexOf(PROXY)
  if (at === -1) return url // not in our storage: already public, sent as it is
  const key = decodeURIComponent(url.slice(at + PROXY.length).split('?')[0])
  const client = getR2Client()
  const Bucket = process.env.R2_BUCKET_NAME!
  const obj = await client.send(new GetObjectCommand({ Bucket, Key: key }))
  const bytes = Buffer.from((await obj.Body?.transformToByteArray()) || [])
  if (!isRasterImage(bytes)) throw new Input3dError('A 3D model can only be made from a PNG, JPEG or WebP picture.')
  const meta = await sharp(bytes).metadata()
  const w = meta.width || 0, h = meta.height || 0
  if (Math.min(w, h) < MIN_SIDE) throw new Input3dError(`That picture is ${w}x${h}. A 3D model needs at least ${MIN_SIDE} pixels on each side.`)
  if (meta.format === 'png' && bytes.length <= MAX_PNG_BYTES && Math.max(w, h) <= SIZES[0]) return (await toFalFetchableUrl(url))!

  for (const size of SIZES) {
    const png = await sharp(bytes).rotate().resize(size, size, { fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true })
    if (png.data.length > MAX_PNG_BYTES) continue
    if (Math.min(png.info.width, png.info.height) < MIN_SIDE) throw new Input3dError('That picture is too long and thin for a 3D model.')
    const copy = input3dKeyFor(key)
    await client.send(new PutObjectCommand({ Bucket, Key: copy, Body: png.data, ContentType: 'image/png' }))
    return (await toFalFetchableUrl(PROXY + copy))!
  }
  throw new Input3dError('That picture can’t be made small enough for a 3D model.')
}
