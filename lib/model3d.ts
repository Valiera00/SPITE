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
