import { useEffect, useRef } from 'react'
import type { Node } from '@xyflow/react'
import { toast } from 'sonner'
import { planPlacement, type PlacementItem } from '@/lib/board-placement'

// Puts what Claude makes onto the open board: every result (or, when the
// owner picks by hand, the ones kept), and images Claude brought in, each
// wired to whatever it was made from so the chain can be read and rerun.
//
// The canvas owns its nodes: every save replaces the whole set, so anything
// the server inserted on its own would be wiped by the next autosave. Results
// therefore wait in a queue (/api/projects/<id>/board-inbox) and this hook,
// running inside the canvas, adds them as nodes like any other edit.
//
// Adding a node makes this tab autosave, and a save replaces the board with
// this tab's copy. So before adding anything the tab has to CLAIM the drafts,
// and the server only grants a claim to a tab whose copy of the board is the
// current one (lib/canvas-rev.ts), and only to one tab at a time. An
// out-of-date tab, or a second tab on the same project, is told no: it adds
// nothing, saves nothing, and so can't write its old copy over newer work.
//
// A draft is confirmed as placed only once a save has gone through with it on
// the board. Close the tab before that and it is offered again later.

type InboxItem = PlacementItem

const POLL_MS = 10_000
// While the Claude connection is off there is nothing to fetch; look again
// now and then in case it gets turned on with this canvas still open.
const POLL_OFF_MS = 5 * 60_000
const STALE_TOAST = 'board-inbox-stale'
const DRAFTS_TOAST = 'board-inbox-new-drafts'
const PLACED_TOAST = 'board-inbox-placed'

export function useBoardInbox(opts: {
  projectId: string | undefined
  /** The canvas has finished loading its saved nodes. Nothing is added before that. */
  ready: boolean
  getNodes: () => Node[]
  setNodes: (update: (nodes: Node[]) => Node[]) => void
  activeSceneId: string
  screenToFlowPosition: (p: { x: number; y: number }) => { x: number; y: number }
  saveStatus: 'saved' | 'unsaved' | 'saving'
  /** The board revision this tab holds: from its load, then from each of its saves. */
  revRef: { current: number | null }
  /** Brings the given nodes into view. */
  focus?: (nodeIds: string[]) => void
}) {
  const { projectId, ready, saveStatus } = opts
  // Latest callbacks/values without restarting the poll loop on every render.
  const latest = useRef(opts)
  latest.current = opts
  const awaitingSave = useRef<number[]>([])
  // The newest draft number seen so far; null until the first look, so drafts
  // that already existed when the canvas opened aren't announced.
  const seenDraft = useRef<number | null>(null)
  // Names this tab to the server, so a claim it made is still its own on retry.
  const tabId = useRef('')
  if (!tabId.current) tabId.current = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

  const post = (body: Record<string, unknown>) =>
    fetch(`/api/projects/${projectId}/board-inbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  const confirm = (numbers: number[]) => {
    if (!projectId || numbers.length === 0) return
    post({ placed: numbers }).catch(() => {
      // Not confirmed: the queue offers them again, and the on-board check
      // below recognises them, so nothing is added twice.
    })
  }

  useEffect(() => {
    if (!projectId || !ready) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const tick = async () => {
      let next = POLL_MS
      try {
        const res = await fetch(`/api/projects/${projectId}/board-inbox`, { cache: 'no-store' })
        const data = res.ok
          ? ((await res.json()) as { enabled?: boolean; items?: InboxItem[]; latestDraft?: number; autoBoard?: boolean })
          : null
        if (stopped) return
        if (data && data.enabled === false) next = POLL_OFF_MS
        // When results wait in the library they are easy to miss: say so, with
        // a way straight to them. (When they come to the board, the board says.)
        if (typeof data?.latestDraft === 'number') {
          const made = seenDraft.current === null ? 0 : data.latestDraft - seenDraft.current
          seenDraft.current = data.latestDraft
          if (made > 0 && data.autoBoard === false) {
            toast.info(made === 1 ? 'Claude made a new draft' : `Claude made ${made} new drafts`, {
              id: DRAFTS_TOAST,
              description: 'Drafts are in this project’s library, not on the board, until you keep them.',
              duration: 20_000,
              action: { label: 'Open library', onClick: () => window.dispatchEvent(new CustomEvent('spite-open-library')) },
            })
          }
        }
        const items = data?.items || []
        if (items.length > 0) await take(items)
      } catch {
        // Offline or a hiccup: try again on the normal schedule.
      }
      if (!stopped) timer = setTimeout(tick, next)
    }

    const take = async (items: InboxItem[]) => {
      const onBoard = latest.current.getNodes()
      const isOnBoard = (it: InboxItem) =>
        onBoard.some((n) => n.data?.assetId === it.assetId || n.data?.outputUrl === it.url || n.data?.thumbnail === it.url)
      const already = items.filter(isOnBoard)
      const wanted = items.filter((it) => !isOnBoard(it))

      // Already there (placed earlier, confirmation lost): confirm, unless a
      // save with them is still pending.
      confirm(already.map((it) => it.number).filter((n) => !awaitingSave.current.includes(n)))
      if (wanted.length === 0) return

      // Ask for them. Granted only if this tab's copy of the board is current
      // and no other tab has taken them.
      const rev = latest.current.revRef.current
      if (rev === null) return
      const res = await post({ claim: wanted.map((it) => it.number), tab: tabId.current, rev })
      const granted = res.ok ? ((await res.json()) as { claimed?: number[]; stale?: boolean }) : null
      if (stopped || !granted) return
      if (granted.stale) {
        // Another tab or device has saved this board since this one loaded.
        // Say so once; a reload brings the board up to date and the shots in.
        toast.info(
          wanted.length === 1
            ? 'Claude has a shot for this board, but the board was changed somewhere else'
            : `Claude has ${wanted.length} shots for this board, but the board was changed somewhere else`,
          { id: STALE_TOAST, description: 'Reload this page to bring it up to date. Nothing was changed here.', duration: Infinity },
        )
        return
      }
      const claimed = new Set(granted.claimed || [])
      const fresh = wanted.filter((it) => claimed.has(it.number))
      if (fresh.length > 0) place(fresh)
    }

    const place = (fresh: InboxItem[]) => {
      const { getNodes, setNodes, activeSceneId, screenToFlowPosition } = latest.current
      const { nodes: placed, edges } = planPlacement({
        items: fresh,
        existing: getNodes(),
        activeSceneId,
        viewCentre: screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 }),
        stamp: Date.now(),
      })
      setNodes((ns) => [...ns, ...placed])
      if (edges.length) window.dispatchEvent(new CustomEvent('frame-add-edges', { detail: { edges } }))
      awaitingSave.current = [...awaitingSave.current, ...fresh.map((it) => it.number)]
      window.dispatchEvent(new CustomEvent('asset-status-changed'))
      const ids = placed.map((n) => n.id)
      toast.success(
        placed.length === 1 ? 'Claude added 1 node to the board' : `Claude added ${placed.length} nodes to the board`,
        {
          id: PLACED_TOAST,
          duration: 12_000,
          ...(latest.current.focus ? { action: { label: 'Show', onClick: () => latest.current.focus?.(ids) } } : {}),
        },
      )
    }

    tick()
    // Coming back to the window is when new results are most likely waiting.
    const onFocus = () => {
      if (timer) clearTimeout(timer)
      tick()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, ready])

  // The autosave went through with the new nodes on the board: confirm them.
  useEffect(() => {
    if (saveStatus !== 'saved' || awaitingSave.current.length === 0) return
    const numbers = awaitingSave.current
    awaitingSave.current = []
    confirm(numbers)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveStatus])
}
