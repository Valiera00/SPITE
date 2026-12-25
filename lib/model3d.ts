// What the app calls the parts of a 3D result, shared by server and browser.

/** Whether a stored URL or key is a 3D model file. */
export function isModel3dUrl(url: string | null | undefined): boolean {
  return typeof url === 'string' && /\.glb(\?|$)/i.test(url)
}

/**
 * The still that stands for a 3D model. It is stored as the model's thumbnail
 * when the result comes in (lib/r2-upload.ts); the address answers 404 when
 * the provider sent none.
 */
export function model3dStillUrl(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}w=384`
}

export const VIEW_LABELS: Record<string, string> = {
  back: 'Back',
  left: 'Left side',
  right: 'Right side',
  left_front: 'Front, from the left',
  right_front: 'Front, from the right',
  top: 'Top',
  bottom: 'Underneath',
}

/** 500000 → "500k polygons". */
export function faceCountLabel(n: number): string {
  return n >= 1_000_000 ? `${n / 1_000_000}M polygons` : `${Math.round(n / 1000)}k polygons`
}

/** The light copy of a model that boards turn live (lib/model3d-preview.ts). */
export function model3dPreviewUrl(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}preview=1`
}

// The finer settings of a 3D run, beyond size, polygons and PBR.
export interface Extras3d {
  /** Surface style. From a description only. */
  style?: string
  /** Fewer visible texture seams, at some cost in detail. */
  seamless?: boolean
  /** Keep the picture's own light and shadow in the texture. From a picture only. */
  bakeLighting?: boolean
  /** 0-1, darkens creases in the texture. With other sides only. */
  creaseShadows?: number
  /** Hit the polygon count exactly instead of letting detail decide. */
  exactPolygons?: boolean
  textureFormat?: 'jpeg' | 'png' | 'webp'
}

export const STYLES_3D: Record<string, string> = {
  sculpture: 'Sculpture',
  cartoon: 'Cartoon',
  cyberpunk: 'Cyberpunk',
  china_style: 'Chinese style',
  qinghuaci: 'Blue and white porcelain',
}
export const TEXTURE_FORMATS_3D = ['jpeg', 'png', 'webp'] as const

/** Only the settings that exist, with values they can take. */
export function cleanExtras3d(raw: unknown): Extras3d {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: Extras3d = {}
  if (typeof r.style === 'string' && Object.hasOwn(STYLES_3D, r.style)) out.style = r.style
  if (r.seamless === true) out.seamless = true
  if (r.bakeLighting === true) out.bakeLighting = true
  if (typeof r.creaseShadows === 'number' && r.creaseShadows > 0) out.creaseShadows = Math.min(1, r.creaseShadows)
  if (r.exactPolygons === true) out.exactPolygons = true
  const format = TEXTURE_FORMATS_3D.find((f) => f === r.textureFormat)
  if (format && format !== 'jpeg') out.textureFormat = format
  return out
}
