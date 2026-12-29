import type { WebGLRenderer, Scene, Camera } from 'three';

export type FrameMeasure = { frames: number; elapsedMs: number; submissionsPerSecond: number | null };
export type SceneHandle = (() => void) & { measureFrames: () => Promise<FrameMeasure> };

/** Opt-in benchmark. Normal views remain render-on-demand. This measures RAF render submissions, not GPU completion. */
export function withSceneMeasurement(dispose: () => void, renderer: WebGLRenderer, scene: Scene, camera: Camera): SceneHandle {
  let closed = false;
  const close = () => { closed = true; dispose(); };
  const measureFrames = () => new Promise<FrameMeasure>((resolve) => {
    let frames = 0, raf = 0, finished = false, startedAt = 0;
    let warmLeft = 3;
    const finish = () => {
      if (finished) return;
      finished = true; cancelAnimationFrame(raf); clearTimeout(timeout);
      const elapsedMs = startedAt ? performance.now() - startedAt : 0;
      resolve({ frames, elapsedMs: Math.round(elapsedMs), submissionsPerSecond: frames > 1 && elapsedMs > 0 ? Math.round(frames * 1000 / elapsedMs) : null });
    };
    const tick = () => {
      if (closed || document.hidden) { finish(); return; }
      renderer.render(scene, camera); frames++;
      if (performance.now() - startedAt >= 1000) finish(); else raf = requestAnimationFrame(tick);
    };
    // Warm up shader/pipeline compilation and let the mount intro settle (both are slow on software WebGL) so
    // the timed window reports steady-state submissions rather than first-frame compilation.
    const warm = () => {
      if (closed || document.hidden) { finish(); return; }
      renderer.render(scene, camera);
      if (--warmLeft > 0) { raf = requestAnimationFrame(warm); return; }
      raf = requestAnimationFrame(() => { startedAt = performance.now(); raf = requestAnimationFrame(tick); });
    };
    const timeout = setTimeout(finish, 15000);
    raf = requestAnimationFrame(warm);
  });
  return Object.assign(close, { measureFrames });
}
