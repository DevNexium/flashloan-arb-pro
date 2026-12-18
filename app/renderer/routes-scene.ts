import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

type RouteNode = { id: string; label: string; kind: 'token' | 'flash' | 'pool'; detail: string; liquidity?: number };
type RouteEdge = { from: string; to: string; label: string };
type RouteGraph = { pair: string; status: string; nodes: RouteNode[]; edges: RouteEdge[]; routePath?: string[]; summary: string };

export function mountRouteScene(host: HTMLElement, graph: RouteGraph, onSelect: (detail: string) => void, quality = 'balanced'): () => void {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#0b1120');
  scene.fog = new THREE.Fog('#0b1120', 16, 34);
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
  camera.position.set(0, 5, 12);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'low-power' });
  const pixelCap = quality === 'high' ? 2 : quality === 'low' ? 1 : 1.5;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, pixelCap));
  renderer.setSize(host.clientWidth, host.clientHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  host.replaceChildren(renderer.domElement);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.minDistance = 7;
  controls.maxDistance = 20;
  scene.add(new THREE.HemisphereLight(0xa6c8ff, 0x172238, 2));
  const key = new THREE.PointLight(0x4ce0c1, 25, 22); key.position.set(2, 7, 5); scene.add(key);
  const positions = new Map<string, THREE.Vector3>();
  const count = graph.nodes.length;
  graph.nodes.forEach((node, i) => {
    const angle = (i / Math.max(count - 1, 1)) * Math.PI * 2;
    const position = node.kind === 'flash' ? new THREE.Vector3(0, 1.7, 0) : node.kind === 'token' ? new THREE.Vector3(Math.cos(angle) * 3.2, 0, Math.sin(angle) * 3.2) : new THREE.Vector3(Math.cos(angle) * 1.8, -0.8, Math.sin(angle) * 1.8);
    positions.set(node.id, position);
    const color = node.kind === 'flash' ? 0x50e3c2 : node.kind === 'pool' ? 0x70a7ff : 0xf0b84b;
    const size = node.kind === 'pool' && node.liquidity ? THREE.MathUtils.clamp(0.32 + Math.log10(Math.max(node.liquidity, 1)) / 16, 0.35, 0.8) : node.kind === 'token' ? 0.62 : 0.72;
    const material = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.26, metalness: 0.3, roughness: 0.3 });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(size, 32, 24), material);
    mesh.position.copy(position); mesh.userData.detail = node.detail; mesh.userData.label = node.label; scene.add(mesh);
    const canvas = document.createElement('canvas'); canvas.width = 512; canvas.height = 96;
    const ctx = canvas.getContext('2d')!; ctx.font = '600 32px Inter, sans-serif'; ctx.fillStyle = '#e8eef8'; ctx.textAlign = 'center'; ctx.fillText(node.label.slice(0, 26), 256, 58);
    const texture = new THREE.CanvasTexture(canvas); texture.colorSpace = THREE.SRGBColorSpace;
    const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false })); label.position.copy(position).add(new THREE.Vector3(0, size + 0.34, 0)); label.scale.set(2.2, 0.42, 1); scene.add(label);
  });
  graph.edges.forEach((edge) => {
    const a = positions.get(edge.from); const b = positions.get(edge.to); if (!a || !b) return;
    const geometry = new THREE.BufferGeometry().setFromPoints([a, b]);
    const line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0x42617e, transparent: true, opacity: 0.8 })); scene.add(line);
  });
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const flowPoints = reducedMotion ? [] : (graph.routePath || []).map((id) => positions.get(id)).filter((point): point is THREE.Vector3 => Boolean(point));
  let flow = null as THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial> | null;
  if (flowPoints.length > 1) {
    flow = new THREE.Mesh(new THREE.SphereGeometry(0.105, 16, 12), new THREE.MeshBasicMaterial({ color: 0x9fffea }));
    flow.position.copy(flowPoints[0]);
    scene.add(flow);
  }
  const raycaster = new THREE.Raycaster(); const pointer = new THREE.Vector2();
  renderer.domElement.addEventListener('pointerdown', (event) => { const rect = renderer.domElement.getBoundingClientRect(); pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1); raycaster.setFromCamera(pointer, camera); const target = raycaster.intersectObjects(scene.children).find((hit) => hit.object.userData.detail); if (target) onSelect(`${target.object.userData.label} · ${target.object.userData.detail}`); });
  let raf = 0; let visible = !document.hidden; let dirty = true;
  const routeStartedAt = performance.now();
  const render = () => {
    raf = 0;
    if (!visible) return;
    controls.update();
    if (flow) {
      const progress = ((performance.now() - routeStartedAt) % 7000) / 7000 * (flowPoints.length - 1);
      const segment = Math.min(Math.floor(progress), flowPoints.length - 2);
      flow.position.lerpVectors(flowPoints[segment], flowPoints[segment + 1], progress - segment);
    }
    renderer.render(scene, camera);
    if (dirty || flow) { dirty = false; raf = requestAnimationFrame(render); }
  };
  const markDirty = () => { dirty = true; if (!raf && visible) raf = requestAnimationFrame(render); };
  controls.addEventListener('change', markDirty);
  const resize = new ResizeObserver(() => { const w = host.clientWidth; const h = host.clientHeight; if (!w || !h) return; camera.aspect = w / h; camera.updateProjectionMatrix(); renderer.setSize(w, h); markDirty(); }); resize.observe(host);
  const visibility = () => { visible = !document.hidden; if (visible) markDirty(); else if (raf) cancelAnimationFrame(raf); raf = 0; };
  document.addEventListener('visibilitychange', visibility);
  markDirty();
  return () => { document.removeEventListener('visibilitychange', visibility); resize.disconnect(); controls.dispose(); scene.traverse((object) => { if (object instanceof THREE.Mesh || object instanceof THREE.Line || object instanceof THREE.Sprite) { object.geometry?.dispose?.(); const mats = Array.isArray(object.material) ? object.material : [object.material]; mats.forEach((m) => { if (m instanceof THREE.Material) { const map = (m as THREE.SpriteMaterial).map; map?.dispose(); m.dispose(); } }); } }); renderer.dispose(); renderer.domElement.remove(); if (raf) cancelAnimationFrame(raf); };
}
