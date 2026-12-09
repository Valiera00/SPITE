import { createFalClient } from '@fal-ai/client'
import { buildModelInput, getModelById } from './fal-models'
import { isValidFalModel, isValidFalRequestId } from './fal-validate'

export const FAL_SESSION_KEY = 'spite-fal-key'
const json = (data: unknown, status = 200) => Response.json(data, { status })

type ReferenceGroup = { urls?: string[] }
type GenerationInput = {
  modelId: string
  projectId?: string
  prompt?: string
  referenceImageUrl?: string
  endImageUrl?: string
  referenceImageUrls?: string[]
  referenceGroups?: ReferenceGroup[]
  settings?: Parameters<typeof buildModelInput>[2] & {
    numImages?: number
    videoUrl?: string
    audioUrl?: string
  }
}

async function submit(body: GenerationInput, key: string, signal?: AbortSignal | null) {
  const { modelId, prompt = '', referenceImageUrl, endImageUrl, referenceImageUrls, referenceGroups, settings } = body
  const model = getModelById(modelId)
  if (!model) return json({ error: 'Unknown model' }, 400)
  if (model.inputTypes.includes('text') && !model.optionalPrompt && !prompt.trim()) {
    return json({ error: 'Prompt required for this model' }, 400)
  }

  const client = createFalClient({ credentials: key })
  const prepared = new Map<string, Promise<string>>()
  function toFalFetchableUrl(url?: string) {
    if (!url) return Promise.resolve(undefined)
    const source = new URL(url, location.origin)
    if (source.origin !== location.origin && source.protocol === 'https:') return Promise.resolve(source.href)
    let upload = prepared.get(url)
    if (!upload) {
      upload = (async () => {
        const response = await fetch(source.href, { signal })
        if (!response.ok) throw new Error('Could not read reference media')
        return client.storage.upload(await response.blob())
      })()
      prepared.set(url, upload)
    }
    return upload
  }

  const [referenceImageSigned, endImageSigned] = await Promise.all([
    toFalFetchableUrl(referenceImageUrl), toFalFetchableUrl(endImageUrl),
  ])
  const incoming = referenceGroups ?? referenceImageUrls?.map((url) => ({ urls: [url] })) ?? []
  const refGroupsSigned = (await Promise.all(incoming.map(async (group) => ({
    urls: (await Promise.all((group.urls || []).map(toFalFetchableUrl))).filter((url): url is string => !!url),
  })))).filter((group) => group.urls.length > 0)
  const refsSigned = refGroupsSigned.flatMap((group) => group.urls)
  const hasFolderRefs = refsSigned.length > 0
  const hasRefsViaRefParam = hasFolderRefs && !!model.referenceParam
  const hasRefsViaImageParam =
    hasFolderRefs && !model.referenceParam && !!model.imageParam
  const usesSeparateRefEndpoint = hasRefsViaRefParam && !!model.referenceModel
  const hasFrame = !!(referenceImageUrl || endImageUrl) && model.inputTypes.includes('image')

  // fal only uses references the prompt cites (@Image1 / @Element1). Auto-append
  // citations if the user didn't write any.
  let finalPrompt: string = prompt
  if (hasRefsViaRefParam && model.referenceCite && !/@(image|element)\d/i.test(prompt)) {
    const cites = refsSigned.map((_, i) => `${model.referenceCite}${i + 1}`).join(' ')
    finalPrompt = `${prompt} ${cites}`.trim()
  }

  // Build the input using model-specific parameter mapping. Always pass the
  // folder refs through — buildModelInput decides whether they flow into
  // imageParam (image_urls/image_url) or referenceParam. Grouped form is
  // preferred so element-based models can build one element per subject.
  const input = buildModelInput(model, finalPrompt, {
    aspectRatio: settings?.aspectRatio,
    duration: settings?.duration,
    resolution: settings?.resolution,
    enableAudio: settings?.enableAudio,
    enableLoop: settings?.enableLoop,
    // Separate reference endpoints don't accept first/end frame inputs.
    imageUrl: usesSeparateRefEndpoint ? undefined : (referenceImageSigned || undefined),
    endImageUrl: usesSeparateRefEndpoint ? undefined : (endImageSigned || undefined),
    referenceImageUrls: hasFolderRefs ? refsSigned : undefined,
    referenceGroups: hasFolderRefs ? refGroupsSigned : undefined,
    // Pass through the upscaler mode so buildModelInput can pick the
    // right Topaz model variant (Proteus vs Starlight HQ).
    upscaleMode: settings?.upscaleMode,
    colormap: settings?.colormap,
    // Kling 2.6 voice IDs (comma-separated string). buildModelInput
    // parses, dedupes, and caps at 2 per fal's documented max.
    voiceIds: settings?.voiceIds,
  })

  // Batch image count — image models only (video models produce one clip).
  if (model.category === 'image' && settings?.numImages) {
    input.num_images = Math.max(1, Math.min(4, Number(settings.numImages) || 1))
  }

  // Video-to-video: pass a connected source video through if provided
  // (also signed so fal can fetch it).
  if (settings?.videoUrl) {
    input.video_url = await toFalFetchableUrl(settings.videoUrl)
  }


  if (settings?.audioUrl && model.id === 'kling-2.6') {
    const audioUrl = await toFalFetchableUrl(settings.audioUrl)
    const voice = await client.subscribe('fal-ai/kling-video/create-voice', { input: { voice_url: audioUrl! } })
    const voiceId = (voice.data as { voice_id?: string }).voice_id
    if (voiceId) input.voice_ids = Array.from(new Set([voiceId, ...((input.voice_ids as string[]) || [])])).slice(0, 2)
  }

  let endpoint = model.falModel
  if (usesSeparateRefEndpoint) {
    endpoint = model.referenceModel!
  } else if ((hasRefsViaRefParam || hasRefsViaImageParam || hasFrame) && model.editModel) {
    endpoint = model.editModel
  }


  const response = await fetch(`https://queue.fal.run/${endpoint}`, {
    method: 'POST', signal, redirect: 'error',
    headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!response.ok) return upstreamError(response)
  const queued = await response.json()
  const pollModel = typeof queued.status_url === 'string'
    ? queued.status_url.match(/^https:\/\/queue\.fal\.run\/(.+?)\/requests\//)?.[1]
    : undefined
  return json({ request_id: queued.request_id, model: pollModel ?? endpoint, modelId: model.id, category: model.category })
}

async function upstreamError(response: Response) {
  const body = await response.json().catch(() => ({}))
  const error = Array.isArray(body.detail) ? body.detail[0]?.msg : body.detail || body.error
  return json({ error: typeof error === 'string' ? error : `fal returned HTTP ${response.status}` }, response.status)
}

async function persistResult(source: string, requestId: string, index: number, query: URLSearchParams, type: string) {
  const url = `/api/local-media/${requestId}-${index}`
  const existing = await fetch(url, { method: 'HEAD' })
  if (!existing.ok) {
    if (new URL(source).protocol !== 'https:') throw new Error('Invalid model output URL')
    const sourceResponse = await fetch(source)
    if (!sourceResponse.ok) throw new Error('Could not download result from fal')
    const saved = await fetch(url, { method: 'PUT', body: await sourceResponse.blob() })
    if (!saved.ok) throw new Error('Could not save generated file on this device')
  }

  const projectId = query.get('projectId')
  if (projectId && projectId !== 'undefined' && projectId !== 'null') {
    const recorded = await fetch('/api/assets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, type, projectId, model: query.get('model'), prompt: query.get('prompt') }),
    })
    if (!recorded.ok) throw new Error('Could not add generated file to local project')
  }
  return url
}

type FalMedia = { url?: string }
type FalOutput = { images?: (string | FalMedia)[]; image?: FalMedia; video?: FalMedia; output?: FalMedia }

export async function localGenerationFetch(path: string, init?: RequestInit): Promise<Response> {
  const key = sessionStorage.getItem(FAL_SESSION_KEY)
  if (!key) return json({ status: 'FAILED', error: 'Add your fal API key in Settings for this tab' }, 403)
  const url = new URL(path, location.origin)
  const query = url.searchParams
  try {
    if (url.pathname.endsWith('/submit')) return await submit(JSON.parse(String(init?.body)), key, init?.signal)

    const cancel = url.pathname.endsWith('/cancel')
    const params = cancel ? JSON.parse(String(init?.body)) : Object.fromEntries(query)
    const { model, request_id: requestId } = params
    if (!isValidFalModel(model) || !isValidFalRequestId(requestId)) {
      return json({ status: 'FAILED', error: 'Invalid fal model or request ID' }, 400)
    }

    const base = `https://queue.fal.run/${model}/requests/${requestId}`
    const options = { headers: { Authorization: `Key ${key}` }, signal: init?.signal, redirect: 'error' as const }
    const response = await fetch(base + (cancel ? '/cancel' : '/status'), { ...options, method: cancel ? 'PUT' : 'GET' })
    if (!response.ok) return response.status >= 500 ? json({ status: 'IN_PROGRESS', requestId }) : upstreamError(response)
    if (cancel) return json({ success: true, request_id: requestId })

    const queue = await response.json()
    if (queue.status !== 'COMPLETED') {
      return json({ status: queue.status, position: queue.queue_position, requestId, error: queue.error })
    }
    const result = await fetch(base, options)
    if (!result.ok) {
      if (result.status >= 500) return json({ status: 'IN_PROGRESS', requestId })
      return json({ status: 'FAILED', error: (await (await upstreamError(result)).json()).error, requestId })
    }

    const data: FalOutput = await result.json()
    const type = data.video?.url || (data.output?.url && /\.(mp4|webm|mov)(?:$|\?)/i.test(data.output.url)) ? 'video' : 'image'
    const sources = (data.video?.url ? [data.video.url] : data.images?.length
      ? data.images.map((image) => typeof image === 'string' ? image : image.url)
      : [data.image?.url || data.output?.url]).filter((source): source is string => !!source)
    if (!sources.length) return json({ status: 'FAILED', error: 'fal returned no media', requestId })
    const stored = await Promise.all(sources.map((source, index) => persistResult(source, requestId, index, query, type)))
    const output = { url: stored[0], [type === 'video' ? 'videos' : 'images']: stored }
    return json({ status: 'COMPLETED', output, requestId })
  } catch (error) {
    if (init?.signal?.aborted) throw error
    const message = error instanceof Error ? error.message : 'Model request failed'
    return json({ status: 'FAILED', error: message }, 502)
  }
}
