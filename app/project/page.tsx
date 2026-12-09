'use client'

import { Suspense } from 'react'
import { useSearchParams } from 'next/navigation'
import { CanvasWorkspace } from '@/components/canvas/canvas-workspace'

function Project() {
  const id = useSearchParams().get('id')
  return id ? <CanvasWorkspace key={id} projectId={id} /> : <a href="/">Open a project</a>
}

export default function Page() {
  return <Suspense fallback={null}><Project /></Suspense>
}
