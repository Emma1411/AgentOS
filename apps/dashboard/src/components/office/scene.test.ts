import * as THREE from 'three'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Room } from '../../interfaces/office'
import { createOffice } from './scene'

const mocks = vi.hoisted(() => ({
  renderers: [] as Array<{
    domElement: HTMLCanvasElement
    setPixelRatio: ReturnType<typeof vi.fn>
    setClearColor: ReturnType<typeof vi.fn>
    setSize: ReturnType<typeof vi.fn>
    setAnimationLoop: ReturnType<typeof vi.fn>
    render: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
    loop: ((time: number) => void) | null
  }>,
  controls: [] as Array<{ update: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; maxPolarAngle: number }>,
  rays: [] as Array<{ setFromCamera: ReturnType<typeof vi.fn>; intersectObjects: ReturnType<typeof vi.fn> }>,
}))

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>()
  return {
    ...actual,
    WebGLRenderer: class {
      domElement = document.createElement('canvas')
      setPixelRatio = vi.fn()
      setClearColor = vi.fn()
      setSize = vi.fn()
      render = vi.fn()
      dispose = vi.fn()
      loop: ((time: number) => void) | null = null
      setAnimationLoop = vi.fn((loop: ((time: number) => void) | null) => { this.loop = loop })
      constructor() { mocks.renderers.push(this) }
    },
    Raycaster: class {
      setFromCamera = vi.fn()
      intersectObjects = vi.fn(() => [])
      constructor() { mocks.rays.push(this) }
    },
  }
})

vi.mock('three/examples/jsm/controls/OrbitControls.js', () => ({
  OrbitControls: class {
    update = vi.fn()
    dispose = vi.fn()
    maxPolarAngle = 0
    constructor() { mocks.controls.push(this) }
  },
}))

const rooms: Room[] = [
  { id: 'dev', name: 'Développement', seats: [
    { id: 'alice', name: 'Alice avec un nom très long', status: 'running', role: 'Dev' },
    { id: 'bob', name: 'Bob', status: 'paused', role: '' },
    { id: 'eve', name: 'Eve', status: 'error', role: '' },
  ] },
  { id: 'rest', name: 'Repos', seats: [{ id: 'leo', name: 'Léo', status: 'idle', role: '' }] },
  { id: 'empty', name: 'Vide', seats: [] },
]

let host: HTMLDivElement
let resize: ResizeObserverCallback
let disconnect: ReturnType<typeof vi.fn>
let fillText: ReturnType<typeof vi.fn>

beforeEach(() => {
  mocks.renderers.length = 0
  mocks.controls.length = 0
  mocks.rays.length = 0
  host = document.createElement('div')
  Object.defineProperties(host, { clientWidth: { configurable: true, value: 800 }, clientHeight: { configurable: true, value: 400 } })
  document.body.append(host)
  disconnect = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { resize = callback }
    observe = vi.fn()
    disconnect = disconnect
  })
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
  vi.stubGlobal('devicePixelRatio', 3)
  fillText = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect: vi.fn(), fillText } as unknown as CanvasRenderingContext2D)
})

afterEach(() => {
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function rendered() {
  const renderer = mocks.renderers[0]
  renderer.loop?.(0)
  const [scene, camera] = renderer.render.mock.lastCall as [THREE.Scene, THREE.OrthographicCamera]
  return { renderer, scene, camera, world: scene.children.find((child) => child instanceof THREE.Group) as THREE.Group }
}

function pointer(canvas: HTMLCanvasElement, type: string, x: number, y: number) {
  canvas.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true }))
}

describe('createOffice', () => {
  it('construit les pièces, les postes et les étiquettes, puis adapte le cadrage', () => {
    const office = createOffice(host, vi.fn())
    const renderer = mocks.renderers[0]
    expect(renderer.setPixelRatio).toHaveBeenCalledWith(2)
    expect(renderer.setClearColor).toHaveBeenCalledWith(0xf5f8fd)
    expect(host).toContainElement(renderer.domElement)
    expect(mocks.controls[0].maxPolarAngle).toBeCloseTo(Math.PI / 2.4)

    office.update(rooms, 'alice')
    const { world, camera } = rendered()
    expect(world.children).toHaveLength(3)
    expect(world.children.map((room) => [room.position.x, room.position.z])).toEqual([[-4.3, -3.3], [4.3, -3.3], [-4.3, 3.3]])
    expect([camera.left, camera.right, camera.top, camera.bottom]).toEqual([-20, 20, 10, -10])
    expect(renderer.setSize).toHaveBeenLastCalledWith(800, 400)
    expect(fillText).toHaveBeenCalledWith('Alice avec un nom très long'.slice(0, 22), 256, 62)
    expect(fillText).toHaveBeenCalledWith('Développement · 3', 256, 62)

    const dev = world.children[0]
    const rest = world.children[1]
    expect(((dev.children[0] as THREE.Mesh).material as THREE.MeshLambertMaterial).color.getHex()).toBe(0xe4ecfa)
    expect(((rest.children[0] as THREE.Mesh).material as THREE.MeshLambertMaterial).color.getHex()).toBe(0xdcefe4)
    const alice = dev.children[4] as THREE.Group
    const bob = dev.children[5] as THREE.Group
    const leo = rest.children[4] as THREE.Group
    expect(alice.children).toHaveLength(5)
    expect(leo.children).toHaveLength(3)
    const selectedRing = alice.children[0] as THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>
    const otherRing = bob.children[0] as THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>
    expect(selectedRing.geometry.parameters.tube).toBe(0.12)
    expect(selectedRing.material.color.getHex()).toBe(0x1757e5)
    expect(otherRing.geometry.parameters.tube).toBe(0.05)
    expect(otherRing.material.color.getHex()).toBe(0xd98a0b)
    alice.traverse((node) => expect(node.userData.agentId).toBe('alice'))
    const screen = alice.children[3] as THREE.Mesh<THREE.BoxGeometry, THREE.MeshLambertMaterial>
    const pausedScreen = bob.children[3] as THREE.Mesh<THREE.BoxGeometry, THREE.MeshLambertMaterial>
    expect(screen.material.color.getHex()).toBe(0x0ba5d9)
    expect(pausedScreen.material.color.getHex()).toBe(0x52627f)

    const updates = mocks.controls[0].update.mock.calls.length
    office.update(rooms, 'bob')
    expect(mocks.controls[0].update).toHaveBeenCalledTimes(updates)
    office.update([rooms[0]])
    expect(mocks.controls[0].update).toHaveBeenCalledTimes(updates + 1)
    expect(world.children[0].position.x).toBe(0)
    expect([camera.left, camera.right, camera.top, camera.bottom]).toEqual([-12, 12, 6, -6])
    office.dispose()
  })

  it('ignore les dimensions nulles, recadre au redimensionnement et anime seulement les agents actifs', () => {
    const office = createOffice(host, vi.fn())
    const renderer = mocks.renderers[0]
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 0 })
    office.update([rooms[0]])
    expect(renderer.setSize).not.toHaveBeenCalled()
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 600 })
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 0 })
    resize([], {} as ResizeObserver)
    expect(renderer.setSize).not.toHaveBeenCalled()
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 300 })
    resize([], {} as ResizeObserver)
    expect(renderer.setSize).toHaveBeenCalledWith(600, 300)
    const { world } = rendered()
    const activeBody = world.children[0].children[4].children[1]
    const pausedBody = world.children[0].children[5].children[1]
    renderer.loop?.(Math.PI * 110)
    expect(activeBody.position.y).toBeCloseTo(0.08)
    expect(pausedBody.position.y).toBe(0)
    expect(renderer.render).toHaveBeenCalled()
    office.dispose()
  })

  it('respecte la réduction des animations', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))
    const office = createOffice(host, vi.fn())
    office.update([rooms[0]])
    const { world, renderer } = rendered()
    renderer.loop?.(Math.PI * 110)
    expect(world.children[0].children[4].children[1].position.y).toBe(0)
    expect(mocks.controls[0].update).toHaveBeenCalled()
    office.dispose()
  })

  it('répartit les effectifs importants et cesse d’animer les agents retirés', () => {
    const office = createOffice(host, vi.fn())
    const dense: Room = {
      id: 'dense', name: 'Équipe',
      seats: Array.from({ length: 10 }, (_, index) => ({ id: `${index}`, name: `Agent ${index}`, status: index === 0 ? 'running' : 'idle', role: '' })),
    }
    office.update([dense])
    const { world, renderer } = rendered()
    const group = world.children[0]
    expect(group.children).toHaveLength(14)
    expect(group.children[4].position.x).toBe(-3)
    expect(group.children[4].position.z).toBe(-2)
    expect(group.children[8].position.x).toBe(-3)
    expect(group.children[8].position.z).toBe(0)
    const removedBody = group.children[4].children[1]
    office.update([])
    expect(world.children).toHaveLength(0)
    renderer.loop?.(Math.PI * 110)
    expect(removedBody.position.y).toBe(0)
    office.dispose()
  })

  it('sélectionne uniquement une intersection associée à un agent après un clic, pas après un glissement', () => {
    const select = vi.fn()
    const office = createOffice(host, select)
    office.update([rooms[0]])
    const { world, renderer, camera } = rendered()
    vi.spyOn(renderer.domElement, 'getBoundingClientRect').mockReturnValue({ left: 10, top: 20, width: 200, height: 100 } as DOMRect)
    const ray = mocks.rays[0]
    ray.intersectObjects.mockReturnValue([{ object: new THREE.Object3D() }, { object: world.children[0].children[4].children[0] }])
    pointer(renderer.domElement, 'pointerdown', 110, 70)
    pointer(renderer.domElement, 'pointerup', 110, 70)
    expect(ray.setFromCamera).toHaveBeenCalledWith(expect.objectContaining({ x: 0, y: 0 }), camera)
    expect(ray.intersectObjects).toHaveBeenCalledWith(world.children, true)
    expect(select).toHaveBeenCalledExactlyOnceWith('alice')
    pointer(renderer.domElement, 'pointerdown', 110, 70)
    pointer(renderer.domElement, 'pointerup', 120, 70)
    expect(ray.intersectObjects).toHaveBeenCalledTimes(1)
    ray.intersectObjects.mockReturnValue([{ object: new THREE.Object3D() }])
    pointer(renderer.domElement, 'pointerdown', 110, 70)
    pointer(renderer.domElement, 'pointerup', 113, 74)
    expect(ray.intersectObjects).toHaveBeenCalledTimes(2)
    expect(select).toHaveBeenCalledTimes(1)
    office.dispose()
  })

  it('libère géométries, matériaux et textures lors des mises à jour et de la destruction', () => {
    const office = createOffice(host, vi.fn())
    office.update([rooms[0]])
    const { world, renderer } = rendered()
    const oldMesh = world.children[0].children[0] as THREE.Mesh
    const oldSprite = world.children[0].children[3] as THREE.Sprite
    const geometryDispose = vi.spyOn(oldMesh.geometry, 'dispose')
    const materialDispose = vi.spyOn(oldMesh.material as THREE.Material, 'dispose')
    const spriteDispose = vi.spyOn(oldSprite.material, 'dispose')
    const textureDispose = vi.spyOn(oldSprite.material.map!, 'dispose')
    office.update([rooms[1]])
    expect(geometryDispose).toHaveBeenCalledOnce()
    expect(materialDispose).toHaveBeenCalledOnce()
    expect(spriteDispose).toHaveBeenCalledOnce()
    expect(textureDispose).toHaveBeenCalledOnce()
    const lastMesh = world.children[0].children[0] as THREE.Mesh
    const lastDispose = vi.spyOn(lastMesh.geometry, 'dispose')
    office.dispose()
    expect(lastDispose).toHaveBeenCalledOnce()
    expect(world.children).toHaveLength(0)
    expect(renderer.setAnimationLoop).toHaveBeenLastCalledWith(null)
    expect(disconnect).toHaveBeenCalledOnce()
    expect(mocks.controls[0].dispose).toHaveBeenCalledOnce()
    expect(renderer.dispose).toHaveBeenCalledOnce()
    expect(renderer.domElement).not.toBeInTheDocument()
  })
})