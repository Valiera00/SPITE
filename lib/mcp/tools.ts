// The tools SPITE's MCP endpoint offers. Each one goes through the same code
// the app's own buttons use: generation is submitted, polled and cancelled
// through the /api/generate routes (so the spend gate, provider routing and
// library recording all apply unchanged), and folder references are compiled
// by the same function the image and video nodes use.
//
// What is deliberately absent: anything that deletes, anything that changes
// settings, anything that reads a key.

import { promises as fsp } from 'node:fs'
import nodePath from 'node:path'
import { randomBytes } from 'node:crypto'
import { NextRequest } from 'next/server'
import { POST as submitGeneration } from '@/app/api/generate/submit/route'
import { GET as generationStatus } from '@/app/api/generate/status/route'
import { POST as cancelGeneration } from '@/app/api/generate/cancel/route'
import { GET as foldersGet } from '@/app/api/folders/route'
import { POST as createProjectRoute } from '@/app/api/projects/route'
import { getDb } from '../db'
import { get3dModels, getImageModels, getVideoModels, getModelById, type ModelConfig } from '../fal-models'
import { estimateGenerationCost, type Source3d } from '../fal-cost'
import { cleanExtras3d, isModel3dUrl, STYLES_3D, TEXTURE_FORMATS_3D } from '../model3d'
import { compileMentionsForModel, type FolderType } from '../mention-prompt'
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { providerForEndpoint, resolveRoute } from '../model-routing'
import { getR2Client, isRasterImage, isThumbnailable } from '../r2-upload'
import { assetExpiresAt } from '../retention'
import { estimateSeconds, spokenDuration } from '../generation-timings'
import { getModel3dStill, getOrCreateThumbnail, imageSize, originalSize, renderPreview, sizeFromHeader } from '../thumbnails'
import { labelFromPrompt } from '../auto-name'
import { getMcpAutoBoard, getMcpHourlyLimitUsd } from './access'
import {
  activateJob, activeBrief, addDraft, addFeedback, claimJobForCheck, dropReservations, finishJob, getJobs, keepDrafts, listDrafts,
  releaseJob, reserveJobs, returnToBrief, startBrief, takeFromBrief,
  type Brief, type Draft, type Job, type Kind,
} from './store'

// ---------------------------------------------------------------------------
// Result plumbing
// ---------------------------------------------------------------------------

type Content =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

export interface ToolResult {
  content: Content[]
  isError?: boolean
}

/** A problem the caller can act on. Its message is returned to Claude as the tool's error. */
class ToolError extends Error {}

const text = (value: unknown): Content => ({
  type: 'text',
  text: typeof value === 'string' ? value : JSON.stringify(value, null, 1),
})

type Args = Record<string, unknown>

function str(args: Args, key: string, required = true): string | undefined {
  const v = args[key]
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(`"${key}" is required.`)
    return undefined
  }
  if (typeof v !== 'string') throw new ToolError(`"${key}" must be text.`)
  return v.trim()
}

function int(args: Args, key: string, min: number, max: number, fallback?: number): number {
  const v = args[key]
  if (v === undefined || v === null) {
    if (fallback === undefined) throw new ToolError(`"${key}" is required.`)
    return fallback
  }
  const n = Number(v)
  if (!Number.isInteger(n) || n < min || n > max) throw new ToolError(`"${key}" must be a whole number from ${min} to ${max}.`)
  return n
}

function intList(args: Args, key: string, max: number): number[] {
  const v = args[key]
  if (!Array.isArray(v) || v.length === 0) throw new ToolError(`"${key}" must be a list of draft numbers.`)
  const out = Array.from(new Set(v.map(Number)))
  if (out.length > max || out.some((n) => !Number.isInteger(n) || n < 1)) {
    throw new ToolError(`"${key}" must be up to ${max} draft numbers.`)
  }
  return out
}

function jobIdList(args: Args, required: boolean): string[] | undefined {
  const v = args.job_ids
  if (v === undefined || v === null) {
    if (required) throw new ToolError('"job_ids" is required.')
    return undefined
  }
  if (!Array.isArray(v) || v.length === 0 || v.length > 40 || v.some((j) => typeof j !== 'string')) {
    throw new ToolError('"job_ids" must be a list of up to 40 job ids.')
  }
  return v as string[]
}

// Prices are shown exactly (to a hundredth of a cent) and never rounded DOWN:
// a brief's ceiling gets set from these figures, so a shown price below the
// real one would make the brief refuse the very thing it was written for.
const usd = (n: number) => {
  const up = Math.ceil(n * 10_000 - 1e-6) / 10_000
  return `$${up.toFixed(4).replace(/0{1,2}$/, '')}`
}

// ---------------------------------------------------------------------------
// Shared lookups
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function requireProject(args: Args): Promise<{ id: string; name: string; mode: string }> {
  const id = str(args, 'project_id')!
  if (!UUID.test(id)) throw new ToolError('Unknown project_id. Call list_projects for the ids.')
  const rows = await getDb()`SELECT id, name, COALESCE(origin, 'canvas') AS origin FROM projects WHERE id = ${id} LIMIT 1`
  if (rows.length === 0) throw new ToolError('Unknown project_id. Call list_projects for the ids.')
  return { id: String(rows[0].id), name: String(rows[0].name), mode: rows[0].origin === 'canvas' ? 'canvas' : 'flow' }
}

interface Folder {
  id: string
  name: string
  type: FolderType
  description: string | null
  assets: { id: string; r2_url: string; type: string }[]
}

// Same tag rule as the @-mention box in the app (lib/mention-prompt.ts).
const tagFromName = (name: string) => name.replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '')

async function projectFolders(projectId: string): Promise<Folder[]> {
  const res = await foldersGet(new NextRequest(`http://spite.internal/api/folders?projectId=${encodeURIComponent(projectId)}`))
  const data: unknown = await res.json().catch(() => null)
  if (!res.ok || !Array.isArray(data)) throw new ToolError('Could not read this project’s folders. Try again.')
  return (data as Folder[]).map((f) => ({
    ...f,
    // References are images; a folder's video or audio can't ride along.
    assets: (f.assets || []).filter((a) => a.type === 'image' && !!a.r2_url),
  }))
}

const PROXY_PREFIX = '/api/r2-image/'
function r2KeyOf(url: string): string | null {
  if (!url.startsWith(PROXY_PREFIX)) return null
  try {
    return decodeURIComponent(url.slice(PROXY_PREFIX.length).split('?')[0])
  } catch {
    return null
  }
}

interface Picture {
  content: Content
  /** Shape of the image, e.g. "9:16". */
  shape: string
  /** Pixel size of the original. Known only for the large view. */
  pixels?: string
}

const COMMON_SHAPES: [string, number][] = [
  ['21:9', 21 / 9], ['2:1', 2], ['16:9', 16 / 9], ['3:2', 1.5], ['4:3', 4 / 3], ['5:4', 1.25], ['1:1', 1],
  ['4:5', 0.8], ['3:4', 0.75], ['2:3', 2 / 3], ['9:16', 9 / 16], ['1:2', 0.5], ['9:21', 9 / 21],
]
function shapeOf(width: number, height: number): string {
  const r = width / height
  const near = COMMON_SHAPES.find(([, v]) => Math.abs(r - v) / v < 0.025)
  return near ? near[0] : `${r >= 1 ? r.toFixed(2) + ':1' : '1:' + (1 / r).toFixed(2)}`
}

/** A stored image as something Claude can look at, with its shape; for a 3D model, its still. Null for video, or when it can’t be read. */
async function pictureOf(url: string, size: 'small' | 'large' = 'small'): Promise<Picture | null> {
  const key = r2KeyOf(url)
  if (key && isModel3dUrl(key)) {
    const still = await getModel3dStill(key)
    if (!still) return null
    const dims = await imageSize(still)
    return {
      content: { type: 'image', data: still.toString('base64'), mimeType: 'image/webp' },
      shape: dims ? shapeOf(dims.width, dims.height) : 'unknown',
    }
  }
  if (!key || !isThumbnailable(key)) return null
  if (size === 'large') {
    const p = await renderPreview(key, 1280)
    if (!p) return null
    return {
      content: { type: 'image', data: p.data.toString('base64'), mimeType: 'image/jpeg' },
      shape: shapeOf(p.width, p.height),
      pixels: `${p.width}x${p.height}`,
    }
  }
  const webp = await getOrCreateThumbnail(key)
  if (!webp) return null
  // The thumbnail keeps the original's proportions, so its shape is the image's.
  const dims = await imageSize(webp)
  return {
    content: { type: 'image', data: webp.toString('base64'), mimeType: 'image/webp' },
    shape: dims ? shapeOf(dims.width, dims.height) : 'unknown',
  }
}

/** "2304x1728, 4:3" for a stored image, read from its header. Empty when unknown. */
async function sizeLine(url: string): Promise<string> {
  const key = r2KeyOf(url)
  const dims = key ? await originalSize(key) : null
  return dims ? `${dims.width}x${dims.height}, ${shapeOf(dims.width, dims.height)}` : ''
}

async function imageOf(url: string, size: 'small' | 'large' = 'small'): Promise<Content | null> {
  return (await pictureOf(url, size))?.content ?? null
}

// What is on a project’s board that can be looked at or used as an input: every
// node holding an image, clip or sound, plus how the nodes are wired together.
// Read straight from the saved canvas, which trails the open one by a few
// seconds of autosave.
interface BoardItem {
  nodeId: string
  kind: 'image' | 'video' | 'audio' | '3d'
  made: 'generated' | 'reference'
  label: string
  /** The label is just the first words of the prompt, not a name someone gave it. */
  labelIsAuto: boolean
  prompt?: string
  modelId?: string
  sceneId?: string
  url: string
  /** A still that stands for a clip. */
  posterUrl?: string
  settings: Record<string, string | number | boolean>
  folders: string[]
  /** When the node was put on the board, and when it last generated. */
  addedAt?: string
  generatedAt?: string
  position: { x: number; y: number }
}

interface Wire { from: string; role: string }

interface Board {
  items: BoardItem[]
  byId: Map<string, BoardItem>
  /** Text of prompt nodes, which feed generators through a wire. */
  promptText: Map<string, string>
  /** What is wired INTO each node, and what each node feeds. */
  inputs: Map<string, Wire[]>
  feeds: Map<string, string[]>
}

const usableUrl = (v: unknown): string | undefined =>
  typeof v === 'string' && (v.startsWith(PROXY_PREFIX) || /^https?:\/\//.test(v)) ? v : undefined

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

async function loadBoard(projectId: string): Promise<Board> {
  const sql = getDb()
  const [rows, edges] = await Promise.all([
    sql`SELECT nodeId AS id, type, position_x, position_y, data FROM canvas_nodes WHERE projectId = ${projectId}::text ORDER BY nodeId`,
    sql`SELECT source, target, targethandle FROM canvas_edges WHERE projectId = ${projectId}::text`,
  ])
  const items: BoardItem[] = []
  const promptText = new Map<string, string>()
  const typeOf = new Map<string, string>()
  for (const r of rows) {
    const id = String(r.id)
    const d = (r.data || {}) as Record<string, unknown>
    typeOf.set(id, String(r.type))
    if (r.type === 'prompt') {
      if (typeof d.text === 'string' && d.text.trim()) promptText.set(id, d.text.trim())
      continue
    }
    // Same order the canvas itself uses to decide what a node holds (lib/node-media.ts).
    const url = usableUrl(d.outputUrl) ?? usableUrl(d.assetUrl) ?? usableUrl(d.thumbnail) ?? usableUrl(d.imageUrl)
    if (!url) continue
    const byName = /\.(mp4|mov|webm|m4v)(\?|$)/i.test(url) ? 'video' : /\.(mp3|wav|m4a|ogg|flac)(\?|$)/i.test(url) ? 'audio' : null
    const kind: BoardItem['kind'] =
      r.type === 'videoGen' ? 'video'
      : r.type === 'model3dGen' ? '3d'
      : d.mediaType === 'video' || d.mediaType === 'audio' ? d.mediaType
      : byName ?? 'image'
    const generated = r.type === 'imageGen' || r.type === 'videoGen' || r.type === 'model3dGen'
    const prompt = typeof d.prompt === 'string' && d.prompt.trim() ? d.prompt.trim() : undefined
    const label = typeof d.label === 'string' ? d.label.trim() : ''
    const settings: Record<string, string | number | boolean> = {}
    if (generated) {
      for (const [key, name] of [['aspectRatio', 'aspect_ratio'], ['resolution', 'resolution'], ['quality', 'quality'], ['duration', 'duration']] as const) {
        if (typeof d[key] === 'string' && d[key]) settings[name] = d[key] as string
      }
      if (r.type === 'model3dGen') {
        if (typeof d.faceCount === 'number') settings.polygons = d.faceCount
        if (typeof d.pbr === 'boolean') settings.pbr = d.pbr
      }
      if (r.type === 'videoGen' && typeof d.enableAudio === 'boolean') settings.sound = d.enableAudio
    }
    // Node ids start with the moment they were created.
    const born = /^[a-z]+-(\d{13})/.exec(id)
    items.push({
      nodeId: id,
      kind,
      made: generated ? 'generated' : 'reference',
      label,
      labelIsAuto: generated && !!prompt && !!label && label === labelFromPrompt(prompt),
      prompt,
      modelId: generated && typeof d.modelId === 'string' ? d.modelId : undefined,
      sceneId: typeof d.sceneId === 'string' ? d.sceneId : undefined,
      url,
      posterUrl: kind === 'video' ? usableUrl(d.videoThumbnail) : undefined,
      settings,
      folders: Array.isArray(d.mentions)
        ? (d.mentions as { name?: unknown }[]).map((m) => (typeof m?.name === 'string' ? m.name : '')).filter(Boolean)
        : [],
      addedAt: born ? stamp(Number(born[1])) : undefined,
      generatedAt: typeof d.submittedAt === 'number' && d.submittedAt > 0 ? stamp(d.submittedAt) : undefined,
      position: { x: Math.round(Number(r.position_x) || 0), y: Math.round(Number(r.position_y) || 0) },
    })
  }
  // Oldest first, so "the last one" is at the end.
  items.sort((a, b) => (a.addedAt || '').localeCompare(b.addedAt || '') || a.nodeId.localeCompare(b.nodeId))

  const inputs = new Map<string, Wire[]>()
  const feeds = new Map<string, string[]>()
  for (const e of edges) {
    const source = String(e.source), target = String(e.target)
    const handle = String(e.targethandle || '')
    const role =
      handle === 'end-frame-in' ? 'end_frame'
      : handle === 'reference-in' ? 'reference'
      : handle === 'views-in' ? 'other_side'
      : handle === 'video-in' ? 'source_video'
      : handle === 'audio-in' ? 'audio'
      : handle === 'prompt-in' || typeOf.get(source) === 'prompt' ? 'prompt'
      : typeOf.get(target) === 'videoGen' ? 'first_frame'
      : 'input_image'
    inputs.set(target, [...(inputs.get(target) || []), { from: source, role }])
    feeds.set(source, [...(feeds.get(source) || []), target])
  }
  return { items, byId: new Map(items.map((b) => [b.nodeId, b])), promptText, inputs, feeds }
}

const boardItems = async (projectId: string): Promise<BoardItem[]> => (await loadBoard(projectId)).items

const LIST_PROMPT = 160

/** One line of the board listing: enough to tell nodes apart; view_node has the rest. */
const boardLine = (b: BoardItem, board: Board) => {
  const from = (board.inputs.get(b.nodeId) || []).filter((w) => w.role !== 'prompt').map((w) => w.from)
  return {
    node_id: b.nodeId,
    kind: b.kind,
    made: b.made,
    ...(b.label && !b.labelIsAuto ? { label: b.label } : {}),
    ...(b.prompt ? { prompt: b.prompt.length > LIST_PROMPT ? b.prompt.slice(0, LIST_PROMPT) + '…' : b.prompt } : {}),
    ...(b.modelId ? { model: b.modelId } : {}),
    ...(typeof b.settings.aspect_ratio === 'string' ? { aspect_ratio: b.settings.aspect_ratio } : {}),
    ...(b.generatedAt || b.addedAt ? { when: b.generatedAt || b.addedAt } : {}),
    ...(from.length ? { made_from: from } : {}),
  }
}

/** Everything known about one node. */
const boardDetail = (b: BoardItem, board: Board) => {
  const wires = board.inputs.get(b.nodeId) || []
  const describe = (id: string) => {
    const n = board.byId.get(id)
    return n ? { node_id: id, kind: n.kind, ...(n.label && !n.labelIsAuto ? { label: n.label } : {}) } : { node_id: id, note: 'no longer holds media' }
  }
  const wiredPrompts = wires.filter((w) => w.role === 'prompt').map((w) => board.promptText.get(w.from)).filter((t): t is string => !!t)
  const madeFrom = wires.filter((w) => w.role !== 'prompt').map((w) => ({ as: w.role, ...describe(w.from) }))
  const feeds = (board.feeds.get(b.nodeId) || []).map(describe)
  return {
    node_id: b.nodeId,
    kind: b.kind,
    made: b.made,
    ...(b.label ? { label: b.label, ...(b.labelIsAuto ? { label_note: 'automatic: the first words of the prompt' } : {}) } : {}),
    ...(b.prompt ? { prompt: b.prompt } : {}),
    ...(wiredPrompts.length ? { prompt_nodes_wired_in: wiredPrompts, prompt_note: 'Wired prompt text is sent ahead of the node’s own prompt.' } : {}),
    ...(b.modelId ? { model: b.modelId } : {}),
    ...(Object.keys(b.settings).length ? { settings: b.settings } : {}),
    ...(b.folders.length ? { folders_referenced: b.folders } : {}),
    ...(madeFrom.length ? { made_from: madeFrom } : b.made === 'generated' ? { made_from: 'nothing wired in (prompt only)' } : {}),
    ...(feeds.length ? { used_by: feeds } : {}),
    ...(b.addedAt ? { added_to_board: b.addedAt } : {}),
    ...(b.generatedAt ? { last_generated: b.generatedAt } : {}),
    position_on_board: b.position,
  }
}

const allModels = (): ModelConfig[] => [...getImageModels(), ...getVideoModels(), ...get3dModels()]

const takesText = (m: ModelConfig) => m.inputTypes.includes('text')
const takesImage = (m: ModelConfig) => m.inputTypes.includes('image')
const takesVideo = (m: ModelConfig) => m.inputTypes.includes('video')
const promptOptional = (m: ModelConfig) => !takesText(m) || !!m.optionalPrompt
/** Whether a prompt means anything to the model: it reads text, or takes optional guidance (Happy Horse, Clarity). */
const promptAllowed = (m: ModelConfig) => takesText(m) || !!m.optionalPrompt
/** Models that can't run from text alone: they animate, rework or upscale an image. */
const needsImage = (m: ModelConfig) =>
  // An optional prompt marks a model that reworks what it is given (the
  // upscalers): without a picture it has nothing to work on.
  takesImage(m) && (!takesText(m) || takesVideo(m) || !!m.optionalPrompt || /image-to-video/.test(m.falModel))

/**
 * How many reference pictures (reference_images or @Tag folders) reach the
 * model. Follows what the request builder actually sends: a video model
 * without a reference field gets no reference pictures at all, whatever its
 * prompt says, and an image model with a single picture slot shares that slot
 * with input_image.
 */
function refSupport(m: ModelConfig): 'several' | 'one' | 'none' {
  if (!takesText(m)) return 'none'
  if (m.category === 'video') {
    if (!m.referenceParam) return 'none'
    return m.referenceParam === 'subject_reference_image_url' ? 'one' : 'several'
  }
  if (m.imageParam === 'image_urls' || m.referenceParam) return 'several'
  return takesImage(m) ? 'one' : 'none'
}

/** Whose price list applies: the maker's own API when Settings routes the model there, else fal. */
async function pricingProvider(model: ModelConfig) {
  const route = await resolveRoute(model.id)
  return route.kind === 'direct' ? await route.provider.pricingId() : ('fal' as const)
}

interface PriceOptions { resolution?: string; quality?: string; durationSeconds?: number; audio?: boolean; autoDuration?: boolean; source?: Source3d }

/** Estimated price of ONE output at these settings. Null when SPITE has no price for the model. */
async function priceOf(model: ModelConfig, o: PriceOptions = {}): Promise<number | null> {
  const e = estimateGenerationCost(model, { count: 1, ...o, provider: await pricingProvider(model) })
  return e.isKnown ? e.perUnit : null
}

const briefView = (b: Brief) => ({
  summary: b.summary,
  images_left: Math.max(0, b.maxImages - b.usedImages),
  videos_left: Math.max(0, b.maxVideos - b.usedVideos),
  models_3d_left: Math.max(0, b.max3d - b.used3d),
  models: b.models ?? 'any',
  max_price_per_image: b.maxPricePerImage === null ? 'none set' : usd(b.maxPricePerImage),
  max_price_per_video: b.maxPricePerVideo === null ? 'none set' : usd(b.maxPricePerVideo),
  max_price_per_3d_model: b.maxPricePer3d === null ? 'none set' : usd(b.maxPricePer3d),
  valid_until: b.expiresAt,
})

const draftView = (d: Draft) => ({
  draft: d.number,
  kind: d.type,
  state: d.state,
  ...(d.removedFromBoard ? { note: 'Was on the board and has been taken off. keep_drafts puts it back.' } : {}),
  model: d.modelId,
  prompt: d.prompt,
  made: d.createdAt,
})

const VIDEO_NOTE = 'is a video. It can’t be previewed here; the user can watch it in the project’s library in SPITE.'
const model3dNote = (hasStill: boolean) =>
  `is a 3D model (GLB). ${hasStill ? 'This is one still of it' : 'It has no still to show here'}; the user can turn it in SPITE, and download_link gives the file.`

/** "about 3 min 20s (slow runs about 5 min), going by 12 earlier runs", or that it's too early to say. */
async function usualTime(q: { modelId: string; provider: string; resolution?: unknown; quality?: unknown; duration?: unknown }): Promise<{ words: string; typical: number | null }> {
  const est = await estimateSeconds({
    modelId: q.modelId,
    provider: q.provider,
    resolution: q.resolution,
    quality: q.quality,
    clipSeconds: Number.parseInt(String(q.duration ?? ''), 10) || undefined,
  })
  if (!est) return { words: 'no estimate yet: SPITE hasn’t timed enough runs like this one', typical: null }
  const slow = est.slow > est.typical * 1.25 ? ` (slow runs about ${spokenDuration(est.slow)})` : ''
  return { words: `about ${spokenDuration(est.typical)}${slow}, going by ${est.basedOn} earlier runs`, typical: est.typical }
}

// How long one check_jobs call may wait. A serverless host cuts a request off
// (see maxDuration in the route); a server that stays up can hold it longer,
// short of the five minutes after which HTTP clients give up on a silent reply.
const MAX_WAIT_SECONDS = process.env.VERCEL ? 40 : 200

const kindOf = (job: Job): Kind => getModelById(job.modelId)?.category ?? 'image'

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

interface ToolDef {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }
  run: (args: Args) => Promise<Content[]>
}

const projectIdProp = { type: 'string', description: 'Project id from list_projects.' }
const readOnly = { readOnlyHint: true, openWorldHint: false }

const TOOLS: ToolDef[] = [
  {
    name: 'list_projects',
    title: 'List projects',
    description: 'The projects in this SPITE, most recently edited first, with when each was last edited (UTC) and how many nodes its board has. Start here to find the project_id the other tools need.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: readOnly,
    run: async () => {
      const rows = await getDb()`
        SELECT p.id, p.name, COALESCE(p.origin, 'canvas') AS origin, p.updatedat,
               (SELECT COUNT(*)::int FROM canvas_nodes c WHERE c.projectId = p.id::text) AS nodes
        FROM projects p ORDER BY p.updatedat DESC LIMIT 200
      `
      if (rows.length === 0) return [text('There are no projects yet. Make one with create_project.')]
      return [text(rows.map((r) => ({
        project_id: r.id,
        name: r.name,
        mode: r.origin === 'canvas' ? 'canvas' : 'flow',
        last_edited: stamp(new Date(r.updatedat as string).getTime()),
        board_nodes: Number(r.nodes) || 0,
      })))]
    },
  },

  {
    name: 'create_project',
    title: 'Create a project',
    description:
      'Makes a new, empty project and returns its project_id. Use it when the work has no project yet. Check list_projects first so you don’t make a second one with the same purpose. ' +
      'A canvas project has a board; a flow project is a simple prompt-and-result thread.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'What to call it, e.g. "Arcane style test".' },
        mode: { type: 'string', enum: ['canvas', 'flow'], description: 'Default canvas.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (args) => {
      const name = str(args, 'name')!.replace(/\s+/g, ' ').slice(0, 120)
      const mode = str(args, 'mode', false) || 'canvas'
      if (mode !== 'canvas' && mode !== 'flow') throw new ToolError('"mode" must be canvas or flow.')
      // A loop must not fill the dashboard.
      const recent = await getDb()`SELECT COUNT(*)::int AS n FROM projects WHERE createdat > now() - interval '24 hours'`
      if (Number(recent[0]?.n) >= 30) throw new ToolError('Thirty projects were made in the last day, which is the limit. Use an existing project.')
      const res = await createProjectRoute(new NextRequest('http://spite.internal/api/projects', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, origin: mode }),
      }))
      const data = (await res.json().catch(() => null)) as { id?: string; name?: string } | null
      if (!res.ok || !data?.id) throw new ToolError('SPITE couldn’t make the project. Try again.')
      return [text({ project_id: data.id, name: data.name ?? name, mode, note: 'Empty so far. It’s on the user’s dashboard in SPITE.' })]
    },
  },

  {
    name: 'import_image',
    title: 'Bring in an image',
    description:
      'Brings an image from outside SPITE into a project and returns a draft number, usable at once as input_image, first_frame, end_frame or in reference_images. ' +
      'Give file_path, the full path of a PNG, JPEG or WebP on the computer SPITE runs on (when SPITE runs on the user’s own computer, that is their disk), ' +
      'or data, the file as base64, when SPITE runs elsewhere. Up to 40 MB. ' +
      'By the owner’s setting it also appears on the board as a reference node, so the results made from it are wired to it. Costs nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        file_path: { type: 'string', description: 'Full path to the image file. Give this or data.' },
        data: { type: 'string', description: 'The image file as base64 (a data: URL is fine). Give this or file_path.' },
        label: { type: 'string', description: 'A name for it on the board, e.g. "Render, camera 3". Default: the file name.' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: importImage,
  },

  {
    name: 'get_project',
    title: 'Project overview',
    description:
      'One project at a glance: what is on its board, its reference folders (each usable in a prompt as its @Tag), the brief currently agreed, ' +
      'and the drafts and running jobs you have in it. Use view_board to see the board itself.',
    inputSchema: { type: 'object', properties: { project_id: projectIdProp }, required: ['project_id'], additionalProperties: false },
    annotations: readOnly,
    run: async (args) => {
      const project = await requireProject(args)
      const [folders, brief, drafts, jobs, board] = await Promise.all([
        projectFolders(project.id), activeBrief(project.id), listDrafts(project.id), getJobs(project.id), boardItems(project.id),
      ])
      const count = (st: Draft['state']) => drafts.filter((d) => d.state === st).length
      const onBoard = (k: BoardItem['kind']) => board.filter((b) => b.kind === k).length
      return [text({
        name: project.name,
        mode: project.mode,
        board: { images: onBoard('image'), videos: onBoard('video'), sounds: onBoard('audio'), models_3d: onBoard('3d'), see: 'view_board' },
        folders: folders.map((f) => ({
          tag: `@${tagFromName(f.name)}`,
          name: f.name,
          kind: f.type,
          ...(f.description ? { about: f.description } : {}),
          images: f.assets.length,
        })),
        brief: brief ? briefView(brief) : 'none agreed yet',
        // Only what was made through this connection; the board counts above are everything.
        your_drafts: { not_kept: count('draft'), kept_waiting_for_board: count('kept'), kept_and_on_board: count('on_board') },
        jobs_running: jobs.filter((j) => j.state === 'running').length,
        results_go_to: (await getMcpAutoBoard())
          ? 'the board, by themselves, wired to what they were made from'
          : 'the library, until keep_drafts puts chosen ones on the board',
      })]
    },
  },

  {
    name: 'view_folder',
    title: 'Look inside a folder',
    description: 'Shows the reference images in one of a project’s folders, so prompts can describe what is really there.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        folder: { type: 'string', description: 'The folder’s @Tag or name, as listed by get_project.' },
        max_images: { type: 'integer', minimum: 1, maximum: 8, description: 'How many to show. Default 4.' },
      },
      required: ['project_id', 'folder'],
      additionalProperties: false,
    },
    annotations: readOnly,
    run: async (args) => {
      const project = await requireProject(args)
      const wanted = str(args, 'folder')!.replace(/^@/, '').toLowerCase()
      const max = int(args, 'max_images', 1, 8, 4)
      const folders = await projectFolders(project.id)
      const folder = folders.find((f) => tagFromName(f.name).toLowerCase() === wanted || f.name.toLowerCase() === wanted)
      if (!folder) {
        throw new ToolError(`No folder matches "${args.folder}". Folders: ${folders.map((f) => `@${tagFromName(f.name)}`).join(', ') || 'none'}.`)
      }
      const out: Content[] = [text({
        tag: `@${tagFromName(folder.name)}`, kind: folder.type, images: folder.assets.length,
        ...(folder.description ? { about: folder.description } : {}),
      })]
      for (const a of folder.assets.slice(0, max)) {
        const img = await imageOf(a.r2_url)
        if (img) out.push(img)
      }
      return out
    },
  },

  {
    name: 'view_board',
    title: 'Look at the board',
    description:
      'What is on a project’s board: every node holding an image, clip, sound or 3D model, oldest first, with its node_id, prompt (shortened), model, when it was made and which nodes it was made from. ' +
      'This is the user’s existing work, whoever made it. A node_id can be used as an input to the generate tools (input_image, first_frame, end_frame, source_video, reference_images). ' +
      'Set show_images to see them, each captioned with its shape; clips show their poster frame and 3D models their still. view_node gives one node’s full prompt, settings and wiring. Results are paged.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        kind: { type: 'string', enum: ['image', 'video', 'audio', '3d', 'all'], description: 'Default all.' },
        made: { type: 'string', enum: ['generated', 'reference', 'all'], description: 'Generated in SPITE, or brought in as a reference. Default all.' },
        search: { type: 'string', description: 'Only nodes whose label or full prompt contains this text.' },
        limit: { type: 'integer', minimum: 1, maximum: 60, description: 'How many to list. Default 30.' },
        offset: { type: 'integer', minimum: 0, description: 'Skip this many, to page through a large board. Default 0.' },
        show_images: { type: 'boolean', description: 'Include pictures of the listed nodes (up to 30 per call). Default false.' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    annotations: readOnly,
    run: async (args) => {
      const project = await requireProject(args)
      const kind = str(args, 'kind', false) || 'all'
      if (!['image', 'video', 'audio', '3d', 'all'].includes(kind)) throw new ToolError('"kind" must be image, video, audio, 3d or all.')
      const made = str(args, 'made', false) || 'all'
      if (!['generated', 'reference', 'all'].includes(made)) throw new ToolError('"made" must be generated, reference or all.')
      const search = (str(args, 'search', false) || '').toLowerCase()
      const limit = int(args, 'limit', 1, 60, 30)
      const offset = int(args, 'offset', 0, 100_000, 0)
      const board = await loadBoard(project.id)
      const all = board.items.filter((b) =>
        (kind === 'all' || b.kind === kind) &&
        (made === 'all' || b.made === made) &&
        (!search || b.label.toLowerCase().includes(search) || (b.prompt || '').toLowerCase().includes(search)))
      if (all.length === 0) return [text(search || kind !== 'all' || made !== 'all' ? 'Nothing on the board matches that.' : 'This board has no images, clips, sounds or 3D models yet.')]
      const page = all.slice(offset, offset + limit)
      const out: Content[] = [text({
        total: all.length,
        showing: `${Math.min(offset + 1, all.length)}-${Math.min(offset + page.length, all.length)}`,
        order: 'oldest first',
        ...(offset + page.length < all.length ? { more: `offset ${offset + page.length} for the next page` } : {}),
        ...(page.some((b) => (b.prompt || '').length > LIST_PROMPT) ? { note: 'Prompts are shortened here. view_node has the full prompt, settings and wiring.' } : {}),
        nodes: page.map((b) => boardLine(b, board)),
      })]
      if (args.show_images === true) {
        const PICTURES = 30
        for (const b of page.slice(0, PICTURES)) {
          const pic = b.kind === 'image' || b.kind === '3d' ? await pictureOf(b.url) : b.posterUrl ? await pictureOf(b.posterUrl) : null
          if (!pic) continue
          const caption = [b.nodeId, pic.shape !== 'unknown' ? pic.shape : '', b.kind === 'video' ? 'poster frame of a clip' : b.kind === '3d' ? 'still of a 3D model' : '', b.label && !b.labelIsAuto ? `"${b.label}"` : '']
          out.push(text(caption.filter(Boolean).join(' \u00b7 ')), pic.content)
        }
        if (page.length > PICTURES) out.push(text(`Pictures shown for the first ${PICTURES} only; page with offset for the rest.`))
      }
      return out
    },
  },

  {
    name: 'view_node',
    title: 'Look at a board node',
    description:
      'Everything about one node on the board: its full prompt (and any prompt nodes wired into it), model and settings, which nodes it was made from and which use it, when it was made, ' +
      'and the picture with its pixel size and shape. For a clip the picture is the poster frame; the clip itself can’t be watched here; for a 3D model it is a still. Use it to match or build on earlier work exactly.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        node_id: { type: 'string', description: 'A node_id from view_board.' },
        size: { type: 'string', enum: ['small', 'large', 'none'], description: 'Picture size, or none for the details only. Default large.' },
      },
      required: ['project_id', 'node_id'],
      additionalProperties: false,
    },
    annotations: readOnly,
    run: async (args) => {
      const project = await requireProject(args)
      const nodeId = str(args, 'node_id')!
      const sizeArg = str(args, 'size', false) || 'large'
      if (!['small', 'large', 'none'].includes(sizeArg)) throw new ToolError('"size" must be small, large or none.')
      const board = await loadBoard(project.id)
      const node = board.byId.get(nodeId)
      if (!node) throw new ToolError(`No node "${nodeId}" with an image, clip, sound or 3D model on this board. Call view_board for the ids.`)
      const detail = boardDetail(node, board)
      if (sizeArg === 'none') return [text(detail)]
      const source = node.kind === 'image' || node.kind === '3d' ? node.url : node.posterUrl
      const pic = source ? await pictureOf(source, sizeArg as 'small' | 'large') : null
      if (!pic) {
        return [text(detail), text(node.kind === 'image' ? 'This image can’t be shown here.' : 'This one has no picture to show here; the user can open it in SPITE.')]
      }
      const picture = {
        shape: pic.shape,
        ...(pic.pixels ? { pixels: pic.pixels } : {}),
        ...(node.kind === 'video' ? { of: 'the clip’s poster frame, which may be smaller than the clip' } : {}),
        ...(node.kind === '3d' ? { of: 'one still of the 3D model; the user can turn it in SPITE' } : {}),
      }
      return [text({ ...detail, picture }), pic.content]
    },
  },

  {
    name: 'list_models',
    title: 'List models',
    description:
      'The image, video and 3D models this SPITE can generate with: their options, what inputs they take, and what one output costs. ' +
      'Use it to propose a brief with real prices. Video is priced per second unless it says per clip: one clip costs the per-second price times its length, ' +
      'and each per-second model also lists the price of a clip at its default length. Set a brief’s price ceilings at or above these exact figures.',
    inputSchema: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['image', 'video', '3d', 'all'], description: 'Default all.' } },
      additionalProperties: false,
    },
    annotations: readOnly,
    run: listModels,
  },

  {
    name: 'agree_brief',
    title: 'Record the agreed brief',
    description:
      'Records what the user has agreed you may do in a project: how many images, videos and/or 3D models, optionally with which models and up to what price each. ' +
      'SPITE enforces it; the generate tools refuse anything outside it. ' +
      'Call this ONLY after the user has explicitly approved this exact brief in the conversation. Propose it first, with prices from list_models, and wait for a yes. ' +
      'To go beyond a brief (more tries, a pricier model or setting, longer clips), ask the user and record a new one; a new brief replaces the old. A brief lasts 12 hours.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        summary: { type: 'string', description: 'The brief in the words the user agreed to, e.g. "Up to 8 stills of the rooftop shot on Nano Banana Pro at 2K, then 2 five-second clips on Kling 4.0 Flash".' },
        max_images: { type: 'integer', minimum: 0, maximum: 2000, description: 'Most images you may generate under this brief. Default 0.' },
        max_videos: { type: 'integer', minimum: 0, maximum: 500, description: 'Most videos you may generate under this brief. Default 0.' },
        max_3d_models: { type: 'integer', minimum: 0, maximum: 200, description: 'Most 3D models you may generate under this brief. Default 0.' },
        models: { type: 'array', items: { type: 'string' }, description: 'Model ids allowed. Omit to allow any model.' },
        max_price_per_image: { type: 'number', minimum: 0, description: 'Highest price in USD for one image. Omit for no cap beyond SPITE’s own limits.' },
        max_price_per_video: { type: 'number', minimum: 0, description: 'Highest price in USD for one whole clip (price per second times length). Omit for no cap beyond SPITE’s own limits.' },
        max_price_per_3d_model: { type: 'number', minimum: 0, description: 'Highest price in USD for one 3D model. Omit for no cap beyond SPITE’s own limits.' },
      },
      required: ['project_id', 'summary'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (args) => {
      const project = await requireProject(args)
      const summary = str(args, 'summary')!.slice(0, 600)
      const maxImages = int(args, 'max_images', 0, 2000, 0)
      const maxVideos = int(args, 'max_videos', 0, 500, 0)
      const max3d = int(args, 'max_3d_models', 0, 200, 0)
      if (maxImages + maxVideos + max3d === 0) throw new ToolError('A brief needs max_images, max_videos or max_3d_models above 0.')
      let models: string[] | null = null
      if (args.models !== undefined && args.models !== null) {
        if (!Array.isArray(args.models) || args.models.some((m) => typeof m !== 'string')) throw new ToolError('"models" must be a list of model ids.')
        const known = new Set(allModels().map((m) => m.id))
        const unknown = (args.models as string[]).filter((m) => !known.has(m))
        if (unknown.length) throw new ToolError(`Unknown model id: ${unknown.join(', ')}. Call list_models.`)
        models = (args.models as string[]).length ? Array.from(new Set(args.models as string[])) : null
      }
      const cap = (key: string): number | null => {
        if (args[key] === undefined || args[key] === null) return null
        const n = Number(args[key])
        if (!Number.isFinite(n) || n < 0) throw new ToolError(`"${key}" must be a price in USD.`)
        return n
      }
      const brief = await startBrief({
        projectId: project.id, summary, maxImages, maxVideos, models,
        maxPricePerImage: cap('max_price_per_image'), maxPricePerVideo: cap('max_price_per_video'),
        max3d, maxPricePer3d: cap('max_price_per_3d_model'),
      })
      return [text({ recorded: true, project: project.name, brief: briefView(brief) })]
    },
  },

  {
    name: 'generate_images',
    title: 'Generate images',
    description:
      'Starts image generations in a project, inside the agreed brief. Each image is its own job and costs money. ' +
      'Results are numbered drafts. By the owner’s setting they either appear on the board by themselves, wired to the images they were made from, or wait in the library for keep_drafts (get_project says which). ' +
      'Images can be given as inputs, each either a draft number or a board node_id from view_board: input_image is the picture to rework or upscale, ' +
      'reference_images are extra pictures to draw on (on models that take several). Folder references are written as @Tag in the prompt. ' +
      'Returns job ids at once; results come from check_jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        prompt: { type: 'string', description: 'What to make. May include @Tag folder references. Not needed for upscalers.' },
        model: { type: 'string', description: 'Image model id from list_models.' },
        count: { type: 'integer', minimum: 1, maximum: 20, description: 'How many separate tries in this call. Default 1. For more, call again.' },
        aspect_ratio: { type: 'string', description: 'One of the model’s aspect ratios, or "match_input" for the one nearest the input image’s shape. Default: the model’s own.' },
        resolution: { type: 'string', description: 'One of the model’s resolutions (for upscalers: 2x or 4x). Default: the model’s own.' },
        quality: { type: 'string', description: 'One of the model’s qualities, for models that have them.' },
        input_image: { type: ['integer', 'string'], description: 'The image to work from: a draft number or a board node_id.' },
        mask_image: { type: ['integer', 'string'], description: 'Only for models whose list_models entry has mask: a black-and-white PNG exactly the size of input_image, white where the picture may change and black where it must stay as it is. A draft number or board node_id (bring a file in with import_image first).' },
        reference_images: { type: 'array', maxItems: 10, items: { type: ['integer', 'string'] }, description: 'More images to draw on, as draft numbers or board node_ids. They come after input_image and before any @Tag folders: refer to them in the prompt as "reference image 2", "reference image 3" and so on.' },
      },
      required: ['project_id', 'model'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: (args) => generate('image', args),
  },

  {
    name: 'generate_videos',
    title: 'Generate videos',
    description:
      'Starts video generations in a project, inside the agreed brief. Each clip is its own job; video costs far more than images, so be exact about length and resolution. ' +
      'Results are numbered drafts: on the board by themselves or in the library, by the owner’s setting (get_project says which). You cannot watch video: tell the user to review clips in SPITE. ' +
      'Inputs are each a draft number or a board node_id from view_board: first_frame and end_frame are images the clip starts and ends on, ' +
      'reference_images are pictures of characters or things to keep consistent (on models with folder_references), source_video is a clip for upscalers and video-to-video models. ' +
      'Folder references are written as @Tag in the prompt. list_models says what each model takes. ' +
      'Returns job ids at once; clips take from under a minute to several minutes (check_jobs).',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        prompt: { type: 'string', description: 'What happens in the shot. May include @Tag folder references.' },
        model: { type: 'string', description: 'Video model id from list_models.' },
        count: { type: 'integer', minimum: 1, maximum: 10, description: 'How many separate tries in this call. Default 1. For more, call again.' },
        duration: { type: 'string', description: 'One of the model’s durations, e.g. "5s" (or "auto" where offered). Default: the model’s own.' },
        aspect_ratio: { type: 'string', description: 'One of the model’s aspect ratios, or "match_input" for the one nearest the input image’s shape. Default: the model’s own.' },
        resolution: { type: 'string', description: 'One of the model’s resolutions. Default: the model’s own.' },
        sound: { type: 'boolean', description: 'Generate sound, on models that can. Default false. May change the price.' },
        first_frame: { type: ['integer', 'string'], description: 'Image the clip starts from: a draft number or a board node_id.' },
        end_frame: { type: ['integer', 'string'], description: 'Image the clip ends on: a draft number or a board node_id.' },
        reference_images: { type: 'array', maxItems: 10, items: { type: ['integer', 'string'] }, description: 'Reference pictures, as draft numbers or board node_ids. They come before any @Tag folders. Where list_models shows cite_references_as for the model, name them that way in the prompt in the order given (@Image1, @Image2 or @Element1, @Element2); any the prompt doesn’t name are named for you at the end. Other models take them without naming.' },
        source_video: { type: ['integer', 'string'], description: 'A clip to work from, for models that take one: a video draft number or a board node_id.' },
      },
      required: ['project_id', 'model'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: (args) => generate('video', args),
  },

  {
    name: 'generate_3d',
    title: 'Generate 3D models',
    description:
      'Starts 3D model generations in a project, inside the agreed brief (max_3d_models). Each comes back as a GLB file, which Blender and most 3D software open; download_link gives the file. ' +
      'Works from a front_image, a clear picture of ONE whole object or character on a plain background, or from a prompt alone; never both. ' +
      'other_sides adds pictures of the same thing from other sides, which makes the unseen parts right instead of guessed, at a higher price. ' +
      'Results are numbered drafts: on the board by themselves or in the library, by the owner’s setting (get_project says which). check_jobs shows a still; the user can turn the model in SPITE. ' +
      'Returns job ids at once; 3D takes minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        model: { type: 'string', description: '3D model id from list_models. Default: the first one listed there.' },
        prompt: { type: 'string', description: 'What to make, up to 1024 characters. Only without front_image.' },
        front_image: { type: ['integer', 'string'], description: 'Picture of the front: a draft number or a board node_id.' },
        other_sides: {
          type: 'object',
          description: 'Pictures of other sides of the same thing, each a draft number or a board node_id. Needs front_image.',
          properties: Object.fromEntries(['back', 'left', 'right', 'left_front', 'right_front', 'top', 'bottom'].map((v) => [v, { type: ['integer', 'string'] }])),
          additionalProperties: false,
        },
        output: { type: 'string', enum: ['textured', 'geometry'], description: 'textured (default), or geometry for the bare shape, which is cheaper.' },
        texture: { type: 'string', description: 'Texture size, one of the model’s texture_sizes. Default 4k. Textured only.' },
        polygons: { type: 'integer', minimum: 1000, maximum: 2000000, description: 'How many polygons to aim for. Default 500000. Fewer for background props, more only for close-ups: files get heavy.' },
        pbr: { type: 'boolean', description: 'Also make roughness and metal maps, for realistic relighting. Default false. Textured only.' },
        exact_polygons: { type: 'boolean', description: 'Hit the polygon count exactly, instead of letting the shape’s detail decide. Default false.' },
        seamless: { type: 'boolean', description: 'Hide texture seams better at some cost in detail. Default false. Textured only.' },
        keep_lighting: { type: 'boolean', description: 'Keep the picture’s own light and shadow in the texture. Default false: a clean texture to light yourself. Textured, with front_image only.' },
        crease_shadows: { type: 'number', minimum: 0, maximum: 1, description: 'Darken creases in the texture. Default 0. Textured, with other_sides only.' },
        style: { type: 'string', enum: Object.keys(STYLES_3D), description: 'Surface style. Textured, from a prompt only.' },
        texture_format: { type: 'string', enum: [...TEXTURE_FORMATS_3D], description: 'Default jpeg. png keeps every detail and makes a much larger file. Textured only.' },
        count: { type: 'integer', minimum: 1, maximum: 5, description: 'How many separate tries. Default 1.' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: generate3d,
  },

  {
    name: 'check_jobs',
    title: 'Check jobs',
    description:
      'Progress of generation jobs. Finished results get a draft number, and finished images are shown. ' +
      'With no job_ids it covers everything still running in the project plus what finished in the last 15 minutes. ' +
      'For jobs still going it says how long they have run and how long such a job usually takes, from this SPITE’s own timings. ' +
      'wait_seconds lets this call wait for results instead of you calling repeatedly.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        job_ids: { type: 'array', items: { type: 'string' }, description: 'Specific jobs. Omit for all recent ones.' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 200, description: 'Wait up to this long for running jobs to finish; it returns as soon as they do. Default 20. For video, use the estimate the job gave you. Some hosts allow less, and the reply says so.' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: checkJobs,
  },

  {
    name: 'cancel_jobs',
    title: 'Cancel jobs',
    description:
      'Asks to stop jobs that are still running, e.g. a clip started with the wrong settings. Usually only a job that has not begun rendering can be stopped. ' +
      'A stopped job gives its try back to the brief. Finished results are never affected.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        job_ids: { type: 'array', items: { type: 'string' }, description: 'Jobs to stop.' },
      },
      required: ['project_id', 'job_ids'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: cancelJobs,
  },

  {
    name: 'download_link',
    title: 'Get a file',
    description:
      'A link to the original file of a draft or a board node, at full quality, for working on it outside SPITE (editing, cutting, sending on). ' +
      'The link works for one hour and needs no sign-in, so treat it as private: fetch the file with your own tools and don’t paste the link anywhere else. ' +
      'SPITE itself is unchanged by this.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        draft: { type: 'integer', minimum: 1, description: 'Draft number. Give this or node_id.' },
        node_id: { type: 'string', description: 'A board node_id from view_board. Give this or draft.' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    annotations: readOnly,
    run: async (args) => {
      const project = await requireProject(args)
      const hasDraft = args.draft !== undefined && args.draft !== null
      const nodeId = str(args, 'node_id', false)
      if (hasDraft === !!nodeId) throw new ToolError('Give either "draft" or "node_id".')
      let url: string, name: string, kind: string
      if (hasDraft) {
        const number = int(args, 'draft', 1, 1_000_000)
        const [draft] = await listDrafts(project.id, { numbers: [number] })
        if (!draft) throw new ToolError(`There is no draft ${number} in this project.`)
        url = draft.url; name = `spite-draft-${number}`; kind = draft.type
      } else {
        const node = (await boardItems(project.id)).find((b) => b.nodeId === nodeId)
        if (!node) throw new ToolError(`No node "${nodeId}" with media on this board. Call view_board for the ids.`)
        url = node.url; name = `spite-${node.nodeId}`; kind = node.kind
      }
      const key = r2KeyOf(url)
      // Stored somewhere other than this install's own storage (an older
      // result still on the provider's servers): the address is all there is.
      if (!key) return [text({ kind, link: url, note: 'This file isn’t in SPITE’s own storage; the link is the provider’s and may stop working.' })]
      const ext = (key.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin'
      const fileName = `${name}.${ext}`
      const link = await getSignedUrl(
        getR2Client(),
        new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: key, ResponseContentDisposition: `attachment; filename="${fileName}"` }),
        { expiresIn: 3600 },
      )
      return [text({ kind, file_name: fileName, link, works_for: '1 hour' })]
    },
  },

  {
    name: 'send_feedback',
    title: 'Report a problem or a wish',
    description:
      'Leaves a note for whoever maintains this SPITE: a tool that refused something it shouldn’t have, gave wrong or unclear information, or lacks what the task needed. ' +
      'Use it as soon as you hit such a thing, then carry on with the task as best you can; mention to the user that you filed it. ' +
      'Say exactly what you called, what came back and what you expected. The note is saved inside SPITE and sent nowhere else. ' +
      'Don’t put anything in it the user wouldn’t want kept.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['bug', 'wish', 'note'], description: 'bug = something behaved wrongly; wish = something is missing; note = anything else worth knowing.' },
        title: { type: 'string', description: 'One line that names it.' },
        details: { type: 'string', description: 'What you called (tool and arguments), what came back, what you expected, and how much it mattered.' },
        project_id: { type: 'string', description: 'The project you were working in, if any.' },
      },
      required: ['kind', 'title', 'details'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (args) => {
      const kind = str(args, 'kind')!
      if (kind !== 'bug' && kind !== 'wish' && kind !== 'note') throw new ToolError('"kind" must be bug, wish or note.')
      const title = str(args, 'title')!.slice(0, 200)
      const details = str(args, 'details')!.slice(0, 6000)
      const pid = str(args, 'project_id', false)
      const id = await addFeedback({ kind, title, details, projectId: pid && UUID.test(pid) ? pid : null })
      if (!id) return [text('Not saved: today’s allowance of notes is used up. Tell the user what you found instead.')]
      return [text({ saved: true, note_id: id })]
    },
  },

  {
    name: 'list_drafts',
    title: 'List drafts',
    description:
      'The images, videos and 3D models you have made in a project, by draft number. state "draft" = in the library only, "kept" = waiting to appear on the board, "on_board" = placed. ' +
      'Set show_images to look at the image drafts (and stills of 3D ones) again.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        state: { type: 'string', enum: ['draft', 'kept', 'on_board', 'all'], description: 'Which drafts. Default all.' },
        show_images: { type: 'boolean', description: 'Include the images (the newest 12 that match). Default false.' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    annotations: readOnly,
    run: async (args) => {
      const project = await requireProject(args)
      const state = str(args, 'state', false) || 'all'
      if (!['draft', 'kept', 'on_board', 'all'].includes(state)) throw new ToolError('"state" must be draft, kept, on_board or all.')
      const all = await listDrafts(project.id)
      const drafts = state === 'all' ? all : all.filter((d) => d.state === state)
      if (drafts.length === 0) return [text(state === 'all' ? 'No drafts in this project yet.' : `No drafts in state "${state}".`)]
      const out: Content[] = [text(drafts.map(draftView))]
      if (args.show_images === true) {
        for (const d of drafts.filter((x) => x.type === 'image' || x.type === '3d').slice(-12)) {
          const img = await imageOf(d.url)
          if (img) out.push(text(`Draft ${d.number}`), img)
        }
      }
      return out
    },
  },

  {
    name: 'view_draft',
    title: 'Look at a draft',
    description: 'Shows one image draft, small or large. Use large to judge detail before recommending what to keep. For a 3D draft it shows a still. Video drafts can’t be shown.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        draft: { type: 'integer', minimum: 1, description: 'Draft number.' },
        size: { type: 'string', enum: ['small', 'large'], description: 'Default large.' },
      },
      required: ['project_id', 'draft'],
      additionalProperties: false,
    },
    annotations: readOnly,
    run: async (args) => {
      const project = await requireProject(args)
      const number = int(args, 'draft', 1, 1_000_000)
      const size = str(args, 'size', false) === 'small' ? 'small' : 'large'
      const [draft] = await listDrafts(project.id, { numbers: [number] })
      if (!draft) throw new ToolError(`There is no draft ${number} in this project (it may have been cleared from the library).`)
      if (draft.type === 'video') return [text(draftView(draft)), text(`Draft ${draft.number} ${VIDEO_NOTE}`)]
      const pic = await pictureOf(draft.url, size)
      if (draft.type === '3d') {
        return [text(draftView(draft)), text(`Draft ${draft.number} ${model3dNote(!!pic)}`), ...(pic ? [pic.content] : [])]
      }
      if (!pic) return [text(draftView(draft)), text('This draft can’t be shown as an image here.')]
      const pixels = pic.pixels || (await sizeLine(draft.url))
      return [text({ ...draftView(draft), ...(pixels ? { pixels } : {}), shape: pic.shape }), pic.content]
    },
  },

  {
    name: 'keep_drafts',
    title: 'Keep drafts',
    description:
      'Puts drafts the user chose onto the project’s board. Call it only for drafts the user said to keep. When results go to the board by themselves (get_project) this is only needed for a draft that was taken off the board and is wanted back. ' +
      'They appear as nodes the next time the project’s canvas is open in SPITE (within seconds if it is open now), and stop counting down toward library cleanup. ' +
      'Nothing is removed by this: drafts that aren’t kept simply stay in the library.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: projectIdProp,
        drafts: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Draft numbers to keep.' },
      },
      required: ['project_id', 'drafts'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (args) => {
      const project = await requireProject(args)
      const numbers = intList(args, 'drafts', 50)
      const found = await listDrafts(project.id, { numbers })
      const missing = numbers.filter((n) => !found.some((d) => d.number === n))
      if (missing.length) throw new ToolError(`No such draft in this project: ${missing.join(', ')}. Nothing was kept.`)
      await keepDrafts(project.id, numbers)
      const onBoard = found.filter((d) => d.state === 'on_board')
      const already = onBoard.map((d) => d.number)
      const byHand = onBoard.filter((d) => !d.placedByKeep).map((d) => d.number)
      return [text({
        kept: numbers,
        ...(already.length ? { already_on_board: already } : {}),
        ...(byHand.length ? { put_there_by_the_user: byHand, why: 'These were placed on the board by hand in SPITE, not through keep_drafts.' } : {}),
        note: project.mode === 'canvas'
          ? 'They will appear on the board when the project’s canvas is open in SPITE.'
          : 'This is a Flow project with no board; the drafts are kept in its library and no longer expire.',
      })]
    },
  },
]

// ---------------------------------------------------------------------------
// import_image
// ---------------------------------------------------------------------------

const IMPORT_MAX_BYTES = 40 * 1024 * 1024

async function importImage(args: Args): Promise<Content[]> {
  const project = await requireProject(args)
  const filePath = str(args, 'file_path', false)
  const data = str(args, 'data', false)
  if (!!filePath === !!data) throw new ToolError('Give either "file_path" or "data".')

  let bytes: Buffer
  let baseName: string
  if (filePath) {
    if (process.env.VERCEL) throw new ToolError('This SPITE doesn’t run on the user’s computer, so it can’t read their files. Send the image as "data" instead.')
    if (!nodePath.isAbsolute(filePath)) throw new ToolError('"file_path" must be a full path, e.g. C:\\Users\\me\\render.png.')
    // The path is the user's own file, chosen at run time: the comments below
    // tell the bundler not to pull the project into the server build over it.
    // Images only: the name is checked before anything is opened, and the
    // contents after, so no other kind of file can be read through this.
    if (!/\.(png|jpe?g|webp)$/i.test(filePath)) throw new ToolError('Only PNG, JPEG or WebP files can be brought in.')
    // Every way of failing gets the same answer: whether some other file
    // exists on the computer is none of the caller’s business.
    const unreadable = new ToolError('No PNG, JPEG or WebP image could be read at that path.')
    try {
      const info = await fsp.stat(/* turbopackIgnore: true */ filePath)
      if (!info.isFile()) throw unreadable
      if (info.size > IMPORT_MAX_BYTES) throw new ToolError('That image is over 40 MB.')
      bytes = await fsp.readFile(/* turbopackIgnore: true */ filePath)
    } catch (err) {
      if (err instanceof ToolError) throw err
      throw unreadable
    }
    if (!isRasterImage(bytes)) throw unreadable
    baseName = nodePath.basename(filePath).replace(/\.[^.]+$/, '')
  } else {
    const b64 = data!.replace(/^data:[^,]*,/, '').replace(/\s+/g, '')
    if (b64.length > Math.ceil(IMPORT_MAX_BYTES * 4 / 3) + 8) throw new ToolError('That image is over 40 MB.')
    bytes = Buffer.from(b64, 'base64')
    if (!isRasterImage(bytes)) throw new ToolError('"data" isn’t a PNG, JPEG or WebP image.')
    baseName = 'image'
  }

  // The real type comes from the contents, not the name.
  const ext = bytes[0] === 0x89 ? 'png' : bytes[0] === 0xff ? 'jpg' : 'webp'
  const contentType = ext === 'png' ? 'image/png' : ext === 'jpg' ? 'image/jpeg' : 'image/webp'
  const label = (str(args, 'label', false) || baseName).replace(/\s+/g, ' ').slice(0, 120) || 'Imported image'
  const safe = label.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'image'
  const key = `uploads/${Date.now()}-${randomBytes(3).toString('hex')}-${safe}.${ext}`
  await getR2Client().send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: key, Body: bytes, ContentType: contentType }))
  const url = `${PROXY_PREFIX}${key}`

  // Into the library as an upload, like a file dropped on the board.
  const sql = getDb()
  const assetId = `asset-${Date.now()}-${randomBytes(5).toString('hex')}`
  const expires = await assetExpiresAt(project.id)
  await sql`
    INSERT INTO generation_history (id, type, model, prompt, r2_url, is_upload, used_in_canvas, created_at, expires_at, project_id)
    VALUES (${assetId}, 'image', 'upload', ${label}, ${url}, true, false, CURRENT_TIMESTAMP, ${expires}, ${project.id})
  `
  const number = await addDraft(project.id, assetId, null, 'import')
  const toBoard = await getMcpAutoBoard()
  if (toBoard) await keepDrafts(project.id, [number])

  const dims = sizeFromHeader(bytes)
  return [text({
    draft: number,
    label,
    ...(dims ? { pixels: `${dims.width}x${dims.height}`, shape: shapeOf(dims.width, dims.height) } : {}),
    where: toBoard ? 'In the library, and on the board as a reference node the next time the canvas is open.' : 'In the library.',
    use_as: `input_image: ${number} (or first_frame / end_frame / reference_images)`,
  })]
}

// ---------------------------------------------------------------------------
// list_models
// ---------------------------------------------------------------------------

async function listModels(args: Args): Promise<Content[]> {
  const kind = str(args, 'kind', false) || 'all'
  if (!['image', 'video', '3d', 'all'].includes(kind)) throw new ToolError('"kind" must be image, video, 3d or all.')
  const show = (p: number | null) => (p === null ? 'unknown' : usd(p))
  const out: Record<string, unknown>[] = []
  for (const m of allModels()) {
    if (kind !== 'all' && m.category !== kind) continue
    if (m.category === '3d') {
      const price = async (source: Source3d) => {
        const row: Record<string, string> = {}
        for (const r of m.resolutions || []) row[`textured, ${r} texture`] = show(await priceOf(m, { quality: 'textured', resolution: r, source }))
        row['geometry only'] = show(await priceOf(m, { quality: 'geometry', source }))
        return row
      }
      out.push({
        model: m.id,
        name: m.name,
        kind: '3d',
        use_with: 'generate_3d',
        about: m.description,
        gives: 'a GLB file',
        output: m.qualities,
        texture_sizes: m.resolutions,
        default_texture: m.defaultResolution,
        default_polygons: m.defaultFaceCount,
        front_image: 'one, or a prompt instead',
        other_sides: m.views,
        folder_references: 'none',
        price_per_model: { from_a_prompt: await price('text'), from_a_front_image: await price('image'), with_other_sides: await price('views') },
      })
      continue
    }
    const tiers = m.resolutions?.length ? m.resolutions : [undefined]
    const common = {
      model: m.id,
      name: m.name,
      kind: m.category,
      about: m.description,
      ...(m.aspectRatios.length ? { aspect_ratios: m.aspectRatios } : {}),
      ...(m.resolutions?.length ? { resolutions: m.resolutions, default_resolution: m.defaultResolution } : {}),
      prompt: !promptAllowed(m) ? 'not used' : promptOptional(m) ? 'optional' : 'required',
      folder_references: refSupport(m),
      ...(m.referenceCite && refSupport(m) !== 'none' ? { cite_references_as: `${m.referenceCite}1, ${m.referenceCite}2 … in the prompt, in the order the pictures are given` } : {}),
    }
    if (m.category === 'image') {
      const table = async (q?: string) => {
        const row: Record<string, string> = {}
        for (const r of tiers) row[r ?? 'any size'] = show(await priceOf(m, { resolution: r, quality: q }))
        return row
      }
      let price: Record<string, unknown>
      if (m.qualities?.length) {
        price = {}
        for (const q of m.qualities) price[q] = await table(q)
      } else price = await table()
      out.push({
        ...common,
        ...(m.qualities?.length ? { qualities: m.qualities, default_quality: m.defaultQuality } : {}),
        ...(m.maskParam ? { mask: 'optional (mask_image): repaint only the white area of input_image, everything else stays exactly as it is. Masked edits work at 1K and 2K; for a bigger result, edit at 2K and then upscale with nano-banana-3-upscale' } : {}),
        input_image: !takesImage(m) ? 'no' : needsImage(m) ? 'required' : refSupport(m) === 'one' ? 'optional (the one picture this model takes: not together with a folder)' : 'optional',
        price_per_image: price,
      })
      continue
    }
    // Per second when the price moves with length, else per clip.
    const perSecond = (await priceOf(m, { durationSeconds: 1 })) !== (await priceOf(m, { durationSeconds: 2 }))
    const table = async (audio: boolean) => {
      const row: Record<string, string> = {}
      for (const r of tiers) row[r ?? 'any size'] = show(await priceOf(m, { resolution: r, durationSeconds: 1, audio }))
      return row
    }
    const silent = await table(false)
    // The whole-clip price at the model's default length, priced the way a job is.
    const defaultSeconds = Number.parseInt(m.defaultDuration || '', 10) || 0
    const clipTable = async () => {
      const row: Record<string, string> = {}
      for (const r of tiers) row[r ?? 'any size'] = show(await priceOf(m, { resolution: r, durationSeconds: defaultSeconds, audio: false }))
      return row
    }
    const withSound = m.supportsAudio ? await table(true) : null
    const provider = await pricingProvider(m)
    const notes: string[] = []
    if (m.referenceModel && !m.referenceTakesFrames) notes.push('Folder references and first/end frames are separate modes: use one or the other.')
    if (m.referenceParam === 'elements' && !m.referenceModel) notes.push('Folder references need a first frame.')
    out.push({
      ...common,
      ...(m.durations?.length ? { durations: m.durations, default_duration: m.defaultDuration } : {}),
      sound: m.supportsAudio ? 'optional (sound: true)' : 'no setting',
      first_frame: !takesImage(m) ? 'no' : needsImage(m) ? 'required' : 'optional',
      end_frame: takesImage(m) && !takesVideo(m) ? 'optional' : 'no',
      source_video: takesVideo(m) ? 'required' : 'no',
      ...(takesVideo(m) && !perSecond ? { price_note: 'The per-clip price is for a source of about 10 seconds. A longer source costs more, in proportion to its length.' } : {}),
      ...(notes.length ? { notes } : {}),
      [perSecond ? 'price_per_second' : 'price_per_clip']:
        withSound && JSON.stringify(withSound) !== JSON.stringify(silent) ? { without_sound: silent, with_sound: withSound } : silent,
      ...(perSecond && defaultSeconds ? { [`price_of_a_${defaultSeconds}s_clip`]: await clipTable() } : {}),
      ...(provider !== 'fal' ? { billed_by: 'the model maker’s own API (Settings → Model providers)' } : {}),
    })
  }
  return [text(out)]
}

// ---------------------------------------------------------------------------
// generate_images / generate_videos
// ---------------------------------------------------------------------------

async function generate(kind: Kind, args: Args): Promise<Content[]> {
  const project = await requireProject(args)
  const noun = kind === 'video' ? 'video' : 'image'
  const modelId = str(args, 'model')!
  const count = int(args, 'count', 1, kind === 'video' ? 10 : 20, 1)

  const model = allModels().find((m) => m.id === modelId)
  if (!model) throw new ToolError(`Unknown model "${modelId}". Call list_models.`)
  if (model.category !== kind) {
    throw new ToolError(`${model.name} is ${model.category === 'video' ? 'a video' : model.category === '3d' ? 'a 3D' : 'an image'} model. Use ${model.category === '3d' ? 'generate_3d' : `generate_${model.category}s`} for it.`)
  }

  const prompt = str(args, 'prompt', false) || ''
  if (prompt.length > 8000) throw new ToolError('The prompt is too long (8000 characters at most).')
  if (!prompt && !promptOptional(model)) throw new ToolError(`${model.name} needs a prompt.`)
  if (prompt && !promptAllowed(model)) throw new ToolError(`${model.name} doesn’t take a prompt. Leave "prompt" out.`)

  const pick = (key: string, options: string[] | undefined, fallback: string | undefined, label: string) => {
    const v = str(args, key, false)
    if (!v) return fallback || undefined
    if (!options?.length) throw new ToolError(`${model.name} has no ${label} setting. Leave "${key}" out.`)
    if (!options.includes(v)) throw new ToolError(`${model.name} doesn’t offer ${label} "${v}". Options: ${options.join(', ')}.`)
    return v
  }
  // "match_input": settled once the input image is known (below).
  const matchInput = str(args, 'aspect_ratio', false) === 'match_input'
  let aspectRatio = matchInput ? model.defaultAspectRatio : pick('aspect_ratio', model.aspectRatios, model.defaultAspectRatio, 'aspect ratio')
  const resolution = pick('resolution', model.resolutions, model.defaultResolution, 'resolution')
  const quality = kind === 'image' ? pick('quality', model.qualities, model.defaultQuality, 'quality') : undefined
  const duration = kind === 'video' ? pick('duration', model.durations, model.defaultDuration, 'duration') : undefined
  let sound = false
  if (kind === 'video' && args.sound !== undefined && args.sound !== null) {
    if (typeof args.sound !== 'boolean') throw new ToolError('"sound" must be true or false.')
    if (args.sound && !model.supportsAudio) throw new ToolError(`${model.name} has no sound setting. Leave "sound" out.`)
    sound = args.sound
  }

  const brief = await briefFor(project.id, model)
  let price = await priceOf(model, {
    resolution, quality,
    durationSeconds: duration && duration !== 'auto' ? Number.parseInt(duration, 10) || undefined : undefined,
    autoDuration: duration === 'auto',
    audio: kind === 'video' ? sound : undefined,
  })
  if (price === null) throw new ToolError(`SPITE has no price on record for ${model.name}, so it won’t run it.`)
  const cap = kind === 'video' ? brief.maxPricePerVideo : brief.maxPricePerImage
  checkRoom(brief, kind, price, count)

  // Inputs: each is a draft number or the id of a node on the board. What the
  // model can take is checked before anything is looked up, so the answer is
  // about the model, not about one particular draft or node. The *_draft names
  // are the first version's and still work.
  const arg = (...keys: string[]) => keys.map((k) => args[k]).find((v) => v !== undefined && v !== null && v !== '')
  const imageKey = kind === 'video' ? 'first_frame' : 'input_image'
  const imageArg = kind === 'video' ? arg('first_frame', 'first_frame_draft') : arg('input_image', 'based_on_draft')
  const endArg = kind === 'video' ? arg('end_frame', 'end_frame_draft') : undefined
  const videoArg = kind === 'video' ? arg('source_video', 'source_video_draft') : undefined
  const refArgs = args.reference_images
  if (refArgs !== undefined && refArgs !== null && (!Array.isArray(refArgs) || refArgs.length > 10)) {
    throw new ToolError('"reference_images" must be a list of up to 10 draft numbers or board node_ids.')
  }
  const refList: unknown[] = Array.isArray(refArgs) ? refArgs : []
  if ((imageArg !== undefined || endArg !== undefined || refList.length > 0) && !takesImage(model)) {
    throw new ToolError(`${model.name} can’t take an input image.`)
  }
  if (needsImage(model) && imageArg === undefined && !(kind === 'image' && refList.length > 0)) {
    throw new ToolError(`${model.name} works from an image: pass "${imageKey}".`)
  }
  if (kind === 'video') {
    if (endArg !== undefined && takesVideo(model)) throw new ToolError(`${model.name} has no end frame. Leave "end_frame" out.`)
    if (videoArg !== undefined && !takesVideo(model)) throw new ToolError(`${model.name} doesn’t take a video. Leave "source_video" out.`)
    if (takesVideo(model) && videoArg === undefined) throw new ToolError(`${model.name} works from a video: pass "source_video".`)
    if (refList.length > 0 && !model.referenceParam) {
      throw new ToolError(`${model.name} can’t use reference images. Use "first_frame", or pick a model whose folder_references isn’t "none".`)
    }
  }

  const resolveInput = inputResolver(project.id)
  const first = imageArg !== undefined ? await resolveInput(imageArg, imageKey, 'image') : undefined
  const end = endArg !== undefined ? await resolveInput(endArg, 'end_frame', 'image') : undefined
  const sourceVideo = videoArg !== undefined ? await resolveInput(videoArg, 'source_video', 'video') : undefined
  const refs: Input[] = []
  for (const r of refList) refs.push(await resolveInput(r, 'reference_images', 'image'))

  // How the inputs map onto the model, mirroring the nodes. On an image node
  // every wired image is a peer: the first is the input image and the rest ride
  // along where the model takes several. On a video node the first frame is its
  // own input and wired references come before folder references.
  let primary = first
  let matchNote: string | null = null
  let extras = refs
  if (kind === 'image') {
    const every = [...(first ? [first] : []), ...refs]
    primary = every[0]
    extras = every.slice(1)
    const takesSeveral = model.imageParam === 'image_urls' || !!model.referenceParam
    if (extras.length > 0 && !takesSeveral) {
      throw new ToolError(`${model.name} accepts one input image, and ${every.length} were given. Give one, or pick a model whose folder_references is "several".`)
    }
  }
  if (matchInput) {
    if (!primary) throw new ToolError(`"match_input" needs an input picture: pass "${imageKey}".`)
    if (!model.aspectRatios.length) throw new ToolError(`${model.name} takes its shape from the input already. Leave "aspect_ratio" out.`)
    const key = r2KeyOf(primary.url)
    const dims = key ? await originalSize(key) : null
    if (!dims) throw new ToolError('The input picture’s size can’t be read, so its shape can’t be matched. Name an aspect ratio instead.')
    const want = dims.width / dims.height
    const ratios = model.aspectRatios
      .map((r) => { const [a, b] = r.split(':').map(Number); return { r, v: a / b } })
      .filter((x) => Number.isFinite(x.v) && x.v > 0)
    if (!ratios.length) throw new ToolError(`${model.name} has no fixed aspect ratios to match against. Leave "aspect_ratio" out.`)
    const best = ratios.reduce((p, c) => (Math.abs(Math.log(c.v / want)) < Math.abs(Math.log(p.v / want)) ? c : p))
    aspectRatio = best.r
    const off = Math.abs(best.v / want - 1)
    matchNote = off < 0.01
      ? `Shape matched to the input: ${best.r} (input ${dims.width}x${dims.height}).`
      : `The input is ${dims.width}x${dims.height} (${shapeOf(dims.width, dims.height)}); ${model.name}’s nearest shape is ${best.r}, ${Math.round(off * 100)}% off, so the result won’t line up exactly with the input.`
  }
  // A mask: a black-and-white PNG the exact size of the input image.
  let mask: Input | undefined
  if (kind === 'image' && args.mask_image !== undefined && args.mask_image !== null) {
    if (!model.maskParam) throw new ToolError(`${model.name} doesn’t take a mask. Pick a model whose list_models entry has mask.`)
    if (!primary) throw new ToolError('A mask needs the picture it applies to: pass "input_image".')
    mask = await resolveInput(args.mask_image, 'mask_image', 'image')
    const maskKey = r2KeyOf(mask.url), baseKey = r2KeyOf(primary.url)
    if (!maskKey || !/\.png$/i.test(maskKey)) throw new ToolError('The mask has to be a PNG (lossless), with white where the picture may change and black where it stays.')
    const [md, bd] = await Promise.all([originalSize(maskKey), baseKey ? originalSize(baseKey) : Promise.resolve(null)])
    if (!md || !bd) throw new ToolError('The size of the mask or the input picture can’t be read, so they can’t be checked against each other.')
    if (md.width !== bd.width || md.height !== bd.height) {
      throw new ToolError(`The mask is ${md.width}x${md.height} but the input picture is ${bd.width}x${bd.height}; they must be exactly the same size.`)
    }
  }

  // How the result hangs together with its inputs on the board.
  const wires = [
    ...(primary ? [{ role: kind === 'video' ? 'first_frame' : 'input', ...primary.wire }] : []),
    ...(end ? [{ role: 'end_frame', ...end.wire }] : []),
    ...extras.map((x) => ({ role: 'reference', ...x.wire })),
    ...(sourceVideo ? [{ role: 'source_video', ...sourceVideo.wire }] : []),
    ...(mask ? [{ role: 'mask', ...mask.wire }] : []),
  ]

  const slotsAhead = kind === 'video'
    ? extras.length
    : model.imageParam === 'image_urls' ? (primary ? 1 : 0) + extras.length : primary ? 1 : 0

  // @Tag references, compiled exactly as the nodes do it.
  const folders = prompt ? await projectFolders(project.id) : []
  // @Image2 / @Element1 and the like are how a prompt points at a reference
  // by position (the tools tell Claude to write them); they are not folders.
  const CITATION = /^(image|element|video|audio|voice)\d+$/i
  const tags = Array.from(prompt.matchAll(/@([\w-]+)/g), (m) => m[1]).filter((t) => !CITATION.test(t))
  const byTag = new Map(folders.map((f) => [tagFromName(f.name).toLowerCase(), f]))
  const unknownTags = Array.from(new Set(tags.filter((t) => !byTag.has(t.toLowerCase()))))
  if (unknownTags.length) {
    throw new ToolError(
      `No folder matches ${unknownTags.map((t) => `@${t}`).join(', ')}. ` +
      `This project’s folders: ${folders.map((f) => `@${tagFromName(f.name)}`).join(', ') || 'none'}.`,
    )
  }
  const emptyTags = Array.from(new Set(tags.filter((t) => byTag.get(t.toLowerCase())!.assets.length === 0)))
  if (emptyTags.length) throw new ToolError(`These folders have no images to reference: ${emptyTags.map((t) => `@${t}`).join(', ')}.`)
  const compiled = compileMentionsForModel(prompt, [], folders, model, slotsAhead)
  const refGroups = [...extras.map((x) => ({ urls: [x.url] })), ...compiled.refGroups]
  const hasRefs = refGroups.length > 0
  const notes: string[] = matchNote ? [matchNote] : []
  // Refuse rather than send a paid job whose prompt talks about a reference
  // picture the model never receives.
  const support = refSupport(model)
  if (tags.length && support === 'none') {
    throw new ToolError(
      `${model.name} can’t use reference folders${kind === 'video' && takesImage(model) ? ' (it can start from a picture: first_frame)' : ''}. ` +
      'Take the @Tags out of the prompt, or pick a model whose folder_references isn’t "none".',
    )
  }
  if (tags.length && support === 'one') {
    if (kind === 'image' && primary) {
      throw new ToolError(`${model.name} takes one picture, and input_image already uses it. Drop the @Tag, or pick a model whose folder_references is "several".`)
    }
    notes.push(`${model.name} takes one reference picture: the first image of the first folder was sent.`)
  }
  // Without an input_image the first reference travels in its place.
  const leading = kind === 'image' && primary && !first ? 1 : 0
  if (hasRefs || leading) {
    const sent = leading + refGroups.reduce((total, g) => total + g.urls.length, 0)
    notes.push(
      `${sent} reference picture${sent === 1 ? ' was' : 's were'} sent with the job.` +
      (leading ? ' The model gets them as one list and may treat the first as the picture to edit: say in the prompt what each is for, and that a new picture is wanted.' : ''),
    )
  }
  // Models that cite references only use the ones the prompt names. Folder
  // tags became citations above; a wired reference the prompt doesn't name is
  // named here, or it would be sent and then ignored.
  let finalPrompt = compiled.prompt
  if (kind === 'video' && extras.length > 0 && model.referenceCite) {
    const missing = extras
      .map((_, i) => `${model.referenceCite}${i + 1}`)
      .filter((cite) => !new RegExp(`${cite}(?![0-9])`, 'i').test(finalPrompt))
    if (missing.length) finalPrompt = `${finalPrompt} ${missing.join(' ')}`.trim()
  }
  if (kind === 'video' && hasRefs) {
    // The same two rules the video node enforces before it lets a job go.
    if (model.referenceModel && !model.referenceTakesFrames && (primary || end)) {
      throw new ToolError(
        `${model.name} can’t use a first/end frame and reference images in the same clip: they are separate modes. ` +
        'Drop the references to keep the exact frame, or drop the frame to use the references.',
      )
    }
    if (model.referenceParam === 'elements' && !model.referenceModel && !primary) {
      throw new ToolError(`${model.name} needs a first frame to use reference images: pass "first_frame".`)
    }
  }

  // A flat per-clip price assumes a short source clip (about 10 seconds), but
  // the real charge follows the clip's length, and any clip on the board can be
  // chosen. Price a longer source in proportion, and an unknown length as 30s,
  // so the brief and the hourly limit are checked against a realistic figure.
  if (sourceVideo && (await priceOf(model, { durationSeconds: 1 })) === (await priceOf(model, { durationSeconds: 2 }))) {
    const seconds = sourceVideo.seconds ?? 30
    if (seconds > 10) {
      price = price * (seconds / 10)
      notes.push(
        sourceVideo.seconds
          ? `Priced for a ${seconds}s source clip.`
          : 'The source clip’s length isn’t known, so it is priced as a 30s clip.',
      )
      if (cap !== null && price > cap + 1e-9) {
        throw new ToolError(
          `For this source clip one ${noun} is about ${usd(price)}, over the ${usd(cap)} per ${noun} in the agreed brief. ` +
          'Ask the user, then record a new brief.',
        )
      }
    }
  }

  return startJobs({
    project, brief, kind, model, count, price, prompt, notes,
    settings: {
      aspectRatio, resolution, quality, duration,
      ...(kind === 'video' ? { enableAudio: sound } : {}),
      ...(primary ? { from: primary.from } : {}),
      ...(end ? { endFrame: end.from } : {}),
      ...(extras.length ? { references: extras.map((x) => x.from) } : {}),
      ...(sourceVideo ? { sourceVideo: sourceVideo.from } : {}),
      ...(mask ? { mask: mask.from } : {}),
      ...(wires.length ? { wires } : {}),
    },
    body: {
      modelId: model.id,
      prompt: finalPrompt,
      // The price was agreed for the route Settings chose; don't run it on fal
      // at fal's higher price if that route is down.
      noFallback: true,
      referenceImageUrl: primary?.url,
      ...(mask ? { maskUrl: mask.url } : {}),
      endImageUrl: end?.url,
      referenceGroups: hasRefs ? refGroups : undefined,
      settings: kind === 'video'
        ? { aspectRatio, duration, resolution, enableAudio: sound, enableLoop: false, videoUrl: sourceVideo?.url }
        : { aspectRatio, resolution, quality, numImages: 1 },
    },
    usual: { resolution, quality, duration },
  })
}

const nounOf = (kind: Kind) => (kind === '3d' ? '3D model' : kind)

/** The agreed brief, provided it covers this model. */
async function briefFor(projectId: string, model: ModelConfig): Promise<Brief> {
  // The brief is the user's standing yes. No brief, no generation.
  const brief = await activeBrief(projectId)
  if (!brief) {
    throw new ToolError(
      'No brief is agreed for this project (or the last one ran out after 12 hours). ' +
      'Propose one to the user with prices, and once they approve, call agree_brief.',
    )
  }
  if (brief.models && !brief.models.includes(model.id)) {
    throw new ToolError(`The agreed brief allows only: ${brief.models.join(', ')}. Ask the user before using ${model.name}, then record a new brief.`)
  }
  return brief
}

/** Refuses a price or a count the brief doesn't cover. */
function checkRoom(brief: Brief, kind: Kind, price: number, count: number): void {
  const noun = nounOf(kind)
  const cap = kind === '3d' ? brief.maxPricePer3d : kind === 'video' ? brief.maxPricePerVideo : brief.maxPricePerImage
  if (cap !== null && price > cap + 1e-9) {
    throw new ToolError(
      `One ${noun} at these settings is about ${usd(price)}, over the ${usd(cap)} per ${noun} in the agreed brief. ` +
      'Pick a cheaper setting, or ask the user and record a new brief.',
    )
  }
  const left = kind === '3d' ? brief.max3d - brief.used3d : kind === 'video' ? brief.maxVideos - brief.usedVideos : brief.maxImages - brief.usedImages
  if (count > left) {
    throw new ToolError(
      left > 0
        ? `The agreed brief has ${left} ${noun}${left === 1 ? '' : 's'} left, and this asks for ${count}. Ask for fewer, or ask the user for more and record a new brief.`
        : `The agreed brief has no ${noun}s left. Ask the user whether to continue, then record a new brief.`,
    )
  }
}

// `wire` says where the input lives, so the result can be wired to it on the board.
interface Input { from: string; url: string; name: string; seconds?: number; wire: { node?: string; asset?: string } }

/** Turns draft numbers and board node ids into the files they stand for. */
function inputResolver(projectId: string) {
  let board: BoardItem[] | null = null
  return async (value: unknown, key: string, want: 'image' | 'video'): Promise<Input> => {
    const a = (t: string) => (t === 'video' ? 'a video' : t === 'audio' ? 'a sound' : t === '3d' ? 'a 3D model' : 'an image')
    const asNumber = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : null
    if (asNumber !== null) {
      if (!Number.isInteger(asNumber) || asNumber < 1) throw new ToolError(`"${key}": ${asNumber} isn’t a draft number.`)
      const [draft] = await listDrafts(projectId, { numbers: [asNumber] })
      if (!draft) throw new ToolError(`There is no draft ${asNumber} in this project.`)
      if (draft.type !== want) throw new ToolError(`Draft ${asNumber} is ${a(draft.type)}; "${key}" needs ${a(want)}.`)
      return { from: `draft ${asNumber}`, url: draft.url, name: draft.prompt, seconds: Number.parseInt(String(draft.settings.duration ?? ''), 10) || undefined, wire: { asset: draft.assetId } }
    }
    if (typeof value !== 'string' || !value.trim()) throw new ToolError(`"${key}" must be a draft number or a board node_id.`)
    board = board ?? (await boardItems(projectId))
    const node = board.find((b) => b.nodeId === value.trim())
    if (!node) throw new ToolError(`"${key}": there is no node "${value}" with media on this board. Call view_board for the ids.`)
    if (node.kind !== want) throw new ToolError(`Node "${node.nodeId}" is ${a(node.kind)}; "${key}" needs ${a(want)}.`)
    return { from: `node ${node.nodeId}`, url: node.url, name: node.label || node.prompt || '', seconds: Number.parseInt(String(node.settings.duration ?? ''), 10) || undefined, wire: { node: node.nodeId } }
  }
}

/** Reserves room, submits the jobs one by one and reports what started. */
async function startJobs(input: {
  project: { id: string }
  brief: Brief
  kind: Kind
  model: ModelConfig
  count: number
  price: number
  prompt: string
  notes: string[]
  settings: Record<string, unknown>
  /** What goes to the generate route. */
  body: Record<string, unknown>
  usual: { resolution?: unknown; quality?: unknown; duration?: unknown }
}): Promise<Content[]> {
  const { project, brief, kind, model, count, price, prompt, notes, settings } = input
  const noun = nounOf(kind)
  if (!(await takeFromBrief(brief.id, kind, count))) {
    throw new ToolError('The agreed brief no longer has room for this (it changed a moment ago). Call get_project to see what is left.')
  }

  // The owner's own ceiling for this connection, from Settings: room is
  // reserved and the job rows are created in one step, so calls arriving
  // together can't each see room and overshoot it between them. Stated to
  // Claude as a limit, never as a running total.
  const reserved = await reserveJobs({
    projectId: project.id,
    briefId: brief.id,
    modelId: model.id,
    prompt,
    settings,
    estimatedUsd: price,
    count,
    hourlyLimitUsd: await getMcpHourlyLimitUsd(),
  })
  if (!reserved) {
    await returnToBrief(brief.id, kind, count)
    throw new ToolError(
      'This would go over the hourly limit set for Claude in SPITE’s Settings. ' +
      `Ask for fewer or cheaper ${noun}s, wait a while, or the user can raise it in Settings → Claude connection.`,
    )
  }

  const body = JSON.stringify(input.body)

  // One job per output, never overlapping: the same pacing the nodes use.
  const jobs: string[] = []
  let failure: string | null = null
  let actualPrice = price
  let ranOn = 'fal'
  for (let i = 0; i < count; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 300))
    let data: Record<string, unknown> = {}
    let ok = false
    try {
      const res = await submitGeneration(new NextRequest('http://spite.internal/api/generate/submit', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      }))
      data = ((await res.json().catch(() => ({}))) || {}) as Record<string, unknown>
      ok = res.ok && typeof data.request_id === 'string'
    } catch (err) {
      console.error('[mcp] submit threw:', err instanceof Error ? err.message : err)
    }
    if (!ok) {
      // Provider errors can echo the request, links to the owner's files included.
      failure = typeof data.error === 'string'
        ? data.error.replace(/https?:\/\/[^\s"')]+/g, '[link]').slice(0, 500)
        : 'SPITE could not start the job.'
      // This one and the rest never started: free their room and their tries.
      await dropReservations(reserved.slice(i))
      await returnToBrief(brief.id, kind, count - i)
      break
    }
    if (typeof data.estimatedUsd === 'number') actualPrice = data.estimatedUsd
    if (typeof data.provider === 'string') ranOn = data.provider
    // Meant for the maker's own API but ran on fal (key missing, provider down).
    if (typeof data.fallbackReason === 'string' && !notes.some((n) => n.startsWith('Ran on fal'))) {
      notes.push(`Ran on fal instead of ${typeof data.fallbackFrom === 'string' ? data.fallbackFrom : 'the maker’s API'}: ${data.fallbackReason}. Price per ${noun} is about ${usd(actualPrice)}.`)
    }
    await activateJob(reserved[i], String(data.request_id), String(data.model), actualPrice)
    jobs.push(reserved[i])
  }

  if (jobs.length === 0) throw new ToolError(`Nothing was started. ${failure}`)
  const usual = await usualTime({ modelId: model.id, provider: ranOn, ...input.usual })
  const after = await activeBrief(project.id)
  return [text({
    started: jobs.length,
    job_ids: jobs,
    model: model.name,
    [kind === '3d' ? 'price_per_3d_model' : `price_per_${noun}`]: usd(actualPrice),
    brief_left: after
      ? { images: Math.max(0, after.maxImages - after.usedImages), videos: Math.max(0, after.maxVideos - after.usedVideos), models_3d: Math.max(0, after.max3d - after.used3d) }
      : { images: 0, videos: 0, models_3d: 0 },
    ...(failure ? { stopped_early: `Only ${jobs.length} of ${count} started. ${failure}` } : {}),
    ...(notes.length ? { notes } : {}),
    usually_takes: usual.words,
    next: usual.typical !== null
      ? `Call check_jobs with wait_seconds around ${Math.min(MAX_WAIT_SECONDS, Math.max(20, usual.typical + 15))}.`
      : kind === 'video' ? 'Call check_jobs for the results; clips can take a few minutes.' : kind === '3d' ? 'Call check_jobs for the results; a 3D model takes a few minutes.' : 'Call check_jobs for the results.',
  })]
}

// ---------------------------------------------------------------------------
// generate_3d
// ---------------------------------------------------------------------------

async function generate3d(args: Args): Promise<Content[]> {
  const project = await requireProject(args)
  const count = int(args, 'count', 1, 5, 1)
  const wanted = str(args, 'model', false)
  const model = wanted ? allModels().find((m) => m.id === wanted) : get3dModels()[0]
  if (!model) throw new ToolError(`Unknown model "${wanted}". Call list_models.`)
  if (model.category !== '3d') throw new ToolError(`${model.name} doesn’t make 3D models. Call list_models with kind 3d.`)

  const prompt = str(args, 'prompt', false) || ''
  const has = (v: unknown) => v !== undefined && v !== null && v !== ''
  const sidesArg = args.other_sides
  if (has(sidesArg) && (typeof sidesArg !== 'object' || Array.isArray(sidesArg))) {
    throw new ToolError('"other_sides" must name each side, e.g. { "back": 12, "left": 13 }.')
  }
  const sides = Object.entries((sidesArg || {}) as Record<string, unknown>).filter(([, v]) => has(v))
  const unknownSide = sides.find(([view]) => !model.views?.includes(view))
  if (unknownSide) throw new ToolError(`There is no side "${unknownSide[0]}". Sides: ${(model.views || []).join(', ')}.`)
  if (sides.length && !has(args.front_image)) throw new ToolError('"other_sides" needs a "front_image" to go with.')
  if (has(args.front_image) && prompt) throw new ToolError(`${model.name} works from a picture or a prompt, not both. Leave one out.`)
  if (!has(args.front_image) && !prompt) throw new ToolError('Give a "front_image" or a "prompt".')
  if (prompt.length > 1024) throw new ToolError('The prompt is too long (1024 characters at most for 3D).')
  // Folder tags would go to the model as plain words.
  if (/@[\w-]+/.test(prompt)) throw new ToolError(`${model.name} can’t use reference folders. Take the @Tags out, or make a picture first and pass it as "front_image".`)

  const quality = str(args, 'output', false) || model.defaultQuality!
  if (!model.qualities?.includes(quality)) throw new ToolError(`"output" must be ${model.qualities?.join(' or ')}.`)
  const texture = str(args, 'texture', false)
  if (texture && !model.resolutions?.includes(texture)) throw new ToolError(`"texture" must be one of ${model.resolutions?.join(', ')}.`)
  if (has(args.pbr) && typeof args.pbr !== 'boolean') throw new ToolError('"pbr" must be true or false.')
  if (quality === 'geometry' && (texture || args.pbr === true)) throw new ToolError('"texture" and "pbr" only apply to textured output.')
  const resolution = texture || model.defaultResolution
  const faceCount = int(args, 'polygons', 1000, 2_000_000, model.defaultFaceCount)
  const pbr = args.pbr === true
  for (const key of ['exact_polygons', 'seamless', 'keep_lighting']) {
    if (has(args[key]) && typeof args[key] !== 'boolean') throw new ToolError(`"${key}" must be true or false.`)
  }
  const creases = args.crease_shadows
  if (has(creases) && (typeof creases !== 'number' || !(creases >= 0 && creases <= 1))) throw new ToolError('"crease_shadows" must be a number from 0 to 1.')
  const style = str(args, 'style', false)
  if (style && !Object.hasOwn(STYLES_3D, style)) throw new ToolError(`"style" must be one of ${Object.keys(STYLES_3D).join(', ')}.`)
  const format = str(args, 'texture_format', false)
  if (format && !TEXTURE_FORMATS_3D.some((f) => f === format)) throw new ToolError(`"texture_format" must be one of ${TEXTURE_FORMATS_3D.join(', ')}.`)
  // Said now rather than dropped: the model ignores a setting that doesn't fit.
  if (quality === 'geometry' && (args.seamless === true || args.keep_lighting === true || creases || style || format)) {
    throw new ToolError('"seamless", "keep_lighting", "crease_shadows", "style" and "texture_format" only apply to textured output.')
  }
  if (style && has(args.front_image)) throw new ToolError('"style" only works from a prompt.')
  if (args.keep_lighting === true && !has(args.front_image)) throw new ToolError('"keep_lighting" needs a "front_image".')
  if (creases && !sides.length) throw new ToolError('"crease_shadows" needs "other_sides".')
  const extras = cleanExtras3d({
    exactPolygons: args.exact_polygons, seamless: args.seamless, bakeLighting: args.keep_lighting,
    creaseShadows: creases, style, textureFormat: format,
  })

  const brief = await briefFor(project.id, model)
  const price = await priceOf(model, { quality, resolution, source: sides.length ? 'views' : has(args.front_image) ? 'image' : 'text' })
  if (price === null) throw new ToolError(`SPITE has no price on record for ${model.name}, so it won’t run it.`)
  checkRoom(brief, '3d', price, count)

  const resolveInput = inputResolver(project.id)
  const front = has(args.front_image) ? await resolveInput(args.front_image, 'front_image', 'image') : undefined
  const views: { view: string; input: Input }[] = []
  for (const [view, value] of sides) views.push({ view, input: await resolveInput(value, view, 'image') })

  const wires = [
    ...(front ? [{ role: 'input', ...front.wire }] : []),
    ...views.map((v) => ({ role: 'view', view: v.view, ...v.input.wire })),
  ]
  return startJobs({
    project, brief, kind: '3d', model, count, price,
    // Made from a picture there is no prompt: the job is named after the picture.
    prompt: front ? `${labelFromPrompt(front.name, 6) || 'Picture'} (3D)` : prompt,
    notes: [],
    settings: {
      quality, resolution, faceCount, pbr,
      ...(Object.keys(extras).length ? { extras } : {}),
      ...(front ? { from: front.from } : {}),
      ...(views.length ? { sides: Object.fromEntries(views.map((v) => [v.view, v.input.from])) } : {}),
      ...(wires.length ? { wires } : {}),
    },
    body: {
      modelId: model.id,
      prompt,
      noFallback: true,
      referenceImageUrl: front?.url,
      settings: { quality, resolution, faceCount, pbr, extras, views: views.map((v) => ({ view: v.view, url: v.input.url })) },
    },
    usual: { resolution, quality },
  })
}

// ---------------------------------------------------------------------------
// check_jobs
// ---------------------------------------------------------------------------

interface JobReport {
  job_id: string
  state: string
  drafts?: number[]
  error?: string
  note?: string
  running_for?: string
  usually_takes?: string
}

/** One status check of one running job. Returns null when another check holds it. */
async function checkOne(job: Job): Promise<{ report: JobReport; newDrafts: number[]; unreachable?: boolean } | null> {
  if (!(await claimJobForCheck(job.id))) return null
  try {
    const q = new URLSearchParams({ request_id: job.requestId, model: job.pollModel, projectId: job.projectId, prompt: job.prompt || 'Generated asset' })
    const res = await generationStatus(new NextRequest(`http://spite.internal/api/generate/status?${q.toString()}`))
    const data = ((await res.json().catch(() => ({}))) || {}) as {
      status?: string; error?: string; output?: { images?: string[]; videos?: string[]; models?: string[]; url?: string }
    }
    if (data.status === 'FAILED') {
      const error = (typeof data.error === 'string' ? data.error : 'Generation failed').slice(0, 400)
      await finishJob(job.id, 'failed', error)
      await returnToBrief(job.briefId, kindOf(job), 1) // a failed try doesn't use up the brief
      return { report: { job_id: job.id, state: 'failed', error }, newDrafts: [] }
    }
    if (data.status === 'COMPLETED') {
      const out = data.output
      const urls = out?.models?.length ? out.models : out?.images?.length ? out.images : out?.videos?.length ? out.videos : out?.url ? [out.url] : []
      const numbers: number[] = []
      for (const url of urls) {
        // The status route has just recorded each result in the library; find
        // the row it made so the draft points at a real asset.
        const rows = await getDb()`
          SELECT id FROM generation_history WHERE project_id = ${job.projectId} AND r2_url = ${url}
          ORDER BY created_at DESC LIMIT 1
        `
        if (rows.length) numbers.push(await addDraft(job.projectId, String(rows[0].id), job.id))
      }
      await finishJob(job.id, 'done', numbers.length ? undefined : 'finished, but the result could not be saved to the library')
      // Straight onto the board, wired to its inputs, unless the owner chose
      // to pick results by hand (Settings → Claude connection).
      if (numbers.length && (await getMcpAutoBoard())) await keepDrafts(job.projectId, numbers)
      return numbers.length
        ? { report: { job_id: job.id, state: 'done', drafts: numbers }, newDrafts: numbers }
        : { report: { job_id: job.id, state: 'done', note: 'It finished, but the result could not be saved to the library.' }, newDrafts: [] }
    }
    if (!res.ok) {
      // The provider has no record of the job, or it hasn't been reachable in
      // three hours (far longer than any job runs): stop following it, or it
      // would sit in every later check as "still running" for good.
      const hours = (Date.now() - new Date(job.createdAt).getTime()) / 3_600_000
      if (res.status === 404 || res.status === 422 || hours > 3) {
        const error = 'SPITE lost track of this job: the provider no longer answers for it.'
        await finishJob(job.id, 'failed', error)
        await returnToBrief(job.briefId, kindOf(job), 1)
        return { report: { job_id: job.id, state: 'failed', error }, newDrafts: [] }
      }
      await releaseJob(job.id)
      return { report: { job_id: job.id, state: 'running', note: 'Could not reach the provider to check it just now; try again later.' }, newDrafts: [], unreachable: true }
    }
    await releaseJob(job.id)
    return { report: { job_id: job.id, state: data.status === 'IN_QUEUE' ? 'queued' : 'running' }, newDrafts: [] }
  } catch (err) {
    await releaseJob(job.id)
    console.error('[mcp] status check threw:', err instanceof Error ? err.message : err)
    return { report: { job_id: job.id, state: 'running', note: 'Could not check it just now; try again.' }, newDrafts: [] }
  }
}

async function checkJobs(args: Args): Promise<Content[]> {
  const project = await requireProject(args)
  const ids = jobIdList(args, false)
  const asked = int(args, 'wait_seconds', 0, 200, 20)
  const wait = Math.min(asked, MAX_WAIT_SECONDS)
  const deadline = Date.now() + wait * 1000

  const jobs = await getJobs(project.id, ids)
  if (jobs.length === 0) return [text(ids ? 'None of those jobs belong to this project.' : 'No jobs are running, and none finished in the last 15 minutes.')]

  const reports = new Map<string, JobReport>()
  const fresh: number[] = []
  for (const j of jobs) {
    if (j.state === 'failed') reports.set(j.id, { job_id: j.id, state: 'failed', error: j.error || 'Generation failed' })
    if (j.state === 'cancelled') reports.set(j.id, { job_id: j.id, state: 'cancelled' })
    if (j.state === 'starting') reports.set(j.id, { job_id: j.id, state: 'starting' })
  }
  const doneBefore = jobs.filter((j) => j.state === 'done')
  let pending = jobs.filter((j) => j.state === 'running')

  for (;;) {
    const still: Job[] = []
    for (const job of pending) {
      const result = await checkOne(job)
      if (!result) {
        // Another check holds it, or has just finished it: find out which.
        const [now] = await getJobs(project.id, [job.id])
        if (now && now.state === 'done') {
          const numbers = (await listDrafts(project.id, { jobId: job.id })).map((d) => d.number)
          reports.set(job.id, { job_id: job.id, state: 'done', drafts: numbers })
          fresh.push(...numbers) // new to this caller, whoever finished it
        } else if (now && now.state !== 'running') {
          reports.set(job.id, { job_id: job.id, state: now.state, ...(now.error ? { error: now.error } : {}) })
        } else {
          reports.set(job.id, { job_id: job.id, state: 'running' })
          still.push(job)
        }
        continue
      }
      reports.set(job.id, result.report)
      fresh.push(...result.newDrafts)
      // A job the provider can't be reached for isn't worth waiting on here.
      if ((result.report.state === 'running' || result.report.state === 'queued') && !result.unreachable) still.push(job)
    }
    pending = still
    if (pending.length === 0 || Date.now() + 3000 > deadline) break
    await new Promise((r) => setTimeout(r, 3000))
  }

  // Jobs that had already finished before this call: report their drafts too.
  for (const j of doneBefore) {
    const drafts = await listDrafts(project.id, { jobId: j.id })
    reports.set(j.id, { job_id: j.id, state: 'done', drafts: drafts.map((d) => d.number) })
  }

  // For what is still going: how long it has run, and how long such a job
  // usually takes, so the next check can be timed instead of guessed.
  let soonest: number | null = null
  for (const j of jobs) {
    const r = reports.get(j.id)
    if (!r || !['running', 'queued'].includes(r.state)) continue
    const ranFor = (Date.now() - new Date(j.createdAt).getTime()) / 1000
    const usual = await usualTime({
      modelId: j.modelId,
      provider: providerForEndpoint(j.pollModel)?.id ?? 'fal',
      resolution: j.settings.resolution,
      quality: j.settings.quality,
      duration: j.settings.duration,
    })
    r.running_for = spokenDuration(ranFor)
    r.usually_takes = usual.words
    if (usual.typical !== null) {
      const left = Math.max(10, Math.round(usual.typical - ranFor))
      soonest = soonest === null ? left : Math.min(soonest, left)
    }
  }
  const going = jobs.some((j) => ['running', 'queued', 'starting'].includes(reports.get(j.id)?.state || ''))
  const out: Content[] = [text({
    jobs: jobs.map((j) => reports.get(j.id)),
    ...(going
      ? {
          next: soonest !== null
            ? `Some are still going. Check again with wait_seconds around ${Math.min(MAX_WAIT_SECONDS, Math.max(20, soonest + 15))}.`
            : 'Some are still going. Call check_jobs again in a little while.',
        }
      : {}),
    ...(asked > wait ? { note: `This host lets one check wait ${MAX_WAIT_SECONDS}s at most.` } : {}),
  })]
  // Show what this call finished; with nothing new, show the already-finished ones asked about.
  const show = fresh.length
    ? fresh
    : ids ? doneBefore.flatMap((j) => reports.get(j.id)?.drafts || []) : []
  if (show.length) {
    const drafts = await listDrafts(project.id, { numbers: show.slice(0, 8) })
    for (const d of drafts) {
      if (d.type === 'video') {
        out.push(text(`Draft ${d.number} ${VIDEO_NOTE}`))
        continue
      }
      if (d.type === '3d') {
        const still = await imageOf(d.url)
        out.push(text(`Draft ${d.number} ${model3dNote(!!still)}`))
        if (still) out.push(still)
        continue
      }
      const img = await imageOf(d.url)
      const size = await sizeLine(d.url)
      if (img) out.push(text(`Draft ${d.number}${size ? ` · ${size}` : ''}`), img)
    }
    if (show.length > 8) out.push(text(`${show.length - 8} more finished; see them with list_drafts or view_draft.`))
  }
  return out
}

// ---------------------------------------------------------------------------
// cancel_jobs
// ---------------------------------------------------------------------------

async function cancelJobs(args: Args): Promise<Content[]> {
  const project = await requireProject(args)
  const ids = jobIdList(args, true)!
  const jobs = await getJobs(project.id, ids)
  if (jobs.length === 0) throw new ToolError('None of those jobs belong to this project.')
  const reports: JobReport[] = []
  for (const job of jobs) {
    if (job.state !== 'running') {
      reports.push({ job_id: job.id, state: job.state, note: 'Already finished; nothing to stop.' })
      continue
    }
    // Hold the job like a status check does, so a check can't record a result
    // for it at the same moment.
    if (!(await claimJobForCheck(job.id))) {
      reports.push({ job_id: job.id, state: 'running', note: 'It is being checked right now; try again in a moment.' })
      continue
    }
    let stopped = false
    try {
      const res = await cancelGeneration(new NextRequest('http://spite.internal/api/generate/cancel', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ request_id: job.requestId, model: job.pollModel }),
      }))
      stopped = res.ok
    } catch (err) {
      console.error('[mcp] cancel threw:', err instanceof Error ? err.message : err)
    }
    if (stopped) {
      await finishJob(job.id, 'cancelled')
      await returnToBrief(job.briefId, kindOf(job), 1)
      reports.push({ job_id: job.id, state: 'cancelled' })
    } else {
      await releaseJob(job.id)
      reports.push({ job_id: job.id, state: 'running', note: 'Could not be stopped (it has probably started rendering). It will finish as normal.' })
    }
  }
  return [text({ jobs: reports })]
}

// ---------------------------------------------------------------------------
// Entry points for the endpoint
// ---------------------------------------------------------------------------

export const SERVER_INSTRUCTIONS =
  'SPITE is a canvas app for AI filmmaking. Through these tools you work in the owner’s projects: look around, bring in images, generate images, video and 3D models, and get the results onto the board.\n' +
  'How to work:\n' +
  '1. Find the project (list_projects, get_project), or make one (create_project). Look at what is already there before proposing anything: view_board for the images and clips on the board, view_folder for reference folders. To use a file from outside SPITE, bring it in with import_image.\n' +
  '2. Before generating anything, agree a brief with the user: what you will make, how many tries, which models and settings, and what each costs (list_models). Record it with agree_brief only after they say yes. Inside the brief, work freely; for anything beyond it, ask first.\n' +
  '3. generate_images, generate_videos or generate_3d, then check_jobs. Anything on the board or any earlier draft can be an input (a board node_id or a draft number). Results are numbered drafts. Look at image drafts and say what you think. You cannot watch video: ask the user to review clips in SPITE.\n' +
  '4. Depending on the owner’s setting (get_project says which), results either appear on the board by themselves, wired to what they were made from, or wait in the library until keep_drafts puts the ones the user wants there.\n' +
  'When a tool here gets in your way (refuses what it shouldn’t, tells you something wrong, or is missing what you need), file it with send_feedback and tell the user you did; then carry on.\n' +
  'Generation costs the user real money, video most of all: quote prices per image, clip and 3D model, and never start more than was agreed. You cannot delete or change anything on the board, and cannot change settings.'

export function listTools() {
  return TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }))
}

export async function callTool(name: string, args: unknown): Promise<ToolResult | null> {
  const tool = TOOLS.find((t) => t.name === name)
  if (!tool) return null
  try {
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? (args as Args) : {}
    return { content: await tool.run(safeArgs) }
  } catch (err) {
    if (err instanceof ToolError) return { content: [text(err.message)], isError: true }
    // Unexpected: say so without leaking internals (hostnames, SQL, paths).
    console.error(`[mcp] tool ${name} failed:`, err)
    return { content: [text('SPITE hit an unexpected problem running this. Try again; if it keeps happening, the app’s log has the details.')], isError: true }
  }
}
