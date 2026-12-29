import * as THREE from 'three';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { withSceneMeasurement, type SceneHandle } from './scene-performance';
import {
  applyStudioEnvironment,
  attachPointerPicker,
  createDisposer,
  createSceneRuntime,
  disposeScene,
  easeOutCubic,
  extendBounds,
  frameCameraBox,
  glowSprite,
  makeDotFloor,
  makeGlowTexture,
  makeLabelSprite,
  type ScenePalette,
  type SceneTicker,
} from './scene-kit';

type RouteNode = { id: string; label: string; kind: 'token' | 'flash' | 'pool'; detail: string; liquidity?: number; sub?: string };
type RouteEdge = { from: string; to: string; label: string; kind?: 'flash' | 'pool' | 'link' };
type RouteGraph = { pair: string; status?: string; cycle?: boolean; nodes: RouteNode[]; edges: RouteEdge[]; routePath?: string[]; summary?: string };

type NodeVisual = {
  node: RouteNode;
  group: THREE.Group;
  label: THREE.Sprite;
  halo: THREE.Sprite;
  haloBase: number;
  haloScale: number;
  baseScale: number;
  pickIndex: number;
};

type BuiltNode = { group: THREE.Group; hit: THREE.Mesh; top: number; accent: string; haloScale: number; haloBase: number };

const keyOf = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
const dirKey = (a: string, b: string): string => `${a}→${b}`;

function poolRadius(node: RouteNode): number {
  const liq = node.liquidity;
  return liq && liq > 0 ? THREE.MathUtils.clamp(0.42 + Math.log10(Math.max(liq, 1)) / 16, 0.46, 0.74) : 0.52;
}

function makeGlyphTexture(initial: string): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '700 82px Inter, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(46, 30, 4, 0.78)';
    ctx.fillText(initial, size / 2, size / 2 + 4);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

type Layout = { positions: Map<string, THREE.Vector3>; floorY: number; poolRow: Map<string, number> };

/** Semantic placement: borrowed liquidity on top, tokens left/right (or on a ring for cycles), pools arced below. */
function computeLayout(graph: RouteGraph): Layout {
  const positions = new Map<string, THREE.Vector3>();
  const poolRow = new Map<string, number>();
  const tokens = graph.nodes.filter((node) => node.kind === 'token');
  const pools = graph.nodes.filter((node) => node.kind === 'pool');

  if (graph.cycle && tokens.length >= 2) {
    const radius = 2.55;
    const start = Math.PI + 0.58;
    const span = Math.PI + 1.16;
    const angles: number[] = [];
    tokens.forEach((token, index) => {
      const step = tokens.length > 1 ? index / (tokens.length - 1) : 0.5;
      const angle = start - step * span;
      angles.push(angle);
      positions.set(token.id, new THREE.Vector3(Math.cos(angle) * radius, 0.32, Math.sin(angle) * radius));
    });
    pools.forEach((pool, index) => {
      const from = angles[index] ?? start;
      const to = angles[index + 1] ?? from - span / Math.max(tokens.length - 1, 1);
      const middle = (from + to) / 2;
      const outer = radius + 1.15;
      positions.set(pool.id, new THREE.Vector3(Math.cos(middle) * outer, -0.72, Math.sin(middle) * outer));
    });
  } else {
    if (tokens.length > 0) {
      const half = tokens.length <= 2 ? 3.05 : 3.35;
      tokens.forEach((token, index) => {
        const fx = tokens.length === 1 ? 0 : (index / (tokens.length - 1)) * 2 - 1;
        positions.set(token.id, new THREE.Vector3(fx * half, 0.38, 0.18));
      });
    }
    const count = pools.length;
    // Up to three pools sit on one wide arc; more pools alternate between two label rows so names never collide.
    const span = Math.min(8.6, Math.max(3.5, (count - 1) * 2.95));
    const spacing = count > 1 ? span / (count - 1) : 0;
    pools.forEach((pool, index) => {
      const x = (index - (count - 1) / 2) * spacing;
      const odd = index % 2 === 1;
      const centered = count > 1 ? (index - (count - 1) / 2) / ((count - 1) / 2) : 0;
      const z = 1.3 - 0.48 * centered * centered + (odd ? -0.26 : 0.04);
      positions.set(pool.id, new THREE.Vector3(x, odd ? -1.1 : -1.0, z));
      poolRow.set(pool.id, odd ? 1 : 0);
    });
  }

  const flash = graph.nodes.find((node) => node.kind === 'flash');
  if (flash) positions.set(flash.id, new THREE.Vector3(0, 2.85, -0.4));

  const unplaced = graph.nodes.filter((node) => !positions.has(node.id));
  unplaced.forEach((node, index) => {
    const angle = Math.PI * 0.25 + (index / Math.max(unplaced.length, 1)) * Math.PI * 2;
    positions.set(node.id, new THREE.Vector3(Math.cos(angle) * 2.3, index % 2 ? -0.5 : 0.35, Math.sin(angle) * 2.3));
  });

  let minY = 0;
  for (const point of positions.values()) minY = Math.min(minY, point.y);
  return { positions, floorY: minY - 0.82, poolRow };
}

function buildTokenNode(node: RouteNode, palette: ScenePalette, envIntensity: number): BuiltNode {
  const color = new THREE.Color(palette.token);
  const group = new THREE.Group();
  const radius = 0.56;
  const depth = 0.17;
  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius, depth, 48, 1),
    new THREE.MeshStandardMaterial({
      color, metalness: 0.82, roughness: 0.25, emissive: color,
      emissiveIntensity: palette.light ? 0.05 : 0.12, envMapIntensity: envIntensity,
    }),
  );
  body.rotation.x = Math.PI / 2;
  group.add(body);

  const rimColor = color.clone().offsetHSL(0, -0.04, 0.16);
  const rimMaterial = new THREE.MeshStandardMaterial({
    color: rimColor, metalness: 0.92, roughness: 0.2, emissive: color, emissiveIntensity: 0.2, envMapIntensity: envIntensity,
  });
  const rimGeometry = new THREE.TorusGeometry(radius - 0.08, 0.032, 10, 48);
  const frontRim = new THREE.Mesh(rimGeometry, rimMaterial);
  frontRim.position.z = depth / 2 + 0.004;
  group.add(frontRim);
  const backRim = new THREE.Mesh(rimGeometry, rimMaterial);
  backRim.position.z = -depth / 2 - 0.004;
  group.add(backRim);

  const initial = (node.label || '?').trim().charAt(0).toUpperCase();
  const glyphMaterial = new THREE.MeshBasicMaterial({ map: makeGlyphTexture(initial), transparent: true, depthWrite: false });
  glyphMaterial.toneMapped = false;
  const glyph = new THREE.Mesh(new THREE.PlaneGeometry(0.64, 0.64), glyphMaterial);
  glyph.position.z = depth / 2 + 0.016;
  group.add(glyph);
  group.rotation.x = -0.3;

  return { group, hit: body, top: 0.68, accent: palette.token, haloScale: 2.5, haloBase: palette.light ? 0.12 : 0.17 };
}

function buildPoolNode(node: RouteNode, palette: ScenePalette, envIntensity: number): BuiltNode {
  const color = new THREE.Color(palette.pool);
  const group = new THREE.Group();
  const radius = poolRadius(node);
  const height = 0.5;
  const prism = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius, height, 6, 1),
    new THREE.MeshStandardMaterial({
      color, metalness: 0.62, roughness: 0.26, emissive: color, flatShading: true,
      emissiveIntensity: palette.light ? 0.1 : 0.24, envMapIntensity: envIntensity,
    }),
  );
  prism.rotation.y = Math.PI / 6;
  group.add(prism);

  const ringMaterial = new THREE.MeshBasicMaterial({
    color: color.clone().offsetHSL(0, 0.02, 0.18), transparent: true, opacity: palette.light ? 0.65 : 0.82,
  });
  ringMaterial.toneMapped = false;
  const ring = new THREE.Mesh(new THREE.TorusGeometry(radius * 1.24, 0.02, 8, 48), ringMaterial);
  ring.rotation.x = Math.PI / 2;
  ring.position.y = -height / 2 + 0.03;
  group.add(ring);

  const capMaterial = new THREE.MeshBasicMaterial({
    color: color.clone().offsetHSL(0, 0.02, 0.24), transparent: true, opacity: 0.82,
  });
  capMaterial.toneMapped = false;
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.4, radius * 0.4, 0.035, 6, 1), capMaterial);
  cap.rotation.y = Math.PI / 6;
  cap.position.y = height / 2 + 0.02;
  group.add(cap);

  return { group, hit: prism, top: height / 2 + 0.05, accent: palette.pool, haloScale: radius * 4.6, haloBase: palette.light ? 0.12 : 0.18 };
}

function buildFlashNode(palette: ScenePalette, envIntensity: number): BuiltNode & { rings: THREE.Group[]; core: THREE.Mesh } {
  const color = new THREE.Color(palette.flash);
  const group = new THREE.Group();
  const core = new THREE.Mesh(
    new THREE.IcosahedronGeometry(0.66, 1),
    new THREE.MeshStandardMaterial({
      color, metalness: 0.58, roughness: 0.18, emissive: color, flatShading: true,
      emissiveIntensity: palette.light ? 0.16 : 0.5, envMapIntensity: envIntensity,
    }),
  );
  group.add(core);

  const rings: THREE.Group[] = [];
  const specs: Array<[number, number, number, number, number]> = [
    [1.08, 1.16, 0.024, 0.9, 0.4],
    [1.3, 1.66, 0.015, 0.5, -0.7],
  ];
  for (const [radius, tilt, thickness, opacity, phase] of specs) {
    const pivot = new THREE.Group();
    pivot.rotation.y = phase;
    const material = new THREE.MeshBasicMaterial({
      color: color.clone().offsetHSL(0, 0.02, 0.16), transparent: true, opacity,
    });
    material.toneMapped = false;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(radius, thickness, 8, 72), material);
    ring.rotation.x = tilt;
    ring.rotation.y = 0.3;
    pivot.add(ring);
    group.add(pivot);
    rings.push(pivot);
  }
  return { group, hit: core, top: 0.7, accent: palette.flash, haloScale: 3.9, haloBase: palette.light ? 0.22 : 0.38, rings, core };
}

/**
 * Route graph: flash-loan source, tokens and DEX pools drawn as a small observatory.
 * Solid lines mark pool relationships; the evaluated route glows with travelling pulses.
 * Quality Low (or reduced motion) renders a single static frame. Balanced/High run a short intro and
 * one bounded flow burst (plus a brief pulse when a node is selected and short hover tweens), then stop
 * rendering completely when idle so the view costs ~0% CPU between interactions.
 */
export function mountRouteScene(host: HTMLElement, graph: RouteGraph, onSelect: (detail: string) => void, quality = 'balanced'): SceneHandle {
  const disposer = createDisposer();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 220);
  let ticker: SceneTicker = () => false;
  let pickerCleanup: (() => void) | null = null;
  const lineMaterials: LineMaterial[] = [];
  let userMoved = false;
  let reframe: () => void = () => {};

  const runtime = createSceneRuntime({
    host, camera, scene, quality, fps: 24,
    onFrame: (now, delta) => ticker(now, delta),
    onResize: (width, height) => {
      for (const material of lineMaterials) material.resolution.set(width, height);
      if (!userMoved) reframe();
    },
    onDispose: () => {
      pickerCleanup?.();
      disposer.dispose();
      disposeScene(scene);
    },
  });
  runtime.controls.addEventListener('start', () => { userMoved = true; });
  const palette = runtime.palette;
  const light = palette.light;
  const motion = runtime.motion;
  const lineScale = runtime.quality === 'high' ? 1.15 : runtime.quality === 'low' ? 0.85 : 1;

  const envDispose = runtime.quality === 'low' ? null : applyStudioEnvironment(runtime.renderer, scene, palette);
  if (envDispose) disposer.add(envDispose);
  const envOn = Boolean(envDispose);
  const envIntensity = envOn ? (light ? 0.9 : 1.15) : 0.3;

  scene.add(new THREE.HemisphereLight(
    light ? 0xffffff : 0xbcd4ff,
    light ? 0xcbd8e8 : 0x0b1526,
    envOn ? (light ? 1.4 : 1.0) : (light ? 2.3 : 2.0),
  ));
  const keyLight = new THREE.DirectionalLight(0xfff1df, envOn ? (light ? 1.3 : 1.9) : (light ? 1.9 : 2.6));
  keyLight.position.set(5, 9, 7);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(palette.flash, envOn ? (light ? 0.45 : 0.9) : (light ? 0.6 : 1.3));
  rimLight.position.set(-6, 4, -5);
  scene.add(rimLight);

  const layout = computeLayout(graph);
  const floor = makeDotFloor(22, 22, palette, light ? 0.65 : 0.72, 0.62);
  floor.mesh.position.set(0, layout.floorY, 0.35);
  scene.add(floor.mesh);

  const glowCache = new Map<string, THREE.CanvasTexture>();
  const glowFor = (color: string): THREE.CanvasTexture => {
    let texture = glowCache.get(color);
    if (!texture) {
      texture = makeGlowTexture(color);
      glowCache.set(color, texture);
    }
    return texture;
  };
  const floorGlow = new THREE.Mesh(
    new THREE.PlaneGeometry(12.5, 12.5),
    new THREE.MeshBasicMaterial({
      map: glowFor(palette.flash), transparent: true, depthWrite: false,
      opacity: light ? 0.18 : 0.38, blending: light ? THREE.NormalBlending : THREE.AdditiveBlending,
    }),
  );
  floorGlow.material.toneMapped = false;
  floorGlow.rotation.x = -Math.PI / 2;
  floorGlow.position.set(0, layout.floorY + 0.012, 0.4);
  scene.add(floorGlow);

  // Two faint stage rings anchor the composition on the floor.
  const stageMaterial = new THREE.MeshBasicMaterial({
    color: palette.axis, transparent: true, opacity: light ? 0.3 : 0.32, depthWrite: false, side: THREE.DoubleSide,
  });
  stageMaterial.toneMapped = false;
  const stageRadius = graph.cycle ? 4.4 : 4.95;
  const stageZ = graph.cycle ? 0.4 : 0.6;
  for (const [radius, weight] of [[stageRadius, 0.022], [stageRadius * 0.7, 0.014]] as Array<[number, number]>) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(radius - weight, radius + weight, 96), stageMaterial);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(0, layout.floorY + 0.014, stageZ);
    scene.add(ring);
  }

  // ---- nodes ----
  const nodeVisuals: NodeVisual[] = [];
  const visualByPick = new Map<number, NodeVisual>();
  const pickTargets: THREE.Object3D[] = [];
  const contentBox = new THREE.Box3();
  const flashRings: THREE.Group[] = [];
  let flashCore: THREE.Mesh | null = null;
  // Idle motion is deliberately time-boxed: software-rendered WebGL (the desktop app disables GPU
  // acceleration) cannot sustain a perpetual animation loop without pinning a CPU core.
  const FLOW_BURST_MS = motion ? 1800 : 0;
  const SELECT_BURST_MS = 1000;
  let introProgress = motion ? 0 : 1;
  let flowRemaining = FLOW_BURST_MS;

  graph.nodes.forEach((node, index) => {
    const position = layout.positions.get(node.id);
    if (!position) return;
    let built: BuiltNode;
    if (node.kind === 'flash') {
      const flash = buildFlashNode(palette, envIntensity);
      built = flash;
      flashRings.push(...flash.rings);
      flashCore = flash.core;
    } else if (node.kind === 'pool') {
      built = buildPoolNode(node, palette, envIntensity);
    } else {
      built = buildTokenNode(node, palette, envIntensity);
    }
    const group = built.group;
    group.position.copy(position);
    const halo = glowSprite(glowFor(built.accent), palette, built.haloScale, built.haloBase);
    group.add(halo);
    scene.add(group);

    const row = node.kind === 'pool' ? (layout.poolRow.get(node.id) ?? 0) : 0;
    const labelOffset = node.kind === 'flash' ? 1.62 : node.kind === 'pool' ? (graph.cycle ? 0.68 : row === 1 ? 1.38 : 0.6) : 0.9;
    const labelHeight = node.kind === 'flash' ? 0.44 : node.kind === 'pool' ? 0.6 : 0.42;
    const label = makeLabelSprite({
      text: node.label, sub: node.sub, accent: built.accent, palette,
      maxChars: node.kind === 'pool' ? 18 : 24, worldHeight: labelHeight,
    });
    label.position.copy(position).add(new THREE.Vector3(0, labelOffset, 0));
    (label.material as THREE.SpriteMaterial).opacity = introProgress;
    scene.add(label);

    // Grounding ring on the floor under each node.
    const ringRadius = node.kind === 'flash' ? 1.02 : node.kind === 'pool' ? poolRadius(node) + 0.2 : 0.62;
    const floorRing = new THREE.Mesh(
      new THREE.RingGeometry(ringRadius - 0.026, ringRadius + 0.026, 56),
      new THREE.MeshBasicMaterial({
        color: built.accent, transparent: true, opacity: light ? 0.55 : 0.46,
        depthWrite: false, side: THREE.DoubleSide,
      }),
    );
    floorRing.material.toneMapped = false;
    floorRing.rotation.x = -Math.PI / 2;
    floorRing.position.set(position.x, layout.floorY + 0.02, position.z);
    scene.add(floorRing);

    const haloBase = (halo.material as THREE.SpriteMaterial).opacity;
    const visual: NodeVisual = {
      node, group, label, halo, haloBase, haloScale: built.haloScale, baseScale: 1, pickIndex: index,
    };
    if (motion) group.scale.setScalar(0.55);
    nodeVisuals.push(visual);
    visualByPick.set(index, visual);

    built.hit.userData.pickIndex = index;
    pickTargets.push(built.hit);

    const pad = node.kind === 'flash' ? 1.38 : node.kind === 'pool' ? poolRadius(node) + 0.2 : 0.66;
    extendBounds(contentBox, position.x, position.y, position.z, pad);
    contentBox.expandByPoint(new THREE.Vector3(position.x, layout.floorY, position.z));
    const halfW = label.scale.x / 2;
    const halfH = label.scale.y / 2;
    contentBox.expandByPoint(new THREE.Vector3(label.position.x - halfW, label.position.y - halfH, label.position.z));
    contentBox.expandByPoint(new THREE.Vector3(label.position.x + halfW, label.position.y + halfH, label.position.z));
  });

  // ---- edges ----
  const structural = new Map<string, { a: THREE.Vector3; b: THREE.Vector3; kind?: string }>();
  for (const edge of graph.edges) {
    const a = layout.positions.get(edge.from);
    const b = layout.positions.get(edge.to);
    if (!a || !b || edge.from === edge.to) continue;
    const key = keyOf(edge.from, edge.to);
    if (!structural.has(key)) structural.set(key, { a, b, kind: edge.kind });
  }
  const curves = new Map<string, THREE.QuadraticBezierCurve3>();
  const oriented = new Map<string, THREE.QuadraticBezierCurve3>();
  for (const [key, edge] of structural) {
    const distance = edge.a.distanceTo(edge.b);
    const lift = Math.min(0.95, 0.22 + distance * 0.16) + (edge.kind === 'flash' ? 0.24 : 0);
    const control = edge.a.clone().add(edge.b).multiplyScalar(0.5).add(new THREE.Vector3(0, lift, 0));
    curves.set(key, new THREE.QuadraticBezierCurve3(edge.a, control, edge.b));
  }
  // Both directions are kept so the evaluated route can flow through a structural edge in either direction.
  for (const edge of graph.edges) {
    const a = layout.positions.get(edge.from);
    const b = layout.positions.get(edge.to);
    if (!a || !b || edge.from === edge.to) continue;
    const key = keyOf(edge.from, edge.to);
    const curve = curves.get(key);
    if (!curve) continue;
    oriented.set(dirKey(edge.from, edge.to), curve);
    if (!oriented.has(dirKey(edge.to, edge.from))) {
      oriented.set(dirKey(edge.to, edge.from), new THREE.QuadraticBezierCurve3(b, curve.v1, a));
    }
  }

  const routePath = Array.isArray(graph.routePath) ? graph.routePath : [];
  const routeCurve = new THREE.CurvePath<THREE.Vector3>();
  const routeKeys = new Set<string>();
  for (let i = 0; i < routePath.length - 1; i++) {
    const from = routePath[i];
    const to = routePath[i + 1];
    if (!from || !to || from === to) continue;
    const segment = oriented.get(dirKey(from, to));
    if (!segment) continue;
    routeCurve.add(segment);
    const key = keyOf(from, to);
    if (structural.has(key)) routeKeys.add(key);
  }
  const hasRoute = routeCurve.curves.length > 0;

  const makeLine = (points: THREE.Vector3[], material: LineMaterial, renderOrder = 0): Line2 => {
    const geometry = new LineGeometry();
    geometry.setFromPoints(points);
    const line = new Line2(geometry, material);
    line.computeLineDistances();
    line.renderOrder = renderOrder;
    scene.add(line);
    return line;
  };

  const dimMaterial = new LineMaterial({
    color: palette.edge, linewidth: 1.9 * lineScale, transparent: true, opacity: light ? 0.72 : 0.74,
  });
  lineMaterials.push(dimMaterial);
  const routeMaterial = new LineMaterial({ color: palette.route, linewidth: 3.2 * lineScale });
  lineMaterials.push(routeMaterial);
  const routeGlowMaterial = new LineMaterial({
    color: palette.route, linewidth: 11 * lineScale, transparent: true, opacity: light ? 0.14 : 0.18,
    depthWrite: false, blending: light ? THREE.NormalBlending : THREE.AdditiveBlending,
  });
  lineMaterials.push(routeGlowMaterial);

  for (const [key, curve] of curves) {
    const points = curve.getPoints(30);
    if (routeKeys.has(key)) {
      makeLine(points, routeGlowMaterial, 1);
      makeLine(points, routeMaterial, 2);
    } else {
      makeLine(points, dimMaterial, 0);
    }
  }

  // ---- travelling pulses along the evaluated route ----
  let flowMaterial: LineMaterial | null = null;
  const comets: Array<{ sprite: THREE.Sprite; offset: number }> = [];
  if (hasRoute) {
    const samples = Array.from({ length: 161 }, (_, index) => routeCurve.getPointAt(index / 160));
    flowMaterial = new LineMaterial({
      color: palette.flow, linewidth: 2.6 * lineScale, transparent: true, opacity: light ? 0.9 : 0.95,
      dashed: true, dashSize: 0.32, gapSize: 0.62, dashScale: 1,
    });
    lineMaterials.push(flowMaterial);
    makeLine(samples, flowMaterial, 4);
    const cometTexture = glowFor(light ? palette.flow : '#eafffb');
    const specs: Array<[number, number, number]> = [[0.62, 0.95, 0], [0.4, 0.6, 0.032], [0.28, 0.4, 0.062]];
    for (const [size, opacity, offset] of specs) {
      const material = new THREE.SpriteMaterial({
        map: cometTexture, transparent: true, depthWrite: false,
        blending: light ? THREE.NormalBlending : THREE.AdditiveBlending,
      });
      material.toneMapped = false;
      material.opacity = light ? opacity * 0.7 : opacity;
      const sprite = new THREE.Sprite(material);
      sprite.scale.set(size, size, 1);
      sprite.renderOrder = 6;
      sprite.position.copy(routeCurve.getPointAt(offset));
      scene.add(sprite);
      comets.push({ sprite, offset });
    }
  }

  // ---- framing ----
  const viewDirection = graph.cycle ? new THREE.Vector3(0, 0.62, 1) : new THREE.Vector3(0.06, 0.42, 1);
  reframe = () => {
    const distance = frameCameraBox(camera, runtime.controls, contentBox, viewDirection, 1.045);
    scene.fog = new THREE.Fog(palette.fog, distance * 1.22, distance * 2.5);
  };
  reframe();
  const initialSize = runtime.size();
  for (const material of lineMaterials) material.resolution.set(initialSize.width, initialSize.height);

  // ---- interaction & animation ----
  let hovered: number | null = null;
  let selected: number | null = null;
  const haloBoost = light ? 0.16 : 0.28;

  const stateFor = (visual: NodeVisual): { scale: number; halo: number } => {
    const hover = visual.pickIndex === hovered;
    const select = visual.pickIndex === selected;
    return {
      scale: visual.baseScale * (1 + (hover ? 0.1 : 0) + (select && !hover ? 0.04 : 0)),
      halo: visual.haloBase + (hover ? haloBoost : 0) + (select ? haloBoost * (hover ? 0.35 : 0.6) : 0),
    };
  };
  const applyInstant = (): void => {
    for (const visual of nodeVisuals) {
      const state = stateFor(visual);
      visual.group.scale.setScalar(state.scale);
      (visual.halo.material as THREE.SpriteMaterial).opacity = state.halo;
    }
  };

  pickerCleanup = attachPointerPicker(runtime, pickTargets, {
    onHover: (index) => {
      hovered = index;
      if (motion) runtime.animate();
      else { applyInstant(); runtime.paint(); }
    },
    onSelect: (index) => {
      selected = index;
      const visual = visualByPick.get(index);
      if (visual) onSelect(`${visual.node.label} · ${visual.node.detail}`);
      if (motion) {
        flowRemaining = Math.min(FLOW_BURST_MS, Math.max(flowRemaining, SELECT_BURST_MS));
        runtime.animate();
      } else { applyInstant(); runtime.paint(); }
    },
  });
  disposer.add(() => { pickerCleanup = null; });

  let flowTime = 0;
  ticker = (_now, deltaMs) => {
    const dt = Math.min(deltaMs, 64) / 1000;
    let active = false;

    if (introProgress < 1) {
      introProgress = Math.min(1, introProgress + dt / 0.55);
      const eased = easeOutCubic(introProgress);
      for (const visual of nodeVisuals) {
        visual.group.scale.setScalar(0.55 + 0.45 * eased);
        (visual.label.material as THREE.SpriteMaterial).opacity = eased;
      }
      if (introProgress >= 1) {
        for (const visual of nodeVisuals) {
          const state = stateFor(visual);
          visual.group.scale.setScalar(state.scale);
          (visual.halo.material as THREE.SpriteMaterial).opacity = state.halo;
          (visual.label.material as THREE.SpriteMaterial).opacity = 1;
        }
      } else {
        active = true;
      }
    } else {
      let tweening = false;
      for (const visual of nodeVisuals) {
        const state = stateFor(visual);
        const currentScale = visual.group.scale.x;
        const nextScale = Math.abs(state.scale - currentScale) < 0.002
          ? state.scale
          : currentScale + (state.scale - currentScale) * Math.min(1, dt * 14);
        if (Math.abs(nextScale - state.scale) > 0.0005) tweening = true;
        visual.group.scale.setScalar(nextScale);
        const haloMaterial = visual.halo.material as THREE.SpriteMaterial;
        const nextHalo = Math.abs(state.halo - haloMaterial.opacity) < 0.002
          ? state.halo
          : haloMaterial.opacity + (state.halo - haloMaterial.opacity) * Math.min(1, dt * 14);
        if (Math.abs(nextHalo - state.halo) > 0.0005) tweening = true;
        haloMaterial.opacity = nextHalo;
      }
      if (tweening) active = true;
    }

    // Rings and route flow only advance during the bounded intro/selection burst. Once both finish
    // the ticker returns false, the runtime stops scheduling frames and the scene stays on its final
    // static frame until the user interacts again or new scan data remounts the view.
    if (motion && (introProgress < 1 || flowRemaining > 0)) {
      active = true;
      if (introProgress >= 1) flowRemaining = Math.max(0, flowRemaining - deltaMs);
      flashRings.forEach((pivot, index) => { pivot.rotation.y += dt * (index === 0 ? 0.42 : -0.3); });
      if (flashCore) flashCore.rotation.y += dt * 0.16;
      if (hasRoute && flowMaterial) {
        flowTime = (flowTime + dt * 0.075) % 1;
        flowMaterial.dashOffset -= dt * 1.45;
        for (const comet of comets) {
          const t = (flowTime - comet.offset + 1) % 1;
          routeCurve.getPointAt(t, comet.sprite.position);
        }
      }
    }
    return active;
  };

  applyInstant();
  runtime.paint();
  if (motion) runtime.animate();

  return withSceneMeasurement(runtime.dispose, runtime.renderer, scene, camera);
}
