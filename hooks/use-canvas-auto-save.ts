import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Node, Edge } from '@xyflow/react'

type PersistedScene = { id: string; name: string }

export function useCanvasAutoSave(
  projectId: string | undefined,
  nodes: Node[],
  edges: Edge[],
  scenes: PersistedScene[],
  activeSceneId: string,
) {
  const lastSaved = useRef<string | null>(null)
  const saving = useRef(false)
  const [saveStatus, setSaveStatus] = useState<'saved' | 'unsaved' | 'saving'>('saved')
  const snapshot = useMemo(() => ({
    nodes, edges, scenes: scenes.map(({ id, name }) => ({ id, name })), activeSceneId,
  }), [nodes, edges, scenes, activeSceneId])

  const saveCanvas = useCallback(async (force = false) => {
    if (!projectId || saving.current) return
    const body = JSON.stringify(snapshot)
    if (!force && body === lastSaved.current) return

    saving.current = true
    setSaveStatus('saving')
    try {
      const response = await fetch(`/api/projects/${projectId}/canvas`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      })
      if (!response.ok) throw new Error('Could not save canvas locally')
      lastSaved.current = body
      setSaveStatus('saved')
    } catch (error) {
      console.error(error)
      setSaveStatus('unsaved')
    } finally {
      saving.current = false
    }
  }, [projectId, snapshot])

  useEffect(() => {
    if (!projectId) return
    if (lastSaved.current === null) {
      lastSaved.current = JSON.stringify(snapshot)
      return
    }
    setSaveStatus((state) => state === 'saving' ? state : 'unsaved')
    const timer = setTimeout(() => void saveCanvas(), 750)
    return () => clearTimeout(timer)
  }, [projectId, saveCanvas, snapshot])

  const latest = useRef(snapshot)
  useEffect(() => { latest.current = snapshot }, [snapshot])
  useEffect(() => {
    if (!projectId) return
    const flush = () => {
      if (JSON.stringify(latest.current) !== lastSaved.current) {
        navigator.serviceWorker.controller?.postMessage({ type: 'save-canvas', projectId, canvas: latest.current })
      }
    }
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') flush() }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      flush()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [projectId])

  return { saveCanvas, saveStatus }
}
