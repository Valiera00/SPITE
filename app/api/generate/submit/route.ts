import { NextRequest, NextResponse } from 'next/server'
import { getSetting } from '@/lib/provider-secrets'
import { getModelById, buildModelInput } from '@/lib/fal-models'
import { toFalFetchableUrl } from '@/lib/r2-upload'
import { estimateGenerationCost, type Source3d } from '@/lib/fal-cost'
import { cleanExtras3d } from '@/lib/model3d'
import { Input3dError, prepare3dImage } from '@/lib/model3d-input'
import { reserveSpend, rollbackSpend, tagSpendRequestId, getPerRequestLimitUsd } from '@/lib/spend-gate'
import { getOrCreateVoiceId } from '@/lib/fal-voices'
import { resolveRoute } from '@/lib/model-routing'
import { ProviderError, describeUnavailable } from '@/lib/direct-provider'
import { logEvent } from '@/lib/events'
import { later, recordSubmitted } from '@/lib/generation-timings'

export async function POST(request: NextRequest) {
  // KILL SWITCH — set GENERATION_DISABLED=1 in Vercel env vars to halt
  // every new fal submission across the app without redeploying client
  // code. Returns a clear 503 so the node UI shows a clean error.
  // Re-enable by removing the env var (or setting it to anything else).
  if (process.env.GENERATION_DISABLED === '1') {
    console.warn('[generate/submit] blocked — GENERATION_DISABLED is set')
    return NextResponse.json(
      {
        error:
          'Generation is currently disabled by admin (GENERATION_DISABLED env var). No fal charges will be incurred. Remove the env var on Vercel to re-enable.',
      },
      { status: 503 }
    )
  }

  const falKey = await getSetting('FAL_KEY')
  if (!falKey) {
    return NextResponse.json(
      { error: 'No fal.ai API key yet. Add it in Settings → fal.ai API Key.' },
      { status: 500 }
    )
  }

  const {
    modelId,
    prompt,
    referenceImageUrl,
    endImageUrl,
    referenceImageUrls,
    referenceGroups,
    settings,
    // Set by callers that agreed a price up front (the Claude connection): if
    // the model maker's own API can't take the job, refuse it instead of
    // sending it to fal at fal's higher price.
    noFallback,
    // Optional mask for models that take one (lib/fal-models.ts maskParam).
    maskUrl,
  } = await request.json()

  if (!modelId) {
    return NextResponse.json({ error: 'modelId is required' }, { status: 400 })
  }

  const model = getModelById(modelId)
  if (!model) {
    return NextResponse.json({ error: `Unknown model: ${modelId}` }, { status: 400 })
  }

  // Prompt is required only if the model accepts text input AND doesn't
  // mark it as optional. Topaz Upscale declares text in inputTypes (so
  // the field shows in the node) but flags optionalPrompt: true so an
  // empty prompt is a valid "plug-n-play" submission.
  if (model.inputTypes.includes('text') && !model.optionalPrompt && !prompt) {
    return NextResponse.json({ error: 'prompt is required for this model' }, { status: 400 })
  }

  // 3D: made from a front picture (optionally with other sides of the same
  // thing) or from words. Settled before pricing, because it sets the price.
  const is3d = model.category === '3d'
  const views: { view: string; url: string }[] = []
  if (is3d) {
    for (const v of Array.isArray(settings?.views) ? (settings.views as unknown[]) : []) {
      const { view, url } = (v || {}) as { view?: unknown; url?: unknown }
      if (typeof view !== 'string' || typeof url !== 'string' || !url || !model.views?.includes(view)) {
        return NextResponse.json({ error: 'One of the extra views isn\u2019t a side this model knows.' }, { status: 400 })
      }
      if (views.some((x) => x.view === view)) {
        return NextResponse.json({ error: 'Two pictures are set to the same side. Give each its own.' }, { status: 400 })
      }
      views.push({ view, url })
    }
    if (views.length && !referenceImageUrl) {
      return NextResponse.json({ error: 'Extra views need a front picture to go with.' }, { status: 400 })
    }
    if (!referenceImageUrl && !(typeof prompt === 'string' && prompt.trim())) {
      return NextResponse.json({ error: 'A 3D model needs a picture or a description to work from.' }, { status: 400 })
    }
  }
  const source3d: Source3d | undefined = !is3d ? undefined : views.length ? 'views' : referenceImageUrl ? 'image' : 'text'

  // Server-side spend gate. Defence against a captured cookie being
  // weaponised into a billing attack — the client-side $25 confirm is
  // UX, not a control. Recompute the cost from the modelId here (don't
  // trust the client) and refuse if this submission would push the
  // last-hour total over SPEND_LIMIT_USD_PER_HOUR.
  const requestedUnits = Math.max(
    1,
    Math.min(
      4,
      Number(settings?.numImages) || Number(settings?.numVideos) || 1,
    ),
  )
  const durationSeconds = settings?.duration
    ? Number.parseInt(String(settings.duration), 10) || undefined
    : undefined
  // Seedance and Wan can run on their makers' own APIs when chosen in
  // Settings → Model providers (lib/model-routing.ts); price them at the rate
  // they will actually be billed at.
  const route = await resolveRoute(model.id)
  const directRoute = route.kind === 'direct' ? route : null
  const estimateOptions = {
    count: requestedUnits,
    durationSeconds,
    // Tiered models (4K Nano Banana Pro, high-quality GPT Image 2, …) cost
    // several times their base rate, so the gate has to price the tier the
    // client actually asked for. Untrusted like every other field here — an
    // unrecognised value falls back to the model's dearest tier, never a
    // cheaper one.
    resolution: typeof settings?.resolution === 'string' ? settings.resolution : undefined,
    // Sound and 'auto' duration both move the price. These are the same
    // settings fields buildModelInput reads below, so the gate prices exactly
    // what gets submitted.
    audio: typeof settings?.enableAudio === 'boolean' ? settings.enableAudio : undefined,
    autoDuration: settings?.duration === 'auto',
    quality: typeof settings?.quality === 'string' ? settings.quality : undefined,
    source: source3d,
  }
  const costEstimate = estimateGenerationCost(model, {
    ...estimateOptions,
    provider: directRoute ? await directRoute.provider.pricingId() : 'fal',
  })
  // Fail-closed on unknown cost: a model declared in lib/fal-models.ts but
  // missing from lib/fal-cost.ts would otherwise estimate $0 and bypass the
  // gate entirely (the original $200 incident pattern). Refuse rather than
  // guess — adding the model to fal-cost.ts is a one-line fix.
  if (!costEstimate.isKnown) {
    console.error(`[generate/submit] no cost entry for model "${model.id}" — refusing to submit`)
    return NextResponse.json(
      {
        error:
          `Server refuses to submit "${model.id}" — this model has no entry in lib/fal-cost.ts ` +
          `so the spend gate can't evaluate it. Add a price entry and redeploy.`,
      },
      { status: 422 },
    )
  }
  // Optional per-request hard cap (disabled unless SPEND_LIMIT_USD_PER_REQUEST
  // is set). Independent of the rolling-hour ceiling: stops a single mispriced
  // or oversized submission from going through just because the hour still has
  // budget. Checked against the same server-recomputed estimate.
  const perRequestLimit = getPerRequestLimitUsd()
  if (perRequestLimit > 0 && costEstimate.total > perRequestLimit) {
    return NextResponse.json(
      {
        error:
          `This submission's estimated cost ($${costEstimate.total.toFixed(2)}) exceeds the ` +
          `per-request ceiling of $${perRequestLimit.toFixed(2)} (SPEND_LIMIT_USD_PER_REQUEST). ` +
          `Reduce the batch size / duration, or raise the limit.`,
        estimatedUsd: costEstimate.total,
        perRequestLimitUsd: perRequestLimit,
      },
      { status: 429 },
    )
  }

  // Atomic reserve — advisory-locked check-and-insert so concurrent submits
  // serialize and can't both pass the same pre-spend total (see reserveSpend).
  // ledgerId is returned for rollback if fal rejects below.
  let reservation = await reserveSpend(model.id, costEstimate.total)
  if (!reservation.allowed) {
    return NextResponse.json(
      {
        error:
          `Spend gate blocked this submission: $${reservation.projectedTotalUsd.toFixed(2)} ` +
          `would exceed the $${reservation.limitUsd}/hour ceiling ` +
          `(already $${reservation.spentLastHourUsd.toFixed(2)} this hour). ` +
          `Raise SPEND_LIMIT_USD_PER_HOUR or wait for the window to roll over.`,
        spentLastHourUsd: reservation.spentLastHourUsd,
        limitUsd: reservation.limitUsd,
        projectedTotalUsd: reservation.projectedTotalUsd,
      },
      { status: 429 },
    )
  }

  // Reference media is stored in our private R2 bucket. Hand fal R2
  // presigned URLs so it fetches DIRECTLY from cloudflarestorage.com
  // (1-hour validity). This bypasses our Vercel function entirely,
  // which means fal can reach references regardless of whether the
  // deployment is gated by Vercel Deployment Protection — the previous
  // approach of routing through a custom signed proxy URL only worked
  // when SITE_URL or VERCEL_PROJECT_PRODUCTION_URL pointed at a
  // publicly-accessible deployment, and that was a brittle setup step.
  let referenceImageSigned: string | null | undefined
  let endImageSigned: string | null | undefined
  const viewsSigned: { view: string; url: string }[] = []
  if (is3d) {
    // 3D has tight limits on its pictures; oversized ones go as a smaller copy.
    try {
      if (referenceImageUrl) referenceImageSigned = await prepare3dImage(referenceImageUrl)
      for (const v of views) viewsSigned.push({ view: v.view, url: await prepare3dImage(v.url) })
    } catch (err) {
      await rollbackSpend(reservation.ledgerId)
      if (err instanceof Input3dError) return NextResponse.json({ error: err.message }, { status: 400 })
      console.error('[generate/submit] 3D input could not be prepared:', err)
      return NextResponse.json({ error: 'The picture could not be read. Nothing was sent.' }, { status: 500 })
    }
  } else {
    ;[referenceImageSigned, endImageSigned] = await Promise.all([
      toFalFetchableUrl(referenceImageUrl),
      toFalFetchableUrl(endImageUrl),
    ])
  }
  // A mask marks part of the input image, so it means nothing without one.
  if (maskUrl && (!model.maskParam || !referenceImageUrl)) {
    await rollbackSpend(reservation.ledgerId)
    return NextResponse.json({ error: model.maskParam ? 'A mask needs the image it applies to.' : `${model.name} doesn’t take a mask.` }, { status: 400 })
  }
  const maskSigned = maskUrl && typeof maskUrl === 'string' ? await toFalFetchableUrl(maskUrl) : undefined
  // Accept either grouped refs (preferred) or the legacy flat list. Sign
  // every URL per-group so the structure can be preserved for
  // element-based models (Kling v3 elements).
  type IncomingGroup = { urls?: string[]; folderName?: string; folderType?: string }
  const incomingGroups: IncomingGroup[] = Array.isArray(referenceGroups)
    ? (referenceGroups as IncomingGroup[])
    : Array.isArray(referenceImageUrls)
      ? (referenceImageUrls as string[]).map((u) => ({ urls: [u] }))
      : []
  const refGroupsSigned: { urls: string[] }[] = (
    await Promise.all(
      incomingGroups.map(async (g) => ({
        urls: Array.isArray(g.urls)
          ? ((await Promise.all(g.urls.map(toFalFetchableUrl))).filter(Boolean) as string[])
          : [],
      })),
    )
  ).filter((g) => g.urls.length > 0)
  const refsSigned: string[] = refGroupsSigned.flatMap((g) => g.urls)

  // Reference images use a different endpoint/param per model:
  //  - Models with `referenceParam` (Seedance 2.0/2.5, Kling v3, Kling o1/1.6,
  //    MiniMax) carry refs in a dedicated field; some of those have a
  //    `referenceModel` endpoint that does NOT accept first/end frames.
  //  - Models WITHOUT `referenceParam` (Nano Banana, FLUX Dev) reuse their
  //    image input slot — folder-mention refs ride alongside the connected
  //    image (or alone) inside `image_urls`/`image_url`. For those we still
  //    need to switch to `editModel`, since the plain endpoint ignores any
  //    image input.
  const hasFolderRefs = refsSigned.length > 0
  const hasRefsViaRefParam = hasFolderRefs && !!model.referenceParam
  const hasRefsViaImageParam =
    hasFolderRefs && !model.referenceParam && !!model.imageParam
  // Audio inputs (Wan 3.0's reference audio). The canvas hands us proxy URLs;
  // fal has to fetch them itself, so each one is resolved to a presigned URL
  // the same way reference images are.
  const audioUrlsRaw: string[] = Array.isArray(settings?.audioUrls)
    ? (settings.audioUrls as unknown[]).filter((u): u is string => typeof u === 'string' && !!u)
    : []
  const audioSigned = model.audioParam
    ? (await Promise.all(audioUrlsRaw.slice(0, 5).map((u) => toFalFetchableUrl(u))))
        .filter((u): u is string => !!u)
    : []
  const hasAudioInput = audioSigned.length > 0

  // Wan 3.0 exposes audio ONLY on its reference-to-video endpoint, so audio
  // has to force that endpoint just as reference images do — otherwise the
  // field is silently dropped by text/image-to-video and the user gets a
  // silent video back with no indication why.
  const usesSeparateRefEndpoint =
    (hasRefsViaRefParam || hasAudioInput) && !!model.referenceModel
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
    quality: typeof settings?.quality === 'string' ? settings.quality : undefined,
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
    // Audio inputs for models that declare audioParam (Wan 3.0).
    audioUrls: hasAudioInput ? audioSigned : undefined,
    // Kling 2.6 voice IDs (comma-separated string). buildModelInput
    // parses, dedupes, and caps at 2 per fal's documented max.
    voiceIds: settings?.voiceIds,
    maskUrl: maskSigned || undefined,
    views: viewsSigned,
    faceCount: Number(settings?.faceCount) || undefined,
    pbr: settings?.pbr === true,
    extras: cleanExtras3d(settings?.extras),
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

  // Kling 2.6 + wired audio reference → auto-create a voice_id via
  // fal's create-voice endpoint, cache it, append to whatever the user
  // typed in the manual voice-IDs box. The voice_id refresh path is
  // expensive (~10–30 s the first time per unique audio), but the
  // cache means subsequent uses are instant.
  if (model.id === 'kling-2.6' && settings?.audioUrl) {
    try {
      const audioFetchable = await toFalFetchableUrl(settings.audioUrl)
      if (audioFetchable) {
        const autoVoiceId = await getOrCreateVoiceId(
          settings.audioUrl,  // cache key — proxy URL is stable per asset
          audioFetchable,     // sent to fal — presigned R2 URL
          falKey,
        )
        // Prepend the auto-created voice_id so it occupies <<<voice_1>>>
        // unless the user explicitly put their own first.
        if (autoVoiceId) {
          const existing = (input.voice_ids as string[] | undefined) || []
          input.voice_ids = Array.from(new Set([autoVoiceId, ...existing])).slice(0, 2)
        }
      }
    } catch (err) {
      console.error('[generate/submit] voice creation failed:', err)
      // Rollback the spend reservation and surface fal's ACTUAL reason so the
      // user (and we) can see why create-voice rejected the clip — but strip
      // any URLs first so a presigned R2 link / account id can't leak.
      await rollbackSpend(reservation.ledgerId)
      const raw = err instanceof Error ? err.message : String(err)
      const reason = raw.replace(/https?:\/\/[^\s"')]+/g, '[url]').slice(0, 400)
      return NextResponse.json(
        {
          error:
            `Voice creation failed — ${reason}. Kling wants a clean, single-voice clip ~5–30s. Or paste a voice_id manually in the Voice IDs field.`,
        },
        { status: 500 },
      )
    }
  }

  // Chosen in Settings → Model providers: send the job to the model maker's
  // own API, the same model for less (lib/model-routing.ts). The values come
  // from the fal `input` buildModelInput just produced, so every setting is
  // validated the same way on both routes.
  // Set when a job meant for a direct provider has to run on fal instead.
  let fallbackReason: string | undefined
  let fallbackFrom: string | undefined
  let fallbackCostUsd: number | undefined
  let directCostUsd: number | undefined
  if (route.kind === 'fal-instead') {
    // Chosen, but the key isn't set up. Runs on fal; the node says so.
    fallbackReason = route.reason
    fallbackFrom = route.provider.label
    directCostUsd = estimateGenerationCost(model, { ...estimateOptions, provider: await route.provider.pricingId() }).total
  }
  if (directRoute) {
    const { provider, providerModel } = directRoute
    const i = input as Record<string, unknown>
    const taskInput = {
      prompt: finalPrompt,
      firstFrameUrl: usesSeparateRefEndpoint ? undefined : (referenceImageSigned || undefined),
      lastFrameUrl: usesSeparateRefEndpoint ? undefined : (endImageSigned || undefined),
      referenceImageUrls: hasRefsViaRefParam ? refsSigned : undefined,
      referenceAudioUrls: hasAudioInput ? audioSigned : undefined,
      aspectRatio: typeof i.aspect_ratio === 'string' ? i.aspect_ratio : undefined,
      // Wan's fal input says null for "let the model pick".
      duration: i.duration === null ? 'auto' : i.duration === undefined ? undefined : String(i.duration),
      resolution: typeof i.resolution === 'string' ? i.resolution : undefined,
      // Seedance's sound toggle is generate_audio, Wan's is audio.
      generateAudio: i.generate_audio === true || i.audio === true,
    }
    try {
      const taskId = await provider.create(providerModel, taskInput)
      console.log(
        `[${provider.id}] Submitted: model=${providerModel} task=${taskId} ` +
          `frames=${referenceImageSigned ? 1 : 0}+${endImageSigned ? 1 : 0} refs=${refsSigned.length} audio=${audioSigned.length}`,
      )
      await tagSpendRequestId(reservation.ledgerId, taskId)
      // For the time estimates (lib/generation-timings.ts).
      later(recordSubmitted({
        requestId: taskId, modelId: model.id, kind: model.category, provider: provider.id,
        resolution: settings?.resolution, quality: settings?.quality, clipSeconds: durationSeconds,
        sound: estimateOptions.audio, refCount: refsSigned.length, hasFrame,
      }))
      return NextResponse.json({
        request_id: taskId,
        model: provider.prefix + providerModel,
        modelId: model.id,
        category: model.category,
        provider: provider.id,
        estimatedUsd: costEstimate.total,
      })
    } catch (err) {
      if (err instanceof ProviderError && err.routeUnavailable) {
        // Unreachable, bad key, or the model isn't activated on the account:
        // nothing was created there, so fal can take the job.
        if (noFallback === true) {
          await rollbackSpend(reservation.ledgerId)
          return NextResponse.json(
            { error: `${provider.label} can\u2019t take this job right now (${describeUnavailable(err)}). It was not sent to fal, where it costs more.` },
            { status: 503 },
          )
        }
        console.warn(`[${provider.id}] route unavailable (${err.status} ${err.code || ''}), falling back to fal`)
        fallbackReason = describeUnavailable(err)
        fallbackFrom = provider.label
        directCostUsd = costEstimate.total
        // The reservation was made at the direct price; fal charges more, so
        // re-check this job against the caps at fal's price before sending it.
        await rollbackSpend(reservation.ledgerId)
        const falEstimate = estimateGenerationCost(model, { ...estimateOptions, provider: 'fal' })
        if (perRequestLimit > 0 && falEstimate.total > perRequestLimit) {
          return NextResponse.json(
            { error: `${provider.label} is unavailable (${fallbackReason}), and on fal this costs ~$${falEstimate.total.toFixed(2)}, over your per-request ceiling. Not submitted.` },
            { status: 429 },
          )
        }
        const again = await reserveSpend(model.id, falEstimate.total)
        if (!again.allowed) {
          return NextResponse.json(
            { error: `${provider.label} is unavailable (${fallbackReason}), and at fal's price this would exceed the $${again.limitUsd}/hour ceiling. Not submitted.` },
            { status: 429 },
          )
        }
        reservation = again
        fallbackCostUsd = falEstimate.total
        await logEvent('info', `${model.name} ran on fal instead of ${provider.label}: ${fallbackReason}`, {
          detail: { modelId: model.id, provider: provider.id, falCostUsd: falEstimate.total, directCostUsd: costEstimate.total, status: err.status, code: err.code ?? null },
        })
      } else {
        // A real rejection (bad parameter, filtered input). fal would refuse
        // it too, so surface the provider's reason, minus any URLs.
        await rollbackSpend(reservation.ledgerId)
        const raw = err instanceof Error ? err.message : `${provider.label} rejected the request`
        const status = err instanceof ProviderError && err.status >= 400 && err.status < 600 ? err.status : 500
        return NextResponse.json({ error: raw.replace(/https?:\/\/[^\s"')]+/g, '[url]').slice(0, 400) }, { status })
      }
    }
  }

  // Pick the endpoint: separate reference endpoint > image-to-image /
  // image-to-video (frames, elements-style refs, OR image-slot refs from
  // folder mentions on models like Nano Banana / FLUX Dev) > text-to-video.
  let endpoint = model.falModel
  if (usesSeparateRefEndpoint) {
    endpoint = model.referenceModel!
  } else if ((hasRefsViaRefParam || hasRefsViaImageParam || hasFrame) && model.editModel) {
    endpoint = model.editModel
  }

  // Log a REDACTED summary only. The full `input` contains R2 presigned URLs
  // (time-limited object-read credentials in their query string) and the raw
  // user prompt — neither belongs in server logs / log drains. Log shape, not
  // contents.
  console.log(
    `[fal.ai] Submitting: model=${endpoint} ` +
      `promptLen=${typeof finalPrompt === 'string' ? finalPrompt.length : 0} ` +
      `refs=${refsSigned.length} ` +
      `numImages=${(input as Record<string, unknown>).num_images ?? 1} ` +
      `hasFrame=${hasFrame} ` +
      // Voice-cloning diagnostics: did an audio clip reach the server, and how
      // many voice_ids ended up in the final request to fal.
      `hasAudio=${!!settings?.audioUrl} audioInputs=${audioSigned.length} ` +
      `voices=${Array.isArray((input as Record<string, unknown>).voice_ids) ? (input as { voice_ids: string[] }).voice_ids.length : 0} ` +
      `promptHasVoiceToken=${typeof finalPrompt === 'string' && finalPrompt.includes('<<<voice')}`,
  )

  try {
    // Submit to fal.ai queue using REST API directly
    const res = await fetch(`https://queue.fal.run/${endpoint}`, {
      method: 'POST',
      headers: {
        'Authorization': `Key ${falKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    })

    if (!res.ok) {
      const text = await res.text()
      console.error('[fal.ai] Submit failed:', res.status, text)
      // Roll back the spend reservation — fal rejected the work, the
      // ledger shouldn't pretend it was queued.
      await rollbackSpend(reservation.ledgerId)
      return NextResponse.json(
        { error: text || `fal.ai returned ${res.status}` },
        { status: res.status }
      )
    }

    const data = await res.json()
    console.log(`[fal.ai] Submitted, request_id=${data.request_id}`)

    // Link the reservation to fal's request id so a job that FAILS during
    // polling (e.g. content moderation) can have its spend rolled back.
    await tagSpendRequestId(reservation.ledgerId, data.request_id)

    // fal returns the exact status/result URLs for this job. Derive the queue
    // path fal expects for polling from status_url — this is authoritative and
    // handles every case (/edit strips to base, image-to-video keeps its path,
    // etc.) instead of us guessing. Fall back to falModel if absent.
    let pollModel = model.falModel
    const m = typeof data.status_url === 'string'
      ? data.status_url.match(/queue\.fal\.run\/(.+?)\/requests\//)
      : null
    if (m) pollModel = m[1]

    // For the time estimates (lib/generation-timings.ts).
    later(recordSubmitted({
      requestId: String(data.request_id), modelId: model.id, kind: model.category, provider: 'fal',
      resolution: settings?.resolution, quality: settings?.quality, clipSeconds: durationSeconds,
      sound: estimateOptions.audio, refCount: refsSigned.length, hasFrame,
    }))

    return NextResponse.json({
      request_id: data.request_id,
      model: pollModel,
      modelId: model.id,
      category: model.category,
      provider: 'fal',
      estimatedUsd: fallbackCostUsd ?? costEstimate.total,
      // Present only when a job meant for a direct provider ran here instead.
      ...(fallbackReason ? { fallbackReason, fallbackFrom, directEstimatedUsd: directCostUsd } : {}),
    })
  } catch (error: any) {
    console.error('[fal.ai] Submit error:', error)
    // Network failure / unexpected throw — roll back the reservation
    // so a flaky link doesn't permanently consume the per-hour budget.
    await rollbackSpend(reservation.ledgerId)
    // Generic error to client — don't surface raw error.message which
    // could leak internal hostnames, header dumps, etc.
    return NextResponse.json({ error: 'Submit failed' }, { status: 500 })
  }
}
