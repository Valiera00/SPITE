'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowCounterClockwise, ArrowsClockwise, ArrowsOutSimple, CircleNotch, Cube, GridFour, Sun, SunDim,
} from '@phosphor-icons/react'
import { bytesUrl } from '@/lib/asset-url'
import { useLive3d } from '@/lib/live-3d'
import { model3dPreviewUrl, model3dStillUrl } from '@/lib/model3d'
import type { ModelStage, ModelStats, Side, ViewMode } from './model-stage'

// Everything that shows a 3D model. The drawing itself is in model-stage.ts,
// fetched only when a model is first shown.

const MODES: { value: ViewMode; label: string; title: string }[] = [
  { value: 'textured', label: 'Textured', title: 'With materials and light' },
  { value: 'colour', label: 'Colour', title: 'The colour texture alone, without light' },
  { value: 'solid', label: 'Solid', title: 'Plain grey, to judge the shape' },
  { value: 'wireframe', label: 'Wireframe', title: 'The polygons' },
  { value: 'normals', label: 'Normals', title: 'Which way each surface faces' },
]
const SIDES: { value: Side; label: string }[] = [
  { value: 'front', label: 'Front' },
  { value: 'left', label: 'Left' },
  { value: 'back', label: 'Back' },
  { value: 'right', label: 'Right' },
  { value: 'top', label: 'Top' },
]

/** The full model: turn, move, zoom, and look at it in different ways. */
export function ModelViewer({ url, compact = false, onExpand }: { url: string; compact?: boolean; onExpand?: () => void }) {
  const host = useRef<HTMLDivElement>(null)
  const stage = useRef<ModelStage | null>(null)
  const [state, setState] = useState<'loading' | 'light' | 'full' | 'failed'>('loading')
  const [progress, setProgress] = useState(0)
  const [stats, setStats] = useState<ModelStats | null>(null)
  const [mode, setMode] = useState<ViewMode>('textured')
  const [spin, setSpin] = useState(false)
  const [grid, setGrid] = useState(false)
  const [bright, setBright] = useState(false)
  const [light, setLight] = useState(0)

  useEffect(() => {
    let gone = false
    let cleanUp = () => {}
    setState('loading')
    setProgress(0)
    setStats(null)
    ;(async () => {
      try {
        const three = await import('./model-stage')
        if (gone || !host.current) return
        // A canvas of its own each time: closing one gives its graphics context
        // back at once, after which that canvas can't draw again.
        const canvas = document.createElement('canvas')
        canvas.className = 'absolute inset-0 w-full h-full cursor-grab active:cursor-grabbing touch-none outline-none'
        host.current.append(canvas)
        const s = new three.ModelStage(canvas, false)
        stage.current = s
        const loaded: Parameters<typeof three.disposeModel>[0][] = []
        cleanUp = () => { stage.current = null; s.dispose(); canvas.remove(); loaded.forEach(three.disposeModel) }
        let full = false
        // The light copy is there at once; the real one takes over when it has arrived.
        three.loadModel(model3dPreviewUrl(url)).then((m) => {
          if (gone || full) return three.disposeModel(m)
          loaded.push(m)
          s.show(m)
          setState('light')
        }).catch(() => {})
        const m = await three.loadModel(bytesUrl(url), (p) => { if (!gone) setProgress(p) })
        if (gone) return three.disposeModel(m)
        full = true
        loaded.push(m)
        setStats(s.show(m))
        setState('full')
      } catch (err) {
        console.error('[3d] model could not be shown:', err)
        if (!gone) setState('failed')
      }
    })()
    return () => { gone = true; cleanUp() }
  }, [url])

  // The stage outlives none of these, so a new model gets them all again.
  const ready = state === 'light' || state === 'full'
  useEffect(() => { if (ready) stage.current?.setMode(mode) }, [mode, ready])
  useEffect(() => { if (ready) stage.current?.setSpin(spin) }, [spin, ready])
  useEffect(() => { if (ready) stage.current?.setGrid(grid) }, [grid, ready])
  useEffect(() => { if (ready) stage.current?.setLight(light) }, [light, ready])

  const button = (on: boolean) =>
    `h-7 px-2.5 rounded-full text-[11px] font-mono flex items-center gap-1.5 transition-colors ${
      on ? 'bg-accent text-accent-foreground' : 'text-white/60 hover:text-white hover:bg-white/10'
    }`

  return (
    <div className={`relative w-full h-full overflow-hidden ${compact ? '' : 'rounded-xl'} ${bright ? 'bg-[#d5d8dc]' : 'bg-[#0b0d10]'}`}>
      <div ref={host} className="absolute inset-0" />

      {!compact && stats && (
        <div className={`absolute top-3 left-4 text-[11px] font-mono leading-relaxed pointer-events-none ${bright ? 'text-black/60' : 'text-white/50'}`}>
          {Math.round(stats.triangles).toLocaleString('en-US')} polygons
          <br />
          {stats.textures ? `${stats.textures} texture${stats.textures === 1 ? '' : 's'}, up to ${stats.textureSize} px` : 'No textures'}
        </div>
      )}
      {state !== 'full' && (
        <div className={`absolute inset-x-0 flex justify-center pointer-events-none ${state === 'light' ? 'top-3' : 'inset-y-0 items-center'}`}>
          <span className="flex items-center gap-2 rounded-full bg-black/60 px-3 py-1.5 text-[11px] font-mono text-white/70">
            {state === 'failed' ? (
              <><Cube size={13} /> This model can’t be shown here. You can still download it.</>
            ) : (
              <>
                <CircleNotch size={13} className="animate-spin" />
                {state === 'light' ? 'Loading full detail' : 'Loading the model'}{progress > 0 ? ` ${Math.round(progress * 100)}%` : ''}
              </>
            )}
          </span>
        </div>
      )}

      {compact ? (
        <div className="absolute bottom-1.5 inset-x-1.5 flex items-center justify-between gap-1">
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as ViewMode)}
            aria-label="How to show the model"
            className="nodrag h-6 rounded-full bg-black/60 px-2 text-[10px] font-mono text-white/80 outline-none"
          >
            {MODES.map((m) => <option key={m.value} value={m.value} className="bg-zinc-900">{m.label}</option>)}
          </select>
          {onExpand && (
            <button onClick={onExpand} title="View larger" aria-label="View larger" className="h-6 w-6 rounded-full bg-black/60 hover:bg-accent text-white/80 hover:text-accent-foreground flex items-center justify-center transition-colors">
              <ArrowsOutSimple size={11} weight="bold" />
            </button>
          )}
        </div>
      ) : (
        <div className="absolute bottom-4 inset-x-4 flex flex-col items-center gap-2 pointer-events-none">
          <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-0.5 rounded-2xl bg-black/70 border border-white/10 p-1">
            {MODES.map((m) => (
              <button key={m.value} title={m.title} aria-pressed={mode === m.value} onClick={() => setMode(m.value)} className={button(mode === m.value)}>{m.label}</button>
            ))}
            <span className="w-px h-4 bg-white/15 mx-1" />
            {SIDES.map((v) => (
              <button key={v.value} onClick={() => stage.current?.look(v.value)} className={button(false)}>{v.label}</button>
            ))}
            <button title="Back to the first view" onClick={() => stage.current?.look('start')} className={button(false)}><ArrowCounterClockwise size={13} /> Reset</button>
            <span className="w-px h-4 bg-white/15 mx-1" />
            <button title="Keep turning by itself" aria-pressed={spin} onClick={() => setSpin(!spin)} className={button(spin)}><ArrowsClockwise size={13} /> Spin</button>
            <button title="Floor grid" aria-pressed={grid} onClick={() => setGrid(!grid)} className={button(grid)}><GridFour size={13} /> Grid</button>
            <button title="Light or dark background" aria-pressed={bright} onClick={() => setBright(!bright)} className={button(bright)}><Sun size={13} /> Backdrop</button>
            <label title="Move the light around the model" className="flex items-center gap-1.5 px-2 text-white/60">
              <SunDim size={14} />
              <input type="range" min={0} max={360} value={light} onChange={(e) => setLight(Number(e.target.value))} aria-label="Light direction" className="w-20 accent-[#6B8FA8]" />
            </label>
          </div>
          <span className={`text-[10px] font-mono ${bright ? 'text-black/50' : 'text-white/35'}`}>Drag to turn · right-drag to move · scroll to zoom</span>
        </div>
      )}
    </div>
  )
}

/**
 * A model on the board: a light copy you can turn in place, or just its
 * picture when that is what Settings → Performance says.
 */
export function ModelInNode({ url, iconSize = 56 }: { url: string; iconSize?: number }) {
  const live = useLive3d() === 'live'
  const canvas = useRef<HTMLCanvasElement>(null)
  const [shown, setShown] = useState(false)

  useEffect(() => {
    setShown(false)
    if (!live) return
    let gone = false
    let cleanUp = () => {}
    ;(async () => {
      try {
        const three = await import('./model-stage')
        if (gone) return
        const { model, release } = three.borrowModel(model3dPreviewUrl(url))
        cleanUp = release
        const source = await model
        if (gone || !canvas.current) return
        const s = new three.ModelStage(canvas.current, true)
        cleanUp = () => { s.dispose(); release() }
        // A copy that shares the geometry: one object can't be in two scenes.
        s.show(source.clone(true))
        setShown(true)
      } catch (err) {
        console.error('[3d] no live view, keeping the picture:', err)
      }
    })()
    return () => { gone = true; cleanUp() }
  }, [url, live])

  return (
    <div className="relative w-full h-full">
      {!shown && <Model3dStill url={url} iconSize={iconSize} fit="contain" />}
      {live && (
        <canvas
          ref={canvas}
          title="Drag to turn"
          className={`nodrag absolute inset-0 w-full h-full cursor-grab active:cursor-grabbing ${shown ? '' : 'invisible'}`}
        />
      )}
    </div>
  )
}

/** The still, until it is clicked: then the model itself. For lists that can hold several. */
export function Model3dCard({ url }: { url: string }) {
  const [open, setOpen] = useState(false)
  const show = useCallback(() => setOpen(true), [])
  if (open) return <ModelViewer url={url} compact />
  return (
    <button onClick={show} className="relative w-full h-full" title="View in 3D">
      <Model3dStill url={url} iconSize={56} fit="contain" />
      <span className="absolute bottom-2 right-2 px-2.5 py-1 rounded-full bg-black/60 text-white/90 text-[10px] font-mono">View in 3D</span>
    </button>
  )
}

/** The picture that stands for a 3D model, or a cube when it has none. */
export function Model3dStill({ url, iconSize = 28, fit = 'cover' }: { url: string; iconSize?: number; fit?: 'cover' | 'contain' }) {
  const [missing, setMissing] = useState(false)
  useEffect(() => setMissing(false), [url])
  if (missing) {
    return (
      <div className="w-full h-full min-h-[40px] bg-gradient-to-br from-teal-950/40 to-zinc-900 flex items-center justify-center pointer-events-none">
        <Cube size={iconSize} weight="duotone" className="text-teal-300/70" />
      </div>
    )
  }
  return (
    <img
      src={model3dStillUrl(url)}
      alt="3D model"
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setMissing(true)}
      className={`w-full h-full ${fit === 'contain' ? 'object-contain' : 'object-cover'} pointer-events-none`}
    />
  )
}
