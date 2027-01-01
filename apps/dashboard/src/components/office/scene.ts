import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { Room, Status } from '../../interfaces/office'

const COLORS: Record<Status, number> = { running: 0x0ba5d9, paused: 0xd98a0b, error: 0xc62828, idle: 0x2e9e5b }
const W = 8
const D = 6

function box(w: number, h: number, d: number, color: number, x: number, y: number, z: number) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color }))
  mesh.position.set(x, y, z)
  return mesh
}

function label(text: string) {
  const canvas = document.createElement('canvas')
  canvas.width = 512
  canvas.height = 96
  const context = canvas.getContext('2d')!
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, 512, 96)
  context.fillStyle = '#0b2a6b'
  context.font = '600 42px sans-serif'
  context.textAlign = 'center'
  context.fillText(text.slice(0, 22), 256, 62)
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthTest: false }))
  sprite.scale.set(2.6, 0.5, 1)
  return sprite
}

export function createOffice(host: HTMLElement, onSelect: (id: string) => void) {
  const renderer = new THREE.WebGLRenderer({ antialias: true })
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  renderer.setClearColor(0xf5f8fd)
  host.append(renderer.domElement)
  const scene = new THREE.Scene()
  scene.add(new THREE.HemisphereLight(0xffffff, 0xb8c7e0, 2.6))
  const camera = new THREE.OrthographicCamera()
  camera.position.set(20, 18, 20)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.maxPolarAngle = Math.PI / 2.4
  const world = new THREE.Group()
  scene.add(world)
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches
  let workers: THREE.Group[] = []
  let framed = 0

  const clear = () => {
    world.traverse((node) => {
      if (node instanceof THREE.Mesh) node.geometry.dispose()
      if (node instanceof THREE.Mesh || node instanceof THREE.Sprite) {
        const material = node.material as THREE.MeshLambertMaterial
        material.map?.dispose()
        material.dispose()
      }
    })
    world.clear()
    workers = []
  }

  const resize = () => {
    const { clientWidth: width, clientHeight: height } = host
    if (!width || !height) return
    const view = Math.max(6, Math.ceil(framed / 2) * 5)
    const ratio = width / height
    camera.left = -view * ratio
    camera.right = view * ratio
    camera.top = view
    camera.bottom = -view
    camera.updateProjectionMatrix()
    renderer.setSize(width, height)
  }
  const observer = new ResizeObserver(resize)
  observer.observe(host)

  const update = (rooms: Room[], selected?: string) => {
    clear()
    const rows = Math.ceil(rooms.length / 2)
    rooms.forEach((room, index) => {
      const x = (index % 2) * (W + 0.6) - (rooms.length > 1 ? (W + 0.6) / 2 : 0)
      const z = Math.floor(index / 2) * (D + 0.6) - ((rows - 1) * (D + 0.6)) / 2
      const group = new THREE.Group()
      group.position.set(x, 0, z)
      const rest = room.id === 'rest'
      group.add(box(W, 0.2, D, rest ? 0xdcefe4 : 0xe4ecfa, 0, -0.1, 0))
      group.add(box(W, 1.4, 0.15, 0xd8e3f3, 0, 0.7, -D / 2), box(0.15, 1.4, D, 0xd8e3f3, -W / 2, 0.7, 0))
      const title = label(`${room.name} · ${room.seats.length}`)
      title.position.set(0, 2.1, -D / 2)
      group.add(title)
      // la pièce resserre les postes quand l'effectif augmente
      const columns = Math.max(3, Math.ceil(Math.sqrt(room.seats.length)))
      const depth = Math.ceil(room.seats.length / columns)
      room.seats.forEach((seat, n) => {
        const agent = new THREE.Group()
        agent.position.set(((n % columns) + 0.5) * (W / columns) - W / 2, 0, (Math.floor(n / columns) + 0.5) * (D / Math.max(2, depth)) - D / 2)
        const color = COLORS[seat.status]
        const ring = new THREE.Mesh(new THREE.TorusGeometry(0.55, seat.id === selected ? 0.12 : 0.05, 8, 32), new THREE.MeshBasicMaterial({ color: seat.id === selected ? 0x1757e5 : color }))
        ring.rotation.x = Math.PI / 2
        ring.position.y = 0.05
        const body = new THREE.Group()
        body.add(box(0.55, 0.6, 0.4, 0x1757e5, 0, 0.5, 0), box(0.45, 0.4, 0.4, 0xffffff, 0, 1.05, 0), box(0.3, 0.08, 0.02, color, 0, 1.08, 0.21))
        agent.add(ring, body)
        if (!rest) agent.add(box(1, 0.08, 0.5, 0x8a6a4a, 0, 0.6, 0.65), box(0.5, 0.35, 0.05, seat.status === 'running' ? 0x0ba5d9 : 0x52627f, 0, 0.85, 0.75))
        const name = label(seat.name)
        name.position.y = 1.65
        name.scale.set(1.5, 0.3, 1)
        agent.add(name)
        agent.traverse((node) => { node.userData.agentId = seat.id })
        if (seat.status === 'running') workers.push(body)
        group.add(agent)
      })
      world.add(group)
    })
    if (framed !== rooms.length) {
      framed = rooms.length
      resize()
      controls.update()
    }
  }

  const ray = new THREE.Raycaster()
  let down = { x: 0, y: 0 }
  renderer.domElement.addEventListener('pointerdown', (event) => { down = { x: event.clientX, y: event.clientY } })
  renderer.domElement.addEventListener('pointerup', (event) => {
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) return
    const rect = renderer.domElement.getBoundingClientRect()
    ray.setFromCamera(new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, 1 - ((event.clientY - rect.top) / rect.height) * 2), camera)
    const id = ray.intersectObjects(world.children, true).find((hit) => hit.object.userData.agentId)?.object.userData.agentId as string | undefined
    if (id) onSelect(id)
  })
  renderer.setAnimationLoop((time) => {
    if (!still) workers.forEach((body, i) => { body.position.y = Math.abs(Math.sin(time / 220 + i)) * 0.08 })
    controls.update()
    renderer.render(scene, camera)
  })

  return {
    update,
    dispose() {
      renderer.setAnimationLoop(null)
      observer.disconnect()
      controls.dispose()
      clear()
      renderer.dispose()
      renderer.domElement.remove()
    },
  }
}
