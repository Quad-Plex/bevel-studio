import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Ray, Vector3 } from 'three';
import { isTextEntry } from '../app/keyboard';
import { useApp } from '../state/store';
import { brushableEdges, edgesInBrush } from './brush';
import type { HoverMode } from './edgeView';
import { getActiveViewport, subscribeActiveViewport } from './registry';
import { bvhWorker } from './meshWorkers';
import { SurfaceIndex } from './surface';

/**
 * Brush selection.
 *
 * A screen-space ring of `brush.radius` pixels follows the cursor. Every
 * feature edge (outside, inside or both, per `brush.filter`) whose projected
 * segment passes through the ring, and whose nearest point is not hidden
 * behind the part, is under the brush:
 *
 *   - hover highlights exactly those edges, in the colour of the action;
 *   - left click / drag adds them, right click / drag (or Alt) removes them;
 *     a drag sweeps the ring along the stroke so fast moves skip nothing;
 *   - `[` / `]` shrink and grow the ring.
 *
 * The brush only owns the pointer while the select tool is active and Space is
 * not held; with the orbit tool (or Space) a drag anywhere rotates the camera.
 * In select mode a press that hits neither an edge nor the model also falls
 * through to the orbit controls. Occlusion is tested with a ray against a BVH
 * of the source mesh, so it stays exact on curved parts (no depth band) and
 * fast on large meshes.
 */
export function useEdgeSelection(
  stageRef: React.RefObject<HTMLDivElement | null>,
  ringRef: React.RefObject<HTMLDivElement | null>,
) {
  const [surfaceIndex] = useState(() => new SurfaceIndex(bvhWorker()));
  const surface = useRef(surfaceIndex);
  const brushable = useRef<Uint32Array>(new Uint32Array(0));
  const hits = useRef<number[]>([]);
  const pointer = useRef<{ x: number; y: number; alt: boolean; over: boolean }>({
    x: 0,
    y: 0,
    alt: false,
    over: false,
  });
  const frame = useRef(0);
  const paint = useRef<{
    value: 0 | 1;
    pointerId: number;
    lastX: number;
    lastY: number;
  } | null>(null);

  const edges = useApp((state) => state.edges);
  const mesh = useApp((state) => state.mesh);
  const filter = useApp((state) => state.brush.filter);
  const radius = useApp((state) => state.brush.radius);
  const brushing = useApp((state) => state.tool === 'select' && !state.navHeld);
  const documentLost = useApp((state) => state.documentLost);

  useEffect(() => {
    // a large part's tree arrives from a worker a moment after the mesh is set
    surface.current.onReady = () => scheduleHover();
    surface.current.setMesh(mesh);
    // scheduleHover only reads refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mesh]);

  useEffect(() => {
    brushable.current = edges ? brushableEdges(edges, filter) : new Uint32Array(0);
    scheduleHover();
    // scheduleHover only reads refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edges, filter]);

  // The highlight shows what the action would change, so it depends on the
  // selection too (Clear, A, undo all change it without moving the pointer),
  // and it disappears the moment the camera takes over the pointer.
  const selected = useApp((state) => state.selected);
  useEffect(() => {
    scheduleHover();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [radius, selected, brushing]);

  // Hover follows camera moves too (wheel zoom, orbit with the keyboard). The
  // viewport can be replaced (StrictMode remounts it), so follow the registry.
  useEffect(() => {
    let attached: ReturnType<typeof getActiveViewport> = null;
    const onChange = () => scheduleHover();
    const attach = (controller: ReturnType<typeof getActiveViewport>) => {
      if (controller === attached) return;
      attached?.controls.removeEventListener('change', onChange);
      controller?.controls.addEventListener('change', onChange);
      attached = controller;
    };
    attach(getActiveViewport());
    const unsubscribe = subscribeActiveViewport(attach);
    return () => {
      unsubscribe();
      attached?.controls.removeEventListener('change', onChange);
      // StrictMode remounts: a cancelled frame must not block the next one.
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Alt') {
        pointer.current.alt = true;
        scheduleHover();
      }
      if (isTextEntry(event.target)) return;
      const state = useApp.getState();
      // The shortcuts dialog is modal: its keys (including A and Ctrl+Z) must not
      // change the selection behind it. `useShortcuts` stops the rest the same way.
      if (state.helpOpen) return;
      // A lost document cannot be exported or previewed; do not accumulate edits
      // that can never be saved.
      if (state.documentLost) return;

      if (event.key === '[' || event.key === ']') {
        event.preventDefault();
        const step = Math.max(1, Math.round(state.brush.radius * 0.2));
        state.setBrush({ radius: state.brush.radius + (event.key === ']' ? step : -step) });
        return;
      }
      if (!state.selected) return;

      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();

      if (mod && key === 'z') {
        event.preventDefault();
        if (event.shiftKey) state.redoSelection();
        else state.undoSelection();
        return;
      }
      if (mod && key === 'y') {
        event.preventDefault();
        state.redoSelection();
        return;
      }

      if (!mod && !event.altKey && key === 'a') {
        event.preventDefault();
        state.selectCandidates(!event.shiftKey);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Alt') {
        pointer.current.alt = false;
        scheduleHover();
      }
    };
    const onBlur = () => {
      pointer.current.alt = false;
      scheduleHover();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A worker loss can arrive mid-stroke, when no pointerup will ever come.
  // End the stroke, release the capture and hand camera control back here.
  useEffect(() => {
    if (!documentLost) return;
    const active = paint.current;
    paint.current = null;
    if (active) {
      stageRef.current?.releasePointerCapture?.(active.pointerId);
      useApp.getState().settleSelection();
    }
    pointer.current.over = false;
    const controller = getActiveViewport();
    if (controller) {
      controller.controls.enabled = true;
      controller.edgeView.setHover(null);
    }
    updateRing(false, false, 0);
    // updateRing only reads refs and the store
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentLost]);

  /** Edges under the ring swept from (x0, y0) to (x1, y1), client pixels. */
  function brushHits(x0: number, y0: number, x1: number, y1: number, out: number[]): number[] {
    out.length = 0;
    const controller = getActiveViewport();
    const table = useApp.getState().edges;
    if (!controller || !table || brushable.current.length === 0 || !surface.current.usable) return out;
    const canvas = controller.renderer.domElement;
    const rect = canvas.getBoundingClientRect();
    const width = rect.width || canvas.clientWidth || 1;
    const height = rect.height || canvas.clientHeight || 1;
    const camera = controller.camera;
    camera.updateMatrixWorld();
    const eye = camera.position;
    const pixelAt = (p: Vector3) =>
      (2 * Math.tan((camera.fov * Math.PI) / 360) * eye.distanceTo(p)) / height;
    return edgesInBrush(
      {
        table,
        ids: brushable.current,
        camera,
        width,
        height,
        x0: x0 - rect.left,
        y0: y0 - rect.top,
        x1: x1 - rect.left,
        y1: y1 - rect.top,
        radius: useApp.getState().brush.radius,
        visible: (p) => surface.current.visible(eye, p, Math.max(pixelAt(p) * 4, 1e-3)),
      },
      out,
    );
  }

  const ray = new Ray();
  function overModel(clientX: number, clientY: number): boolean {
    const controller = getActiveViewport();
    if (!controller || !surface.current.usable) return false;
    controller.screenToRay(clientX, clientY, ray);
    return surface.current.pick(ray) !== null;
  }

  function currentMode(): HoverMode {
    const active = paint.current;
    if (active) return active.value === 1 ? 'add' : 'remove';
    return pointer.current.alt ? 'remove' : 'add';
  }

  function updateRing(visible: boolean, active: boolean, count: number) {
    const ring = ringRef.current;
    if (!ring) return;
    const r = useApp.getState().brush.radius;
    ring.style.width = `${2 * r}px`;
    ring.style.height = `${2 * r}px`;
    ring.style.transform = `translate(${pointer.current.x - r}px, ${pointer.current.y - r}px)`;
    ring.dataset.mode = currentMode();
    ring.classList.toggle('is-visible', visible);
    ring.classList.toggle('is-active', active);
    ring.classList.toggle('has-hits', count > 0);
  }

  function scheduleHover() {
    if (frame.current !== 0) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const controller = getActiveViewport();
      const state = useApp.getState();
      const show =
        pointer.current.over &&
        !state.documentLost &&
        Boolean(state.edges) &&
        Boolean(state.selected) &&
        state.tool === 'select' &&
        !state.navHeld;
      if (!controller || !show) {
        controller?.edgeView.setHover(null);
        updateRing(false, false, 0);
        return;
      }
      const { x, y } = pointer.current;
      const under = brushHits(x, y, x, y, []);
      const selected = state.selected!;
      // Everything under the ring: unselected edges are add candidates,
      // selected ones are removal candidates.
      const add = under.filter((id) => !selected[id]);
      const remove = under.filter((id) => selected[id]);
      controller.edgeView.setHover({ add, remove }, currentMode());
      updateRing(true, paint.current !== null, under.length);
    });
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // A lost document has no selectable edges; do not start a stroke that
    // cannot be committed (pointer-up still runs for any stroke already active).
    if (useApp.getState().documentLost) return;
    if (event.button !== 0 && event.button !== 2) return;
    const state = useApp.getState();
    // A press on the canvas takes keyboard focus off any sidebar control, so
    // Space (hold to orbit) and the other shortcuts reach the viewport.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    if (!state.selected || !state.edges) return;
    if (state.tool !== 'select' || state.navHeld) return; // the camera owns this drag
    const controller = getActiveViewport();
    if (!controller) return;

    pointer.current = { x: event.clientX, y: event.clientY, alt: event.altKey, over: true };
    const under = brushHits(event.clientX, event.clientY, event.clientX, event.clientY, hits.current);
    if (under.length === 0 && !overModel(event.clientX, event.clientY)) return; // orbit / pan

    event.preventDefault();
    stageRef.current?.setPointerCapture(event.pointerId);
    controller.controls.enabled = false;

    // Left adds, right removes. Alt+left also removes for trackpad users.
    const value: 0 | 1 = event.button === 2 || event.altKey ? 0 : 1;
    state.rememberSelection();
    paint.current = { value, pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY };
    if (under.length > 0) state.toggleEdges(under, value === 1);
    scheduleHover();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    // A stroke that was active when the worker was lost must stop painting;
    // the documentLost effect ends it and restores the camera.
    if (useApp.getState().documentLost) return;
    pointer.current.x = event.clientX;
    pointer.current.y = event.clientY;
    pointer.current.alt = event.altKey;
    pointer.current.over = true;

    const active = paint.current;
    if (active && active.pointerId === event.pointerId) {
      const swept = brushHits(active.lastX, active.lastY, event.clientX, event.clientY, hits.current);
      if (swept.length > 0) useApp.getState().toggleEdges(swept, active.value === 1);
      active.lastX = event.clientX;
      active.lastY = event.clientY;
    }
    scheduleHover();
  };

  const endPaint = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!paint.current || paint.current.pointerId !== event.pointerId) return;
    paint.current = null;
    stageRef.current?.releasePointerCapture?.(event.pointerId);
    const controller = getActiveViewport();
    if (controller) controller.controls.enabled = true;
    // A stroke that changed nothing (a click on bare surface) is not an undo step.
    useApp.getState().settleSelection();
    scheduleHover();
  };

  const onPointerLeave = () => {
    if (paint.current) return;
    pointer.current.over = false;
    scheduleHover();
  };

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: endPaint,
    onPointerCancel: endPaint,
    onPointerLeave,
    onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => event.preventDefault(),
  };
}

