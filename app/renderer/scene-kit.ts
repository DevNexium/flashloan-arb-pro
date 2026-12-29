import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

/** Shared Three.js building blocks for the scan visualisations. Everything here is local and data-driven. */

export type SceneQuality = 'low' | 'balanced' | 'high';

export type ScenePalette = {
  light: boolean;
  fog: string;
  grid: string;
  text: string;
  muted: string;
  pillBg: string;
  pillBorder: string;
  tile: string;
  axis: string;
  flash: string;
  token: string;
  pool: string;
  edge: string;
  route: string;
  flow: string;
  profitable: string;
  beforeGas: string;
  unrated: string;
  depth: string;
  depthAlt: string;
  envBase: string;
};

export function resolveQuality(value: string | undefined): SceneQuality {
  return value === 'low' || value === 'high' ? value : 'balanced';
}

export function currentPalette(): ScenePalette {
  const light = document.documentElement.dataset.theme === 'light';
  return light
    ? {
        light: true, fog: '#e6eef8', grid: '#9fb3cc', text: '#16243c', muted: '#5b6d88',
        pillBg: 'rgba(255, 255, 255, 0.93)', pillBorder: 'rgba(22, 36, 60, 0.16)', tile: '#c9d7e8', axis: '#7f97b5',
        flash: '#0d9488', token: '#d4930f', pool: '#3b82f6', edge: '#8ba3bf', route: '#0d9488', flow: '#0f766e',
        profitable: '#059669', beforeGas: '#d97706', unrated: '#94a3b8', depth: '#2563eb', depthAlt: '#7c3aed',
        envBase: '#dbe6f4',
      }
    : {
        light: false, fog: '#091322', grid: '#233a5a', text: '#e8eef8', muted: '#8ea3bf',
        pillBg: 'rgba(9, 17, 31, 0.86)', pillBorder: 'rgba(148, 163, 184, 0.26)', tile: '#1c2d47', axis: '#4d6b91',
        flash: '#2dd4bf', token: '#f5b942', pool: '#6aa6ff', edge: '#4d75a3', route: '#5eead4', flow: '#ccfbf1',
        profitable: '#34d399', beforeGas: '#fbbf24', unrated: '#5d6f88', depth: '#60a5fa', depthAlt: '#a78bfa',
        envBase: '#0a1526',
      };
}

export function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - THREE.MathUtils.clamp(t, 0, 1), 3);
}

export function hexToRgba(hex: string, alpha: number): string {
  const raw = hex.replace('#', '');
  const full = raw.length === 3 ? raw.split('').map((ch) => ch + ch).join('') : raw;
  const value = Number.parseInt(full, 16);
  if (!Number.isFinite(value)) return `rgba(255, 255, 255, ${alpha})`;
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

function clampLabel(text: string, maxChars: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > maxChars ? `${clean.slice(0, Math.max(1, maxChars - 1))}…` : clean;
}

export type LabelSpriteOptions = {
  text: string;
  sub?: string;
  accent?: string;
  palette: ScenePalette;
  worldHeight?: number;
  compact?: boolean;
  mono?: boolean;
  maxChars?: number;
  opacity?: number;
};

/**
 * Pill-shaped canvas label that always faces the camera. Text stays data-driven (symbols, venues, numbers).
 * A secondary line (`sub`) is stacked under the main text so labels stay narrow and pool names never collide.
 */
export function makeLabelSprite(options: LabelSpriteOptions): THREE.Sprite {
  const { palette } = options;
  const compact = Boolean(options.compact);
  const text = clampLabel(options.text, options.maxChars ?? (compact ? 18 : 28));
  const sub = options.sub ? clampLabel(options.sub, 18) : '';
  const fontSize = compact ? 28 : 32;
  const subSize = compact ? 19 : 21;
  const lineGap = compact ? 4 : 5;
  const padX = compact ? 17 : 21;
  const padY = compact ? 8 : 9;
  const dotR = compact ? 7 : 9;
  const gap = compact ? 9 : 10;
  const res = 2;
  const family = options.mono ? '"Roboto Mono", ui-monospace, monospace' : 'Inter, "Segoe UI", sans-serif';
  const mainFont = `650 ${fontSize}px ${family}`;
  const subFont = `550 ${subSize}px "Roboto Mono", ui-monospace, monospace`;
  const probe = document.createElement('canvas').getContext('2d');
  let textW = text.length * fontSize * 0.58;
  let subW = 0;
  if (probe) {
    probe.font = mainFont;
    textW = probe.measureText(text).width;
    if (sub) {
      probe.font = subFont;
      subW = probe.measureText(sub).width;
    }
  }
  const textBlockW = sub ? Math.max(textW, subW) : textW;
  const dotW = options.accent ? dotR * 2 + gap : 0;
  const logicalW = Math.max(compact ? 56 : 64, Math.ceil(dotW + textBlockW + padX * 2));
  const pillH = Math.ceil(sub ? padY * 2 + fontSize + lineGap + subSize : padY * 2 + fontSize);
  const canvas = document.createElement('canvas');
  canvas.width = logicalW * res;
  canvas.height = pillH * res;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.scale(res, res);
    const inset = 1.5;
    roundRectPath(ctx, inset, inset, logicalW - inset * 2, pillH - inset * 2, (pillH - inset * 2) / 2);
    ctx.fillStyle = palette.pillBg;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = options.accent ?? palette.pillBorder;
    ctx.globalAlpha = options.accent ? (palette.light ? 0.5 : 0.62) : 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
    let x = padX;
    if (options.accent) {
      ctx.beginPath();
      ctx.arc(x + dotR, pillH / 2, dotR, 0, Math.PI * 2);
      ctx.fillStyle = options.accent;
      ctx.fill();
      x += dotR * 2 + gap;
    }
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    if (sub) {
      ctx.font = mainFont;
      ctx.fillStyle = palette.text;
      ctx.fillText(text, x, padY + fontSize * 0.5 + 1);
      ctx.font = subFont;
      ctx.fillStyle = palette.muted;
      ctx.fillText(sub, x, padY + fontSize + lineGap + subSize * 0.5 + 1);
    } else {
      ctx.font = mainFont;
      ctx.fillStyle = palette.text;
      ctx.fillText(text, x, pillH / 2 + 1.5);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, depthTest: false, fog: false });
  material.toneMapped = false;
  material.opacity = options.opacity ?? 1;
  const sprite = new THREE.Sprite(material);
  const worldH = options.worldHeight ?? (compact ? (sub ? 0.5 : 0.4) : (sub ? 0.62 : 0.46));
  sprite.scale.set(worldH * (logicalW / pillH), worldH, 1);
  sprite.renderOrder = 30;
  return sprite;
}

export function makeGlowTexture(color: string): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    gradient.addColorStop(0, hexToRgba(color, 0.92));
    gradient.addColorStop(0.3, hexToRgba(color, 0.42));
    gradient.addColorStop(0.68, hexToRgba(color, 0.1));
    gradient.addColorStop(1, hexToRgba(color, 0));
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export function glowSprite(texture: THREE.CanvasTexture, palette: ScenePalette, scale: number, opacity: number): THREE.Sprite {
  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
    fog: false,
    blending: palette.light ? THREE.NormalBlending : THREE.AdditiveBlending,
  });
  material.toneMapped = false;
  material.opacity = palette.light ? opacity * 0.55 : opacity;
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(scale, scale, 1);
  return sprite;
}

export type DotFloor = { mesh: THREE.Mesh; texture: THREE.CanvasTexture; geometry: THREE.PlaneGeometry; material: THREE.MeshBasicMaterial };

/** Dot-matrix floor texture: one draw call, cheap on software renderers, and reads as a deliberate stage. */
export function makeDotFloor(width: number, depth: number, palette: ScenePalette, opacity = 0.5, spacing = 0.62): DotFloor {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = hexToRgba(palette.grid, palette.light ? 0.75 : 0.9);
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, 2.4, 0, Math.PI * 2);
    ctx.fill();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(width / spacing, depth / spacing);
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  const geometry = new THREE.PlaneGeometry(width, depth);
  const material = new THREE.MeshBasicMaterial({ map: texture, transparent: true, opacity, depthWrite: false });
  material.toneMapped = false;
  const mesh = new THREE.Mesh(geometry, material);
  mesh.rotation.x = -Math.PI / 2;
  return { mesh, texture, geometry, material };
}

/** Small studio environment rendered once into a PMREM texture. Skipped on Low quality. */
export function applyStudioEnvironment(renderer: THREE.WebGLRenderer, scene: THREE.Scene, palette: ScenePalette): (() => void) | null {
  let pmrem: THREE.PMREMGenerator | null = null;
  const release: Array<{ dispose: () => void }> = [];
  try {
    pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    const roomGeometry = new THREE.BoxGeometry(24, 24, 24);
    const roomMaterial = new THREE.MeshBasicMaterial({ color: palette.envBase, side: THREE.BackSide });
    envScene.add(new THREE.Mesh(roomGeometry, roomMaterial));
    release.push(roomGeometry, roomMaterial);
    const panel = (color: string, intensity: number, size: [number, number], position: [number, number, number]) => {
      const geometry = new THREE.PlaneGeometry(size[0], size[1]);
      const material = new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(intensity), side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set(position[0], position[1], position[2]);
      mesh.lookAt(0, 0, 0);
      envScene.add(mesh);
      release.push(geometry, material);
    };
    if (palette.light) {
      panel('#ffffff', 2.1, [14, 14], [0, 11, 2]);
      panel('#bae6fd', 1.1, [10, 6], [-11, 3, 4]);
      panel('#fde68a', 0.8, [6, 5], [11, 2, 2]);
    } else {
      panel('#dbeafe', 4.2, [12, 10], [1, 11, 4]);
      panel('#14b8a6', 3.0, [9, 8], [-11, 4, 5]);
      panel('#3b82f6', 2.6, [9, 8], [11, 3, 2]);
      panel('#f5b942', 1.1, [5, 4], [2, 1, 12]);
      panel('#93c5fd', 1.3, [10, 3], [0, 6, -12]);
    }
    const target = pmrem.fromScene(envScene, 0.035);
    scene.environment = target.texture;
    scene.environmentIntensity = palette.light ? 0.55 : 0.92;
    release.forEach((item) => item.dispose());
    return () => {
      scene.environment = null;
      target.dispose();
      pmrem?.dispose();
    };
  } catch {
    release.forEach((item) => item.dispose());
    pmrem?.dispose();
    scene.environment = null;
    return null;
  }
}

export type SceneTicker = (now: number, deltaMs: number) => boolean;

export type SceneRuntimeOptions = {
  host: HTMLElement;
  camera: THREE.PerspectiveCamera;
  scene: THREE.Scene;
  quality?: string;
  fps?: number;
  target?: [number, number, number];
  minDistance?: number;
  maxDistance?: number;
  onFrame?: SceneTicker;
  onResize?: (width: number, height: number) => void;
  onDispose?: () => void;
};

export type SceneRuntime = {
  renderer: THREE.WebGLRenderer;
  controls: OrbitControls;
  camera: THREE.PerspectiveCamera;
  quality: SceneQuality;
  /** True when idle motion is allowed (not Low quality and not prefers-reduced-motion). */
  motion: boolean;
  palette: ScenePalette;
  size: () => { width: number; height: number };
  paint: () => void;
  animate: () => void;
  dispose: () => void;
};

/**
 * Render-on-demand loop shared by every 3D view:
 * - draws only after interaction, resize, data changes or while an animation asks for frames;
 * - caps draw rate (24 FPS by default) and stops completely when hidden, scrolled away or idle;
 * - keeps pixel ratio and anti-aliasing tied to the 3D quality setting.
 */
export function createSceneRuntime(options: SceneRuntimeOptions): SceneRuntime {
  const { host, camera, scene } = options;
  const quality = resolveQuality(options.quality);
  const palette = currentPalette();
  const fps = options.fps ?? 24;
  const minInterval = 1000 / fps;
  const reducedMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const motion = !reducedMotion && quality !== 'low';
  const renderer = new THREE.WebGLRenderer({ antialias: quality !== 'low', alpha: true, powerPreference: 'low-power' });
  const pixelCap = quality === 'high' ? 2 : quality === 'low' ? 1 : 1.5;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, pixelCap));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.setClearColor(0x000000, 0);
  host.replaceChildren(renderer.domElement);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.085;
  controls.enablePan = false;
  controls.rotateSpeed = 0.72;
  controls.zoomSpeed = 0.85;
  if (options.target) controls.target.set(options.target[0], options.target[1], options.target[2]);
  if (options.minDistance) controls.minDistance = options.minDistance;
  if (options.maxDistance) controls.maxDistance = options.maxDistance;

  let width = Math.max(1, host.clientWidth);
  let height = Math.max(1, host.clientHeight);
  let raf = 0;
  let disposed = false;
  let dirty = true;
  let animating = false;
  let inFrame = false;
  let lastRender = 0;
  let lastTick = 0;
  let pageVisible = !document.hidden;
  let inView = true;

  const applySize = (nextWidth: number, nextHeight: number, notify: boolean): void => {
    width = Math.max(1, nextWidth);
    height = Math.max(1, nextHeight);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    if (notify) options.onResize?.(width, height);
  };
  applySize(width, height, false);

  const canRun = (): boolean => !disposed && pageVisible && inView;
  const sleep = (): void => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };
  const schedule = (): void => {
    if (!raf && canRun()) raf = requestAnimationFrame(frame);
  };
  const paint = (): void => {
    dirty = true;
    if (inFrame) return;
    schedule();
  };
  const animate = (): void => {
    animating = true;
    if (inFrame) return;
    schedule();
  };

  const frame = (now: number): void => {
    raf = 0;
    if (!canRun()) return;
    if (now - lastRender < minInterval) {
      raf = requestAnimationFrame(frame);
      return;
    }
    inFrame = true;
    const moving = controls.update();
    let changed = dirty;
    dirty = false;
    if (animating && options.onFrame) {
      const delta = lastTick ? Math.min(80, now - lastTick) : 16;
      lastTick = now;
      const keepGoing = options.onFrame(now, delta);
      if (keepGoing) {
        animating = true;
        changed = true;
      } else {
        animating = false;
        lastTick = 0;
      }
    } else if (!moving) {
      lastTick = 0;
    }
    inFrame = false;
    if (changed || moving) {
      renderer.render(scene, camera);
      lastRender = now;
    }
    if (animating || moving) schedule();
  };

  controls.addEventListener('change', paint);

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
        if (disposed) return;
        applySize(host.clientWidth, host.clientHeight, true);
        paint();
      })
    : null;
  resizeObserver?.observe(host);

  let intersectionObserver: IntersectionObserver | null = null;
  if (typeof IntersectionObserver === 'function') {
    intersectionObserver = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      if (entry.isIntersecting === inView) return;
      inView = entry.isIntersecting;
      if (inView) paint();
      else sleep();
    }, { threshold: 0.01 });
    intersectionObserver.observe(host);
  }

  const onVisibility = (): void => {
    pageVisible = !document.hidden;
    if (pageVisible) paint();
    else sleep();
  };
  document.addEventListener('visibilitychange', onVisibility);

  const onContextLost = (event: Event): void => {
    event.preventDefault();
  };
  const onContextRestored = (): void => paint();
  renderer.domElement.addEventListener('webglcontextlost', onContextLost);
  renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    sleep();
    resizeObserver?.disconnect();
    intersectionObserver?.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    controls.removeEventListener('change', paint);
    controls.dispose();
    renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
    renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
    try {
      options.onDispose?.();
    } finally {
      renderer.dispose();
      try {
        renderer.forceContextLoss();
      } catch {
        // The context may already be gone when the window closes.
      }
      renderer.domElement.remove();
    }
  };

  return {
    renderer,
    controls,
    camera,
    quality,
    motion,
    palette,
    size: () => ({ width, height }),
    paint,
    animate,
    dispose,
  };
}

/** Shared fitter: `offsets` are content points relative to the look-at `center`. */
function applyCameraFrame(
  camera: THREE.PerspectiveCamera,
  controls: OrbitControls,
  center: THREE.Vector3,
  offsets: THREE.Vector3[],
  direction: THREE.Vector3,
  margin: number,
): number {
  const dir = direction.clone().normalize();
  const worldUp = Math.abs(dir.y) > 0.98 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(worldUp, dir).normalize();
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();
  const vTan = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  const hTan = vTan * Math.max(camera.aspect, 0.2);
  let distance = 1;
  for (const offset of offsets) {
    const toward = offset.dot(dir);
    const lateral = Math.abs(offset.dot(right));
    const vertical = Math.abs(offset.dot(up));
    distance = Math.max(distance, toward + Math.max(lateral / hTan, vertical / vTan));
  }
  distance *= margin;
  camera.near = Math.max(0.05, distance * 0.02);
  camera.far = distance * 8;
  camera.updateProjectionMatrix();
  camera.position.copy(center).addScaledVector(dir, distance);
  controls.target.copy(center);
  controls.minDistance = distance * 0.42;
  controls.maxDistance = distance * 1.9;
  controls.update();
  return distance;
}

/**
 * Fits an axis-aligned box into both the vertical and horizontal field of view from a given view direction.
 * Uses the box corners, so wide boards and tall graphs fill the canvas instead of floating small.
 */
export function frameCameraBox(
  camera: THREE.PerspectiveCamera,
  controls: OrbitControls,
  box: THREE.Box3,
  direction: THREE.Vector3,
  margin = 1.06,
): number {
  const center = box.getCenter(new THREE.Vector3());
  const offsets: THREE.Vector3[] = [];
  for (let i = 0; i < 8; i++) {
    offsets.push(new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(center));
  }
  return applyCameraFrame(camera, controls, center, offsets, direction, margin);
}

/**
 * Tight fit for scattered 3D content (bars, sprites, axes). Unlike an AABB fit, empty box corners do not count,
 * so a board with labels on different edges still fills most of the canvas without clipping.
 */
export function frameCameraPoints(
  camera: THREE.PerspectiveCamera,
  controls: OrbitControls,
  points: THREE.Vector3[],
  direction: THREE.Vector3,
  margin = 1.06,
): number {
  if (!points.length) {
    const dir = direction.clone().normalize();
    return applyCameraFrame(camera, controls, new THREE.Vector3(), [new THREE.Vector3()], dir, margin);
  }
  const box = new THREE.Box3().setFromPoints(points);
  const center = box.getCenter(new THREE.Vector3());
  const offsets = points.map((point) => point.clone().sub(center));
  return applyCameraFrame(camera, controls, center, offsets, direction, margin);
}

export function extendBounds(bounds: THREE.Box3, x: number, y: number, z: number, pad = 0): void {
  bounds.expandByPoint(new THREE.Vector3(x - pad, y - pad, z - pad));
  bounds.expandByPoint(new THREE.Vector3(x + pad, y + pad, z + pad));
}

export type PointerPickerOptions = {
  onHover?: (index: number | null) => void;
  onSelect?: (index: number) => void;
};

/** Hover + click picking that ignores camera drags. Targets carry `userData.pickIndex`. */
export function attachPointerPicker(runtime: SceneRuntime, targets: THREE.Object3D[], options: PointerPickerOptions): () => void {
  const element = runtime.renderer.domElement;
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let hovered: number | null = null;
  let down: { x: number; y: number; id: number } | null = null;

  const hitAt = (clientX: number, clientY: number): number | null => {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, runtime.camera);
    const hits = raycaster.intersectObjects(targets, false);
    for (const hit of hits) {
      const index = hit.object.userData.pickIndex;
      if (typeof index === 'number') return index;
    }
    return null;
  };
  const setHover = (index: number | null): void => {
    if (index === hovered) return;
    hovered = index;
    element.style.cursor = index === null ? '' : 'pointer';
    options.onHover?.(index);
  };
  const onMove = (event: PointerEvent): void => {
    if (event.buttons !== 0) {
      setHover(null);
      return;
    }
    setHover(hitAt(event.clientX, event.clientY));
  };
  const onDown = (event: PointerEvent): void => {
    if (event.button === 0) down = { x: event.clientX, y: event.clientY, id: event.pointerId };
  };
  const onUp = (event: PointerEvent): void => {
    if (!down || down.id !== event.pointerId) return;
    const moved = Math.hypot(event.clientX - down.x, event.clientY - down.y);
    down = null;
    if (moved > 5) return;
    const index = hitAt(event.clientX, event.clientY);
    if (index !== null) options.onSelect?.(index);
  };
  const onLeave = (): void => {
    setHover(null);
    down = null;
  };
  element.addEventListener('pointermove', onMove);
  element.addEventListener('pointerdown', onDown);
  element.addEventListener('pointerup', onUp);
  element.addEventListener('pointerleave', onLeave);
  element.addEventListener('pointercancel', onLeave);
  return () => {
    element.removeEventListener('pointermove', onMove);
    element.removeEventListener('pointerdown', onDown);
    element.removeEventListener('pointerup', onUp);
    element.removeEventListener('pointerleave', onLeave);
    element.removeEventListener('pointercancel', onLeave);
    element.style.cursor = '';
  };
}

export type Disposer = { add: (fn: () => void) => void; dispose: () => void };

export function createDisposer(): Disposer {
  const callbacks: Array<() => void> = [];
  return {
    add(fn) {
      callbacks.push(fn);
    },
    dispose() {
      while (callbacks.length) {
        const fn = callbacks.pop();
        try {
          fn?.();
        } catch {
          // Teardown should always run to completion.
        }
      }
    },
  };
}

/** Disposes geometries, materials and sprite/bitmap textures under a scene graph. */
export function disposeScene(root: THREE.Object3D): void {
  root.traverse((object) => {
    const holder = object as THREE.Mesh & { material?: THREE.Material | THREE.Material[] };
    holder.geometry?.dispose?.();
    const materials = Array.isArray(holder.material) ? holder.material : holder.material ? [holder.material] : [];
    for (const material of materials) {
      const map = (material as THREE.SpriteMaterial).map;
      map?.dispose?.();
      material.dispose();
    }
  });
}
