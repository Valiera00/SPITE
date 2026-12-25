'use client'

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'next/navigation'
import { Handle, Position, NodeProps, useStore } from '@xyflow/react'
import { ArrowsOutSimple, Image as ImageIcon, Play, StackSimple, TextT, X } from '@phosphor-icons/react'
import { useCanvasNodes } from '../canvas-nodes-context'
import { NodeActionToolbar } from './node-toolbar'
import { ControlSelect } from './control-select'
import { HandleIcon, StatusBadge, type GenerationStatus } from './image-node'
import { ConnectedInputs } from '../connected-inputs'
import { Lightbox } from '../lightbox'
import { ModelInNode } from '../model-viewer'
import { labelFromPrompt, DEFAULT_3D_LABEL } from '@/lib/auto-name'
import { get3dModels, getModelById } from '@/lib/fal-models'
import { estimateGenerationCost, formatUSD, COST_CONFIRM_THRESHOLD_USD } from '@/lib/fal-cost'
import { cleanExtras3d, faceCountLabel, STYLES_3D, TEXTURE_FORMATS_3D, VIEW_LABELS, type Extras3d } from '@/lib/model3d'
import { thumbUrl } from '@/lib/asset-url'
import { resolveNodeMediaUrl } from '@/lib/node-media'

// Makes a 3D model from a front picture (with, if you have them, pictures of
// the other sides) or from a description. The result is a GLB file: the node
// shows a light copy you can turn (or a picture: Settings → Performance), and
// opens the full one in a viewer.

const MODELS = get3dModels()
const CREASES = [{ value: 0, label: 'Off' }, { value: 0.3, label: 'Light' }, { value: 0.6, label: 'Medium' }, { value: 1, label: 'Strong' }]
const QUALITY_LABELS: Record<string, string> = { textured: 'Textured', geometry: 'Shape only' }
// 3D takes minutes. Past this the node stops asking, but keeps the job so it
// can be checked again.
const TIMEOUT_MS = 25 * 60 * 1000
// Status checks that fail in a row before the node stops asking.
const MAX_MISSES = 12

interface Wired { source: string; handle: string; url?: string; label: string; text: string }

/** What is wired into this node, updated only when it actually changes. */
function useWired(id: string): Wired[] {
  const signature = useStore(useCallback((s) => {
    const out: Wired[] = []
    for (const e of s.edges) {
      if (e.target !== id) continue
      const src = s.nodeLookup.get(e.source)
      const d = (src?.data || {}) as Record<string, unknown>
      const isPrompt = !e.targetHandle || e.targetHandle === 'prompt-in'
      out.push({
        source: e.source,
        handle: e.targetHandle || 'prompt-in',
        url: isPrompt ? undefined : resolveNodeMediaUrl(d),
        label: typeof d.label === 'string' ? d.label : '',
        text: isPrompt ? String(d.text || d.prompt || '') : '',
      })
    }
    return JSON.stringify(out)
  }, [id]))
  return useMemo(() => JSON.parse(signature) as Wired[], [signature])
}

/** Which side each extra picture shows: the chosen one, else the next free side. */
export function assignViews(sources: string[], chosen: Record<string, string>, sides: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  const taken = new Set<string>()
  for (const s of sources) {
    const v = chosen[s]
    if (v && sides.includes(v) && !taken.has(v)) { out[s] = v; taken.add(v) }
  }
  for (const s of sources) {
    if (out[s]) continue
    const free = sides.find((v) => !taken.has(v))
    if (free) { out[s] = free; taken.add(free) }
  }
  return out
}

function Model3dNodeImpl({ id, data, selected }: NodeProps) {
  const projectId = useParams().id as string
  const { setNodes } = useCanvasNodes()

  const [prompt, setPrompt] = useState((data.prompt as string) || '')
  const [modelId, setModelId] = useState((data.modelId as string) || MODELS[0].id)
  const model = getModelById(modelId) || MODELS[0]
  const [quality, setQuality] = useState((data.quality as string) || model.defaultQuality || 'textured')
  const [resolution, setResolution] = useState((data.resolution as string) || model.defaultResolution || '4k')
  const [faceCount, setFaceCount] = useState((data.faceCount as number) || model.defaultFaceCount || 500_000)
  const [pbr, setPbr] = useState(data.pbr === true)
  const [extras, setExtras] = useState<Extras3d>(() => cleanExtras3d(data.extras))
  const [moreOpen, setMoreOpen] = useState(false)
  const [views, setViews] = useState<Record<string, string>>((data.views as Record<string, string>) || {})
  const [outputUrl, setOutputUrl] = useState<string | null>((data.outputUrl as string) || null)
  // Boards unmount nodes that scroll out of view: come back as we were.
  const [status, setStatus] = useState<GenerationStatus>(
    data.outputUrl ? 'completed' : data.status === 'failed' || data.status === 'cancelled' ? data.status : 'idle',
  )
  const [error, setError] = useState<string | null>(data.status === 'failed' ? (data.error as string) || null : null)
  const [submittedAt, setSubmittedAt] = useState<number | undefined>((data.submittedAt as number) || undefined)
  const [job, setJob] = useState<{ id: string; endpoint: string; name: string; startedAt: number } | null>(null)
  const [checkToken, setCheckToken] = useState(0)
  const [viewerOpen, setViewerOpen] = useState(false)
  const [isRenaming, setIsRenaming] = useState(false)
  const [labelDraft, setLabelDraft] = useState('')

  const patch = useCallback((fields: Record<string, unknown>) => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...fields } } : n)))
  }, [id, setNodes])

  // --- Inputs ---------------------------------------------------------------
  const wired = useWired(id)
  const fronts = wired.filter((w) => w.handle === 'image-in')
  const sides = wired.filter((w) => w.handle === 'views-in')
  const wiredText = wired.filter((w) => w.handle === 'prompt-in').map((w) => w.text.trim()).filter(Boolean).join(' ')
  const words = [wiredText, prompt.trim()].filter(Boolean).join(' ')
  const fromPicture = fronts.length > 0
  const sideOptions = model.views || []
  const assigned = useMemo(
    () => assignViews(sides.map((s) => s.source), views, model.views || []),
    [sides, views, model.views],
  )
  // Picking a side another picture already has swaps the two.
  const chooseSide = (source: string, view: string) => {
    const next = { ...assigned }
    const other = Object.keys(next).find((s) => s !== source && next[s] === view)
    if (other) next[other] = next[source]
    next[source] = view
    setViews(next)
  }

  const estimate = estimateGenerationCost(model, {
    count: 1, quality, resolution, source: sides.length ? 'views' : fromPicture ? 'image' : 'text',
  })

  // --- Saving ---------------------------------------------------------------
  useEffect(() => {
    patch({ prompt, modelId, quality, resolution, faceCount, pbr, extras, views, outputUrl, status, error, submittedAt })
  }, [prompt, modelId, quality, resolution, faceCount, pbr, extras, views, outputUrl, status, error, submittedAt, patch])

  const clearPending = useCallback(() => {
    patch({ pendingRequestId: undefined, pendingFalEndpoint: undefined, pendingStartedAt: undefined, pendingName: undefined })
  }, [patch])

  // A job was running when the page was last closed: pick it up again.
  useEffect(() => {
    const pending = data.pendingRequestId as string | undefined
    if (!pending) return
    setJob({
      id: pending,
      endpoint: (data.pendingFalEndpoint as string) || model.falModel,
      name: (data.pendingName as string) || '3D model',
      startedAt: (data.pendingStartedAt as number) || Date.now(),
    })
    setStatus('in_queue')
    setError(null)
    // Once, on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // --- Following the job ----------------------------------------------------
  useEffect(() => {
    if (!job) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let misses = 0

    const giveUp = (message: string) => { setStatus('failed'); setError(message) }

    const check = async () => {
      if (stopped) return
      try {
        const q = new URLSearchParams({ request_id: job.id, model: job.endpoint, projectId, prompt: job.name })
        const res = await fetch(`/api/generate/status?${q.toString()}`)
        const result = await res.json().catch(() => ({}))
        if (stopped) return
        if (result.status === 'COMPLETED') {
          window.dispatchEvent(new CustomEvent('asset-status-changed'))
          clearPending()
          setJob(null)
          if (result.output?.url) {
            setOutputUrl(result.output.url)
            patch({ assetId: undefined }) // named the one it replaces
            setStatus('completed')
          } else {
            giveUp('It finished, but no 3D model came back.')
          }
          return
        }
        if (result.status === 'FAILED') {
          clearPending()
          setJob(null)
          giveUp(result.error || 'Generation failed')
          return
        }
        if (res.ok) {
          misses = 0
          setStatus(result.status === 'IN_PROGRESS' ? 'in_progress' : 'in_queue')
        } else misses++
      } catch {
        misses++
      }
      if (stopped) return
      // Asked at least once first: a node can be away for longer than this and
      // come back to a finished job.
      if (Date.now() - job.startedAt > TIMEOUT_MS) {
        giveUp('Still not finished after 25 minutes. It may yet finish: Re-check looks again.')
        return
      }
      // A lost connection is no reason to drop a job that is paid for.
      if (misses >= MAX_MISSES) {
        giveUp('Lost contact while waiting. The job is probably still going: Re-check looks again.')
        return
      }
      timer = setTimeout(check, 3000)
    }

    timer = setTimeout(check, checkToken > 0 ? 0 : 4000)
    return () => { stopped = true; if (timer) clearTimeout(timer) }
  }, [job, checkToken, projectId, clearPending, patch])

  // Name the node after what it was made from, unless it has been renamed.
  const nameIt = (name: string) => {
    const current = (data.label as string) || ''
    if (current && !DEFAULT_3D_LABEL.test(current)) return
    const derived = labelFromPrompt(name)
    if (derived) patch({ label: `${derived} (3D)` })
  }

  const isGenerating = status === 'submitting' || status === 'in_queue' || status === 'in_progress'

  const generate = async () => {
    if (isGenerating) return
    if (fronts.length > 1) return setError('Only one front picture. Wire the others to “Other sides”, below it.')
    if (fronts.some((f) => !f.url) || sides.some((s) => !s.url)) {
      return setError('A connected picture isn’t there yet. Generate or upload it first.')
    }
    if (sides.length && !fromPicture) return setError('Other sides need a front picture to go with. Wire one in.')
    if (sides.length > sideOptions.length) return setError(`At most ${sideOptions.length} other sides.`)
    if (!fromPicture && !words) return setError('Wire in a picture, or describe what to make.')
    if (!fromPicture && words.length > 1024) return setError('That description is too long: 1,024 characters at most.')
    if (estimate.isKnown && estimate.total >= COST_CONFIRM_THRESHOLD_USD &&
      !window.confirm(`This 3D model costs about ${formatUSD(estimate.total)}. Make it?`)) return

    const name = fromPicture ? fronts[0].label || '3D model' : words
    setSubmittedAt(Date.now())
    setStatus('submitting')
    setError(null)
    // The model already here stays until the new one arrives.
    try {
      const res = await fetch('/api/generate/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: model.id,
          prompt: fromPicture ? '' : words,
          referenceImageUrl: fronts[0]?.url,
          settings: {
            quality, resolution, faceCount, pbr, extras,
            views: sides.map((s) => ({ view: assigned[s.source], url: s.url })),
          },
        }),
      })
      const result = await res.json().catch(() => ({}))
      if (!res.ok || !result.request_id) {
        setStatus('failed')
        setError(
          res.status === 401 && /^unauthorized$/i.test(String(result.error || '').trim())
            ? 'Your session expired. Reload the page and log in again.'
            : typeof result.error === 'string' ? result.error.slice(0, 300) : 'The job could not be started.',
        )
        return
      }
      const next = { id: String(result.request_id), endpoint: String(result.model || model.falModel), name: name.slice(0, 500), startedAt: Date.now() }
      patch({ pendingRequestId: next.id, pendingFalEndpoint: next.endpoint, pendingStartedAt: next.startedAt, pendingName: next.name })
      setCheckToken(0)
      setJob(next)
      setStatus('in_queue')
      nameIt(name)
    } catch {
      setStatus('failed')
      setError('The job could not be started. Check the connection and try again.')
    }
  }

  const recheck = () => {
    if (!job) return
    setError(null)
    setStatus('in_queue')
    setJob({ ...job, startedAt: Date.now() })
    setCheckToken((t) => t + 1)
  }

  const cancel = () => {
    if (!job) return
    const { id: requestId, endpoint } = job
    setJob(null)
    setStatus('cancelled')
    setError(null)
    clearPending()
    fetch('/api/generate/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: requestId, model: endpoint }),
    }).catch(() => {})
  }

  const commitRename = () => {
    setIsRenaming(false)
    if (labelDraft.trim()) patch({ label: labelDraft.trim() })
  }

  const set = (fields: Extras3d) => setExtras((x) => cleanExtras3d({ ...x, ...fields }))
  const changed = Object.keys(extras).length
  const chip = (text: string, on: boolean, title: string, onClick: () => void) => (
    <button
      onClick={onClick}
      disabled={isGenerating}
      title={title}
      className={`nodrag px-2 h-6 rounded-md text-[10px] font-mono transition-colors disabled:opacity-50 ${
        on ? 'bg-accent/20 text-accent' : 'bg-white/5 hover:bg-white/10 text-muted-foreground'
      }`}
    >
      {text}
    </button>
  )

  const label = (data.label as string) || '3D Generator'
  const tooltip = `Make a 3D model\nEstimated cost: ~${formatUSD(estimate.total)}` +
    ` (${QUALITY_LABELS[quality]?.toLowerCase() || quality}, from ${sides.length ? 'several pictures' : fromPicture ? 'a picture' : 'a description'})`

  return (
    <div className="relative group" style={{ width: 320 }}>
      <NodeActionToolbar
        nodeId={id}
        selected={selected}
        nodeLabel={label}
        assetUrl={outputUrl || undefined}
        assetType="3d"
        onRun={generate}
        onRename={() => { setLabelDraft(label); setIsRenaming(true) }}
        onViewFullscreen={outputUrl ? () => setViewerOpen(true) : undefined}
      />
      <Lightbox open={viewerOpen} url={outputUrl} type="3d" onClose={() => setViewerOpen(false)} />

      <div className="absolute -top-6 left-0 z-10">
        {isRenaming ? (
          <input
            autoFocus
            value={labelDraft}
            onChange={(e) => setLabelDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => { if (e.key === 'Enter') commitRename(); else if (e.key === 'Escape') setIsRenaming(false) }}
            className="nodrag text-[10px] font-mono text-foreground bg-transparent border-b border-accent/60 outline-none min-w-[140px]"
          />
        ) : (
          <span
            onDoubleClick={() => { setLabelDraft(label); setIsRenaming(true) }}
            className="text-[10px] font-mono text-muted-foreground/60 whitespace-nowrap cursor-text hover:text-foreground transition-colors"
            title="Double-click to rename"
          >
            {label}
          </span>
        )}
      </div>

      <Handle type="target" id="prompt-in" title="Description" position={Position.Left} style={{ top: 80, left: -12, opacity: 0, width: 24, height: 24, zIndex: 5 }} />
      <HandleIcon icon={TextT} color="rgba(107,143,168,0.8)" position="left" top={80} />
      <Handle type="target" id="image-in" title="Front picture" position={Position.Left} style={{ top: 140, left: -12, opacity: 0, width: 24, height: 24, zIndex: 5 }} />
      <HandleIcon icon={ImageIcon} color="rgba(96,165,250,0.8)" position="left" top={140} />
      <ConnectedInputs nodeId={id} handleId="image-in" side="left" top={140} label="Front picture" />
      <Handle type="target" id="views-in" title="Other sides of the same thing" position={Position.Left} style={{ top: 190, left: -12, opacity: 0, width: 24, height: 24, zIndex: 5 }} />
      <HandleIcon icon={StackSimple} color="rgba(94,234,212,0.8)" position="left" top={190} />
      <ConnectedInputs nodeId={id} handleId="views-in" side="left" top={190} label="Other sides" />

      <div
        className="flex flex-col rounded-xl overflow-hidden transition-all duration-200"
        style={{
          background: '#0D0F12',
          border: selected ? '1.5px solid rgba(107,143,168,0.85)' : '1.5px solid rgba(107,143,168,0.25)',
          boxShadow: selected ? '0 0 0 1px rgba(107,143,168,0.2), 0 0 24px rgba(107,143,168,0.15)' : 'none',
        }}
      >
        <div className="bg-[#0a0c0f] relative overflow-hidden h-[240px]" onDoubleClick={() => { if (outputUrl) setViewerOpen(true) }}>
          {outputUrl ? (
            <>
              <ModelInNode url={outputUrl} />
              <button
                onClick={(e) => { e.stopPropagation(); setViewerOpen(true) }}
                className="nodrag absolute bottom-2 right-2 flex items-center gap-1.5 px-2.5 h-7 rounded-full bg-black/60 hover:bg-accent text-white/90 hover:text-accent-foreground text-[10px] font-mono transition-colors"
              >
                <ArrowsOutSimple size={11} weight="bold" /> View in 3D
              </button>
              {isGenerating && (
                <div className="absolute top-2 left-2 rounded-full bg-black/60 px-2 py-1"><StatusBadge status={status} /></div>
              )}
            </>
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center gap-2 px-6 text-center">
              {isGenerating ? (
                <>
                  <StatusBadge status={status} />
                  <span className="text-[9px] font-mono text-muted-foreground/40">3D takes a few minutes</span>
                </>
              ) : (
                <span className="text-[11px] font-mono text-muted-foreground/30">No 3D model yet</span>
              )}
            </div>
          )}
          {error && (
            <div className="absolute bottom-2 left-2 right-2 bg-red-950/90 border border-red-500/30 rounded px-2 py-1">
              <span className="text-[9px] font-mono text-red-300">{error}</span>
            </div>
          )}
        </div>

        <div className="px-3 pt-3 pb-2">
          {fromPicture ? (
            <p className="text-[11px] text-muted-foreground/60 leading-relaxed">
              Made from the front picture{sides.length ? ` and ${sides.length} other side${sides.length === 1 ? '' : 's'}` : ''}.
              {words ? ' The description isn’t used.' : ' A plain background and the whole object in frame work best.'}
            </p>
          ) : (
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe one object, or wire in a front picture…"
              disabled={isGenerating}
              rows={2}
              className="nodrag nowheel w-full bg-transparent resize-none outline-none text-[12px] text-foreground/90 placeholder:text-muted-foreground/40 leading-relaxed disabled:opacity-50 cursor-text"
            />
          )}
        </div>

        {sides.length > 0 && (
          <div className="px-3 pb-2 flex flex-col gap-1.5">
            {sides.map((s) => (
              <div key={s.source} className="flex items-center gap-2">
                <div className="w-7 h-7 rounded bg-white/5 overflow-hidden shrink-0">
                  {s.url && <img src={thumbUrl(s.url)} alt="" draggable={false} className="w-full h-full object-cover" />}
                </div>
                <ControlSelect
                  value={VIEW_LABELS[assigned[s.source]] || 'Not used'}
                  options={sideOptions.map((v) => ({ value: v, label: VIEW_LABELS[v] || v }))}
                  onChange={(v) => chooseSide(s.source, v)}
                  disabled={isGenerating}
                />
              </div>
            ))}
          </div>
        )}

        {moreOpen && (
          <div className="px-3 pb-2 flex items-center gap-1.5 flex-wrap">
            {chip('Exact polygons', !!extras.exactPolygons, 'Hit the polygon count exactly, instead of letting the shape’s detail decide', () => set({ exactPolygons: !extras.exactPolygons }))}
            {quality !== 'geometry' && (
              <>
                {chip('Fewer seams', !!extras.seamless, 'Hides texture seams better, with a little less detail', () => set({ seamless: !extras.seamless }))}
                {fromPicture && chip('Keep picture’s light', !!extras.bakeLighting, 'Leaves the picture’s own light and shadow in the texture. Off gives a clean texture you can light yourself', () => set({ bakeLighting: !extras.bakeLighting }))}
                {sides.length > 0 && (
                  <ControlSelect
                    value={`Crease shadows: ${(CREASES.find((c) => c.value === (extras.creaseShadows ?? 0)) ?? CREASES[1]).label.toLowerCase()}`}
                    options={CREASES.map((c) => ({ value: String(c.value), label: c.label }))}
                    onChange={(v) => set({ creaseShadows: Number(v) || undefined })}
                    disabled={isGenerating}
                  />
                )}
                {!fromPicture && (
                  <ControlSelect
                    value={extras.style ? STYLES_3D[extras.style] : 'No style'}
                    options={[{ value: '', label: 'No style' }, ...Object.entries(STYLES_3D).map(([value, label]) => ({ value, label }))]}
                    onChange={(v) => set({ style: v || undefined })}
                    disabled={isGenerating}
                  />
                )}
                <ControlSelect
                  value={`${(extras.textureFormat ?? 'jpeg').toUpperCase()} textures`}
                  options={TEXTURE_FORMATS_3D.map((f) => ({ value: f, label: f.toUpperCase() }))}
                  onChange={(v) => set({ textureFormat: v as Extras3d['textureFormat'] })}
                  disabled={isGenerating}
                />
              </>
            )}
          </div>
        )}

        <div className="flex items-end justify-between px-3 pb-3 gap-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <ControlSelect value={model.name} options={MODELS.map((m) => ({ value: m.id, label: m.name }))} onChange={setModelId} disabled={isGenerating} />
            <ControlSelect
              value={QUALITY_LABELS[quality] || quality}
              options={(model.qualities || []).map((q) => ({ value: q, label: QUALITY_LABELS[q] || q }))}
              onChange={setQuality}
              disabled={isGenerating}
            />
            <ControlSelect
              value={faceCountLabel(faceCount)}
              options={(model.faceCounts || []).map((n) => ({ value: String(n), label: faceCountLabel(n) }))}
              onChange={(v) => setFaceCount(Number(v))}
              disabled={isGenerating}
            />
            {quality !== 'geometry' && (
              <>
                <ControlSelect
                  value={`${resolution} texture`}
                  options={(model.resolutions || []).map((r) => ({ value: r, label: `${r} texture` }))}
                  onChange={setResolution}
                  disabled={isGenerating}
                />
                {chip(`PBR ${pbr ? 'on' : 'off'}`, pbr, 'Adds roughness and metal maps, so the surface reacts to light like the real material', () => setPbr((v) => !v))}
              </>
            )}
            {chip(moreOpen ? 'Less' : `More${changed ? ` (${changed})` : ''}`, false, 'Finer settings', () => setMoreOpen((v) => !v))}
          </div>

          {isGenerating ? (
            <button
              onClick={cancel}
              disabled={!job}
              className="shrink-0 w-6 h-6 rounded-full bg-red-500/20 hover:bg-red-500 text-red-400 hover:text-white flex items-center justify-center transition-colors disabled:opacity-40"
              title="Cancel generation"
            >
              <X size={10} weight="bold" />
            </button>
          ) : status === 'failed' && job ? (
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={recheck}
                className="px-2 h-6 rounded-full bg-amber-500/20 hover:bg-amber-500 text-amber-300 hover:text-white flex items-center justify-center transition-colors text-[9px] font-mono"
                title="Look again for the result of this job"
              >
                Re-check
              </button>
              <button
                onClick={cancel}
                className="w-6 h-6 rounded-full bg-white/5 hover:bg-red-500 text-muted-foreground hover:text-white flex items-center justify-center transition-colors"
                title="Give up on this job"
              >
                <X size={10} weight="bold" />
              </button>
            </div>
          ) : (
            <button
              onClick={generate}
              disabled={!fromPicture && !words}
              className="shrink-0 w-6 h-6 rounded-full bg-accent/20 hover:bg-accent text-accent hover:text-accent-foreground flex items-center justify-center transition-colors accent-glow disabled:opacity-50 disabled:cursor-not-allowed"
              title={tooltip}
            >
              <Play size={10} weight="fill" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export const Model3dNode = memo(Model3dNodeImpl)
Model3dNode.displayName = 'Model3dNode'
