import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'

// Draws one 3D model into one canvas. Loaded on demand (three.js is large):
// import it only through model-viewer.tsx.
//
// Two ways to draw. A big viewer owns its renderer. The small ones on a board
// share a single hidden renderer and copy its picture over, because a browser
// allows only about sixteen WebGL contexts and kills the oldest beyond that.
// Nothing is drawn unless something moved.

export type ViewMode = 'textured' | 'colour' | 'solid' | 'wireframe' | 'normals'
export type Side = 'start' | 'front' | 'back' | 'left' | 'right' | 'top'

export interface ModelStats { triangles: number; vertices: number; textures: number; textureSize: number }

const SIDES: Record<Side, [number, number, number]> = {
  start: [0.45, 0.28, 1],
  front: [0, 0, 1],
  back: [0, 0, -1],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  top: [0, 1, 0.0001],
}
const FOV = 32
const SOLID = 0x8a8d91
const DISTANCE = 1.12 / Math.sin(THREE.MathUtils.degToRad(FOV / 2)) // the model is scaled to radius 1

function makeRenderer(canvas?: HTMLCanvasElement): THREE.WebGLRenderer {
  const r = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
  r.toneMapping = THREE.NeutralToneMapping
  return r
}

function makeEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer)
  const texture = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
  pmrem.dispose()
  return texture
}

let shared: { renderer: THREE.WebGLRenderer; environment: THREE.Texture } | null = null
const smallStages = new Set<ModelStage>()

function sharedRenderer() {
  if (!shared) {
    const renderer = makeRenderer()
    shared = { renderer, environment: makeEnvironment(renderer) }
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      shared!.environment = makeEnvironment(renderer)
      for (const s of smallStages) s.useEnvironment(shared!.environment)
    })
  }
  return shared
}

const eachMesh = (root: THREE.Object3D, fn: (m: THREE.Mesh) => void) =>
  root.traverse((o) => { if ((o as THREE.Mesh).isMesh) fn(o as THREE.Mesh) })
const materialsOf = (m: THREE.Mesh) => (Array.isArray(m.material) ? m.material : [m.material])
const texturesOf = (m: THREE.Material) =>
  Object.values(m).filter((v): v is THREE.Texture => !!(v as THREE.Texture | null)?.isTexture)

export async function loadModel(url: string, onProgress?: (part: number) => void): Promise<THREE.Object3D> {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)
  const gltf = await loader.loadAsync(url, (e) => { if (e.total) onProgress?.(e.loaded / e.total) })
  return gltf.scene
}

export function disposeModel(root: THREE.Object3D): void {
  eachMesh(root, (m) => {
    m.geometry.dispose()
    for (const mat of materialsOf(m)) {
      for (const t of texturesOf(mat)) { (t.image as ImageBitmap | undefined)?.close?.(); t.dispose() }
      mat.dispose()
    }
  })
}

// Light copies on the board, shared by every node that shows the same model
// and kept for a while after the last one scrolls away.
const lights = new Map<string, { model: Promise<THREE.Object3D>; users: number; timer?: ReturnType<typeof setTimeout> }>()

export function borrowModel(url: string): { model: Promise<THREE.Object3D>; release: () => void } {
  let entry = lights.get(url)
  if (!entry) {
    entry = { model: loadModel(url), users: 0 }
    lights.set(url, entry)
    entry.model.catch(() => lights.delete(url))
  }
  const held = entry
  clearTimeout(held.timer)
  held.users++
  let released = false
  return {
    model: held.model,
    release: () => {
      if (released) return
      released = true
      if (--held.users > 0) return
      held.timer = setTimeout(() => {
        if (lights.get(url) === held) lights.delete(url)
        held.model.then(disposeModel, () => {})
      }, 60_000)
    },
  }
}

export class ModelStage {
  private scene = new THREE.Scene()
  private camera = new THREE.PerspectiveCamera(FOV, 1, 0.01, 100)
  private controls: OrbitControls
  private own: THREE.WebGLRenderer | null = null
  private flat: CanvasRenderingContext2D | null = null
  private holder = new THREE.Group()
  private model: THREE.Object3D | null = null
  private originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>()
  private overlays: THREE.Mesh[] = []
  private made: THREE.Material[] = []
  private triangles = 0
  private grid: THREE.GridHelper | null = null
  private mode: ViewMode = 'textured'
  private frame = 0
  private last = 0
  private gone = false
  private resizer: ResizeObserver

  constructor(private canvas: HTMLCanvasElement, private small: boolean) {
    if (small) {
      this.flat = canvas.getContext('2d')
      this.scene.environment = sharedRenderer().environment
      smallStages.add(this)
    } else {
      this.own = makeRenderer(canvas)
      this.scene.environment = makeEnvironment(this.own)
      canvas.addEventListener('webglcontextrestored', this.restored)
    }
    this.scene.add(this.holder)
    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = !small
    // On a board the wheel zooms the board and the right button is its menu.
    this.controls.enableZoom = !small
    this.controls.enablePan = !small
    this.controls.minDistance = 0.2
    this.controls.maxDistance = 20
    this.controls.autoRotateSpeed = 1.6
    this.look('start')
    this.controls.addEventListener('change', this.invalidate)
    this.resizer = new ResizeObserver(this.invalidate)
    this.resizer.observe(canvas)
  }

  private restored = () => { if (this.own) this.useEnvironment(makeEnvironment(this.own)) }

  useEnvironment(texture: THREE.Texture) {
    this.scene.environment = texture
    this.invalidate()
  }

  /** Shows a model, keeping the camera where it is. The caller disposes models. */
  show(model: THREE.Object3D): ModelStats {
    const mode = this.mode
    this.setMode('textured')
    this.holder.clear()
    this.originals.clear()
    this.model = model
    const box = new THREE.Box3().setFromObject(model)
    const sphere = box.getBoundingSphere(new THREE.Sphere())
    const scale = 1 / (sphere.radius || 1)
    this.holder.scale.setScalar(scale)
    this.holder.position.copy(sphere.center).multiplyScalar(-scale)
    this.holder.add(model)
    if (this.grid) this.grid.position.y = this.floor()

    const stats: ModelStats = { triangles: 0, vertices: 0, textures: 0, textureSize: 0 }
    const textures = new Set<THREE.Texture>()
    eachMesh(model, (m) => {
      this.originals.set(m, m.material)
      const points = m.geometry.attributes.position?.count ?? 0
      stats.vertices += points
      stats.triangles += (m.geometry.index?.count ?? points) / 3
      for (const mat of materialsOf(m)) for (const t of texturesOf(mat)) textures.add(t)
    })
    this.triangles = stats.triangles
    stats.textures = textures.size
    for (const t of textures) stats.textureSize = Math.max(stats.textureSize, (t.image as { width?: number } | undefined)?.width ?? 0)
    this.setMode(mode)
    return stats
  }

  private floor() {
    this.holder.updateMatrixWorld(true)
    return new THREE.Box3().setFromObject(this.holder).min.y
  }

  setMode(mode: ViewMode) {
    this.mode = mode
    for (const o of this.overlays) o.removeFromParent()
    for (const m of this.made) m.dispose()
    this.overlays = []
    this.made = []
    const make = <T extends THREE.Material>(m: T): T => { this.made.push(m); return m }
    for (const [mesh, original] of this.originals) {
      // Without stored normals the light has to be worked out per polygon.
      const flatShading = !mesh.geometry.attributes.normal
      if (mode === 'textured') mesh.material = original
      else if (mode === 'solid') mesh.material = make(new THREE.MeshStandardMaterial({ color: SOLID, roughness: 0.62, metalness: 0, flatShading, side: THREE.DoubleSide }))
      else if (mode === 'normals') mesh.material = make(new THREE.MeshNormalMaterial({ flatShading, side: THREE.DoubleSide }))
      else if (mode === 'colour') {
        const plain = (m: THREE.Material) => {
          const s = m as THREE.MeshStandardMaterial
          return make(new THREE.MeshBasicMaterial({ map: s.map ?? null, color: s.color ?? 0xffffff, vertexColors: s.vertexColors, side: s.side, toneMapped: false }))
        }
        mesh.material = Array.isArray(original) ? original.map(plain) : plain(original)
      } else {
        // A dark body hides the lines at the back.
        mesh.material = make(new THREE.MeshStandardMaterial({ color: 0x2b3138, roughness: 0.8, metalness: 0, flatShading, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, side: THREE.DoubleSide }))
        const lines = new THREE.Mesh(mesh.geometry, make(new THREE.MeshBasicMaterial({ color: 0xa9cbe0, wireframe: true, transparent: true, depthWrite: false, toneMapped: false })))
        mesh.add(lines)
        this.overlays.push(lines)
      }
    }
    this.invalidate()
  }

  look(side: Side) {
    this.controls.target.set(0, 0, 0)
    this.camera.position.set(...SIDES[side]).normalize().multiplyScalar(DISTANCE)
    this.controls.update()
    this.invalidate()
  }

  setSpin(on: boolean) { this.controls.autoRotate = on; this.invalidate() }

  /** Turns the light around the model; 0-360. */
  setLight(degrees: number) { this.scene.environmentRotation.y = THREE.MathUtils.degToRad(degrees); this.invalidate() }

  setGrid(on: boolean) {
    if (this.grid) { this.scene.remove(this.grid); this.grid.dispose(); this.grid = null }
    if (on) {
      this.grid = new THREE.GridHelper(4, 20, 0x6b8fa8, 0x3a444f)
      this.grid.position.y = this.floor()
      this.scene.add(this.grid)
    }
    this.invalidate()
  }

  invalidate = () => {
    if (!this.frame && !this.gone) this.frame = requestAnimationFrame(this.draw)
  }

  private draw = (now: number) => {
    this.frame = 0
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight
    if (this.gone || !w || !h) return
    const ratio = Math.min(2, Math.max(this.small ? 1.5 : 1, window.devicePixelRatio || 1))
    const pw = Math.round(w * ratio), ph = Math.round(h * ratio)
    const step = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0.016
    this.last = this.controls.autoRotate ? now : 0
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
    // Fires 'change', which asks for the next frame, for as long as it moves.
    this.controls.update(step)
    if (this.overlays.length) this.fadeLines(ph)
    if (this.own) {
      if (this.canvas.width !== pw || this.canvas.height !== ph) this.own.setSize(pw, ph, false)
      this.own.render(this.scene, this.camera)
    } else if (this.flat) {
      const { renderer } = sharedRenderer()
      const source = renderer.domElement
      if (source.width < pw || source.height < ph) renderer.setSize(Math.max(source.width, pw), Math.max(source.height, ph), false)
      renderer.setViewport(0, 0, pw, ph)
      renderer.setScissor(0, 0, pw, ph)
      renderer.setScissorTest(true)
      renderer.render(this.scene, this.camera)
      if (this.canvas.width !== pw || this.canvas.height !== ph) { this.canvas.width = pw; this.canvas.height = ph }
      this.flat.clearRect(0, 0, pw, ph)
      this.flat.drawImage(source, 0, source.height - ph, pw, ph, 0, 0, pw, ph)
    }
    if (this.controls.autoRotate) this.invalidate()
  }

  /**
   * Half a million polygons drawn as full lines is one flat colour. Lines get
   * fainter as polygons get smaller on screen, and come up when zooming in.
   */
  private fadeLines(height: number) {
    const edge = Math.sqrt(29 / Math.max(1, this.triangles)) // on a model of radius 1
    const distance = Math.max(0.1, this.camera.position.distanceTo(this.controls.target) - 0.5)
    const pixels = (edge * height) / (2 * distance * Math.tan(THREE.MathUtils.degToRad(FOV / 2)))
    const opacity = THREE.MathUtils.clamp(pixels / 18, 0.05, 0.7)
    for (const o of this.overlays) (o.material as THREE.Material).opacity = opacity
  }

  dispose() {
    this.gone = true
    cancelAnimationFrame(this.frame)
    this.setMode('textured')
    this.setGrid(false)
    this.holder.clear()
    this.resizer.disconnect()
    this.controls.dispose()
    smallStages.delete(this)
    if (this.own) {
      this.canvas.removeEventListener('webglcontextrestored', this.restored)
      this.scene.environment?.dispose()
      this.own.dispose()
      this.own.forceContextLoss()
    }
  }
}
