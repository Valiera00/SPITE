// Whether 3D nodes show a model you can turn right on the board, or only a
// picture of it. A pure interface preference, kept in this browser like the
// connector animation (lib/connector-animation.ts).

import { useSyncExternalStore } from 'react'

export type Live3d = 'live' | 'picture'

const KEY = 'spite_live_3d'
const EVENT = 'spite:live-3d'

export function getLive3d(): Live3d {
  if (typeof window === 'undefined') return 'live'
  return window.localStorage.getItem(KEY) === 'picture' ? 'picture' : 'live'
}

export function setLive3d(v: Live3d): void {
  window.localStorage.setItem(KEY, v)
  window.dispatchEvent(new Event(EVENT))
}

function subscribe(changed: () => void) {
  // 'storage' fires for changes made in another tab.
  window.addEventListener(EVENT, changed)
  window.addEventListener('storage', changed)
  return () => {
    window.removeEventListener(EVENT, changed)
    window.removeEventListener('storage', changed)
  }
}

export function useLive3d(): Live3d {
  return useSyncExternalStore(subscribe, getLive3d, () => 'live')
}
