/* Browser-only request handlers for the static SPITE app. */
const stores = ['projects', 'assets', 'folders', 'media']
let database

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('spite-local', 1)
    request.onupgradeneeded = () => {
      for (const store of stores) request.result.createObjectStore(store)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }).catch((error) => {
    database = undefined
    throw error
  })
  return database
}

function read(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function transaction(names, mode, action) {
  const db = await openDatabase()
  const tx = db.transaction(names, mode)
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = resolve
    tx.onabort = () => reject(tx.error || new Error('Local storage transaction aborted'))
  })
  const tables = Object.fromEntries(names.map((name) => [name, tx.objectStore(name)]))
  const result = Promise.resolve().then(() => action(tables)).catch((error) => {
    try { tx.abort() } catch {}
    throw error
  })
  const [value] = await Promise.all([result, done])
  return value
}

const json = (body, status = 200) => Response.json(body, { status })
const success = () => json({ success: true })
const missing = () => json({ error: 'Item not found on this device' }, 404)
const newest = (a, b) => (b.updatedat || b.created_at).localeCompare(a.updatedat || a.created_at)
const emptyCanvas = () => ({ nodes: [], edges: [], scenes: [], activeSceneId: null })
const mediaPath = '/api/local-media/'

function updateCanvas(projects, project, canvas) {
  const first = canvas.nodes.find((node) => node.data?.outputUrl || node.data?.thumbnail || node.data?.assetUrl)
  const thumbnail = first?.data.outputUrl || first?.data.thumbnail || first?.data.assetUrl
  projects.put({ ...project, canvas, updatedat: new Date().toISOString(), thumbnail }, project.id)
}

self.addEventListener('message', (event) => {
  const { type, projectId, canvas } = event.data || {}
  if (type !== 'save-canvas' || !projectId || !Array.isArray(canvas?.nodes) || !Array.isArray(canvas?.edges)) return
  event.waitUntil(transaction(['projects'], 'readwrite', async ({ projects }) => {
    const project = await read(projects.get(projectId))
    if (project) updateCanvas(projects, project, canvas)
  }))
})

function urlPathHasProjectAssets(request) {
  return new URL(request.url).pathname.startsWith('/api/projects/')
}

function assetRecord(url, data) {
  const created = new Date().toISOString()
  return {
    id: crypto.randomUUID(), url, r2_url: url,
    project_id: data.projectId, projectid: data.projectId,
    filename: data.filename, name: data.filename || data.prompt || 'Asset',
    type: data.type || 'image', category: data.category || 'general',
    prompt: data.prompt || null, model: data.model || null,
    created_at: created, createdat: created, tags: [], refs: [],
    is_upload: !data.model, used_in_canvas: false,
  }
}

async function projectsRequest(request, id, section, action) {
  const method = request.method
  if (section === 'assets' && action === 'upload' && method === 'POST') {
    const form = await request.formData()
    const file = form.get('file')
    if (!(file instanceof Blob)) return json({ error: 'File required' }, 400)
    const key = crypto.randomUUID()
    const asset = assetRecord(mediaPath + key, {
      projectId: id, filename: form.get('name') || file.name, type: file.type.split('/')[0],
      category: form.get('category'),
    })
    asset.library = true
    return transaction(['projects', 'assets', 'media'], 'readwrite', async ({ projects, assets, media }) => {
      if (!await read(projects.get(id))) return missing()
      media.put(file, key)
      assets.put(asset, asset.id)
      return json(asset, 201)
    })
  }
  if (section === 'assets') return assetsRequest(request, id, action)
  const body = ['POST', 'PATCH', 'PUT'].includes(method)
    ? await request.text().then((value) => value ? JSON.parse(value) : {}) : {}
  return transaction(['projects', 'assets', 'folders'], method === 'GET' ? 'readonly' : 'readwrite',
    async ({ projects, assets, folders }) => {
      if (!id && method === 'GET') return json((await read(projects.getAll())).sort(newest).map(({ canvas, ...project }) => project))
      const now = new Date().toISOString()
      if (!id && method === 'POST') {
        if (!body.name?.trim()) return json({ error: 'Project name required' }, 400)
        const project = {
          id: crypto.randomUUID(), name: body.name.trim(), description: body.description || '',
          origin: body.origin || 'canvas', createdat: now, updatedat: now, canvas: emptyCanvas(),
        }
        projects.put(project, project.id)
        return json(project, 201)
      }
      const project = await read(projects.get(id))
      if (!project) return missing()
      if (section === 'canvas' && !action) {
        if (method === 'GET') return json(project.canvas)
        if (!Array.isArray(body.nodes) || !Array.isArray(body.edges)) return json({ error: 'Invalid canvas' }, 400)
        updateCanvas(projects, project, body)
        return success()
      }
      if (section === 'duplicate' && method === 'POST') {
        const copy = { ...project, id: crypto.randomUUID(), name: project.name + ' (copy)', createdat: now, updatedat: now }
        const ids = new Map()
        for (const asset of await read(assets.getAll())) {
          if (asset.project_id !== id) continue
          const assetId = crypto.randomUUID()
          ids.set(asset.id, assetId)
          assets.put({ ...asset, id: assetId, project_id: copy.id, projectid: copy.id }, assetId)
        }
        const folderIds = new Map()
        const projectFolders = (await read(folders.getAll())).filter((folder) => folder.project_id === id)
        for (const folder of projectFolders) {
          const folderId = crypto.randomUUID()
          folderIds.set(folder.id, folderId)
          folders.put({ ...folder, id: folderId, project_id: copy.id, assetIds: folder.assetIds.map((assetId) => ids.get(assetId)).filter(Boolean) }, folderId)
        }
        copy.canvas.nodes = copy.canvas.nodes.map((node) => ({
          ...node, data: { ...node.data, projectId: copy.id,
            ...(ids.has(node.data?.assetId) ? { assetId: ids.get(node.data.assetId) } : {}),
            ...(folderIds.has(node.data?.folderId) ? { folderId: folderIds.get(node.data.folderId) } : {}),
          },
        }))
        projects.put(copy, copy.id)
        return json(copy, 201)
      }
      if (method === 'GET') return json(project)
      if (method === 'DELETE') {
        projects.delete(id)
        for (const asset of await read(assets.getAll())) if (asset.project_id === id) assets.delete(asset.id)
        for (const folder of await read(folders.getAll())) if (folder.project_id === id) folders.delete(folder.id)
        return success()
      }
      projects.put({ ...project, name: body.name?.trim() || project.name,
        description: body.description ?? project.description, updatedat: now }, id)
      return success()
    })
}

async function assetsRequest(request, projectId, id, query = new URL(request.url).searchParams) {
  const method = request.method
  const body = method === 'GET' ? {} : await request.text().then((value) => value ? JSON.parse(value) : {})
  return transaction(['assets'], method === 'GET' ? 'readonly' : 'readwrite', async ({ assets }) => {
    const list = (await read(assets.getAll())).filter((asset) => !projectId || asset.project_id === projectId)
    const url = query.get('url') || body.url
    const match = (id === 'by-url' || (method === 'PATCH' && !id)) ? list.find((asset) => asset.r2_url === url)
      : list.find((asset) => asset.id === (body.assetId || body.id || id))
    if (method === 'GET') {
      if (id === 'by-url') return json({ id: match?.id ?? null })
      return json(list.filter((asset) => !projectId || urlPathHasProjectAssets(request) === Boolean(asset.library)).sort(newest))
    }
    if (method === 'POST' && !id && !body.assetId) {
      const existing = list.find((asset) => asset.project_id === body.projectId && asset.r2_url === body.url)
      if (existing) return json({ success: true, id: existing.id })
      if (!body.url || !body.projectId) return json({ error: 'URL and project required' }, 400)
      const asset = assetRecord(body.url, body)
      assets.put(asset, asset.id)
      return json({ success: true, id: asset.id })
    }
    if (!match) return missing()
    if (method === 'DELETE') {
      if (match.used_in_canvas && !projectId) return json({ error: 'Asset is in use on the canvas' }, 403)
      assets.delete(match.id)
    } else {
      for (const key of ['used_in_canvas', 'recovered', 'refs', 'tags']) {
        if (key in body) match[key] = body[key]
      }
      assets.put(match, match.id)
      if (projectId) return json(match)
    }
    return success()
  })
}

async function foldersRequest(request, id, query) {
  const method = request.method
  const body = ['POST', 'PATCH', 'PUT'].includes(method) ? await request.json() : {}
  return transaction(['folders', 'assets'], method === 'GET' ? 'readonly' : 'readwrite', async ({ folders, assets }) => {
    if (method === 'GET') {
      const byId = new Map((await read(assets.getAll())).map((asset) => [asset.id, asset]))
      const expand = ({ assetIds, ...folder }) => ({ ...folder, assets: assetIds.map((key) => byId.get(key)).filter(Boolean) })
      if (id) {
        const folder = await read(folders.get(id))
        return folder ? json(expand(folder)) : missing()
      }
      return json((await read(folders.getAll())).filter((folder) =>
        folder.project_id === query.get('projectId') && (!query.has('type') || query.get('type') === folder.type)
      ).map(expand))
    }
    if (!id && method === 'POST') {
      const folder = {
        id: crypto.randomUUID(), name: body.name, description: body.description || '',
        type: body.type, project_id: body.projectId, assetIds: [...new Set(body.assetIds || [])],
        created_at: new Date().toISOString(),
      }
      folders.put(folder, folder.id)
      return json({ success: true, id: folder.id })
    }
    const folder = await read(folders.get(id))
    if (!folder) return missing()
    if (method === 'DELETE') folders.delete(id)
    else {
      const assetIds = new Set(body.setAssetIds || folder.assetIds)
      for (const key of body.addAssetIds || []) assetIds.add(key)
      for (const key of body.removeAssetIds || []) assetIds.delete(key)
      folders.put({ ...folder, name: body.name ?? folder.name, description: body.description ?? folder.description, assetIds: [...assetIds] }, id)
    }
    return success()
  })
}

async function mediaRequest(request, key) {
  if (request.method === 'PUT') {
    const blob = await request.blob()
    return transaction(['media'], 'readwrite', ({ media }) => {
      media.put(blob, key)
      return success()
    })
  }
  const blob = await transaction(['media'], 'readonly', ({ media }) => read(media.get(key)))
  if (!blob) return missing()
  const headers = { 'Content-Type': blob.type || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'" }
  const range = request.headers.get('Range')
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    const start = match?.[1] ? Number(match[1]) : Math.max(0, blob.size - Number(match?.[2]))
    const end = match?.[1] && match[2] ? Math.min(blob.size - 1, Number(match[2])) : blob.size - 1
    if (!match || (!match[1] && !match[2]) || start > end || start >= blob.size) {
      return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + blob.size } })
    }
    return new Response(blob.slice(start, end + 1), {
      status: 206, headers: { ...headers, 'Content-Range': 'bytes ' + start + '-' + end + '/' + blob.size, 'Content-Length': String(end - start + 1) },
    })
  }
  return new Response(request.method === 'HEAD' ? null : blob, { headers: { ...headers, 'Content-Length': String(blob.size) } })
}

async function route(request, url) {
  const [, , resource, id, section, action] = url.pathname.split('/')
  switch (resource) {
    case 'projects': return projectsRequest(request, id, section, action)
    case 'assets': return assetsRequest(request, url.searchParams.get('projectId'), id)
    case 'folders': return foldersRequest(request, id, url.searchParams)
    case 'local-media': return mediaRequest(request, id)
    case 'r2-image': return mediaRequest(request, id)
    case 'r2-presign': {
      const key = crypto.randomUUID()
      return json({ key, proxyUrl: mediaPath + key, presignedUrl: mediaPath + key })
    }
    case 'r2-upload': {
      const file = (await request.formData()).get('file')
      if (!(file instanceof Blob)) return json({ error: 'File required' }, 400)
      const key = crypto.randomUUID()
      return transaction(['media'], 'readwrite', ({ media }) => {
        media.put(file, key)
        return json({ url: mediaPath + key })
      })
    }
    case 'settings':
      if (id === 'clear-data' && request.method === 'DELETE') {
        return transaction(stores, 'readwrite', (tables) => {
          for (const table of Object.values(tables)) table.clear()
          return success()
        })
      }
      break
  }
  return json({ error: 'Unavailable in the local web app' }, 404)
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) {
    event.respondWith(route(event.request, url).catch((error) => {
      console.error('SPITE local storage:', error)
      return json({ error: error.name === 'QuotaExceededError' ? 'Browser storage is full' : 'Local operation failed' }, 500)
    }))
  }
})
