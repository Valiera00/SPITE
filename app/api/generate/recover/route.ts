import { NextRequest, NextResponse } from 'next/server'
import { getSetting } from '@/lib/provider-secrets'
import { getDb } from '@/lib/db'
import { recordAsset, rehostModel3dToR2, rehostToR2 } from '@/lib/r2-upload'
import { isValidFalModel, isValidFalRequestId } from '@/lib/fal-validate'
import { providerForEndpoint } from '@/lib/model-routing'
import { ProviderError, type DirectProvider } from '@/lib/direct-provider'

// Recovery endpoint. fal keeps job results around for ~24h after completion,
// so a generation that "disappeared" from SPITE — because polling failed,
// the user refreshed, the 10-min soft timeout fired, or the node was
// deleted — is usually still retrievable as long as we know the request_id.
//
// Two modes:
//
// 1) Bulk auto-recover. POST {} (or {projectId}) — scans canvas_nodes for
//    any node carrying a `pendingRequestId` + `pendingFalEndpoint` in data,
//    asks fal for each, re-hosts completed outputs into our R2, and
//    records them in generation_history (the assets library). Use this
//    when the user clicks "Recover stuck generations" in Settings.
//
// 2) Manual single recovery. POST { requestId, modelEndpoint, projectId,
//    type? } — pull one specific request that the user located via the
//    fal.ai dashboard. Useful for jobs whose pendingRequestId was already
//    cleared from the node (e.g. user hit Cancel before knowing fal might
//    still complete it).
//
// In both modes the response describes every request that was attempted
// and what happened to it, so the UI / console can summarize.

interface RecoveryItem {
  requestId: string
  modelEndpoint: string
  projectId: string
  // Used for sensible defaults when the node type is unknown (manual mode).
  hintedType?: 'image' | 'video' | '3d'
  // For bulk mode: link the result back to the node it came from.
  nodeId?: string
  prompt?: string
}

interface RecoveryResult {
  requestId: string
  nodeId?: string
  status: 'recovered' | 'still_pending' | 'failed' | 'not_found' | 'error'
  assetUrl?: string
  message?: string
}

async function fetchFalStatus(requestId: string, modelEndpoint: string, falKey: string) {
  const statusRes = await fetch(
    `https://queue.fal.run/${modelEndpoint}/requests/${requestId}/status`,
    { headers: { Authorization: `Key ${falKey}` } },
  )
  return statusRes
}

async function fetchFalResult(requestId: string, modelEndpoint: string, falKey: string) {
  const res = await fetch(
    `https://queue.fal.run/${modelEndpoint}/requests/${requestId}`,
    { headers: { Authorization: `Key ${falKey}` } },
  )
  return res
}

function extractOutputUrl(result: any): { url: string | null; isVideo: boolean } {
  if (result?.video?.url) return { url: result.video.url, isVideo: true }
  if (result?.output?.url) {
    const url = result.output.url
    const isVideo = /\.(mp4|webm|mov|m4v)(?:\?|$)/i.test(url)
    return { url, isVideo }
  }
  if (result?.videos?.length) {
    const v = result.videos[0]
    const url = typeof v === 'string' ? v : v?.url
    if (url) return { url, isVideo: true }
  }
  if (result?.images?.length) {
    const img = result.images[0]
    const url = typeof img === 'string' ? img : img?.url
    if (url) return { url, isVideo: false }
  }
  if (result?.image?.url) return { url: result.image.url, isVideo: false }
  return { url: null, isVideo: false }
}

async function recoverOne(item: RecoveryItem, falKey: string): Promise<RecoveryResult> {
  const direct = providerForEndpoint(item.modelEndpoint)
  if (direct) return recoverDirect(direct, item)
  // Defence-in-depth: bulk-mode recovery reads modelEndpoint from the
  // canvas_nodes jsonb, which was written by an authenticated user. If
  // that data ever gets tampered with (via a future write bug or DB
  // access), we still refuse to interpolate it into the fal URL.
  if (!isValidFalModel(item.modelEndpoint) || !isValidFalRequestId(item.requestId)) {
    return {
      requestId: item.requestId,
      nodeId: item.nodeId,
      status: 'error',
      message: 'Invalid modelEndpoint or requestId — refusing to fetch.',
    }
  }
  const statusRes = await fetchFalStatus(item.requestId, item.modelEndpoint, falKey)
  if (statusRes.status === 404) {
    return {
      requestId: item.requestId,
      nodeId: item.nodeId,
      status: 'not_found',
      message: 'fal says this request does not exist (may have expired after 24h).',
    }
  }
  if (!statusRes.ok) {
    const text = await statusRes.text().catch(() => '')
    return {
      requestId: item.requestId,
      nodeId: item.nodeId,
      status: 'error',
      message: `status check failed: ${statusRes.status} ${text.slice(0, 200)}`,
    }
  }
  const statusData = await statusRes.json()
  const falStatus = statusData.status as string | undefined

  if (falStatus === 'IN_QUEUE' || falStatus === 'IN_PROGRESS') {
    return {
      requestId: item.requestId,
      nodeId: item.nodeId,
      status: 'still_pending',
      message: `fal says ${falStatus}.`,
    }
  }
  if (falStatus === 'FAILED') {
    return {
      requestId: item.requestId,
      nodeId: item.nodeId,
      status: 'failed',
      message: 'fal reports the job failed.',
    }
  }
  if (falStatus !== 'COMPLETED') {
    return {
      requestId: item.requestId,
      nodeId: item.nodeId,
      status: 'error',
      message: `unexpected fal status: ${falStatus}`,
    }
  }

  const resultRes = await fetchFalResult(item.requestId, item.modelEndpoint, falKey)
  if (!resultRes.ok) {
    return {
      requestId: item.requestId,
      nodeId: item.nodeId,
      status: 'error',
      message: `result fetch failed: ${resultRes.status}`,
    }
  }
  const result = await resultRes.json()
  // A 3D result says so itself (model_glb), whatever the caller guessed.
  const glb = typeof result?.model_glb?.url === 'string' ? (result.model_glb.url as string) : null
  const { url, isVideo: detectedVideo } = glb ? { url: glb, isVideo: false } : extractOutputUrl(result)
  if (!url) {
    return {
      requestId: item.requestId,
      nodeId: item.nodeId,
      status: 'error',
      message: 'fal returned no usable output URL.',
    }
  }

  const isVideo = item.hintedType && item.hintedType !== '3d' ? item.hintedType === 'video' : detectedVideo
  const type = glb ? '3d' : isVideo ? 'video' : 'image'

  // Re-host the fal-hosted URL into our R2 so it survives fal's 24h
  // retention. Falls back to the original URL if re-hosting fails.
  let storedUrl = url
  try {
    storedUrl = glb ? await rehostModel3dToR2(glb, result.thumbnail?.url) : await rehostToR2(url)
  } catch (err) {
    console.error('[recover] rehost failed, keeping fal URL:', err)
  }

  try {
    // Mark recovered=true so the UI can show a blue badge on these
    // assets — lets the user spot the ones that came back from a
    // stuck/timed-out generation vs. fresh ones.
    await recordAsset(
      type,
      item.modelEndpoint,
      item.prompt || 'Recovered generation',
      storedUrl,
      item.projectId,
      { recovered: true },
    )
  } catch (err) {
    console.error('[recover] recordAsset failed:', err)
    return {
      requestId: item.requestId,
      nodeId: item.nodeId,
      status: 'error',
      message: 'Output retrieved but failed to record in assets library.',
      assetUrl: storedUrl,
    }
  }

  return {
    requestId: item.requestId,
    nodeId: item.nodeId,
    status: 'recovered',
    assetUrl: storedUrl,
    message: `Saved as ${type === '3d' ? '3D model' : type} in your assets library.`,
  }
}

export async function POST(request: NextRequest) {
  const falKey = await getSetting('FAL_KEY')
  if (!falKey) {
    return NextResponse.json({ error: 'No fal.ai API key yet. Add it in Settings → fal.ai API Key.' }, { status: 500 })
  }

  const body = await request.json().catch(() => ({}))

  // Backfill mode: mark every asset in the recent window as recovered
  // without re-running the fal lookup. Used to flag generations
  // recovered BEFORE the badge feature shipped. Defaults to "last 2
  // hours" but the caller can pass `withinHours` to widen it.
  if (body.mode === 'backfill-recent') {
    const sql = getDb()
    await sql`ALTER TABLE generation_history ADD COLUMN IF NOT EXISTS recovered boolean DEFAULT false`
    const hours = Math.max(0.25, Math.min(72, Number(body.withinHours) || 2))
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000)
    const updated = await sql`
      UPDATE generation_history
      SET recovered = true
      WHERE created_at > ${cutoff.toISOString()}
        AND COALESCE(recovered, false) = false
        ${body.projectId ? sql`AND project_id = ${String(body.projectId)}` : sql``}
        ${body.modelLike ? sql`AND model ILIKE ${String(body.modelLike)}` : sql``}
      RETURNING id, model, prompt, created_at
    `
    return NextResponse.json({
      mode: 'backfill-recent',
      hours,
      marked: updated.length,
      assets: updated,
    })
  }

  // Manual single-request mode.
  if (body.requestId && body.modelEndpoint) {
    if (!body.projectId) {
      return NextResponse.json(
        { error: 'projectId is required so we know where to file the recovered asset.' },
        { status: 400 },
      )
    }
    // Validate before either reaches the fal URL interpolation.
    // Without this an attacker can pass modelEndpoint="../@evil/path"
    // and turn this route into an SSRF primitive.
    const requestIdRaw = String(body.requestId)
    const modelEndpointRaw = String(body.modelEndpoint)
    if (!isValidFalModel(modelEndpointRaw) || !isValidFalRequestId(requestIdRaw)) {
      return NextResponse.json(
        { error: 'Invalid modelEndpoint or requestId' },
        { status: 400 },
      )
    }
    const result = await recoverOne(
      {
        requestId: requestIdRaw,
        modelEndpoint: modelEndpointRaw,
        projectId: String(body.projectId),
        prompt: body.prompt ? String(body.prompt) : undefined,
        hintedType: body.type === 'video' || body.type === 'image' || body.type === '3d' ? body.type : undefined,
      },
      falKey,
    )
    return NextResponse.json({ mode: 'manual', results: [result] })
  }

  // Bulk mode — scan canvas_nodes for any node holding a pendingRequestId.
  const sql = getDb()
  const projectFilter = body.projectId ? String(body.projectId) : null
  const rows = await (projectFilter
    ? sql`
        SELECT projectId, nodeId, data, type
        FROM canvas_nodes
        WHERE projectId = ${projectFilter}::text
          AND data->>'pendingRequestId' IS NOT NULL
          AND data->>'pendingFalEndpoint' IS NOT NULL
      `
    : sql`
        SELECT projectId, nodeId, data, type
        FROM canvas_nodes
        WHERE data->>'pendingRequestId' IS NOT NULL
          AND data->>'pendingFalEndpoint' IS NOT NULL
      `)

  if (rows.length === 0) {
    return NextResponse.json({
      mode: 'bulk',
      scanned: 0,
      results: [],
      message: 'No nodes with pending fal requests were found.',
    })
  }

  // Process sequentially so a slow fal endpoint doesn't fan out into a
  // burst of parallel requests against the same backend.
  const results: RecoveryResult[] = []
  for (const row of rows as any[]) {
    const data = (row.data || {}) as any
    const requestId = String(data.pendingRequestId)
    const modelEndpoint = String(data.pendingFalEndpoint)
    const projectId = String(row.projectid ?? row.projectId)
    const hintedType =
      row.type === 'videoGen' ? 'video' : row.type === 'imageGen' ? 'image' : row.type === 'model3dGen' ? '3d' : undefined
    const result = await recoverOne(
      {
        requestId,
        modelEndpoint,
        projectId,
        hintedType,
        nodeId: String(row.nodeid ?? row.nodeId),
        prompt: data.prompt ? String(data.prompt) : undefined,
      },
      falKey,
    )
    results.push(result)
  }

  // Clean up the pending markers on nodes whose request resolved
  // (recovered / failed / not_found) so the canvas isn't stuck "in queue"
  // forever on the next page load.
  const cleared: string[] = results
    .filter(r => r.status === 'recovered' || r.status === 'failed' || r.status === 'not_found')
    .map(r => r.nodeId!)
    .filter(Boolean)
  if (cleared.length) {
    try {
      await sql`
        UPDATE canvas_nodes
        SET data = data
          - 'pendingRequestId'
          - 'pendingFalEndpoint'
          - 'pendingStartedAt'
        WHERE nodeId = ANY(${cleared}::text[])
      `
    } catch (err) {
      console.error('[recover] failed to clear pending markers:', err)
    }
  }

  return NextResponse.json({
    mode: 'bulk',
    scanned: rows.length,
    recovered: results.filter(r => r.status === 'recovered').length,
    stillPending: results.filter(r => r.status === 'still_pending').length,
    failed: results.filter(r => r.status === 'failed').length,
    notFound: results.filter(r => r.status === 'not_found').length,
    errors: results.filter(r => r.status === 'error').length,
    results,
  })
}
// Recovery for jobs submitted straight to a model maker's API
// (lib/model-routing.ts).
async function recoverDirect(p: DirectProvider, item: RecoveryItem): Promise<RecoveryResult> {
  const base = { requestId: item.requestId, nodeId: item.nodeId }
  if (!p.isValidEndpoint(item.modelEndpoint) || !p.isValidTaskId(item.requestId)) {
    return { ...base, status: 'error', message: 'Invalid modelEndpoint or requestId — refusing to fetch.' }
  }
  let task
  try {
    task = await p.get(item.requestId)
  } catch (err) {
    if (err instanceof ProviderError && err.status === 404) {
      return { ...base, status: 'not_found', message: `${p.label} has no record of this task (results expire after 24h).` }
    }
    return { ...base, status: 'error', message: `status check failed: ${err instanceof Error ? err.message : 'unknown'}` }
  }
  if (task.status === 'IN_QUEUE' || task.status === 'IN_PROGRESS') {
    return { ...base, status: 'still_pending', message: `${p.label} says ${task.status}.` }
  }
  if (task.status === 'FAILED' || !task.videoUrl) {
    return { ...base, status: 'failed', message: task.error || `${p.label} reports the job failed.` }
  }
  let storedUrl = task.videoUrl
  try {
    storedUrl = await rehostToR2(task.videoUrl, [new URL(task.videoUrl).hostname.toLowerCase()])
  } catch (err) {
    console.error(`[recover] rehost failed, keeping ${p.label} URL:`, err)
  }
  try {
    await recordAsset('video', item.modelEndpoint, item.prompt || 'Recovered generation', storedUrl, item.projectId, { recovered: true })
  } catch (err) {
    console.error('[recover] recordAsset failed:', err)
    return { ...base, status: 'error', message: 'Output retrieved but failed to record in assets library.', assetUrl: storedUrl }
  }
  return { ...base, status: 'recovered', assetUrl: storedUrl, message: 'Saved as video in your assets library.' }
}
