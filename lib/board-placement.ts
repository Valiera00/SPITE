import type { Edge, Node } from '@xyflow/react'
import { labelFromPrompt } from './auto-name'
import type { Extras3d } from './model3d'

// Where Claude's results go on a board, and the wires that show what each was
// made from. Pure: given the board as it is and the results to add, it returns
// the new nodes and edges, and the canvas (hooks/use-board-inbox.ts) adds them.

export interface Wire {
  /** What the input was to the result: input / reference (images), first_frame, end_frame, source_video; view (3D: another side). */
  role: string
  /** Which side a 3D model's extra picture shows. */
  view?: string
  /** A node that was already on the board. */
  node?: string
  /** An earlier draft or import, found on the board by its library asset. */
  asset?: string
}

export interface PlacementItem {
  number: number
  assetId: string
  url: string
  type: string
  prompt: string
  modelId?: string | null
  aspectRatio?: string
  resolution?: string
  quality?: string
  duration?: string
  enableAudio?: boolean
  /** 3D models. */
  faceCount?: number
  pbr?: boolean
  extras?: Extras3d
  imported?: boolean
  wires?: Wire[]
}

// Layout, in board units.
const DEFAULT_W = 340
const DEFAULT_H = 440
const REFERENCE_W = 300
const GAP_X = 120
const GAP_Y = 60
const MARGIN = 40
const COLUMNS = 3

// Which handle a wire ends on, by what the input was and what the result is.
const TARGET_HANDLE: Record<string, Record<string, string>> = {
  imageGen: { input: 'image-in', reference: 'image-in' },
  videoGen: { first_frame: 'image-in', end_frame: 'end-frame-in', reference: 'reference-in', source_video: 'video-in' },
  model3dGen: { input: 'image-in', view: 'views-in' },
}
// The same pairs the canvas lets a person connect (CONNECTION_RULES).
const ALLOWED: Record<string, string[]> = {
  'image-out': ['image-in', 'end-frame-in', 'reference-in', 'views-in'],
  'video-out': ['video-in'],
}

function sourceHandleOf(n: Node): string | null {
  if (n.type === 'imageGen' || n.type === 'compress') return 'image-out'
  if (n.type === 'videoGen') return 'video-out'
  if (n.type === 'reference') return n.data?.mediaType === 'video' ? 'video-out' : n.data?.mediaType === 'audio' ? 'audio-out' : 'image-out'
  return null
}

interface Box { x: number; y: number; w: number; h: number }

function boxOf(n: Node): Box {
  const w = n.measured?.width ?? n.width ?? (typeof n.data?.width === 'number' ? (n.data.width as number) : DEFAULT_W)
  const h = n.measured?.height ?? n.height ?? DEFAULT_H
  return { x: n.position.x, y: n.position.y, w, h }
}

export function planPlacement(input: {
  items: PlacementItem[]
  existing: Node[]
  activeSceneId: string
  /** Middle of the view, used only when the scene has no nodes yet. */
  viewCentre: { x: number; y: number }
  stamp: number
  random?: () => string
}): { nodes: Node[]; edges: Edge[] } {
  const { items, existing, activeSceneId, viewCentre, stamp } = input
  const random = input.random ?? (() => Math.random().toString(36).slice(2, 7))
  const inScene = (n: Node) => !n.data?.sceneId || n.data.sceneId === activeSceneId
  const boxes: Box[] = existing.filter(inScene).map(boxOf)
  const overlaps = (b: Box) =>
    boxes.some((o) => b.x < o.x + o.w + MARGIN && b.x + b.w + MARGIN > o.x && b.y < o.y + o.h + MARGIN && b.y + b.h + MARGIN > o.y)
  const freeSpot = (x: number, y: number, w: number, h: number) => {
    let ty = y
    for (let i = 0; i < 1000 && overlaps({ x, y: ty, w, h }); i++) ty += GAP_Y
    return { x, y: ty }
  }

  // Results without inputs go in a column to the right of the board, so
  // nothing lands on the user's own work or in the middle of what they see.
  const loose = boxes.length
    ? { x: Math.max(...boxes.map((b) => b.x + b.w)) + GAP_X * 2, y: Math.min(...boxes.map((b) => b.y)) }
    : { x: viewCentre.x - DEFAULT_W / 2, y: viewCentre.y - DEFAULT_H / 2 }
  let looseIndex = 0

  // Inputs first: an imported image or an earlier draft can be what a later
  // result in the same batch was made from.
  const ordered = [...items].sort((a, b) => Number(!!b.imported) - Number(!!a.imported) || a.number - b.number)
  const placed: Node[] = []
  const edges: Edge[] = []

  ordered.forEach((it, i) => {
    const label = it.imported ? it.prompt || 'Imported image' : labelFromPrompt(it.prompt) || `Claude draft ${it.number}`
    const base = { sceneId: activeSceneId, isUploading: false, uploadError: false, assetId: it.assetId }
    // Ids start with the moment the node was added, like every node id: the
    // board view reads a node's age from it.
    let node: Node
    if (it.imported || (it.type !== 'image' && it.type !== 'video' && it.type !== '3d')) {
      node = {
        id: `ref-${stamp}-${i}`,
        type: 'reference',
        position: { x: 0, y: 0 },
        data: { ...base, label, thumbnail: it.url, mediaType: it.type === 'video' ? 'video' : it.type === 'audio' ? 'audio' : 'image' },
      }
    } else if (it.type === 'image') {
      // An image node that already holds its result, with the prompt and
      // settings it was made with, so it can be rerun or reworked on the board.
      node = {
        id: `node-${stamp}-${i}${random()}`,
        type: 'imageGen',
        position: { x: 0, y: 0 },
        data: {
          ...base, label, thumbnail: undefined, prompt: it.prompt, modelId: it.modelId || undefined,
          aspectRatio: it.aspectRatio, resolution: it.resolution, quality: it.quality, outputUrl: it.url,
        },
      }
    } else if (it.type === '3d') {
      // Made from a picture, the text is only its name; made from words, it is the prompt.
      const fromPicture = (it.wires || []).some((w) => w.role === 'input')
      node = {
        id: `node-${stamp}-${i}${random()}`,
        type: 'model3dGen',
        position: { x: 0, y: 0 },
        data: {
          ...base, label: fromPicture ? it.prompt || label : label, thumbnail: undefined, prompt: fromPicture ? '' : it.prompt,
          modelId: it.modelId || undefined, resolution: it.resolution, quality: it.quality,
          faceCount: it.faceCount, pbr: it.pbr ?? false, extras: it.extras ?? {}, outputUrl: it.url,
        },
      }
    } else {
      // Same for a clip; the node captures its own poster frame once loaded.
      node = {
        id: `node-${stamp}-${i}${random()}`,
        type: 'videoGen',
        position: { x: 0, y: 0 },
        data: {
          ...base, label, thumbnail: undefined, prompt: it.prompt, modelId: it.modelId || undefined,
          aspectRatio: it.aspectRatio, resolution: it.resolution, duration: it.duration,
          enableAudio: it.enableAudio ?? false, outputUrl: it.url,
        },
      }
    }

    // What it was made from, wherever that is on the board now.
    const sources: { node: Node; role: string; view?: string }[] = []
    for (const w of it.wires || []) {
      const pool = [...existing, ...placed]
      const src = w.node ? pool.find((n) => n.id === w.node) : w.asset ? pool.find((n) => n.data?.assetId === w.asset) : undefined
      if (src) sources.push({ node: src, role: w.role, view: w.view })
    }
    if (node.type === 'model3dGen') {
      node.data.views = Object.fromEntries(sources.filter((s) => s.view).map((s) => [s.node.id, s.view]))
    }

    // Beside its inputs when it has any; otherwise in the column on the right.
    const width = node.type === 'reference' ? REFERENCE_W : DEFAULT_W
    let spot: { x: number; y: number }
    if (sources.length) {
      const sb = sources.map((s) => boxOf(s.node))
      spot = freeSpot(Math.max(...sb.map((b) => b.x + b.w)) + GAP_X, sb[0].y, width, DEFAULT_H)
    } else {
      const col = looseIndex % COLUMNS
      const row = Math.floor(looseIndex / COLUMNS)
      looseIndex++
      spot = freeSpot(loose.x + col * (DEFAULT_W + GAP_X), loose.y + row * (DEFAULT_H + GAP_Y), width, DEFAULT_H)
    }
    node.position = spot
    boxes.push({ x: spot.x, y: spot.y, w: width, h: DEFAULT_H })
    placed.push(node)

    // The wires, exactly as a person would draw them.
    sources.forEach((s, si) => {
      const sourceHandle = sourceHandleOf(s.node)
      const targetHandle = TARGET_HANDLE[node.type || '']?.[s.role]
      if (!sourceHandle || !targetHandle || !ALLOWED[sourceHandle]?.includes(targetHandle)) return
      edges.push({ id: `e-${s.node.id}-${node.id}-${si}`, source: s.node.id, target: node.id, sourceHandle, targetHandle, animated: false })
    })
  })

  return { nodes: placed, edges }
}
