'use client'

import { useEffect, useState, type ReactNode } from 'react'

export function LocalWorkspace({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const worker = navigator.serviceWorker
    if (!worker) {
      setError('Local storage requires HTTPS or localhost and browser service worker support.')
      return
    }

    const onControl = () => {
      if (worker.controller) setReady(true)
    }
    worker.addEventListener('controllerchange', onControl)
    worker.register('/local-storage.js').then(onControl).catch(() => {
      setError('Could not start local storage. Check your browser site settings and reload.')
    })
    return () => worker.removeEventListener('controllerchange', onControl)
  }, [])

  if (!ready) return <p role="status" className="p-6">{error || 'Opening local workspace…'}</p>
  return children
}
