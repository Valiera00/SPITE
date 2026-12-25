'use client'

import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { X } from '@phosphor-icons/react'
import { ModelViewer } from './model-viewer'

interface LightboxProps {
  open: boolean
  url: string | null | undefined
  type: 'image' | 'video' | '3d'
  onClose: () => void
  muted?: boolean          // video only: start the preview muted
}

// Full-screen preview overlay for image/video/3D node outputs. Click outside
// the media or press Escape to close.
export function Lightbox({ open, url, type, onClose, muted = false }: LightboxProps) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
    }
  }, [open, onClose])

  if (!open || !url) return null
  if (typeof document === 'undefined') return null

  // Render to document.body so the overlay isn't trapped inside React Flow's
  // transformed pane (which would make position:fixed scope to that pane
  // instead of the viewport — letting the user pan the canvas underneath).
  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center cursor-zoom-out backdrop-blur-md"
      style={{ background: 'rgba(0,0,0,0.88)' }}
      onClick={onClose}
      onWheel={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseMove={(e) => e.stopPropagation()}
    >
      <button
        onClick={(e) => { e.stopPropagation(); onClose() }}
        className={`absolute w-8 h-8 rounded-full flex items-center justify-center transition-colors z-10 ${
          // The 3D viewer can have a light backdrop.
          type === '3d' ? 'top-[calc(2.5vh+12px)] right-[calc(2.5vw+12px)] bg-black/70 hover:bg-black text-white' : 'top-4 right-4 bg-white/10 hover:bg-white/20 text-white/70 hover:text-white'
        }`}
        aria-label="Close"
      >
        <X size={14} weight="bold" />
      </button>

      {/* Wrapper fixes the viewport size so the media inside fills it via
          object-contain — without this, a small natural-resolution video
          would render at its intrinsic size instead of expanding. */}
      <div
        className="flex items-center justify-center"
        style={{ width: '95vw', height: '95vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        {type === '3d' ? (
          <ModelViewer url={url} />
        ) : type === 'video' ? (
          <video
            src={url}
            controls
            autoPlay
            muted={muted}
            playsInline
            controlsList="nofullscreen"
            onDoubleClick={(e) => e.preventDefault()}
            className="w-full h-full object-contain cursor-default"
          />
        ) : (
          <img
            src={url}
            alt="Preview"
            className="w-full h-full object-contain cursor-default"
            draggable={false}
          />
        )}
      </div>
    </div>,
    document.body,
  )
}
