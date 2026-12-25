'use client'

import { useState, useRef, useEffect, useMemo } from 'react'
import { toast } from 'sonner'
import useSWR from 'swr'
import { AddToFolderModal } from './add-to-folder-modal'
import { AssetThumb } from './asset-thumb'
import { thumbUrl, downloadUrl, assetDownloadName } from '@/lib/asset-url'
import { PhotoEditor } from './photo-editor'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import {
  Plus,
  Scissors,
  Smiley,
  ChatCircle,
  ArrowCounterClockwise,
  ArrowClockwise,
  Gear,
  User,
  Package,
  MapPin,
  Folder,
  MagnifyingGlass,
  X,
  CaretDown,
  CaretRight,
  CaretLeft,
  PencilSimple,
  UploadSimple,
  Image as ImageIcon,
  DotsThree,
  Trash,
  Tag,
  ClockCounterClockwise,
  Copy,
  Download,
  VideoCamera,
  Cube,
  SpeakerHigh,
  ShieldCheck,
  ArrowsOut,
  Cursor,
  Check,
  Lifebuoy,
  CircleNotch,
} from '@phosphor-icons/react'

export type AssetCategory = 'characters' | 'props' | 'locations' | 'general'

export interface Asset {
  id: string
  name: string
  category: AssetCategory
  url: string
  thumbnail?: string
  tags?: string[]
  metadata?: any
}

// Tiles the assets grid mounts per page. 48 = eight rows in the side panel
// (6 columns) and about seven in the expanded view (7 columns).
const ASSET_PAGE_SIZE = 48

const TOOLS = [
  { id: 'select', icon: Cursor, label: 'Select' },
  { id: 'add', icon: Plus, label: 'Add node' },
  { id: 'cut', icon: Scissors, label: 'Cut connections' },
  { id: 'sticker', icon: Smiley, label: 'Add sticker' },
  { id: 'comment', icon: ChatCircle, label: 'Add comment' },
] as const

const ASSET_CATEGORIES: { id: AssetCategory; icon: typeof User; label: string; color: string }[] = [
  { id: 'characters', icon: User, label: 'Characters', color: 'text-slate-300' },
  { id: 'props', icon: Package, label: 'Props', color: 'text-blue-400' },
  { id: 'locations', icon: MapPin, label: 'Locations', color: 'text-green-400' },
  { id: 'general', icon: Folder, label: 'General', color: 'text-yellow-400' },
]

interface GeneratedAsset {
  id: string
  type: 'image' | 'video' | 'audio' | '3d'
  model: string
  prompt: string
  r2_url: string
  used_in_canvas: boolean
  is_upload: boolean
  // True when this asset was pulled back via /api/generate/recover —
  // surfaces as a small blue badge on the card so the user can spot
  // generations that came back from a stuck / timed-out job.
  recovered?: boolean
  created_at: string
}

interface LeftToolbarProps {
  onAddNode?: (type: string) => void
  onSetTool?: (tool: 'select' | 'cut' | 'sticker' | 'comment') => void
  activeTool?: string
  onUndo?: () => void
  onRedo?: () => void
  canUndo?: boolean
  canRedo?: boolean
  assets?: Asset[]
  onAssetsChange?: (assets: Asset[]) => void
  onSelectAsset?: (asset: Asset) => void
  projectId: string
  showHistory?: boolean
  onShowHistoryChange?: (show: boolean) => void
}

export function LeftToolbar({ 
  onAddNode, 
  onSetTool,
  activeTool: externalActiveTool,
  onUndo, 
  onRedo,
  canUndo = true,
  canRedo = true,
  assets = [],
  onAssetsChange,
  onSelectAsset,
  projectId,
  showHistory = false,
  onShowHistoryChange,
}: LeftToolbarProps) {
  const [localActiveTool, setLocalActiveTool] = useState<string | null>(null)
  const activeTool = externalActiveTool || localActiveTool
  const [expanded, setExpanded] = useState(false)
  const [expandedCategory, setExpandedCategory] = useState<AssetCategory | null>(null)
  const [search, setSearch] = useState('')
  const [uploading, setUploading] = useState(false)
  const [selectedAsset, setSelectedAsset] = useState<Asset | null>(null)
  const [showTagsModal, setShowTagsModal] = useState(false)
  const [tagInput, setTagInput] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  
  const [historyOpen, setHistoryOpen] = useState(showHistory)
  const [historyExpanded, setHistoryExpanded] = useState(false)
  const [historyFilter, setHistoryFilter] = useState<'all' | 'image' | 'video' | '3d' | 'audio' | 'uploads'>('all')
  const [historySearch, setHistorySearch] = useState('')
  const [selectedGenAsset, setSelectedGenAsset] = useState<GeneratedAsset | null>(null)
  // What the expanded panel's main area is showing. The sidebar drives this.
  type ExpandedView =
    | { kind: 'history' }
    | { kind: 'uploads' }
    | { kind: 'category'; type: 'character' | 'prop' | 'location' | 'general' }
    | { kind: 'folder'; folderId: string }
  const [expandedView, setExpandedView] = useState<ExpandedView>({ kind: 'history' })
  // Kept for back-compat with the existing header label switching.
  const sidebarSection: 'history' | 'uploads' =
    expandedView.kind === 'uploads' ? 'uploads' : 'history'
  const [expandedFolderSections, setExpandedFolderSections] = useState<Record<string, boolean>>({
    character: true,
    prop: true,
    location: true,
    general: true,
  })
  const [selectedFolder, setSelectedFolder] = useState<{ id: string; type: string } | null>(null)
  const [editingFolder, setEditingFolder] = useState<{
    id: string
    name: string
    description: string | null
    type: 'character' | 'prop' | 'location' | 'general'
    assets: { id: string; r2_url: string; type: 'image' | 'video' | 'audio' | '3d'; prompt: string }[]
  } | null>(null)

  // Bulk-select state for the assets panel (works in both compact + expanded
  // views). selectedIds is a Set keyed by generation_history.id.
  const [selectMode, setSelectMode] = useState(false)
  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(new Set())
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false)
  const [bulkDownloading, setBulkDownloading] = useState(false)
  // Library asset currently open in the photo editor (images only).
  const [editingAsset, setEditingAsset] = useState<GeneratedAsset | null>(null)
  // Live progress for the bulk download. Without this the button text
  // stays "Zipping…" forever and the user can't tell a 69-video pack
  // from a stuck request. `phase` distinguishes "fetching from R2" from
  // "compressing into zip" so the label can read accurately.
  const [bulkProgress, setBulkProgress] = useState<
    { phase: 'fetching' | 'compressing'; current: number; total: number } | null
  >(null)

  // Category panel: which folder is inline-expanded (asset grid visible),
  // and which folder-type's "+ New" button opens the create modal.
  const [expandedFolderId, setExpandedFolderId] = useState<string | null>(null)
  const [creatingFolderType, setCreatingFolderType] = useState<'character' | 'prop' | 'location' | 'general' | null>(null)
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const expandedUploadRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setHistoryOpen(showHistory)
  }, [showHistory])

  // The onboarding tour drives the assets panel so it can show both the side
  // and full-screen states without the user clicking.
  useEffect(() => {
    const onTourAssets = (e: Event) => {
      const mode = (e as CustomEvent).detail
      if (mode === 'side') { setHistoryOpen(true); setHistoryExpanded(false); onShowHistoryChange?.(true) }
      else if (mode === 'expanded') { setHistoryOpen(true); setHistoryExpanded(true); onShowHistoryChange?.(true) }
      else if (mode === 'close') { setHistoryOpen(false); setHistoryExpanded(false); onShowHistoryChange?.(false) }
    }
    window.addEventListener('spite:tour-assets', onTourAssets)
    return () => window.removeEventListener('spite:tour-assets', onTourAssets)
  }, [onShowHistoryChange])

  const fetcher = async (url: string) => {
    const r = await fetch(url)
    if (!r.ok) {
      // Surface the actual server error in the browser console instead of
      // silently returning [] (which is what hid the recent /api/folders
      // 500's behind a "0 folders" empty state).
      let body: any = null
      try { body = await r.json() } catch {}
      console.error(`[fetcher] ${url} -> HTTP ${r.status}`, body)
      throw new Error(body?.detail || body?.error || `HTTP ${r.status}`)
    }
    const d = await r.json()
    return Array.isArray(d) ? d : []
  }
  const { data: generatedAssets = [], isLoading: loadingHistory, mutate: mutateAssets } = useSWR<GeneratedAsset[]>(
    historyOpen ? `/api/assets?projectId=${projectId}` : null,
    fetcher,
    // 10s, not 3s: anything that changes the library (a finished generation,
    // an upload, a delete, a folder move) already fires 'asset-status-changed'
    // and revalidates immediately, so the poll is only a safety net for
    // changes made elsewhere — it doesn't need to hit the database 20x a minute.
    { refreshInterval: 10000, revalidateOnFocus: true }
  )

  // Fetch folders for THIS project. Always-on (no historyOpen gate) so a
  // folder-create from a node toolbar — which doesn't require the assets
  // panel to be open — still triggers a refetch + repaints the sidebar
  // when the user does open the panel afterwards.
  const foldersKey = projectId ? `/api/folders?projectId=${projectId}` : null
  const { data: folders = [], mutate: mutateFolders } = useSWR<{
    id: string
    name: string
    description: string | null
    type: 'character' | 'prop' | 'location' | 'general'
    assets: { id: string; r2_url: string; type: 'image' | 'video' | 'audio' | '3d'; prompt: string }[]
  }[]>(
    foldersKey,
    fetcher,
    // Folder edits fire 'folders-changed' and revalidate at once; this poll
    // is only a backstop.
    { refreshInterval: 15000, revalidateOnFocus: true }
  )

  // Listen for folder changes — force network revalidate so we don't show
  // a stale cached list.
  useEffect(() => {
    const handleFoldersChanged = () => {
      mutateFolders(undefined, { revalidate: true })
    }
    window.addEventListener('folders-changed', handleFoldersChanged)
    return () => window.removeEventListener('folders-changed', handleFoldersChanged)
  }, [mutateFolders, foldersKey])
  
  // Group folders by type
  const characterFolders = useMemo(() => folders.filter(f => f.type === 'character'), [folders])
  const propFolders = useMemo(() => folders.filter(f => f.type === 'prop'), [folders])
  const locationFolders = useMemo(() => folders.filter(f => f.type === 'location'), [folders])
  
  // Keep selectedGenAsset in sync with latest data from SWR
  useEffect(() => {
    if (selectedGenAsset) {
      const updated = generatedAssets.find(a => a.id === selectedGenAsset.id)
      if (updated) setSelectedGenAsset(updated)
    }
  }, [generatedAssets])

  // Something elsewhere on the canvas asks for the library to be shown (the
  // "Claude made a new draft" notice).
  useEffect(() => {
    const open = () => {
      setHistoryOpen(true)
      onShowHistoryChange?.(true)
      mutateAssets()
    }
    window.addEventListener('spite-open-library', open)
    return () => window.removeEventListener('spite-open-library', open)
  }, [mutateAssets, onShowHistoryChange])

  // Listen for asset status changes (from canvas node deletion)
  useEffect(() => {
    const handleAssetStatusChange = () => mutateAssets()
    window.addEventListener('asset-status-changed', handleAssetStatusChange)
    return () => window.removeEventListener('asset-status-changed', handleAssetStatusChange)
  }, [mutateAssets])

  const filteredGenAssets = useMemo(() => {
    return generatedAssets.filter(a => {
      const matchSearch = !historySearch || 
        a.prompt.toLowerCase().includes(historySearch.toLowerCase()) ||
        a.model.toLowerCase().includes(historySearch.toLowerCase())
      const matchFilter = historyFilter === 'all' ||
        (historyFilter === 'image' && a.type === 'image') ||
        (historyFilter === 'video' && a.type === 'video') ||
        (historyFilter === '3d' && a.type === '3d') ||
        (historyFilter === 'audio' && a.type === 'audio') ||
        (historyFilter === 'uploads' && a.is_upload)
      return matchSearch && matchFilter
    })
  }, [generatedAssets, historySearch, historyFilter])

  // Paging. The grid mounts only the newest ASSET_PAGE_SIZE tiles; "Show
  // more" reveals the next page. A library of several hundred assets used to
  // mount (and start loading) every tile on open, which is what made the
  // panel crawl even with small thumbnails. Search and the type filter still
  // run over the WHOLE library — only what gets rendered is capped.
  const [visibleCount, setVisibleCount] = useState(ASSET_PAGE_SIZE)
  // A new search/filter/project is a new list: start again from the top.
  useEffect(() => {
    setVisibleCount(ASSET_PAGE_SIZE)
  }, [historySearch, historyFilter, projectId])
  const visibleGenAssets = useMemo(
    () => filteredGenAssets.slice(0, visibleCount),
    [filteredGenAssets, visibleCount],
  )
  const hiddenCount = filteredGenAssets.length - visibleGenAssets.length

  const groupedGenAssets = useMemo(() => {
    const groups: Record<string, GeneratedAsset[]> = {}
    visibleGenAssets.forEach(asset => {
      const date = new Date(asset.created_at)
      const key = date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
      if (!groups[key]) groups[key] = []
      groups[key].push(asset)
    })
    return groups
  }, [visibleGenAssets])

  const showMoreAssets = hiddenCount > 0 ? (
    <div className="flex items-center justify-center gap-2 pt-1 pb-6">
      <button
        onClick={() => setVisibleCount(c => c + ASSET_PAGE_SIZE)}
        className="flex items-center gap-1.5 px-4 py-2 rounded-lg border border-border/30 text-xs font-mono text-foreground/80 hover:bg-white/5 hover:border-accent/40 transition-colors"
      >
        <CaretDown size={12} />
        Show {Math.min(ASSET_PAGE_SIZE, hiddenCount)} more
        <span className="text-muted-foreground/50">· {hiddenCount} hidden</span>
      </button>
      {hiddenCount > ASSET_PAGE_SIZE && (
        <button
          onClick={() => setVisibleCount(filteredGenAssets.length)}
          className="px-3 py-2 rounded-lg text-xs font-mono text-muted-foreground/60 hover:text-foreground hover:bg-white/5 transition-colors"
        >
          Show all
        </button>
      )}
    </div>
  ) : null

  // Drag a library tile onto the canvas to place it as a reference node.
  // Same 'asset' payload the folder tiles already send; canvas-workspace's
  // handleDrop turns it into a node and protects the asset. Disabled in
  // select mode so a drag can't fight the selection click.
  const startAssetDrag = (e: React.DragEvent, asset: GeneratedAsset) => {
    if (selectMode) { e.preventDefault(); return }
    e.dataTransfer.setData('asset', JSON.stringify({
      id: asset.id, r2_url: asset.r2_url, type: asset.type, prompt: asset.prompt,
    }))
    e.dataTransfer.effectAllowed = 'copy'
  }

  const copyPrompt = (prompt: string) => {
    navigator.clipboard.writeText(prompt)
  }

  const formatDate = (dateStr: string) => {
    return new Date(dateStr).toLocaleDateString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit'
    })
  }

  const filteredAssets = search.trim()
    ? assets.filter(a => 
        a.name.toLowerCase().includes(search.toLowerCase()) ||
        a.tags?.some(t => t.toLowerCase().includes(search.toLowerCase()))
      )
    : assets

  const getAssetsByCategory = (category: AssetCategory) => 
    filteredAssets.filter(a => a.category === category)

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file || !expandedCategory) return

    setUploading(true)
    try {
      const formData = new FormData()
      formData.append('file', file)
      formData.append('name', file.name.replace(/\.[^/.]+$/, ''))
      formData.append('category', expandedCategory)

      const response = await fetch(`/api/projects/${projectId}/assets/upload`, {
        method: 'POST',
        body: formData,
      })

      if (response.ok) {
        const newAsset = await response.json()
        const updatedAssets = [...assets, newAsset]
        onAssetsChange?.(updatedAssets)
      }
    } catch (error) {
      console.error('Upload error:', error)
    } finally {
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleDeleteAsset = async (asset: Asset) => {
    try {
      const response = await fetch(`/api/projects/${projectId}/assets/upload`, {
        method: 'DELETE',
        body: JSON.stringify({
          assetId: asset.id,
          filename: asset.metadata?.filename,
        }),
      })

      if (response.ok) {
        const updatedAssets = assets.filter(a => a.id !== asset.id)
        onAssetsChange?.(updatedAssets)
      }
    } catch (error) {
      console.error('Delete error:', error)
    }
  }

  // Click a folder in the compact assets panel or the category drawer →
  // open the full-screen expanded panel pointed straight at that folder.
  const openExpandedFolder = (folderId: string) => {
    setHistoryOpen(true)
    setHistoryExpanded(true)
    setExpandedView({ kind: 'folder', folderId })
    setSelectedGenAsset(null)
    onShowHistoryChange?.(true)
    // Close the small category drawer if it was open.
    setExpanded(false)
  }

  const handleToggleHistory = () => {
    const newState = !historyOpen
    setHistoryOpen(newState)
    setHistoryExpanded(false)
    setExpanded(false)
    onShowHistoryChange?.(newState)
  }

  const handleCloseHistory = () => {
    setHistoryOpen(false)
    setHistoryExpanded(false)
    onShowHistoryChange?.(false)
  }

  // Bulk-select helpers.
  const toggleAssetSelected = (id: string) => {
    setSelectedAssetIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const selectAllVisible = () => {
    setSelectedAssetIds(new Set(visibleGenAssets.map(a => a.id)))
  }
  const exitSelectMode = () => {
    setSelectMode(false)
    setSelectedAssetIds(new Set())
  }
  const enterSelectMode = () => {
    setSelectMode(true)
    setSelectedAssetIds(new Set())
    setSelectedGenAsset(null)
  }

  // Run the delete for every selected id in parallel. The single-asset
  // /api/assets/[id] endpoint returns 403 for canvas-protected assets;
  // we count those as "skipped" rather than failures so the user knows
  // why a number didn't drop from the panel.
  const performBulkDelete = async () => {
    if (selectedAssetIds.size === 0) return
    setBulkDeleting(true)
    const ids = Array.from(selectedAssetIds)
    const results = await Promise.all(
      ids.map(id =>
        fetch(`/api/assets/${id}`, { method: 'DELETE' })
          .then(r => ({ id, status: r.status }))
          .catch(() => ({ id, status: 0 }))
      )
    )
    setBulkDeleting(false)
    setBulkDeleteOpen(false)

    const deleted = results.filter(r => r.status >= 200 && r.status < 300).length
    const protectedCount = results.filter(r => r.status === 403).length
    const failed = results.length - deleted - protectedCount

    mutateAssets()
    exitSelectMode()

    if (deleted > 0) toast.success(`Deleted ${deleted} asset${deleted !== 1 ? 's' : ''}`)
    if (protectedCount > 0) toast.warning(`${protectedCount} skipped — still used on a canvas`)
    if (failed > 0) toast.error(`${failed} failed to delete`)
  }

  // Download every selected asset as a single zip. Pulling each file
  // individually would require dispatching N <a download> clicks, which
  // most browsers throttle / block beyond the first. Zipping client-side
  // makes the experience predictable and gives the user one file they
  // can move around.
  const performBulkDownload = async () => {
    if (selectedAssetIds.size === 0 || bulkDownloading) return
    setBulkDownloading(true)
    const toastId = toast.loading('Preparing download…')
    try {
      const ids = Array.from(selectedAssetIds)
      const assets = ids
        .map(id => generatedAssets.find(a => a.id === id))
        .filter(Boolean) as GeneratedAsset[]
      if (assets.length === 0) {
        toast.error('Nothing to download', { id: toastId })
        return
      }
      const { default: JSZip } = await import('jszip')
      const zip = new JSZip()
      const usedNames = new Set<string>()
      let added = 0
      const skipped: string[] = []
      setBulkProgress({ phase: 'fetching', current: 0, total: assets.length })
      for (let i = 0; i < assets.length; i++) {
        const asset = assets[i]
        try {
          const res = await fetch(asset.r2_url)
          if (!res.ok) {
            skipped.push(`${asset.id} (${res.status})`)
            continue
          }
          const blob = await res.blob()
          // Try to recover the original filename from the URL (R2 keys
          // look like "uploads/1738232456789-original-name.png"); strip
          // the timestamp prefix and dedupe.
          let baseName = `${asset.type}-${asset.id}`
          try {
            const path = new URL(asset.r2_url, 'http://x.invalid').pathname
            const last = path.split('/').filter(Boolean).pop()
            if (last) baseName = last.replace(/^\d{10,}-/, '') || baseName
          } catch {
            // fall back to default baseName
          }
          let name = baseName
          let j = 2
          while (usedNames.has(name)) {
            const dot = baseName.lastIndexOf('.')
            name = dot > 0
              ? `${baseName.slice(0, dot)} (${j})${baseName.slice(dot)}`
              : `${baseName} (${j})`
            j++
          }
          usedNames.add(name)
          zip.file(name, blob)
          added++
        } catch (err) {
          skipped.push(asset.id)
          console.warn('[bulk-download] fetch failed', asset.id, err)
        }
        const done = i + 1
        setBulkProgress({ phase: 'fetching', current: done, total: assets.length })
        // Update the toast text every 5 fetches (or the very last) so
        // the user sees movement without spamming the sonner queue.
        if (done % 5 === 0 || done === assets.length) {
          toast.loading(`Fetching ${done} of ${assets.length}…`, { id: toastId })
        }
      }
      if (added === 0) {
        toast.error('All downloads failed', { id: toastId })
        return
      }
      // Compression phase. JSZip's onUpdate fires with `{ percent }`
      // throughout generateAsync — wire it into the same progress
      // state so the button label and toast keep moving.
      setBulkProgress({ phase: 'compressing', current: 0, total: 100 })
      toast.loading('Zipping 0%…', { id: toastId })
      let lastReported = 0
      const zipBlob = await zip.generateAsync(
        { type: 'blob' },
        (meta: { percent: number }) => {
          const pct = Math.round(meta.percent)
          setBulkProgress({ phase: 'compressing', current: pct, total: 100 })
          // Throttle toast updates to every ~10% to avoid flicker.
          if (pct - lastReported >= 10 || pct === 100) {
            lastReported = pct
            toast.loading(`Zipping ${pct}%…`, { id: toastId })
          }
        },
      )
      const objectUrl = URL.createObjectURL(zipBlob)
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = `frame-assets-${new Date().toISOString().slice(0, 10)}.zip`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
      toast.success(
        skipped.length > 0
          ? `Downloaded ${added} (${skipped.length} skipped)`
          : `Downloaded ${added} asset${added !== 1 ? 's' : ''}`,
        { id: toastId },
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Download failed', { id: toastId })
    } finally {
      setBulkDownloading(false)
      setBulkProgress(null)
    }
  }


  // EXPANDED FULL-SCREEN ASSETS MODAL
  if (historyOpen && historyExpanded) {
    return (
      <>
        {/* Bulk-delete confirmation — Radix portals it, location is moot. */}
        <AlertDialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen}>
          <AlertDialogContent className="bg-[#0D0F12] border-white/10">
            <AlertDialogHeader>
              <AlertDialogTitle>Delete {selectedAssetIds.size} asset{selectedAssetIds.size !== 1 ? 's' : ''}?</AlertDialogTitle>
              <AlertDialogDescription>
                This permanently removes them from storage and the asset library. Any selected assets currently used on a canvas are skipped — clear them off the canvas first if you want them gone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="bg-white/5 border-white/10 hover:bg-white/10" disabled={bulkDeleting}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-red-500/20 text-red-400 hover:bg-red-500/30 border-red-500/30"
                disabled={bulkDeleting}
                onClick={performBulkDelete}
              >
                {bulkDeleting ? 'Deleting…' : `Delete ${selectedAssetIds.size}`}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Backdrop */}
        <div
          className="fixed inset-0 bg-black/90 z-40"
          onClick={handleCloseHistory}
        />
        
        {/* Modal */}
        <div data-tour="assets-expanded" className="fixed inset-8 z-50 bg-card rounded-2xl border border-border/30 flex overflow-hidden shadow-2xl">
          {/* Left Sidebar */}
          <div className="w-56 border-r border-border/30 flex flex-col bg-card">
            <div className="px-4 py-3 border-b border-border/30">
              <span className="text-xs font-mono text-muted-foreground/60 uppercase tracking-wider">Creations</span>
            </div>

            {/* Navigation. Filter tabs in the header switch between
                image/video/uploads; this side-nav just toggles whether
                generations or uploads come first conceptually — both
                feeds use the same filteredGenAssets list. */}
            <div className="flex-1 px-2 py-2 overflow-y-auto">
              <button
                onClick={() => { setHistoryFilter('all'); setExpandedView({ kind: 'history' }); setSelectedGenAsset(null) }}
                className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-colors ${
                  expandedView.kind === 'history' ? 'bg-white/10 text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-white/5'
                }`}
              >
                <ClockCounterClockwise size={16} />
                History
              </button>
              <button
                onClick={() => { setHistoryFilter('uploads'); setExpandedView({ kind: 'uploads' }); setSelectedGenAsset(null) }}
                className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-colors ${
                  expandedView.kind === 'uploads' ? 'bg-white/10 text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-white/5'
                }`}
              >
                <UploadSimple size={16} />
                Uploads
              </button>

              {/* Folders — always-visible category sections (Characters /
                  Props / Locations / General), each collapsible. Inside,
                  every folder gets a mini thumbnail of its first asset for
                  quick visual ID, plus a count. Items inside any folder
                  are auto-protected (the folders API sets
                  used_in_canvas=true, expires_at=NULL on every add), so
                  they survive cleanup until you delete them yourself. */}
              <div className="mt-4 pt-4 border-t border-border/30 space-y-1">
                <div className="px-3 pb-1 flex items-center justify-between">
                  <span className="text-[10px] text-muted-foreground/50 uppercase tracking-wider">Folders</span>
                  <span className="text-[10px] text-muted-foreground/40">{folders.length}</span>
                </div>
                {(['character', 'prop', 'location', 'general'] as const).map(t => {
                  const ofType = folders.filter(f => f.type === t)
                  const Icon = t === 'character' ? User : t === 'prop' ? Package : t === 'location' ? MapPin : Folder
                  const label = t === 'character' ? 'Characters' : t === 'prop' ? 'Props' : t === 'location' ? 'Locations' : 'General'
                  const isOpen = expandedFolderSections[t]
                  const isActive = expandedView.kind === 'category' && expandedView.type === t
                  return (
                    <div key={t}>
                      {/* Whole row navigates to the category overview. The
                          caret zone (separate click target) just toggles
                          inline expand without changing the view. */}
                      <div className={`w-full flex items-center gap-2 px-3 py-1.5 rounded-md transition-colors group ${
                        isActive ? 'bg-white/10' : 'hover:bg-white/5'
                      }`}>
                        <button
                          onClick={(e) => { e.stopPropagation(); setExpandedFolderSections(s => ({ ...s, [t]: !s[t] })) }}
                          className="text-muted-foreground/60 hover:text-foreground"
                          aria-label={isOpen ? 'Collapse' : 'Expand'}
                        >
                          {isOpen ? <CaretDown size={9} /> : <CaretRight size={9} />}
                        </button>
                        <button
                          onClick={() => { setExpandedView({ kind: 'category', type: t }); setSelectedGenAsset(null) }}
                          className="flex-1 flex items-center gap-2 text-left"
                        >
                          <Icon size={12} className={isActive ? 'text-accent' : 'text-accent/80'} />
                          <span className="text-[11px] text-foreground/80 group-hover:text-foreground tracking-wide flex-1">{label}</span>
                          <span className="text-[10px] text-muted-foreground/50">{ofType.length}</span>
                        </button>
                      </div>
                      {isOpen && (
                        <div className="pl-2 mt-0.5 space-y-0.5">
                          {ofType.length === 0 ? (
                            <div className="px-3 py-1.5 text-[10px] text-muted-foreground/30 italic">
                              No {label.toLowerCase()} yet
                            </div>
                          ) : (
                            ofType.map(f => {
                              const folderActive = expandedView.kind === 'folder' && expandedView.folderId === f.id
                              return (
                                <button
                                  key={f.id}
                                  onClick={() => { setExpandedView({ kind: 'folder', folderId: f.id }); setSelectedGenAsset(null) }}
                                  className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-md transition-colors text-left ${
                                    folderActive ? 'bg-white/10' : 'hover:bg-white/5'
                                  }`}
                                  title="View folder"
                                >
                                  <div className="w-7 h-7 rounded overflow-hidden bg-card border border-border/30 shrink-0 flex items-center justify-center">
                                    {f.assets[0]?.r2_url ? (
                                      <img
                                        src={thumbUrl(f.assets[0].r2_url)}
                                        alt=""
                                        className="w-full h-full object-cover"
                                        loading="lazy"
                                        decoding="async"
                                      />
                                    ) : (
                                      <Icon size={11} className="text-muted-foreground/30" />
                                    )}
                                  </div>
                                  <span className="flex-1 truncate text-[12px] text-foreground/80">{f.name}</span>
                                  <span className="text-[10px] text-muted-foreground/50 shrink-0">{f.assets.length}</span>
                                </button>
                              )
                            })
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>

          {/* Main Content Area */}
          {(() => {
            const activeFolder = expandedView.kind === 'folder'
              ? folders.find(f => f.id === expandedView.folderId) || null
              : null
            const activeCategory = expandedView.kind === 'category'
              ? expandedView.type
              : activeFolder ? activeFolder.type : null
            const categoryLabel = activeCategory === 'character' ? 'Characters'
              : activeCategory === 'prop' ? 'Props'
              : activeCategory === 'location' ? 'Locations'
              : activeCategory === 'general' ? 'General' : null
            const headerTitle = activeFolder
              ? activeFolder.name
              : expandedView.kind === 'category' ? (categoryLabel || 'Folders')
              : expandedView.kind === 'uploads' ? 'Uploads'
              : 'History'
            // Filter tabs only make sense for the history/uploads feed —
            // folders + category overviews have nothing to filter by media type.
            const showFilterTabs = expandedView.kind === 'history' || expandedView.kind === 'uploads'
            return (
          <div className="flex-1 flex flex-col">
            {/* Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-border/30 gap-4">
              <div className="flex items-center gap-4 min-w-0">
                {/* Breadcrumb back-to-category from a folder view */}
                {activeFolder && categoryLabel && (
                  <button
                    onClick={() => setExpandedView({ kind: 'category', type: activeFolder.type })}
                    className="flex items-center gap-1 text-xs text-muted-foreground/70 hover:text-foreground transition-colors"
                  >
                    <CaretLeft size={10} weight="bold" />
                    {categoryLabel}
                  </button>
                )}
                <h2 className="text-lg font-semibold text-foreground truncate">
                  {headerTitle}
                </h2>
                {showFilterTabs && (
                  <div className="flex gap-1">
                    {(['all', 'image', 'video', '3d', 'audio', 'uploads'] as const).map((filter) => (
                      <button
                        key={filter}
                        onClick={() => setHistoryFilter(filter)}
                        className={`px-3 py-1.5 rounded-md text-xs transition-colors ${
                          historyFilter === filter
                            ? 'bg-accent/20 text-accent'
                            : 'text-muted-foreground hover:text-foreground hover:bg-white/5'
                        }`}
                      >
                        {filter === '3d' ? '3D' : filter.charAt(0).toUpperCase() + filter.slice(1)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-2 px-4 py-2 rounded-lg bg-input border border-border/50 w-64">
                  <MagnifyingGlass size={14} className="text-muted-foreground/60" />
                  <input
                    type="text"
                    placeholder="Search"
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground/40 outline-none"
                  />
                </div>
                {/* Select-mode toggle */}
                {!selectMode ? (
                  <button
                    onClick={enterSelectMode}
                    className="px-3 py-2 rounded-lg border border-border/50 text-sm text-foreground hover:bg-white/5 transition-colors"
                  >
                    Select
                  </button>
                ) : (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground/70">
                      {selectedAssetIds.size} selected
                    </span>
                    <button
                      onClick={selectAllVisible}
                      className="px-3 py-1.5 rounded-md text-xs text-foreground hover:bg-white/5 transition-colors"
                    >
                      Select all
                    </button>
                    <button
                      onClick={performBulkDownload}
                      disabled={selectedAssetIds.size === 0 || bulkDownloading}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs bg-white/10 hover:bg-white/15 text-foreground transition-colors disabled:opacity-40 disabled:cursor-not-allowed min-w-[140px] justify-center"
                      title={bulkDownloading
                        ? 'Building the zip — please keep this tab open'
                        : `Download ${selectedAssetIds.size} selected as a zip`}
                    >
                      {bulkDownloading ? (
                        <>
                          <CircleNotch size={12} className="animate-spin" />
                          {bulkProgress?.phase === 'fetching'
                            ? `Fetching ${bulkProgress.current}/${bulkProgress.total}`
                            : bulkProgress?.phase === 'compressing'
                              ? `Zipping ${bulkProgress.current}%`
                              : 'Preparing…'}
                        </>
                      ) : (
                        <>
                          <Download size={12} />
                          Download
                        </>
                      )}
                    </button>
                    <button
                      onClick={() => setBulkDeleteOpen(true)}
                      disabled={selectedAssetIds.size === 0 || bulkDownloading}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs bg-red-500/20 text-red-400 hover:bg-red-500/30 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Trash size={12} />
                      Delete
                    </button>
                    <button
                      onClick={exitSelectMode}
                      disabled={bulkDownloading}
                      className="px-3 py-1.5 rounded-md text-xs text-muted-foreground hover:text-foreground hover:bg-white/5 transition-colors disabled:opacity-40"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Grid Area */}
            <div className="flex-1 overflow-y-auto p-6">
              {expandedView.kind === 'category' ? (() => {
                // Category overview — grid of folder cards for this type.
                const ofType = folders.filter(f => f.type === expandedView.type)
                if (ofType.length === 0) {
                  const TypeIcon = expandedView.type === 'character' ? User
                    : expandedView.type === 'prop' ? Package
                    : expandedView.type === 'location' ? MapPin : Folder
                  return (
                    <div className="flex flex-col items-center gap-4 py-24 text-center">
                      <TypeIcon size={48} className="text-muted-foreground/30" />
                      <span className="text-sm text-muted-foreground/50">
                        No {(categoryLabel || '').toLowerCase()} yet
                      </span>
                      <button
                        onClick={() => setCreatingFolderType(expandedView.kind === 'category' ? expandedView.type : null)}
                        className="px-4 py-2 rounded-lg bg-accent/20 text-accent text-sm hover:bg-accent/30 transition-colors"
                      >
                        + New {expandedView.type === 'character' ? 'Character' : expandedView.type === 'prop' ? 'Prop' : expandedView.type === 'location' ? 'Location' : 'Folder'}
                      </button>
                    </div>
                  )
                }
                return (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                    {ofType.map(f => (
                      <button
                        key={f.id}
                        onClick={() => setExpandedView({ kind: 'folder', folderId: f.id })}
                        className="text-left rounded-xl overflow-hidden bg-card border border-border/30 hover:border-accent/50 transition-all group"
                      >
                        <div className="aspect-video bg-[#0D0F12] relative overflow-hidden">
                          {f.assets[0]?.r2_url ? (
                            <img
                              src={thumbUrl(f.assets[0].r2_url)}
                              alt=""
                              className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-300"
                              loading="lazy"
                              decoding="async"
                            />
                          ) : (
                            <div className="absolute inset-0 flex items-center justify-center text-muted-foreground/30">
                              {(() => {
                                const TypeIcon = f.type === 'character' ? User : f.type === 'prop' ? Package : f.type === 'location' ? MapPin : Folder
                                return <TypeIcon size={40} />
                              })()}
                            </div>
                          )}
                        </div>
                        <div className="px-4 py-3 border-t border-white/5 flex items-center justify-between">
                          <div className="min-w-0">
                            <div className="text-sm text-foreground truncate">{f.name}</div>
                            <div className="text-[11px] text-muted-foreground/60">
                              {f.assets.length} asset{f.assets.length !== 1 ? 's' : ''}
                            </div>
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                )
              })()
              : expandedView.kind === 'folder' ? (() => {
                // Folder detail view — metadata + edit button + asset grid.
                if (!activeFolder) {
                  return (
                    <div className="flex flex-col items-center gap-3 py-24 text-center">
                      <Folder size={48} className="text-muted-foreground/30" />
                      <span className="text-sm text-muted-foreground/50">Folder not found</span>
                    </div>
                  )
                }
                const createdAt = (activeFolder as any).created_at as string | undefined
                const updatedAt = (activeFolder as any).updated_at as string | undefined
                return (
                  <div>
                    {/* Folder metadata strip */}
                    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 mb-6 text-xs text-muted-foreground/70">
                      <div>
                        <span className="text-muted-foreground/50">Assets:</span>{' '}
                        <span className="text-foreground">{activeFolder.assets.length}</span>
                      </div>
                      {createdAt && (
                        <div>
                          <span className="text-muted-foreground/50">Created:</span>{' '}
                          <span className="text-foreground">{formatDate(createdAt)}</span>
                        </div>
                      )}
                      {updatedAt && (
                        <div>
                          <span className="text-muted-foreground/50">Updated:</span>{' '}
                          <span className="text-foreground">{formatDate(updatedAt)}</span>
                        </div>
                      )}
                      {activeFolder.description && (
                        <div className="basis-full text-foreground/80 italic">{activeFolder.description}</div>
                      )}
                      {(() => {
                        const typeLabel =
                          activeFolder.type === 'character' ? 'Character'
                          : activeFolder.type === 'prop' ? 'Prop'
                          : activeFolder.type === 'location' ? 'Location'
                          : 'General'
                        const inSelect = selectMode
                        const folderAssetIds = activeFolder.assets.map(a => a.id)
                        const selectedInFolder = folderAssetIds.filter(id => selectedAssetIds.has(id))
                        return (
                          <div className="ml-auto flex items-center gap-2">
                            {/* Quick-select: click thumbnails to toggle,
                                bulk-delete from the action bar at the
                                bottom of the panel. Edit {Type} still
                                opens the full modal for name / description
                                changes. */}
                            {!inSelect ? (
                              <button
                                onClick={() => {
                                  setSelectMode(true)
                                  // Reset previous selections so we don't
                                  // accidentally bulk-delete history assets
                                  // when entering select-in-folder mode.
                                  setSelectedAssetIds(new Set())
                                  setSelectedGenAsset(null)
                                }}
                                className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white/5 hover:bg-white/10 text-foreground text-xs transition-colors"
                                title="Pick multiple assets to delete or rearrange"
                              >
                                <Check size={11} weight="bold" />
                                Select
                              </button>
                            ) : (
                              <div className="flex items-center gap-2">
                                <span className="text-xs text-muted-foreground/70">
                                  {selectedInFolder.length} selected
                                </span>
                                <button
                                  onClick={() => setSelectedAssetIds(new Set(folderAssetIds))}
                                  className="px-3 py-1.5 rounded-md text-xs text-foreground hover:bg-white/5 transition-colors"
                                >
                                  Select all
                                </button>
                                <button
                                  onClick={() => setBulkDeleteOpen(true)}
                                  disabled={selectedInFolder.length === 0}
                                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs bg-red-500/20 text-red-400 hover:bg-red-500/30 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                                >
                                  <Trash size={12} />
                                  Delete
                                </button>
                                <button
                                  onClick={() => { setSelectMode(false); setSelectedAssetIds(new Set()) }}
                                  className="px-3 py-1.5 rounded-md text-xs text-muted-foreground hover:text-foreground hover:bg-white/5 transition-colors"
                                >
                                  Cancel
                                </button>
                              </div>
                            )}
                            <button
                              onClick={() => setEditingFolder(activeFolder)}
                              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-accent/15 hover:bg-accent/25 text-accent text-xs transition-colors"
                              title="Rename, edit description, add/remove assets"
                            >
                              <PencilSimple size={11} weight="bold" />
                              Edit {typeLabel}
                            </button>
                            <button
                              onClick={async () => {
                                if (!window.confirm(`Delete the ${typeLabel.toLowerCase()} "${activeFolder.name}"? Assets inside stay in the library.`)) return
                                try {
                                  const res = await fetch(`/api/folders/${activeFolder.id}`, { method: 'DELETE' })
                                  if (!res.ok) throw new Error(`HTTP ${res.status}`)
                                  toast.success(`Deleted "${activeFolder.name}"`)
                                  // Pop back up to the parent category so the
                                  // user lands somewhere sensible.
                                  setExpandedView({ kind: 'category', type: activeFolder.type })
                                  mutateFolders()
                                  mutateAssets()
                                } catch (err: any) {
                                  console.error('[folder] delete failed', err)
                                  toast.error(`Couldn't delete ${typeLabel.toLowerCase()}: ${err?.message || 'unknown error'}`)
                                }
                              }}
                              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-red-500/15 hover:bg-red-500/25 text-red-400 text-xs transition-colors"
                              title={`Delete this ${typeLabel.toLowerCase()}. Assets inside stay in the library.`}
                            >
                              <Trash size={11} weight="bold" />
                              Delete {typeLabel}
                            </button>
                          </div>
                        )
                      })()}
                    </div>

                    {activeFolder.assets.length === 0 ? (
                      <div className="flex flex-col items-center gap-3 py-16 text-center">
                        <Folder size={40} className="text-muted-foreground/30" />
                        <span className="text-sm text-muted-foreground/50">No assets in this folder yet</span>
                        <button
                          onClick={() => setEditingFolder(activeFolder)}
                          className="text-xs text-accent hover:underline"
                        >
                          Add some via the editor →
                        </button>
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7 gap-3">
                        {activeFolder.assets.map(a => {
                          // Try to find the full asset in generatedAssets so
                          // clicking opens the existing detail panel + delete
                          // flow. Falls back to a basic open if the asset
                          // isn't in this project's loaded history.
                          const full = generatedAssets.find(g => g.id === a.id)
                          const isSel = selectedAssetIds.has(a.id)
                          return (
                            <div
                              key={a.id}
                              role="button"
                              tabIndex={0}
                              onClick={() => {
                                if (selectMode) toggleAssetSelected(a.id)
                                else if (full) setSelectedGenAsset(full)
                              }}
                              draggable={!selectMode}
                              onDragStart={(e) => {
                                if (selectMode) { e.preventDefault(); return }
                                e.dataTransfer.setData('asset', JSON.stringify({
                                  id: a.id, r2_url: a.r2_url, type: a.type, prompt: a.prompt,
                                }))
                                e.dataTransfer.effectAllowed = 'copy'
                              }}
                              className={`relative aspect-square rounded-lg overflow-hidden bg-card border transition-all group ${
                                selectMode
                                  ? (isSel ? 'border-accent ring-2 ring-accent/60 cursor-pointer' : 'border-border/30 hover:border-accent/50 cursor-pointer')
                                  : 'border-border/30 hover:border-accent/50 hover:scale-[1.02] cursor-grab active:cursor-grabbing'
                              }`}
                              title={selectMode ? 'Click to toggle selection' : 'Click to view · drag to canvas'}
                            >
                              <AssetThumb url={a.r2_url} type={a.type} />
                              <div className="absolute top-2 left-2 flex gap-1">
                                {a.type === 'video' && (
                                  <div className="w-5 h-5 rounded bg-black/60 flex items-center justify-center">
                                    <VideoCamera size={12} className="text-white" />
                                  </div>
                                )}
                                {a.type === '3d' && (
                                  <div className="w-5 h-5 rounded bg-black/60 flex items-center justify-center">
                                    <Cube size={12} className="text-white" />
                                  </div>
                                )}
                                {a.type === 'audio' && (
                                  <div className="w-5 h-5 rounded bg-amber-500/80 flex items-center justify-center">
                                    <SpeakerHigh size={12} className="text-white" />
                                  </div>
                                )}
                                {full?.recovered && (
                                  <div
                                    className="w-5 h-5 rounded bg-blue-500/90 flex items-center justify-center"
                                    title="Recovered from a stuck or timed-out generation"
                                  >
                                    <Lifebuoy size={12} weight="bold" className="text-white" />
                                  </div>
                                )}
                              </div>
                              {selectMode && (
                                <div className={`absolute top-2 right-2 w-6 h-6 rounded-full flex items-center justify-center border transition-colors ${
                                  isSel
                                    ? 'bg-accent border-accent text-white'
                                    : 'bg-black/60 border-white/30 text-transparent'
                                }`}>
                                  <Check size={14} weight="bold" />
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })()
              : loadingHistory ? (
                <div className="flex items-center justify-center py-24">
                  <span className="text-sm font-mono text-muted-foreground/50">Loading...</span>
                </div>
              ) : Object.keys(groupedGenAssets).length === 0 ? (
                <div className="flex flex-col items-center gap-4 py-24 text-center">
                  <ClockCounterClockwise size={48} className="text-muted-foreground/30" />
                  <span className="text-sm font-mono text-muted-foreground/50">No generations yet</span>
                </div>
              ) : (
                <>
                {Object.entries(groupedGenAssets).map(([monthYear, monthAssets]) => (
                  <div key={monthYear} className="mb-6">
                    <h3 className="text-sm text-muted-foreground/60 mb-3">
                      {monthYear}
                    </h3>
                    <div className="grid grid-cols-7 gap-3">
                      {monthAssets.map(asset => {
                        const isSel = selectedAssetIds.has(asset.id)
                        return (
                          <div
                            key={asset.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => {
                              if (selectMode) toggleAssetSelected(asset.id)
                              else setSelectedGenAsset(asset)
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                if (selectMode) toggleAssetSelected(asset.id)
                                else setSelectedGenAsset(asset)
                              }
                            }}
                            draggable={!selectMode}
                            onDragStart={(e) => startAssetDrag(e, asset)}
                            title={selectMode ? 'Click to toggle selection' : 'Click to view · drag onto the canvas'}
                            className={`relative aspect-square rounded-lg overflow-hidden bg-card border transition-all group ${
                              isSel
                                ? 'border-accent ring-2 ring-accent/60'
                                : 'border-border/30 hover:border-accent/50 hover:scale-[1.02]'
                            }${selectMode ? ' cursor-pointer' : ' cursor-grab active:cursor-grabbing'}`}
                          >
                            <AssetThumb url={asset.r2_url} type={asset.type} />
                            <div className="absolute top-2 left-2 flex gap-1">
                              {asset.type === 'video' && (
                                <div className="w-5 h-5 rounded bg-black/60 flex items-center justify-center">
                                  <VideoCamera size={12} className="text-white" />
                                </div>
                              )}
                              {asset.type === '3d' && (
                                <div className="w-5 h-5 rounded bg-black/60 flex items-center justify-center">
                                  <Cube size={12} className="text-white" />
                                </div>
                              )}
                              {asset.type === 'audio' && (
                                <div className="w-5 h-5 rounded bg-amber-500/80 flex items-center justify-center">
                                  <SpeakerHigh size={12} className="text-white" />
                                </div>
                              )}
                              {asset.used_in_canvas && (
                                <div className="w-5 h-5 rounded bg-accent/80 flex items-center justify-center">
                                  <ShieldCheck size={12} className="text-white" />
                                </div>
                              )}
                              {asset.recovered && (
                                <div
                                  className="w-5 h-5 rounded bg-blue-500/90 flex items-center justify-center"
                                  title="Recovered from a stuck or timed-out generation"
                                >
                                  <Lifebuoy size={12} weight="bold" className="text-white" />
                                </div>
                              )}
                            </div>
                            {/* Selection checkmark */}
                            {selectMode && (
                              <div className={`absolute top-2 right-2 w-6 h-6 rounded-full flex items-center justify-center border transition-colors ${
                                isSel
                                  ? 'bg-accent border-accent text-white'
                                  : 'bg-black/60 border-white/30 text-transparent'
                              }`}>
                                <Check size={14} weight="bold" />
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ))}
                {showMoreAssets}
                </>
              )}
            </div>
          </div>
            )
          })()}

          {/* Right Detail Panel. Widened from w-72 (288px) to w-[480px]
              so the video preview is actually watchable without going
              fullscreen — at the old width the preview was ~162px tall
              which is too small to review motion. */}
          <div className="w-[480px] border-l border-border/30 flex flex-col bg-card">
            {/* Close button */}
            <div className="flex justify-end px-4 py-3">
              <button
                onClick={handleCloseHistory}
                className="w-10 h-10 rounded-full flex items-center justify-center bg-card border border-border/30 hover:bg-white/10 text-foreground transition-colors"
              >
                <X size={20} />
              </button>
            </div>

            {selectedGenAsset ? (
              <div className="flex-1 overflow-y-auto px-4 pb-4">
                {/* Preview — black background + object-contain so the
                    full frame is visible without cropping. Old code used
                    object-cover, which cropped the video to fit. */}
                <div className="rounded-lg overflow-hidden bg-black border border-border/30 mb-4 aspect-video">
                  <AssetThumb
                    url={selectedGenAsset.r2_url}
                    type={selectedGenAsset.type}
                    variant="preview"
                    fit="contain"
                  />
                </div>

                {/* Metadata — only the fields we actually have. The earlier
                    placeholders (Workflow name / Resolution / Seed) were
                    hardcoded strings and would have lied to the user. */}
                <div className="space-y-3 text-sm">
                  <div className="flex justify-between text-muted-foreground/60">
                    <span>Type</span>
                    <span className="text-foreground capitalize">{selectedGenAsset.type === '3d' ? '3D' : selectedGenAsset.type}</span>
                  </div>
                  <div className="flex justify-between text-muted-foreground/60">
                    <span>Date Created</span>
                    <span className="text-foreground">{formatDate(selectedGenAsset.created_at)}</span>
                  </div>
                  <div className="flex justify-between text-muted-foreground/60">
                    <span>AI Model</span>
                    <span className="text-foreground">{selectedGenAsset.model.split('/').pop() || '—'}</span>
                  </div>
                  <div className="flex justify-between text-muted-foreground/60">
                    <span>Status</span>
                    <span className={selectedGenAsset.used_in_canvas ? 'text-accent' : 'text-muted-foreground'}>
                      {selectedGenAsset.used_in_canvas ? 'Protected' : 'Temporary'}
                    </span>
                  </div>
                </div>

                {/* Prompt */}
                <div className="mt-4">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs text-muted-foreground/60 uppercase">Prompt</span>
                    <button
                      onClick={() => copyPrompt(selectedGenAsset.prompt)}
                      className="flex items-center gap-1 text-xs text-accent hover:underline"
                    >
                      <Copy size={12} /> Copy
                    </button>
                  </div>
                  <p className="text-sm text-foreground/80 bg-card rounded-lg p-3 border border-border/30 leading-relaxed">
                    {selectedGenAsset.prompt}
                  </p>
                </div>

                {/* Actions */}
                <div className="flex gap-2 mt-4">
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(window.location.origin + selectedGenAsset.r2_url)
                      toast.success('Asset URL copied')
                    }}
                    className="flex-1 px-4 py-2 rounded-lg border border-border/30 text-sm text-foreground hover:bg-white/5 transition-colors"
                  >
                    Copy link
                  </button>
                  {selectedGenAsset.type === 'image' && (
                    <button
                      onClick={() => setEditingAsset(selectedGenAsset)}
                      className="flex-1 px-4 py-2 rounded-lg border border-border/30 text-sm text-foreground hover:bg-white/5 transition-colors"
                    >
                      Edit photo
                    </button>
                  )}
                  <a
                    href={downloadUrl(selectedGenAsset.r2_url, assetDownloadName(selectedGenAsset))}
                    download
                    className="flex-1 px-4 py-2 rounded-lg bg-foreground text-background text-sm font-medium hover:bg-foreground/90 transition-colors text-center"
                  >
                    Download
                  </a>
                </div>
                {/* Recovered toggle — flip the blue Lifebuoy badge on the
                    library thumbnail. Useful for manually flagging the
                    assets that were recovered before the badge feature
                    existed, or for un-flagging an asset that was
                    auto-marked incorrectly. */}
                <button
                  onClick={async () => {
                    const next = !selectedGenAsset.recovered
                    try {
                      const res = await fetch(`/api/assets/${selectedGenAsset.id}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ recovered: next }),
                      })
                      if (!res.ok) throw new Error(`${res.status}`)
                      // Optimistic update — flip local state then revalidate.
                      setSelectedGenAsset({ ...selectedGenAsset, recovered: next })
                      mutateAssets()
                      toast.success(next ? 'Marked as recovered' : 'Unmarked')
                    } catch (err) {
                      console.error('toggle recovered failed:', err)
                      toast.error('Could not update asset')
                    }
                  }}
                  className={`mt-2 w-full flex items-center justify-center gap-2 px-4 py-2 rounded-lg text-sm transition-colors ${
                    selectedGenAsset.recovered
                      ? 'bg-blue-500/20 text-blue-300 hover:bg-blue-500/30'
                      : 'border border-border/30 text-muted-foreground hover:bg-white/5 hover:text-foreground'
                  }`}
                  title="Mark / unmark this asset as recovered from a stuck generation"
                >
                  <Lifebuoy size={14} weight={selectedGenAsset.recovered ? 'fill' : 'regular'} />
                  {selectedGenAsset.recovered ? 'Marked as recovered' : 'Mark as recovered'}
                </button>
                {/* Delete */}
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <button className="mt-2 w-full flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-red-500/15 text-red-400 text-sm hover:bg-red-500/25 transition-colors">
                      <Trash size={14} />
                      Delete permanently
                    </button>
                  </AlertDialogTrigger>
                  <AlertDialogContent className="bg-[#0D0F12] border-white/10">
                    <AlertDialogHeader>
                      <AlertDialogTitle>Permanently delete asset?</AlertDialogTitle>
                      <AlertDialogDescription>
                        This removes the file from storage and history. Assets currently used on a canvas are skipped (mark the node as unused first).
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel className="bg-white/5 border-white/10 hover:bg-white/10">Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        className="bg-red-500/20 text-red-400 hover:bg-red-500/30 border-red-500/30"
                        onClick={async () => {
                          const currentIndex = filteredGenAssets.findIndex(a => a.id === selectedGenAsset.id)
                          const nextAsset = filteredGenAssets[currentIndex + 1] ?? filteredGenAssets[currentIndex - 1] ?? null
                          const res = await fetch(`/api/assets/${selectedGenAsset.id}`, { method: 'DELETE' })
                          if (res.ok) {
                            const body = await res.json().catch(() => null) as
                              | { kept?: boolean; reason?: string; removed_from_folders?: number }
                              | null
                            mutateAssets()
                            mutateFolders()
                            setSelectedGenAsset(nextAsset ?? null)
                            if (body?.kept) {
                              toast.info('Removed from folders. Asset kept because it’s still on the canvas.')
                            } else if ((body?.removed_from_folders ?? 0) > 0) {
                              toast.success('Asset deleted (and removed from its folders)')
                            } else {
                              toast.success('Asset deleted')
                            }
                          } else {
                            toast.error('Failed to delete')
                          }
                        }}
                      >
                        Delete permanently
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center px-4 text-center">
                <p className="text-sm text-muted-foreground/50 mb-4">
                  Drop an image or upload<br />your own media
                </p>
                <button
                  onClick={() => expandedUploadRef.current?.click()}
                  className="flex items-center gap-2 px-4 py-2 rounded-lg border border-border/30 text-sm text-foreground hover:bg-white/5"
                >
                  <UploadSimple size={16} />
                  Upload media
                </button>
                {/* Audio belongs in `accept` too: dropping an audio file on
                    the canvas has always worked, but this picker filtered it
                    out, so the button and the drop target disagreed. */}
                <input
                  ref={expandedUploadRef}
                  type="file"
                  accept="image/*,video/*,audio/*"
                  className="hidden"
                  onChange={async (e) => {
                    const file = e.target.files?.[0]
                    if (!file) return
                    const formData = new FormData()
                    formData.append('file', file)
                    formData.append('filename', file.name)
                    try {
                      const up = await fetch('/api/r2-upload', { method: 'POST', body: formData })
                      const j = await up.json()
                      if (!j.url) throw new Error('upload failed')
                      const r2Key = j.url.split('.r2.dev/')[1]
                      const proxyUrl = r2Key ? `/api/r2-image/${r2Key}` : j.url
                      await fetch('/api/assets', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          url: proxyUrl,
                          type: file.type.startsWith('audio/')
                            ? 'audio'
                            : file.type.startsWith('video/')
                              ? 'video'
                              : 'image',
                          filename: file.name.replace(/\.[^.]+$/, ''),
                          projectId,
                        }),
                      })
                      mutateAssets()
                      toast.success('Upload added to library')
                    } catch (err) {
                      console.error('[uploads] failed', err)
                      toast.error('Upload failed')
                    } finally {
                      if (expandedUploadRef.current) expandedUploadRef.current.value = ''
                    }
                  }}
                />
              </div>
            )}
          </div>
        </div>
      </>
    )
  }

  // COMPACT ASSETS PANEL VIEW (current sidebar panel)
  if (historyOpen) {
    return (
      <div data-tour="assets-panel" className="absolute left-3 top-3 bottom-3 z-20 glass rounded-2xl w-80 flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-border/30">
          <h2 className="text-sm font-semibold text-foreground">Assets</h2>
          <div className="flex items-center gap-1">
            <button
              onClick={selectMode ? exitSelectMode : enterSelectMode}
              className={`w-6 h-6 rounded-lg flex items-center justify-center transition-colors ${
                selectMode
                  ? 'bg-accent/20 text-accent'
                  : 'hover:bg-white/10 text-muted-foreground hover:text-foreground'
              }`}
              title={selectMode ? 'Exit select mode' : 'Select multiple'}
            >
              <Check size={12} weight="bold" />
            </button>
            <button
              onClick={() => setHistoryExpanded(true)}
              className="w-6 h-6 rounded-lg flex items-center justify-center hover:bg-white/10 text-muted-foreground hover:text-foreground transition-colors"
              title="Expand"
            >
              <ArrowsOut size={14} />
            </button>
            <button
              onClick={handleCloseHistory}
              className="w-6 h-6 rounded-lg flex items-center justify-center hover:bg-white/10 text-muted-foreground hover:text-foreground transition-colors"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Search */}
        <div className="px-3 py-2 border-b border-border/30">
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-input border border-border/50">
            <MagnifyingGlass size={12} className="text-muted-foreground/60" />
            <input
              type="text"
              placeholder="Search"
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              className="flex-1 bg-transparent text-xs font-mono text-foreground placeholder:text-muted-foreground/40 outline-none"
            />
            {historySearch && (
              <button onClick={() => setHistorySearch('')} className="text-muted-foreground hover:text-foreground">
                <X size={10} />
              </button>
            )}
          </div>
        </div>

        {/* Filter tabs */}
        <div className="flex gap-1 px-3 py-2 border-b border-border/30">
          {(['all', 'image', 'video', '3d', 'audio', 'uploads'] as const).map((filter) => (
            <button
              key={filter}
              onClick={() => setHistoryFilter(filter)}
              className={`flex-1 px-2 py-1.5 rounded text-xs font-mono transition-colors ${
                historyFilter === filter
                  ? 'bg-accent/20 text-accent'
                  : 'text-muted-foreground hover:text-foreground hover:bg-white/5'
              }`}
            >
              {filter === '3d' ? '3D' : filter.charAt(0).toUpperCase() + filter.slice(1)}
            </button>
          ))}
        </div>

        {/* Main content - grid or detail */}
        <div className="flex-1 overflow-hidden flex">
          {/* Grid */}
          {!selectedGenAsset ? (
            <div className="flex-1 overflow-y-auto px-3 py-3">
              {/* Folder sections - Characters, Props, Locations */}
              {historyFilter === 'all' && (
                <>
                  {/* Characters */}
                  {characterFolders.length > 0 && (
                    <div className="mb-4">
                      <button
                        onClick={() => setExpandedFolderSections(s => ({ ...s, character: !s.character }))}
                        className="flex items-center gap-2 w-full text-left px-2 mb-2"
                      >
                        {expandedFolderSections.character ? <CaretDown size={10} /> : <CaretRight size={10} />}
                        <User size={12} className="text-accent" />
                        <span className="text-xs font-mono text-muted-foreground/70 uppercase tracking-wider">Characters</span>
                        <span className="text-[10px] text-muted-foreground/40 ml-auto">{characterFolders.length}</span>
                      </button>
                      {expandedFolderSections.character && (
                        <div className="grid grid-cols-3 gap-2 pl-2">
                          {characterFolders.map(folder => (
                            <button
                              key={folder.id}
                              onClick={() => openExpandedFolder(folder.id)}
                              className="text-left p-2 rounded-lg bg-white/5 hover:bg-white/10 transition-colors"
                            >
                              <div className="flex gap-1 mb-1.5">
                                {folder.assets.slice(0, 2).map((asset, i) => (
                                  <div key={i} className="w-8 h-8 rounded bg-white/5 overflow-hidden">
                                    <img src={thumbUrl(asset.r2_url)} alt="" className="w-full h-full object-cover" loading="lazy" decoding="async" />
                                  </div>
                                ))}
                                {folder.assets.length === 0 && (
                                  <div className="w-8 h-8 rounded bg-white/5 flex items-center justify-center">
                                    <User size={12} className="text-muted-foreground/30" />
                                  </div>
                                )}
                              </div>
                              <div className="text-[10px] font-mono text-foreground truncate">{folder.name}</div>
                              <div className="text-[9px] text-muted-foreground/50">{folder.assets.length} assets</div>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Props */}
                  {propFolders.length > 0 && (
                    <div className="mb-4">
                      <button
                        onClick={() => setExpandedFolderSections(s => ({ ...s, prop: !s.prop }))}
                        className="flex items-center gap-2 w-full text-left px-2 mb-2"
                      >
                        {expandedFolderSections.prop ? <CaretDown size={10} /> : <CaretRight size={10} />}
                        <Package size={12} className="text-accent" />
                        <span className="text-xs font-mono text-muted-foreground/70 uppercase tracking-wider">Props</span>
                        <span className="text-[10px] text-muted-foreground/40 ml-auto">{propFolders.length}</span>
                      </button>
                      {expandedFolderSections.prop && (
                        <div className="grid grid-cols-3 gap-2 pl-2">
                          {propFolders.map(folder => (
                            <button
                              key={folder.id}
                              onClick={() => openExpandedFolder(folder.id)}
                              className="text-left p-2 rounded-lg bg-white/5 hover:bg-white/10 transition-colors"
                            >
                              <div className="flex gap-1 mb-1.5">
                                {folder.assets.slice(0, 2).map((asset, i) => (
                                  <div key={i} className="w-8 h-8 rounded bg-white/5 overflow-hidden">
                                    <img src={thumbUrl(asset.r2_url)} alt="" className="w-full h-full object-cover" loading="lazy" decoding="async" />
                                  </div>
                                ))}
                                {folder.assets.length === 0 && (
                                  <div className="w-8 h-8 rounded bg-white/5 flex items-center justify-center">
                                    <Package size={12} className="text-muted-foreground/30" />
                                  </div>
                                )}
                              </div>
                              <div className="text-[10px] font-mono text-foreground truncate">{folder.name}</div>
                              <div className="text-[9px] text-muted-foreground/50">{folder.assets.length} assets</div>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Locations */}
                  {locationFolders.length > 0 && (
                    <div className="mb-4">
                      <button
                        onClick={() => setExpandedFolderSections(s => ({ ...s, location: !s.location }))}
                        className="flex items-center gap-2 w-full text-left px-2 mb-2"
                      >
                        {expandedFolderSections.location ? <CaretDown size={10} /> : <CaretRight size={10} />}
                        <MapPin size={12} className="text-accent" />
                        <span className="text-xs font-mono text-muted-foreground/70 uppercase tracking-wider">Locations</span>
                        <span className="text-[10px] text-muted-foreground/40 ml-auto">{locationFolders.length}</span>
                      </button>
                      {expandedFolderSections.location && (
                        <div className="grid grid-cols-3 gap-2 pl-2">
                          {locationFolders.map(folder => (
                            <button
                              key={folder.id}
                              onClick={() => openExpandedFolder(folder.id)}
                              className="text-left p-2 rounded-lg bg-white/5 hover:bg-white/10 transition-colors"
                            >
                              <div className="flex gap-1 mb-1.5">
                                {folder.assets.slice(0, 2).map((asset, i) => (
                                  <div key={i} className="w-8 h-8 rounded bg-white/5 overflow-hidden">
                                    <img src={thumbUrl(asset.r2_url)} alt="" className="w-full h-full object-cover" loading="lazy" decoding="async" />
                                  </div>
                                ))}
                                {folder.assets.length === 0 && (
                                  <div className="w-8 h-8 rounded bg-white/5 flex items-center justify-center">
                                    <MapPin size={12} className="text-muted-foreground/30" />
                                  </div>
                                )}
                              </div>
                              <div className="text-[10px] font-mono text-foreground truncate">{folder.name}</div>
                              <div className="text-[9px] text-muted-foreground/50">{folder.assets.length} assets</div>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Assets grid */}
              {loadingHistory ? (
                <div className="flex items-center justify-center py-12">
                  <span className="text-xs font-mono text-muted-foreground/50">Loading...</span>
                </div>
              ) : Object.keys(groupedGenAssets).length === 0 ? (
                <div className="flex flex-col items-center gap-3 py-12 text-center">
                  <ClockCounterClockwise size={24} className="text-muted-foreground/30" />
                  <span className="text-xs font-mono text-muted-foreground/50">No generations yet</span>
                </div>
              ) : (
                <>
                {Object.entries(groupedGenAssets).map(([monthYear, monthAssets]) => (
                  <div key={monthYear} className="mb-4">
                    <h3 className="text-xs text-muted-foreground/50 uppercase tracking-wider px-2 mb-2">
                      {monthYear}
                    </h3>
                    <div className="grid grid-cols-6 gap-2">
                      {monthAssets.map(asset => {
                        const isSel = selectedAssetIds.has(asset.id)
                        return (
                          <div
                            key={asset.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => {
                              if (selectMode) toggleAssetSelected(asset.id)
                              else setSelectedGenAsset(asset)
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                if (selectMode) toggleAssetSelected(asset.id)
                                else setSelectedGenAsset(asset)
                              }
                            }}
                            draggable={!selectMode}
                            onDragStart={(e) => startAssetDrag(e, asset)}
                            title={selectMode ? 'Click to toggle selection' : 'Click to view · drag onto the canvas'}
                            className={`relative aspect-square rounded-lg overflow-hidden bg-card border transition-colors group ${
                              isSel
                                ? 'border-accent ring-2 ring-accent/60'
                                : 'border-border/30 hover:border-accent/50'
                            }${selectMode ? ' cursor-pointer' : ' cursor-grab active:cursor-grabbing'}`}
                          >
                            <AssetThumb url={asset.r2_url} type={asset.type} audioIconSize={24} />
                            <div className="absolute top-1 left-1 flex gap-0.5">
                              {asset.type === 'video' && (
                                <div className="w-4 h-4 rounded bg-black/60 flex items-center justify-center">
                                  <VideoCamera size={10} className="text-white" />
                                </div>
                              )}
                              {asset.type === '3d' && (
                                <div className="w-4 h-4 rounded bg-black/60 flex items-center justify-center">
                                  <Cube size={10} className="text-white" />
                                </div>
                              )}
                              {asset.type === 'audio' && (
                                <div className="w-4 h-4 rounded bg-amber-500/80 flex items-center justify-center">
                                  <SpeakerHigh size={10} className="text-white" />
                                </div>
                              )}
                              {asset.used_in_canvas && (
                                <div className="w-4 h-4 rounded bg-accent/80 flex items-center justify-center">
                                  <ShieldCheck size={10} className="text-white" />
                                </div>
                              )}
                              {asset.recovered && (
                                <div
                                  className="w-4 h-4 rounded bg-blue-500/90 flex items-center justify-center"
                                  title="Recovered from a stuck or timed-out generation"
                                >
                                  <Lifebuoy size={10} weight="bold" className="text-white" />
                                </div>
                              )}
                            </div>
                            {selectMode && (
                              <div className={`absolute top-1 right-1 w-5 h-5 rounded-full flex items-center justify-center border transition-colors ${
                                isSel
                                  ? 'bg-accent border-accent text-white'
                                  : 'bg-black/60 border-white/30 text-transparent'
                              }`}>
                                <Check size={11} weight="bold" />
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ))}
                {showMoreAssets}
                </>
              )}
            </div>
          ) : (
            // Detail view
            <div className="flex-1 overflow-y-auto px-4 py-3">
              <button
                onClick={() => setSelectedGenAsset(null)}
                className="text-xs font-mono text-accent mb-3 hover:underline"
              >
                ← Back
              </button>

              <div className="rounded-lg overflow-hidden bg-card border border-border/30 mb-3 aspect-video">
                <AssetThumb
                  url={selectedGenAsset.r2_url}
                  type={selectedGenAsset.type}
                  variant="preview"
                />
              </div>

              <div className="space-y-2 mb-4 text-xs font-mono">
                <div className="flex justify-between text-muted-foreground/60">
                  <span>Type</span>
                  <span className="text-foreground capitalize">{selectedGenAsset.type === '3d' ? '3D' : selectedGenAsset.type}</span>
                </div>
                <div className="flex justify-between text-muted-foreground/60">
                  <span>Date Created</span>
                  <span className="text-foreground">{formatDate(selectedGenAsset.created_at)}</span>
                </div>
                <div className="flex justify-between text-muted-foreground/60">
                  <span>AI Model</span>
                  <span className="text-foreground truncate ml-2">{selectedGenAsset.model.split('/').pop()}</span>
                </div>
                <div className="flex justify-between text-muted-foreground/60">
                  <span>Status</span>
                    <span className={selectedGenAsset.used_in_canvas ? 'text-accent' : 'text-muted-foreground'}>
                      {selectedGenAsset.used_in_canvas ? 'Protected' : 'Temporary'}
                  </span>
                </div>
              </div>

              <div className="mb-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-mono text-muted-foreground/60 uppercase">Prompt</span>
                  <button
                    onClick={() => copyPrompt(selectedGenAsset.prompt)}
                    className="flex items-center gap-1 text-xs font-mono text-accent hover:underline"
                  >
                    <Copy size={12} /> Copy
                  </button>
                </div>
                <p className="text-xs font-mono text-foreground/80 bg-card/50 rounded p-2 border border-border/30 leading-relaxed">
                  {selectedGenAsset.prompt}
                </p>
              </div>

              <div className="flex gap-2">
                {selectedGenAsset.type === 'image' && (
                  <button
                    onClick={() => setEditingAsset(selectedGenAsset)}
                    className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-border/30 text-xs font-mono text-foreground hover:bg-white/5 transition-colors"
                    title="Edit photo"
                  >
                    <PencilSimple size={12} /> Edit
                  </button>
                )}
                <a
                  href={downloadUrl(selectedGenAsset.r2_url, assetDownloadName(selectedGenAsset))}
                  download
                  className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-accent text-background text-xs font-mono hover:bg-accent/90 transition-colors"
                >
                  <Download size={12} /> Download
                </a>
                <button
                  onClick={async () => {
                    const next = !selectedGenAsset.recovered
                    try {
                      const res = await fetch(`/api/assets/${selectedGenAsset.id}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ recovered: next }),
                      })
                      if (!res.ok) throw new Error(`${res.status}`)
                      setSelectedGenAsset({ ...selectedGenAsset, recovered: next })
                      mutateAssets()
                      toast.success(next ? 'Marked as recovered' : 'Unmarked')
                    } catch (err) {
                      console.error('toggle recovered failed:', err)
                      toast.error('Could not update asset')
                    }
                  }}
                  className={`px-3 py-2 rounded-lg text-xs font-mono transition-colors ${
                    selectedGenAsset.recovered
                      ? 'bg-blue-500/20 text-blue-300 hover:bg-blue-500/30'
                      : 'bg-white/5 text-muted-foreground hover:bg-white/10 hover:text-foreground'
                  }`}
                  title={selectedGenAsset.recovered ? 'Unmark as recovered' : 'Mark as recovered'}
                >
                  <Lifebuoy size={12} weight={selectedGenAsset.recovered ? 'fill' : 'regular'} />
                </button>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <button
                      className="px-3 py-2 rounded-lg bg-red-500/20 text-red-400 text-xs font-mono hover:bg-red-500/30 transition-colors"
                    >
                      <Trash size={12} />
                    </button>
                  </AlertDialogTrigger>
                  <AlertDialogContent className="bg-[#0D0F12] border-white/10">
                    <AlertDialogHeader>
                      <AlertDialogTitle>Permanently delete asset?</AlertDialogTitle>
                      <AlertDialogDescription>
                        This will permanently delete this asset from storage. This action cannot be undone. Assets removed from the canvas can still be found here, but this deletion is final.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel className="bg-white/5 border-white/10 hover:bg-white/10">Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        className="bg-red-500/20 text-red-400 hover:bg-red-500/30 border-red-500/30"
                        onClick={async () => {
                          const currentIndex = filteredGenAssets.findIndex(a => a.id === selectedGenAsset.id)
                          const nextAsset = filteredGenAssets[currentIndex + 1] ?? filteredGenAssets[currentIndex - 1] ?? null

                          const res = await fetch(`/api/assets/${selectedGenAsset.id}`, { method: 'DELETE' })
                          const body = res.ok
                            ? (await res.json().catch(() => null)) as
                                | { kept?: boolean; removed_from_folders?: number }
                                | null
                            : null

                          mutateAssets()
                          mutateFolders()
                          setSelectedGenAsset(nextAsset ?? null)

                          if (!res.ok) {
                            toast.error('Failed to delete')
                          } else if (body?.kept) {
                            toast.info('Removed from folders. Asset kept because it’s still on the canvas.')
                          } else if ((body?.removed_from_folders ?? 0) > 0) {
                            toast.success('Asset deleted (and removed from its folders)')
                          } else {
                            toast.success('Asset deleted from storage')
                          }
                        }}
                      >
                        Delete permanently
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
            </div>
          )}
        </div>

        {/* Bulk-delete confirmation (shared between compact + expanded views;
            Radix portals it so location in the tree doesn't matter). */}
        <AlertDialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen}>
          <AlertDialogContent className="bg-[#0D0F12] border-white/10">
            <AlertDialogHeader>
              <AlertDialogTitle>Delete {selectedAssetIds.size} asset{selectedAssetIds.size !== 1 ? 's' : ''}?</AlertDialogTitle>
              <AlertDialogDescription>
                This permanently removes them from storage and the asset library. Any selected assets currently used on a canvas are skipped — clear them off the canvas first if you want them gone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="bg-white/5 border-white/10 hover:bg-white/10" disabled={bulkDeleting}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-red-500/20 text-red-400 hover:bg-red-500/30 border-red-500/30"
                disabled={bulkDeleting}
                onClick={performBulkDelete}
              >
                {bulkDeleting ? 'Deleting…' : `Delete ${selectedAssetIds.size}`}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Bulk action bar — only visible in select mode */}
        {selectMode && (
          <div className="px-3 py-2 border-t border-border/30 flex items-center justify-between bg-accent/5">
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-foreground/90">
                {selectedAssetIds.size} selected
              </span>
              <button
                onClick={selectAllVisible}
                className="text-[11px] text-accent hover:underline"
              >
                Select all
              </button>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setBulkDeleteOpen(true)}
                disabled={selectedAssetIds.size === 0}
                className="flex items-center gap-1 px-2 py-1 rounded text-[11px] bg-red-500/20 text-red-400 hover:bg-red-500/30 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Trash size={10} />
                Delete
              </button>
              <button
                onClick={exitSelectMode}
                className="px-2 py-1 rounded text-[11px] text-muted-foreground hover:text-foreground hover:bg-white/5 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="px-3 py-2 border-t border-border/30 flex justify-between text-xs text-muted-foreground/50">
          <span>{filteredGenAssets.length} items</span>
            <span>{filteredGenAssets.filter(a => a.is_upload).length} uploads</span>
        </div>
      </div>
    )
  }

  // COMPACT TOOLBAR (normal view when history is closed)
  return (
    <div data-tour="left-toolbar" className="absolute left-3 top-1/2 -translate-y-1/2 z-20 flex items-start gap-2">
      <div className="flex flex-col gap-1 glass rounded-xl p-1.5">
        {TOOLS.map((tool) => (
          <button
            key={tool.id}
            data-tour={tool.id === 'add' ? 'tool-add' : undefined}
            onClick={() => {
              setLocalActiveTool(tool.id)
              if (tool.id === 'add' && onAddNode) onAddNode('imageGen')
              if (tool.id === 'cut' && onSetTool) onSetTool('cut')
              if (tool.id === 'select' && onSetTool) onSetTool('select')
              if (tool.id === 'sticker' && onSetTool) onSetTool('sticker')
              if (tool.id === 'comment' && onSetTool) onSetTool('comment')
            }}
            className={`flex items-center justify-center w-7 h-7 rounded-lg transition-colors ${
              activeTool === tool.id
                ? 'bg-white/10 text-foreground'
                : 'text-muted-foreground hover:text-foreground hover:bg-white/5'
            }`}
            title={tool.label}
          >
            <tool.icon size={14} weight={activeTool === tool.id ? 'fill' : 'thin'} />
          </button>
        ))}

        <div className="h-px bg-border my-1" />

        <button
          data-tour="assets-button"
          onClick={handleToggleHistory}
          className="flex items-center justify-center w-7 h-7 rounded-lg transition-colors text-muted-foreground hover:text-foreground hover:bg-white/5"
            title="Assets"
        >
          <ClockCounterClockwise size={14} weight="thin" />
        </button>

        {ASSET_CATEGORIES.map((cat) => (
          <button
            key={cat.id}
            onClick={() => {
              setExpanded(true)
              setExpandedCategory(cat.id)
            }}
            className={`flex items-center justify-center w-7 h-7 rounded-lg transition-colors ${
              expanded && expandedCategory === cat.id
                ? 'bg-white/10 text-foreground'
                : 'text-muted-foreground hover:text-foreground hover:bg-white/5'
            }`}
            title={cat.label}
          >
            <cat.icon size={14} weight="thin" />
          </button>
        ))}

        <div className="h-px bg-border my-1" />

        <button
          onClick={onUndo}
          disabled={!canUndo}
          className={`flex items-center justify-center w-7 h-7 rounded-lg transition-colors ${
            canUndo 
              ? 'text-muted-foreground hover:text-foreground hover:bg-white/5' 
              : 'text-muted-foreground/30 cursor-not-allowed'
          }`}
          title="Undo"
        >
          <ArrowCounterClockwise size={14} weight="thin" />
        </button>
        <button
          onClick={onRedo}
          disabled={!canRedo}
          className={`flex items-center justify-center w-7 h-7 rounded-lg transition-colors ${
            canRedo 
              ? 'text-muted-foreground hover:text-foreground hover:bg-white/5' 
              : 'text-muted-foreground/30 cursor-not-allowed'
          }`}
          title="Redo"
        >
          <ArrowClockwise size={14} weight="thin" />
        </button>
        <button
          className="flex items-center justify-center w-7 h-7 rounded-lg text-muted-foreground hover:text-foreground hover:bg-white/5 transition-colors"
          title="Settings"
        >
          <Gear size={14} weight="thin" />
        </button>
      </div>

      {/* Expanded asset category panel */}
      {expanded && !historyOpen && (
        <div className="glass rounded-xl w-72 max-h-[70vh] flex flex-col overflow-hidden">
          <div className="flex items-center justify-between px-3 py-2 border-b border-border/30">
            <span className="text-[11px] font-mono font-medium text-foreground">
              {ASSET_CATEGORIES.find(c => c.id === expandedCategory)?.label || 'Assets'}
            </span>
            <button
              onClick={() => setExpanded(false)}
              className="w-5 h-5 rounded flex items-center justify-center hover:bg-white/10 text-muted-foreground"
            >
              <X size={10} />
            </button>
          </div>

          <div className="flex gap-0.5 px-2 py-1.5 border-b border-border/30">
            {ASSET_CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                onClick={() => setExpandedCategory(cat.id)}
                className={`flex-1 flex items-center justify-center gap-1 px-2 py-1 rounded text-[9px] font-mono transition-colors ${
                  expandedCategory === cat.id
                    ? 'bg-accent/20 text-accent'
                    : 'text-muted-foreground hover:text-foreground hover:bg-white/5'
                }`}
              >
                <cat.icon size={10} weight="thin" />
              </button>
            ))}
          </div>

          <div className="px-2 py-1.5">
            <div className="flex items-center gap-2 px-2 py-1 rounded-lg bg-input border border-border/50">
              <MagnifyingGlass size={10} className="text-muted-foreground/60" />
              <input
                type="text"
                placeholder="Search..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="flex-1 bg-transparent text-[10px] font-mono text-foreground placeholder:text-muted-foreground/40 outline-none"
              />
              {search && (
                <button onClick={() => setSearch('')} className="text-muted-foreground hover:text-foreground">
                  <X size={8} />
                </button>
              )}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-2 py-1">
            {expandedCategory && (() => {
              // Map category to folder type
              const folderType = expandedCategory === 'characters' ? 'character' 
                : expandedCategory === 'props' ? 'prop'
                : expandedCategory === 'locations' ? 'location'
                : 'general'
              const categoryFolders = folders.filter(f => f.type === folderType)
              const cat = ASSET_CATEGORIES.find(c => c.id === expandedCategory)!
              
              if (categoryFolders.length === 0) {
                return (
                  <div className="flex flex-col items-center gap-2 py-6 text-center">
                    <div className="w-10 h-10 rounded-lg bg-card/50 border border-dashed border-border/50 flex items-center justify-center">
                      <cat.icon size={16} className="text-muted-foreground/40" />
                    </div>
                    <span className="text-[10px] font-mono text-muted-foreground/50">
                      No {cat.label.toLowerCase()} yet
                    </span>
                    <span className="text-[9px] text-muted-foreground/30">
                      Add via node context menu
                    </span>
                  </div>
                )
              }

              return (
                <div className="space-y-1">
                  {categoryFolders.map((folder) => {
                    const isOpen = expandedFolderId === folder.id
                    return (
                      <div key={folder.id} className="rounded-lg overflow-hidden">
                        {/* Folder row — clicking opens the expanded assets
                            panel pointed at this folder. The caret on the
                            left is a separate click target that just
                            toggles the inline preview without leaving the
                            current panel. The whole row is also draggable:
                            dropping it on the canvas spawns one reference
                            node per asset. */}
                        <div
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.setData('folder-assets', JSON.stringify({
                              folderName: folder.name,
                              assets: folder.assets.map(a => ({
                                id: a.id, r2_url: a.r2_url, type: a.type, prompt: a.prompt,
                              })),
                            }))
                            e.dataTransfer.effectAllowed = 'copy'
                          }}
                          onClick={() => openExpandedFolder(folder.id)}
                          className="w-full flex items-center gap-2 px-2 py-2 rounded-lg hover:bg-white/5 transition-colors group cursor-pointer"
                        >
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); setExpandedFolderId(isOpen ? null : folder.id) }}
                            className="shrink-0 text-muted-foreground/60 hover:text-foreground"
                            aria-label={isOpen ? 'Collapse preview' : 'Expand preview'}
                          >
                            {isOpen ? <CaretDown size={9} /> : <CaretRight size={9} />}
                          </button>
                          <div className="w-10 h-10 rounded overflow-hidden shrink-0 bg-card border border-border/30">
                            {folder.assets[0]?.r2_url ? (
                              <img src={thumbUrl(folder.assets[0].r2_url)} alt="" className="w-full h-full object-cover" loading="lazy" decoding="async" />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center">
                                <cat.icon size={14} className="text-muted-foreground/30" />
                              </div>
                            )}
                          </div>
                          <div className="flex-1 min-w-0 text-left">
                            <div className="text-[10px] text-foreground/80 truncate">{folder.name}</div>
                            <div className="text-[9px] text-muted-foreground/50">
                              {folder.assets.length} asset{folder.assets.length !== 1 ? 's' : ''}
                            </div>
                          </div>
                          {/* Edit pencil — visible on hover. Stops propagation
                              so clicking the icon doesn't also toggle expand. */}
                          <button
                            onClick={(e) => { e.stopPropagation(); setEditingFolder(folder) }}
                            className="opacity-0 group-hover:opacity-100 w-5 h-5 rounded flex items-center justify-center hover:bg-white/10 text-muted-foreground hover:text-foreground transition-opacity"
                            title="Edit folder"
                          >
                            <Tag size={10} />
                          </button>
                        </div>

                        {/* Inline asset grid (only when expanded). Each
                            thumbnail is its own drag source — drop on the
                            canvas spawns a single reference node. */}
                        {isOpen && folder.assets.length > 0 && (
                          <div className="px-2 pb-2 pt-1 grid grid-cols-3 gap-1.5">
                            {folder.assets.map((asset) => (
                              <div
                                key={asset.id}
                                draggable
                                onDragStart={(e) => {
                                  e.dataTransfer.setData('asset', JSON.stringify({
                                    id: asset.id, r2_url: asset.r2_url, type: asset.type, prompt: asset.prompt,
                                  }))
                                  e.dataTransfer.effectAllowed = 'copy'
                                }}
                                className="aspect-square rounded overflow-hidden bg-card border border-border/30 hover:border-accent/50 cursor-grab active:cursor-grabbing"
                                title={asset.prompt || 'Drag to canvas'}
                              >
                                <AssetThumb url={asset.r2_url} type={asset.type} audioIconSize={20} />
                              </div>
                            ))}
                          </div>
                        )}
                        {isOpen && folder.assets.length === 0 && (
                          <div className="px-3 pb-2 text-[10px] text-muted-foreground/40 italic">
                            No assets yet
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            })()}
          </div>

          {expandedCategory && (() => {
            const folderType: 'character' | 'prop' | 'location' | 'general' =
              expandedCategory === 'characters' ? 'character'
              : expandedCategory === 'props' ? 'prop'
              : expandedCategory === 'locations' ? 'location'
              : 'general'
            const newLabel =
              folderType === 'character' ? 'New Character'
              : folderType === 'prop' ? 'New Prop'
              : folderType === 'location' ? 'New Location'
              : 'New Folder'
            return (
              <div className="px-2 py-2 border-t border-border/30">
                <button
                  onClick={() => setCreatingFolderType(folderType)}
                  className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg bg-accent/10 hover:bg-accent/20 text-accent text-[10px] transition-colors"
                >
                  <Plus size={10} weight="bold" />
                  {newLabel}
                </button>
              </div>
            )
          })()}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*"
        onChange={handleFileSelect}
        className="hidden"
      />

      {/* Photo editor for a library image. Saves a NEW asset; the library
          refreshes through the asset-status-changed event it fires. */}
      <PhotoEditor
        open={!!editingAsset}
        url={editingAsset?.r2_url}
        label={editingAsset?.prompt?.slice(0, 60) || 'Image'}
        onClose={() => setEditingAsset(null)}
        onSaved={() => mutateAssets()}
      />
      {/* Edit folder modal */}
      {editingFolder && (
        <AddToFolderModal
          open={!!editingFolder}
          onClose={() => { setEditingFolder(null); mutateFolders() }}
          folderType={editingFolder.type}
          projectId={projectId}
          assetId=""
          assetUrl=""
          editFolder={editingFolder}
        />
      )}

      {/* Create-new folder modal, fired from the category panel's
          "+ New Character/Prop/…" buttons. defaultNew skips straight
          to the name+assets form. */}
      {creatingFolderType && (
        <AddToFolderModal
          open={!!creatingFolderType}
          onClose={() => { setCreatingFolderType(null); mutateFolders() }}
          folderType={creatingFolderType}
          projectId={projectId}
          assetId=""
          assetUrl=""
          defaultNew
        />
      )}
    </div>
  )
}
