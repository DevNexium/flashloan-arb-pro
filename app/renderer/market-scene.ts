import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { withSceneMeasurement, type SceneHandle } from './scene-performance';
import {
  applyStudioEnvironment,
  attachPointerPicker,
  createDisposer,
  createSceneRuntime,
  disposeScene,
  easeOutCubic,
  frameCameraBox,
  frameCameraPoints,
  glowSprite,
  makeDotFloor,
  makeGlowTexture,
  makeLabelSprite,
  type ScenePalette,
  type SceneTicker,
} from './scene-kit';

type Point = { x: number; y: number; z: number; tone: string; group: string; label?: string };
export type MarketSceneOptions = {
  columns?: string[];
  rows?: string[];
  directions?: string[];
  maxValuePct?: number;
};

type HoverItem = { current: number; target: number; apply: (value: number) => void };

function toneColor(tone: string, palette: ScenePalette): string {
  if (tone === 'profitable') return palette.profitable;
  if (tone === 'profit-before-gas') return palette.beforeGas;
  if (tone === 'depth') return palette.depth;
  return palette.unrated;
}

function formatPct(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const fixed = value >= 10 ? value.toFixed(1) : value >= 1 ? value.toFixed(2) : value.toFixed(3);
  return fixed.replace(/\.?0+$/, '');
}

/**
 * Market visuals: a rounded 3D bar board for spot-price gaps and dual-lane impact ribbons for V2 depth.
 * Static after the short intro (render-on-demand); Quality Low or reduced motion skips the intro entirely.
 */
export function mountMarketScene(
  host: HTMLElement,
  kind: 'gap' | 'depth',
  points: Point[],
  select: (index: number) => void,
  quality = 'balanced',
  options: MarketSceneOptions = {},
): SceneHandle {
  const disposer = createDisposer();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 220);
  let ticker: SceneTicker = () => false;
  let pickerCleanup: (() => void) | null = null;
  let userMoved = false;
  let reframe: () => void = () => {};

  const runtime = createSceneRuntime({
    host, camera, scene, quality, fps: 24,
    onFrame: (now, delta) => ticker(now, delta),
    onResize: () => { if (!userMoved) reframe(); },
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
  const envDispose = runtime.quality === 'low' ? null : applyStudioEnvironment(runtime.renderer, scene, palette);
  if (envDispose) disposer.add(envDispose);
  const envOn = Boolean(envDispose);
  const envIntensity = envOn ? (light ? 0.9 : 1.1) : 0.3;

  scene.add(new THREE.HemisphereLight(
    light ? 0xffffff : 0xbcd4ff,
    light ? 0xcbd8e8 : 0x0b1526,
    envOn ? (light ? 1.4 : 1.05) : (light ? 2.3 : 2.1),
  ));
  const keyLight = new THREE.DirectionalLight(0xfff1df, envOn ? (light ? 1.3 : 1.95) : (light ? 1.9 : 2.6));
  keyLight.position.set(5, 10, 7);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(palette.pool, envOn ? (light ? 0.4 : 0.85) : (light ? 0.55 : 1.2));
  rimLight.position.set(-6, 4, -6);
  scene.add(rimLight);

  const glowCache = new Map<string, THREE.CanvasTexture>();
  const glowFor = (color: string): THREE.CanvasTexture => {
    let texture = glowCache.get(color);
    if (!texture) {
      texture = makeGlowTexture(color);
      glowCache.set(color, texture);
    }
    return texture;
  };

  const contentBox = new THREE.Box3();
  const pickTargets: THREE.Object3D[] = [];
  const hoverItems = new Map<number, HoverItem>();
  const introItems: Array<(eased: number) => void> = [];
  let introProgress = motion ? 0 : 1;
  let hovered: number | null = null;
  let selected: number | null = points.length ? 0 : null;

  if (kind === 'gap') {
    // ------------------------------------------------------------------ price-gap board
    const columnLabels = options.columns ?? [];
    const rowLabels = options.rows ?? [];
    const uniqueX = [...new Set(points.map((point) => point.x))].sort((a, b) => a - b);
    const uniqueZ = [...new Set(points.map((point) => point.z))].sort((a, b) => a - b);
    const nx = Math.max(1, columnLabels.length || uniqueX.length);
    const nz = Math.max(1, rowLabels.length || uniqueZ.length);
    const xRange = 7.0;
    const zRange = 5.0;
    const xAt = (fx: number): number => (fx - 0.5) * xRange;
    const zAt = (fz: number): number => (fz - 0.5) * zRange;
    const cellX = (column: number): number => xAt(nx > 1 ? column / (nx - 1) : 0.5);
    const cellZ = (row: number): number => zAt(nz > 1 ? row / (nz - 1) : 0.5);
    const spacingX = nx > 1 ? xRange / (nx - 1) : 7.0;
    const spacingZ = nz > 1 ? zRange / (nz - 1) : 5.0;
    const tileW = Math.min(1.9, spacingX * 0.72);
    const tileD = Math.min(1.24, spacingZ * 0.72);
    const barW = tileW * 0.34;
    const barD = tileD * 0.34;
    const maxHeight = 3.3;
    const maxValuePct = Math.max(0, options.maxValuePct ?? 0);
    // Denser grids shrink the cells; labels follow so neighbouring pills stay clear of each other.
    const labelScale = Math.min(1, Math.max(0.62, Math.min(spacingX / 3.5, spacingZ / 2.5)));
    const valueHeight = 0.44 * labelScale;
    const columnHeight = 0.62 * labelScale;
    const rowHeight = 0.42 * labelScale;

    // Framing uses the actual content points (tiles, bar tops, labels, axes) rather than an AABB:
    // an AABB of a board with labels on three edges has large empty corners and wastes half the canvas.
    const contentPoints: THREE.Vector3[] = [];
    const addPoint = (x: number, y: number, z: number): void => { contentPoints.push(new THREE.Vector3(x, y, z)); };
    const includeSprite = (sprite: THREE.Sprite, pad = 0.06): void => {
      const halfW = sprite.scale.x / 2 + pad;
      const halfH = sprite.scale.y / 2 + pad;
      addPoint(sprite.position.x - halfW, sprite.position.y - halfH, sprite.position.z);
      addPoint(sprite.position.x + halfW, sprite.position.y - halfH, sprite.position.z);
      addPoint(sprite.position.x - halfW, sprite.position.y + halfH, sprite.position.z);
      addPoint(sprite.position.x + halfW, sprite.position.y + halfH, sprite.position.z);
    };

    const floor = makeDotFloor(20, 16, palette, light ? 0.58 : 0.68, 0.6);
    floor.mesh.position.set(0, -0.012, 0);
    scene.add(floor.mesh);

    const cellIndex = new Map<string, number>();
    points.forEach((point, index) => {
      const c = nx > 1 ? Math.round(point.x * (nx - 1)) : 0;
      const r = nz > 1 ? Math.round(point.z * (nz - 1)) : 0;
      cellIndex.set(`${c}:${r}`, index);
    });

    const tileGeometry = new RoundedBoxGeometry(tileW, 0.1, tileD, 2, Math.min(0.045, tileD * 0.3));
    const tileEmptyMaterial = new THREE.MeshStandardMaterial({
      color: palette.tile, metalness: 0.15, roughness: 0.72, transparent: true, opacity: light ? 0.55 : 0.5,
    });
    const tileBase = new THREE.Color(palette.tile);

    for (let r = 0; r < nz; r++) {
      for (let c = 0; c < nx; c++) {
        const x = cellX(c);
        const z = cellZ(r);
        const index = cellIndex.get(`${c}:${r}`);
        const tileMaterial = index === undefined
          ? tileEmptyMaterial
          : new THREE.MeshStandardMaterial({
              color: new THREE.Color(toneColor(points[index].tone, palette)).lerp(tileBase, 0.6),
              metalness: 0.25, roughness: 0.5, envMapIntensity: envIntensity, emissive: tileBase, emissiveIntensity: light ? 0.04 : 0.1,
            });
        const tile = new THREE.Mesh(tileGeometry, tileMaterial);
        tile.position.set(x, 0.05, z);
        scene.add(tile);
        addPoint(x - tileW / 2, 0.1, z - tileD / 2);
        addPoint(x + tileW / 2, 0.1, z - tileD / 2);
        addPoint(x - tileW / 2, 0.1, z + tileD / 2);
        addPoint(x + tileW / 2, 0.1, z + tileD / 2);
        if (index === undefined) continue;

        const point = points[index];
        const colorHex = toneColor(point.tone, palette);
        const color = new THREE.Color(colorHex);
        const height = Math.max(0.22, THREE.MathUtils.clamp(point.y, 0, 1) * maxHeight);
        const group = new THREE.Group();
        group.position.set(x, 0.1, z);

        const barGeometry = new RoundedBoxGeometry(barW, height, barD, 2, Math.min(0.07, Math.min(barW, height) * 0.32));
        barGeometry.translate(0, height / 2, 0);
        const baseEmissive = light ? 0.16 : 0.36;
        const barMaterial = new THREE.MeshStandardMaterial({
          color, metalness: 0.42, roughness: 0.24, emissive: color, emissiveIntensity: baseEmissive, envMapIntensity: envIntensity,
        });
        const bar = new THREE.Mesh(barGeometry, barMaterial);
        bar.userData.pickIndex = index;
        pickTargets.push(bar);
        group.add(bar);

        const capMaterial = new THREE.MeshBasicMaterial({ color: color.clone().lerp(new THREE.Color('#ffffff'), 0.45) });
        capMaterial.toneMapped = false;
        const cap = new THREE.Mesh(
          new RoundedBoxGeometry(barW * 1.06, 0.065, barD * 1.06, 2, 0.028),
          capMaterial,
        );
        cap.position.y = height + 0.02;
        group.add(cap);

        const glow = glowSprite(glowFor(colorHex), palette, 1, light ? 0.14 : 0.26);
        const glowMaterial = glow.material as THREE.SpriteMaterial;
        const glowBase = glowMaterial.opacity;
        glow.scale.set(barW * 3.4, height * 1.2 + 0.8, 1);
        glow.position.y = height * 0.5 + 0.05;
        glow.renderOrder = 1;
        group.add(glow);

        const capTop = 0.1 + height + 0.07;
        addPoint(x - barW * 0.56, capTop, z - barD * 0.56);
        addPoint(x + barW * 0.56, capTop, z - barD * 0.56);
        addPoint(x - barW * 0.56, capTop, z + barD * 0.56);
        addPoint(x + barW * 0.56, capTop, z + barD * 0.56);

        let valueLabel: THREE.Sprite | null = null;
        if (point.label) {
          valueLabel = makeLabelSprite({ text: point.label, accent: colorHex, palette, compact: true, worldHeight: valueHeight });
          valueLabel.position.y = height + 0.36;
          (valueLabel.material as THREE.SpriteMaterial).opacity = introProgress;
          group.add(valueLabel);
          const labelCenter = 0.1 + height + 0.36;
          addPoint(x - valueLabel.scale.x / 2 - 0.04, labelCenter + valueLabel.scale.y / 2, z);
          addPoint(x + valueLabel.scale.x / 2 + 0.04, labelCenter + valueLabel.scale.y / 2, z);
        }
        scene.add(group);

        hoverItems.set(index, {
          current: 0, target: 0,
          apply: (value) => {
            group.scale.setScalar(1 + value * 0.06);
            barMaterial.emissiveIntensity = baseEmissive + value * 0.3;
            glowMaterial.opacity = glowBase * (1 + value * 0.5);
          },
        });

        if (motion) {
          bar.scale.y = 0.001;
          if (valueLabel) (valueLabel.material as THREE.SpriteMaterial).opacity = 0;
          introItems.push((eased) => {
            bar.scale.y = Math.max(0.001, eased);
            cap.position.y = height * eased + 0.02;
            glow.scale.y = height * eased * 1.2 + 0.8;
            glow.position.y = height * eased * 0.5 + 0.05;
            glowMaterial.opacity = glowBase * Math.min(1, eased * 1.6);
            if (valueLabel) {
              valueLabel.position.y = height * eased + 0.36;
              (valueLabel.material as THREE.SpriteMaterial).opacity = Math.min(1, eased * 1.5);
            }
          });
        }
      }
    }

    const backZ = cellZ(0) - tileD / 2;
    const leftX = cellX(0) - tileW / 2;
    const rightX = cellX(nx - 1) + tileW / 2;
    const frontZ = cellZ(nz - 1) + tileD / 2;

    // Thin floor rails along the front X edge and left Z edge anchor the two label rows.
    const railMaterial = new THREE.MeshBasicMaterial({ color: palette.axis, transparent: true, opacity: 0.5 });
    railMaterial.toneMapped = false;
    const xRail = new THREE.Mesh(new THREE.BoxGeometry(rightX - leftX + 0.22, 0.02, 0.026), railMaterial);
    xRail.position.set((leftX + rightX) / 2 + 0.11, 0.02, frontZ + 0.3);
    scene.add(xRail);
    const zRail = new THREE.Mesh(new THREE.BoxGeometry(0.026, 0.02, frontZ - backZ + 0.1), railMaterial);
    zRail.position.set(leftX - 0.3, 0.02, (backZ + frontZ) / 2 + 0.05);
    scene.add(zRail);

    // Column labels sit along the front X axis so the back of the board stays clear for bars and
    // taller labels never hide behind them. "Venue A / Venue B" is stacked on two lines to stay narrow.
    columnLabels.forEach((labelText, c) => {
      if (!labelText) return;
      const parts = labelText.split(' / ');
      const main = parts.shift() || labelText;
      const sub = parts.length ? parts.join(' / ') : undefined;
      const sprite = makeLabelSprite({
        text: main, sub, accent: palette.pool, palette, maxChars: 20,
        worldHeight: sub ? columnHeight : columnHeight * 0.74,
      });
      sprite.position.set(cellX(c), 0.24 + sprite.scale.y / 2, frontZ + 0.68);
      scene.add(sprite);
      includeSprite(sprite);
    });

    // Row labels run down the left side along the Z axis.
    rowLabels.forEach((labelText, r) => {
      if (!labelText) return;
      const sprite = makeLabelSprite({ text: labelText, accent: palette.pool, palette, compact: true, maxChars: 12, worldHeight: rowHeight });
      // The view sits slightly left of centre, so the Z axis and its row labels stay in front of the board.
      sprite.position.set(leftX - 0.6 - sprite.scale.x / 2, 0.42, cellZ(r));
      scene.add(sprite);
      includeSprite(sprite);
    });

    // Height axis at the back-right corner with three percentage ticks.
    const axisX = rightX + 0.38;
    const axisZ = backZ + 0.04;
    const axisHeight = maxHeight + 0.1;
    const axisMaterial = new THREE.MeshBasicMaterial({ color: palette.axis, transparent: true, opacity: 0.7 });
    axisMaterial.toneMapped = false;
    const axis = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, axisHeight, 6), axisMaterial);
    axis.position.set(axisX, axisHeight / 2, axisZ);
    scene.add(axis);
    addPoint(axisX, axisHeight, axisZ);
    const tickHeight = 0.36 * labelScale;
    for (const fraction of [1, 0.5, 0]) {
      const y = fraction * maxHeight;
      const tick = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.02, 0.02), axisMaterial);
      tick.position.set(axisX, y, axisZ);
      scene.add(tick);
      const text = `${formatPct(maxValuePct * fraction)}%`;
      const sprite = makeLabelSprite({ text, palette, compact: true, mono: true, worldHeight: tickHeight, maxChars: 10 });
      sprite.position.set(axisX + 0.16 + sprite.scale.x / 2, y + 0.02, axisZ + 0.04);
      scene.add(sprite);
      includeSprite(sprite, 0.04);
    }

    const axisLetter = (text: string, x: number, y: number, z: number): void => {
      const sprite = makeLabelSprite({ text, palette, compact: true, mono: true, worldHeight: tickHeight, maxChars: 2 });
      sprite.position.set(x, y, z);
      scene.add(sprite);
      includeSprite(sprite, 0.04);
    };
    const axisLetterX = rightX + 0.78;
    const axisLetterZ = leftX - 0.74;
    axisLetter('X', axisLetterX, 0.42, frontZ + 0.42);
    axisLetter('Y', axisX, maxHeight + 0.52, axisZ);
    axisLetter('Z', axisLetterZ, 0.3, frontZ + 0.16);

    // Phantom points below the front labels keep the lowest pill clear of the hint chip overlay.
    addPoint(cellX(0), -0.5, frontZ + 0.68);
    addPoint(cellX(nx - 1), -0.5, frontZ + 0.68);

    // Viewed from slightly left: the row labels on the Z axis face the camera and front-row value
    // pills shift right, away from them, instead of sliding over the labels.
    const viewDirection = new THREE.Vector3(-0.22, 0.5, 0.9);
    reframe = () => {
      const distance = frameCameraPoints(camera, runtime.controls, contentPoints, viewDirection, 1.06);
      scene.fog = new THREE.Fog(palette.fog, distance * 1.2, distance * 2.5);
    };
    reframe();
  } else {
    // ------------------------------------------------------------------ liquidity-depth lanes
    const directions = options.directions && options.directions.length
      ? options.directions
      : [...new Set(points.map((point) => point.group))];
    const laneCount = Math.max(1, directions.length);
    const laneColor = (lane: number): string => (lane % 2 === 0 ? palette.depth : palette.depthAlt);
    const laneZ = (lane: number): number => (laneCount > 1 ? (lane - (laneCount - 1) / 2) * 2.2 : 0);
    const xAt = (normalized: number): number => (normalized - 0.5) * 7.6;
    const maxHeight = 3.0;
    const baseline = 0.15;
    const laneHalfDepth = 0.8;
    const scaleMax = Math.max(0, options.maxValuePct ?? 0);

    const floor = makeDotFloor(17, 11, palette, light ? 0.58 : 0.68, 0.6);
    floor.mesh.position.set(0.15, -0.008, 0.25);
    scene.add(floor.mesh);

    directions.forEach((_, lane) => {
      const zc = laneZ(lane);
      const color = new THREE.Color(laneColor(lane));
      const boardMaterial = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: light ? 0.08 : 0.1, depthWrite: false });
      boardMaterial.toneMapped = false;
      const board = new THREE.Mesh(new RoundedBoxGeometry(8.3, 0.06, 1.5, 2, 0.03), boardMaterial);
      board.position.set(0.04, 0.03, zc);
      scene.add(board);
      const stripMaterial = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: light ? 0.42 : 0.55 });
      stripMaterial.toneMapped = false;
      const strip = new THREE.Mesh(new THREE.BoxGeometry(8.1, 0.016, 0.032), stripMaterial);
      strip.position.set(0.04, 0.064, zc + 0.72);
      scene.add(strip);
      contentBox.expandByPoint(new THREE.Vector3(-4.15, 0, zc - laneHalfDepth));
      contentBox.expandByPoint(new THREE.Vector3(4.15, 0.1, zc + laneHalfDepth));
    });

    const frontZ = laneZ(laneCount - 1) + laneHalfDepth;
    const backZ = laneZ(0) - laneHalfDepth;

    // Direction titles sit in the empty upper-left area (small inputs have low impact).
    const titleX = xAt(0.14);
    const titleY = maxHeight * 0.78;
    directions.forEach((direction, lane) => {
      if (!direction) return;
      const sprite = makeLabelSprite({ text: direction, accent: laneColor(lane), palette, compact: true, worldHeight: 0.46, maxChars: 20 });
      sprite.position.set(titleX, titleY, laneZ(lane));
      scene.add(sprite);
      contentBox.expandByPoint(new THREE.Vector3(sprite.position.x - sprite.scale.x / 2, baseline, sprite.position.z - 0.1));
      contentBox.expandByPoint(new THREE.Vector3(sprite.position.x + sprite.scale.x / 2, sprite.position.y + sprite.scale.y / 2 + 0.1, sprite.position.z + 0.1));
    });

    const beadGeometry = new THREE.SphereGeometry(0.105, 20, 14);
    type SampleRecord = {
      point: Point; index: number; lane: number; x: number; y: number; z: number; baseScale: number;
    };
    const records: SampleRecord[] = points.map((point, index) => {
      const lane = Math.max(0, directions.indexOf(point.group));
      return {
        point, index, lane,
        x: xAt(point.x),
        y: baseline + THREE.MathUtils.clamp(point.y, 0, 1) * maxHeight,
        z: laneZ(lane),
        baseScale: 0.85 + THREE.MathUtils.clamp(point.y, 0, 1) * 0.55,
      };
    });

    for (const record of records) {
      const colorHex = laneColor(record.lane);
      const color = new THREE.Color(colorHex);
      const baseEmissive = light ? 0.22 : 0.5;
      const material = new THREE.MeshStandardMaterial({
        color, metalness: 0.35, roughness: 0.24, emissive: color, emissiveIntensity: baseEmissive, envMapIntensity: envIntensity,
      });
      const bead = new THREE.Mesh(beadGeometry, material);
      bead.position.set(record.x, record.y, record.z);
      bead.scale.setScalar(record.baseScale);
      bead.userData.pickIndex = record.index;
      pickTargets.push(bead);
      scene.add(bead);

      const halo = glowSprite(glowFor(colorHex), palette, record.baseScale * 2.6, 0.85);
      const haloMaterial = halo.material as THREE.SpriteMaterial;
      haloMaterial.opacity = 0;
      halo.position.copy(bead.position);
      halo.renderOrder = 4;
      scene.add(halo);

      hoverItems.set(record.index, {
        current: 0, target: 0,
        apply: (value) => {
          bead.scale.setScalar(record.baseScale * (1 + value * 0.38));
          material.emissiveIntensity = baseEmissive + value * 0.45;
          haloMaterial.opacity = value * (light ? 0.45 : 0.85);
        },
      });

      if (motion) {
        bead.scale.setScalar(0.001);
        introItems.push((eased) => { bead.scale.setScalar(Math.max(0.001, record.baseScale * eased)); });
      }
      contentBox.expandByPoint(new THREE.Vector3(record.x, record.y + 0.2, record.z));
    }

    for (let lane = 0; lane < laneCount; lane++) {
      const samples = records.filter((record) => record.lane === lane).sort((a, b) => a.point.x - b.point.x);
      if (!samples.length) continue;
      const colorHex = laneColor(lane);
      const color = new THREE.Color(colorHex);

      if (samples.length > 1) {
        const curve = new THREE.CatmullRomCurve3(
          samples.map((sample) => new THREE.Vector3(sample.x, sample.y, sample.z)), false, 'centripetal', 0.5,
        );
        const tubeMaterial = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95 });
        tubeMaterial.toneMapped = false;
        const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 64, 0.034, 6, false), tubeMaterial);
        scene.add(tube);

        const ribbonPoints = curve.getPoints(48);
        const positions = new Float32Array(ribbonPoints.length * 2 * 3);
        const indices: number[] = [];
        ribbonPoints.forEach((point, index) => {
          positions.set([point.x, Math.max(point.y, baseline + 0.01), point.z, point.x, baseline, point.z], index * 6);
          if (index > 0) {
            const a = (index - 1) * 2;
            indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
          }
        });
        const ribbonGeometry = new THREE.BufferGeometry();
        ribbonGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        ribbonGeometry.setIndex(indices);
        const ribbonBase = light ? 0.1 : 0.16;
        const ribbonMaterial = new THREE.MeshBasicMaterial({
          color, transparent: true, opacity: ribbonBase, side: THREE.DoubleSide, depthWrite: false,
        });
        ribbonMaterial.toneMapped = false;
        scene.add(new THREE.Mesh(ribbonGeometry, ribbonMaterial));
        if (motion) {
          introItems.push((eased) => {
            tubeMaterial.opacity = 0.95 * eased;
            ribbonMaterial.opacity = ribbonBase * eased;
          });
        }
      }

      const stemPositions: number[] = [];
      for (const sample of samples) stemPositions.push(sample.x, 0.075, sample.z, sample.x, sample.y, sample.z);
      const stemGeometry = new THREE.BufferGeometry();
      stemGeometry.setAttribute('position', new THREE.Float32BufferAttribute(stemPositions, 3));
      const stemBase = light ? 0.3 : 0.34;
      const stemMaterial = new THREE.LineBasicMaterial({ color, transparent: true, opacity: stemBase });
      stemMaterial.toneMapped = false;
      scene.add(new THREE.LineSegments(stemGeometry, stemMaterial));
      if (motion) introItems.push((eased) => { stemMaterial.opacity = stemBase * eased; });
    }

    const includeSprite = (sprite: THREE.Sprite, pad = 0.08): void => {
      const halfW = sprite.scale.x / 2 + pad;
      const halfH = sprite.scale.y / 2 + pad;
      contentBox.expandByPoint(new THREE.Vector3(sprite.position.x - halfW, sprite.position.y - halfH, sprite.position.z));
      contentBox.expandByPoint(new THREE.Vector3(sprite.position.x + halfW, sprite.position.y + halfH, sprite.position.z));
    };

    // X ticks: reserve share in percent. Small shares are close together on a linear axis,
    // so every sampled size gets a tick mark but only well-spaced ticks get a label.
    const tickZ = frontZ + 0.42;
    const axisMaterial = new THREE.MeshBasicMaterial({ color: palette.axis, transparent: true, opacity: 0.65 });
    axisMaterial.toneMapped = false;
    const markGeometry = new THREE.BoxGeometry(0.02, 0.02, 0.12);
    const uniqueX = [...new Set(points.map((point) => point.x))].sort((a, b) => a - b);
    const placedLabels: number[] = [];
    uniqueX.forEach((raw) => {
      const x = xAt(raw);
      const mark = new THREE.Mesh(markGeometry, axisMaterial);
      mark.position.set(x, 0.07, tickZ - 0.2);
      scene.add(mark);
      if (placedLabels.some((other) => Math.abs(other - x) < 0.98)) return;
      placedLabels.push(x);
      // raw is a fraction of the reserve: 0.01 → 0.1%, 1 → 10%.
      const percent = Math.round(raw * 1000) / 100;
      const text = `${Number.isInteger(percent) ? percent : percent.toFixed(1)}%`;
      const sprite = makeLabelSprite({ text, palette, compact: true, mono: true, worldHeight: 0.36, maxChars: 8 });
      sprite.position.set(x, 0.18, tickZ);
      scene.add(sprite);
      includeSprite(sprite, 0.06);
    });

    // Y axis at the back-right corner with percentage impact ticks.
    const axisX = xAt(1) + 0.65;
    const axisZ = backZ - 0.08;
    const axisHeight = maxHeight + 0.12;
    const axis = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, axisHeight, 6), axisMaterial);
    axis.position.set(axisX, axisHeight / 2, axisZ);
    scene.add(axis);
    for (const fraction of [1, 0.5, 0]) {
      const y = fraction * maxHeight;
      const tick = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.02, 0.02), axisMaterial);
      tick.position.set(axisX, y, axisZ);
      scene.add(tick);
      const text = scaleMax > 0 ? `${formatPct(scaleMax * fraction)}%` : `${Math.round(fraction * 100)}%`;
      const sprite = makeLabelSprite({ text, palette, compact: true, mono: true, worldHeight: 0.38, maxChars: 10 });
      sprite.position.set(axisX + 0.2 + sprite.scale.x / 2, y + 0.02, axisZ + 0.06);
      scene.add(sprite);
      includeSprite(sprite, 0.06);
    }

    const axisLetter = (text: string, x: number, y: number, z: number): void => {
      const sprite = makeLabelSprite({ text, palette, compact: true, mono: true, worldHeight: 0.36, maxChars: 2 });
      sprite.position.set(x, y, z);
      scene.add(sprite);
      includeSprite(sprite);
    };
    axisLetter('X', xAt(1) + 0.82, 0.18, tickZ + 0.02);
    axisLetter('Y', axisX, maxHeight + 0.54, axisZ);
    axisLetter('Z', xAt(0) - 0.92, 0.18, tickZ + 0.06);

    const viewDirection = new THREE.Vector3(0.34, 0.52, 0.86);
    reframe = () => {
      const distance = frameCameraBox(camera, runtime.controls, contentBox, viewDirection, 1.055);
      scene.fog = new THREE.Fog(palette.fog, distance * 1.2, distance * 2.5);
    };
    reframe();
  }

  // ---- shared highlight + animation ----
  const setHighlightTargets = (): void => {
    hoverItems.forEach((item, index) => {
      item.target = index === hovered ? 1 : index === selected ? 0.55 : 0;
    });
    if (motion) {
      runtime.animate();
    } else {
      hoverItems.forEach((item) => {
        item.current = item.target;
        item.apply(item.current);
      });
      runtime.paint();
    }
  };

  pickerCleanup = attachPointerPicker(runtime, pickTargets, {
    onHover: (index) => {
      hovered = index;
      if (index !== null) select(index);
      setHighlightTargets();
    },
    onSelect: (index) => {
      selected = index;
      select(index);
      setHighlightTargets();
    },
  });
  disposer.add(() => { pickerCleanup = null; });

  ticker = (_now, deltaMs) => {
    const dt = Math.min(deltaMs, 64) / 1000;
    let active = false;
    if (introProgress < 1) {
      introProgress = Math.min(1, introProgress + dt / 0.5);
      const eased = easeOutCubic(introProgress);
      for (const update of introItems) update(eased);
      active = introProgress < 1;
    }
    let tweening = false;
    hoverItems.forEach((item) => {
      const difference = item.target - item.current;
      if (Math.abs(difference) < 0.003) {
        if (item.current !== item.target) {
          item.current = item.target;
          item.apply(item.current);
        }
        return;
      }
      item.current += difference * Math.min(1, dt * 15);
      item.apply(item.current);
      tweening = true;
    });
    return active || tweening;
  };

  setHighlightTargets();
  if (motion) runtime.animate();
  runtime.paint();
  return withSceneMeasurement(runtime.dispose, runtime.renderer, scene, camera);
}
