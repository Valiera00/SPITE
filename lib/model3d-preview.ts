import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { dedup, prune, simplify, textureCompress, weld } from '@gltf-transform/functions'
import { MeshoptDecoder, MeshoptSimplifier } from 'meshoptimizer'
import sharp from 'sharp'
import { getR2Client, isRasterImage, preview3dKeyFor } from './r2-upload'

// A finished model can hold two million polygons and 8k textures: fine to open
// on its own, far too heavy to keep live on a board beside twenty others. This
// makes a light copy once, on first request, and stores it beside the model.

const MAX_TRIANGLES = 60_000
const TEXTURE_SIZE = 1024
/** Below this, a model that is also low on polygons is its own light copy. */
const LIGHT_BYTES = 3_000_000

/** The light copy of a GLB, or null when the file is light enough already. */
export async function lightenGlb(glb: Uint8Array): Promise<Uint8Array | null> {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder })
  const doc = await io.readBinary(glb)
  let triangles = 0
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const p of mesh.listPrimitives()) {
      triangles += (p.getIndices()?.getCount() ?? p.getAttribute('POSITION')?.getCount() ?? 0) / 3
    }
  }
  if (triangles <= MAX_TRIANGLES && glb.length <= LIGHT_BYTES) return null

  // Only real PNG/JPEG/WebP reaches sharp, whatever the file claims.
  for (const t of doc.getRoot().listTextures()) {
    const image = t.getImage()
    if (!image || !isRasterImage(image)) t.dispose()
  }
  const steps = [dedup()]
  if (triangles > MAX_TRIANGLES) {
    await MeshoptSimplifier.ready
    steps.push(weld(), simplify({ simplifier: MeshoptSimplifier, ratio: MAX_TRIANGLES / triangles, error: 0.02 }))
  }
  steps.push(textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [TEXTURE_SIZE, TEXTURE_SIZE], quality: 80 }), prune())
  await doc.transform(...steps)
  return io.writeBinary(doc)
}

const making = new Map<string, Promise<Buffer | null>>()

/** The stored light copy of a model, made on first request. Null when it can't be made. */
export async function getOrCreateModelPreview(key: string): Promise<Buffer | null> {
  const Bucket = process.env.R2_BUCKET_NAME!
  try {
    const stored = await getR2Client().send(new GetObjectCommand({ Bucket, Key: preview3dKeyFor(key) }))
    const bytes = await stored.Body?.transformToByteArray()
    if (bytes?.length) return Buffer.from(bytes)
  } catch {
    // Not made yet.
  }
  // Two nodes showing the same model must not both do the work.
  let job = making.get(key)
  if (!job) {
    job = make(key).finally(() => making.delete(key))
    making.set(key, job)
  }
  return job
}

async function make(key: string): Promise<Buffer | null> {
  const Bucket = process.env.R2_BUCKET_NAME!
  try {
    const original = await getR2Client().send(new GetObjectCommand({ Bucket, Key: key }))
    const bytes = await original.Body?.transformToByteArray()
    if (!bytes?.length) return null
    const light = Buffer.from((await lightenGlb(bytes)) ?? bytes)
    await getR2Client().send(
      new PutObjectCommand({ Bucket, Key: preview3dKeyFor(key), Body: light, ContentType: 'model/gltf-binary' }),
    )
    return light
  } catch (err) {
    console.error('[3d] light copy failed for', key, err)
    return null
  }
}
