'use client'

import { createElement, useEffect, useRef, useState } from 'react'
import { CircleNotch, Cube } from '@phosphor-icons/react'
import { bytesUrl } from '@/lib/asset-url'
import { model3dStillUrl } from '@/lib/model3d'

// A 3D model you can turn and zoom. The viewer library is large, so it is
// fetched only when one of these is first shown, and the model file itself
// only then too: grids and nodes show the still (Model3dStill) instead.
export function ModelViewer({ url, className = '' }: { url: string; className?: string }) {
  const ref = useRef<HTMLElement>(null)
  const [ready, setReady] = useState(false)
  const [progress, setProgress] = useState(0)
  const [state, setState] = useState<'loading' | 'shown' | 'failed'>('loading')

  useEffect(() => {
    let gone = false
    import('@google/model-viewer')
      .then(() => { if (!gone) setReady(true) })
      .catch((err) => { console.error('[3d] viewer failed to load:', err); if (!gone) setState('failed') })
    return () => { gone = true }
  }, [])

  useEffect(() => {
    const el = ref.current
    if (!ready || !el) return
    setState('loading')
    setProgress(0)
    const onLoad = () => setState('shown')
    const onError = () => setState('failed')
    const onProgress = (e: Event) => setProgress((e as CustomEvent<{ totalProgress?: number }>).detail?.totalProgress ?? 0)
    el.addEventListener('load', onLoad)
    el.addEventListener('error', onError)
    el.addEventListener('progress', onProgress)
    return () => {
      el.removeEventListener('load', onLoad)
      el.removeEventListener('error', onError)
      el.removeEventListener('progress', onProgress)
    }
  }, [ready, url])

  return (
    <div className={`relative w-full h-full ${className}`}>
      {ready && createElement('model-viewer', {
        ref,
        // Same-origin bytes: the usual address redirects to storage, which a
        // script may only read when the storage's own rules allow it.
        src: bytesUrl(url),
        alt: '3D model',
        loading: 'eager',
        'camera-controls': '',
        'auto-rotate': '',
        'rotation-per-second': '20deg',
        'interaction-prompt': 'none',
        'environment-image': 'neutral',
        'shadow-intensity': '0.7',
        'touch-action': 'none',
        style: { width: '100%', height: '100%', backgroundColor: 'transparent', '--progress-bar-height': '0px' },
      })}
      {state !== 'shown' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 pointer-events-none text-white/60">
          {state === 'failed' ? (
            <>
              <Cube size={28} weight="thin" />
              <span className="text-[11px] font-mono">This model can’t be shown here. You can still download it.</span>
            </>
          ) : (
            <>
              <CircleNotch size={22} className="animate-spin" />
              <span className="text-[11px] font-mono">Loading the model{progress > 0 ? ` ${Math.round(progress * 100)}%` : ''}</span>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** The still, until it is clicked: then the model itself. For lists that can hold several. */
export function Model3dCard({ url }: { url: string }) {
  const [open, setOpen] = useState(false)
  if (open) return <ModelViewer url={url} />
  return (
    <button onClick={() => setOpen(true)} className="relative w-full h-full" title="View in 3D">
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
