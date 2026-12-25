import { NextRequest, NextResponse } from 'next/server'
import { getSetting } from '@/lib/provider-secrets'
import { recordAsset, rehostModel3dToR2, rehostToR2 } from '@/lib/r2-upload'
import { isValidFalModel, isValidFalRequestId } from '@/lib/fal-validate'
import { rollbackSpendByRequestId } from '@/lib/spend-gate'
import { providerForEndpoint } from '@/lib/model-routing'
import { ProviderError, type DirectProvider } from '@/lib/direct-provider'
import { later, recordFinished, recordStillRunning } from '@/lib/generation-timings'

export async function GET(request: NextRequest) {
  {
    const { searchParams } = new URL(request.url)
    const direct = providerForEndpoint(searchParams.get('model'))
    if (direct) return directStatus(direct, searchParams)
  }
  const falKey = await getSetting('FAL_KEY')
  if (!falKey) {
    return NextResponse.json({ error: 'No fal.ai API key yet. Add it in Settings → fal.ai API Key.' }, { status: 500 })
  }

  const { searchParams } = new URL(request.url)
  const requestId = searchParams.get('request_id')
  const model = searchParams.get('model')

  if (!requestId || !model) {
    return NextResponse.json({ error: 'request_id and model are required' }, { status: 400 })
  }
  // Refuse any attempt to interpolate a non-fal hostname / path-traversal
  // segment into the fal queue URL — SSRF defence.
  if (!isValidFalModel(model) || !isValidFalRequestId(requestId)) {
    return NextResponse.json({ error: 'Invalid model or request_id' }, { status: 400 })
  }

  try {
    // Check status via fal.ai REST API
    const statusRes = await fetch(`https://queue.fal.run/${model}/requests/${requestId}/status`, {
      headers: { 'Authorization': `Key ${falKey}` },
    })

    if (!statusRes.ok) {
      const text = await statusRes.text()
      console.error('[fal.ai] Status check failed:', statusRes.status, text)
      return NextResponse.json({ error: text }, { status: statusRes.status })
    }

    const statusData = await statusRes.json()
    const status = statusData.status // 'IN_QUEUE' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED'

    if (status === 'COMPLETED') {
      // Fetch the result
      const resultRes = await fetch(`https://queue.fal.run/${model}/requests/${requestId}`, {
        headers: { 'Authorization': `Key ${falKey}` },
      })
      
      if (!resultRes.ok) {
        const errText = await resultRes.text()
        console.error('[fal.ai] Result fetch failed:', resultRes.status, errText)
        // A 4xx means the job finished but with an error (e.g. invalid params).
        // Surface it as FAILED so the node never spins forever. 5xx may be a
        // transient blip, so keep polling in that case.
        if (resultRes.status >= 400 && resultRes.status < 500) {
          let msg = 'Generation failed'
          try {
            const j = JSON.parse(errText)
            const first = Array.isArray(j.detail) ? j.detail[0] : null
            if (first && typeof first === 'object') {
              // Include which field fal complained about (e.g. "elements.0.frontal_image_url")
              const loc = Array.isArray(first.loc)
                ? first.loc.filter((s: any) => s !== 'body').join('.')
                : ''
              const detailMsg = first.msg || ''
              msg = loc ? `${loc}: ${detailMsg}` : (detailMsg || msg)
            } else {
              msg = (typeof j.detail === 'string' ? j.detail : '') || j.error || msg
            }
          } catch {}
          // Job finished but failed (bad params, moderation reject, etc.) —
          // refund the reserved spend so a failed attempt doesn't eat the
          // hourly cap. Idempotent across repeated polls.
          await rollbackSpendByRequestId(requestId)
          later(recordFinished(requestId, 'failed'))
          return NextResponse.json({
            status: 'FAILED',
            error: typeof msg === 'string' ? msg : 'Generation failed',
            requestId,
          })
        }
        return NextResponse.json({ status: 'IN_PROGRESS', requestId })
      }
      
      const result = await resultRes.json()
      // Stamp the finish now, before the result is copied into our own storage:
      // that copy can take a while and isn't part of how long the model took.
      later(recordFinished(requestId, 'done', Number(statusData?.metrics?.inference_time)))
      console.log('[fal.ai] Result received:', JSON.stringify(result).slice(0, 200))
      
      const output = extractOutputUrls(result)

      // Persist outputs into our own R2 (fal URLs are temporary) and record
      // each in the asset library. Re-hosting falls back to the fal URL on
      // error so a storage hiccup never loses the generation.
      if (output.url) {
        try {
          const isVideo = !!output.videos
          const prompt = searchParams.get('prompt') || 'Generated asset'
          const projectId = searchParams.get('projectId')
          const canRecord = !!projectId && projectId !== 'undefined' && projectId !== 'null'

          const rehost = async (u: string) => {
            if (u.startsWith('http')) {
              try {
                return await rehostToR2(u)
              } catch (rehostErr) {
                console.error('[r2] Re-host failed, keeping fal URL:', rehostErr)
              }
            }
            return u
          }

          if (output.models?.length) {
            let stored = output.url
            try {
              stored = await rehostModel3dToR2(output.url, output.still)
            } catch (rehostErr) {
              console.error('[r2] Re-host of 3D model failed, keeping fal URL:', rehostErr)
            }
            output.models = [stored]
            output.url = stored
            if (canRecord) await recordAsset('3d', model, searchParams.get('prompt') || '3D model', stored, projectId!)
          } else if (isVideo) {
            const stored = await rehost(output.url)
            output.url = stored
            if (output.videos?.length) output.videos[0] = stored
            if (canRecord) await recordAsset('video', model, prompt, stored, projectId!)
          } else {
            // One or more images — re-host + record each, preserving order.
            const sources = output.images?.length ? output.images : [output.url]
            const stored: string[] = []
            for (const u of sources) {
              const s = await rehost(u)
              stored.push(s)
              if (canRecord) await recordAsset('image', model, prompt, s, projectId!)
            }
            output.images = stored
            output.url = stored[0]
          }
        } catch (err) {
          console.error('[r2] Failed to record asset:', err)
          // Don't fail the response - asset still generated
        }
      }

      delete output.still // stored beside the model by now; the provider's link expires
      return NextResponse.json({
        status: 'COMPLETED',
        output,
        requestId,
      })
    }

    if (status === 'FAILED') {
      // Refund the reservation — the job failed, so it shouldn't count against
      // the hourly spend cap. Idempotent across repeated polls.
      await rollbackSpendByRequestId(requestId)
      later(recordFinished(requestId, 'failed'))
      return NextResponse.json({
        status: 'FAILED',
        error: statusData.error || 'Generation failed',
        requestId,
      })
    }

    later(() => recordStillRunning(requestId, status === 'IN_PROGRESS'))
    return NextResponse.json({
      status,
      position: statusData.queue_position,
      requestId,
    })
  } catch (error: any) {
    console.error('[fal.ai] Status error:', error)
    // Don't surface raw error message — could leak internal hostnames.
    return NextResponse.json({ error: 'Status check failed' }, { status: 500 })
  }
}

interface Output {
  images?: string[]
  videos?: string[]
  /** 3D models (GLB). */
  models?: string[]
  /** The provider's picture of a 3D model. */
  still?: string
  url?: string
}

function extractOutputUrls(result: any): Output {
  const output: Output = {}

  if (result.model_glb?.url) {
    return {
      models: [result.model_glb.url],
      still: typeof result.thumbnail?.url === 'string' ? result.thumbnail.url : undefined,
      url: result.model_glb.url,
    }
  }

  if (result.images?.length) {
    const imgs = result.images.map((img: any) => typeof img === 'string' ? img : img.url) as string[]
    output.images = imgs
    output.url = imgs[0]
  }
  if (result.image?.url) {
    output.images = [result.image.url]
    output.url = result.image.url
  }
  if (result.video?.url) {
    output.videos = [result.video.url]
    output.url = result.video.url
  }
  if (result.output?.url) {
    output.url = result.output.url
  }

  return output
}

// Same contract as the fal path above, for jobs submitted to a model maker's
// API directly (pseudo-endpoint "<provider>/<model>", see lib/model-routing.ts).
async function directStatus(p: DirectProvider, searchParams: URLSearchParams) {
  const requestId = searchParams.get('request_id')
  const model = searchParams.get('model')
  if (!p.isValidEndpoint(model) || !p.isValidTaskId(requestId)) {
    return NextResponse.json({ error: 'Invalid model or request_id' }, { status: 400 })
  }
  try {
    const task = await p.get(requestId)
    if (task.status === 'FAILED') {
      await rollbackSpendByRequestId(requestId)
      later(recordFinished(requestId, 'failed'))
      return NextResponse.json({ status: 'FAILED', error: task.error || 'Generation failed', requestId })
    }
    if (task.status !== 'COMPLETED' || !task.videoUrl) {
      later(() => recordStillRunning(requestId, task.status === 'IN_PROGRESS'))
      return NextResponse.json({ status: task.status, requestId })
    }
    later(recordFinished(requestId, 'done'))
    // Direct providers' links expire after 24h: keep our own copy. The host
    // comes from the provider's authenticated response, so it is allowed for
    // this rehost.
    let stored = task.videoUrl
    try {
      stored = await rehostToR2(task.videoUrl, [new URL(task.videoUrl).hostname.toLowerCase()])
    } catch (err) {
      console.error(`[${p.id}] Re-host failed, keeping ${p.label} URL (expires in 24h):`, err)
    }
    const projectId = searchParams.get('projectId')
    if (projectId && projectId !== 'undefined' && projectId !== 'null') {
      try {
        await recordAsset('video', model, searchParams.get('prompt') || 'Generated asset', stored, projectId)
      } catch (err) {
        console.error('[r2] Failed to record asset:', err)
      }
    }
    return NextResponse.json({ status: 'COMPLETED', output: { videos: [stored], url: stored }, requestId })
  } catch (err) {
    if (err instanceof ProviderError && err.status === 404) {
      await rollbackSpendByRequestId(requestId)
      return NextResponse.json({ status: 'FAILED', error: `${p.label} has no record of this task`, requestId })
    }
    console.error(`[${p.id}] Status error:`, err)
    return NextResponse.json(
      { error: 'Status check failed' },
      { status: err instanceof ProviderError && err.status ? err.status : 500 },
    )
  }
}
