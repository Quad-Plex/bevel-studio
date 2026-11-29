import {
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { MathUtils } from 'three';
import type { MeshData } from '../engine/types';
import { useApp } from '../state/store';
import { useStlImport } from './import';
import { SupersededError, type CreasedShading } from './meshClient';
import { CREASE_ANGLE_DEGREES, DENSE_TRIANGLES } from './meshView';
import { shadingWorker } from './meshWorkers';
import { useEdgeSelection } from './useEdgeSelection';
import { clearActiveViewport, setActiveViewport } from './registry';
import { SceneController } from './scene';
import '../app/app.css';

/** Meshes above this many triangles have their normals made by a worker (see the mesh swap below). */
const ASYNC_SHADING_TRIANGLES = 20_000;

/**
 * Full-window viewport. Owns the renderer, the model, the edge overlay and the
 * import drop target; all document state lives in the store.
 */
export function Viewport() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const brushRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<SceneController | null>(null);
  const dragDepth = useRef(0);
  const fittedMesh = useRef<MeshData | null>(null);

  const [glError, setGlError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [building, setBuilding] = useState(false);
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  const baseMesh = useApp((state) => state.mesh);
  const previewMesh = useApp((state) => state.preview?.mesh ?? null);
  const previewBevelFaces = useApp((state) => state.preview?.bevelFaces ?? null);
  const showPreview = useApp((state) => state.showPreview);
  const showWireframe = useApp((state) => state.showWireframe);
  const meta = useApp((state) => state.meta);
  const edges = useApp((state) => state.edges);
  const selected = useApp((state) => state.selected);
  const phase = useApp((state) => state.phase);
  const smoothing = useApp((state) => state.params.smoothing);
  const importingName = useApp((state) => state.importingName);
  const storeError = useApp((state) => state.error);
  const brushing = useApp((state) => state.tool === 'select' && !state.navHeld);

  const importer = useStlImport();
  const selection = useEdgeSelection(hostRef, brushRef);

  // Dev affordance for automated screenshots: /?sample=1 loads the fixture.
  const autoSample = useRef(false);
  useEffect(() => {
    if (autoSample.current) return;
    if (!new URLSearchParams(location.search).has('sample')) return;
    autoSample.current = true;
    void importer.loadSample();
  }, [importer]);

  // Renderer lifecycle. StrictMode mounts, disposes and mounts again in dev, so
  // everything is created and released inside this one effect.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let controller: SceneController;
    try {
      controller = new SceneController(host);
    } catch (reason) {
      setGlError(reason instanceof Error ? reason.message : String(reason));
      return;
    }

    controllerRef.current = controller;
    fittedMesh.current = null;
    setActiveViewport(controller);
    controller.setWireframe(useApp.getState().showWireframe);

    return () => {
      controllerRef.current = null;
      clearActiveViewport(controller);
      controller.dispose();
    };
  }, []);

  // Swap the shaded mesh. A mesh of more than a few thousand triangles has its
  // creased normals worked out by a worker, so a preview of a large part no longer
  // stops the page for as long as that takes (the previous mesh stays on screen until
  // the new one is ready); a small one, and flat shading, build on the spot after
  // yielding one frame so the loading card can paint.
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;

    const mesh = showPreview ? previewMesh ?? baseMesh : baseMesh;
    if (!mesh) {
      controller.setMesh(null);
      fittedMesh.current = null;
      setBuilding(false);
      return;
    }

    const isBaseMesh = showPreview ? previewMesh === null : true;
    if (isBaseMesh) setBuilding(true);

    let cancelled = false;
    const show = (shading: CreasedShading | null) => {
      if (cancelled) return;
      const current = controllerRef.current;
      if (!current) {
        setBuilding(false);
        return;
      }

      try {
        current.setMesh(
          mesh,
          isBaseMesh ? meta?.bbox : undefined,
          smoothing === 'flat',
          isBaseMesh ? null : previewBevelFaces,
          shading,
        );
        if (isBaseMesh && baseMesh && fittedMesh.current !== baseMesh) {
          fittedMesh.current = baseMesh;
          current.frame(meta?.bbox);
        }
      } finally {
        setBuilding(false);
      }
    };

    const triangles = mesh.indices.length / 3;
    if (smoothing !== 'flat' && triangles > ASYNC_SHADING_TRIANGLES && triangles <= DENSE_TRIANGLES) {
      shadingWorker()
        .shade(mesh, MathUtils.degToRad(CREASE_ANGLE_DEGREES))
        .then(show, (error: unknown) => {
          // a replaced request belongs to a newer effect; anything else falls back to building here
          if (!(error instanceof SupersededError)) show(null);
        });
      return () => {
        cancelled = true;
      };
    }

    // setTimeout, not rAF: a background tab never fires animation frames, and the
    // model would sit on "Preparing model" until the tab is focused again.
    const handle = window.setTimeout(() => show(null), 0);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [baseMesh, previewMesh, previewBevelFaces, meta, showPreview, smoothing]);

  useEffect(() => {
    controllerRef.current?.setWireframe(showWireframe);
  }, [showWireframe]);

  // The overlay stays visible while previewing: the selection lives on the base
  // mesh, and hiding it would make the marked edges impossible to refine.
  useEffect(() => {
    controllerRef.current?.setEdges(edges, selected);
  }, [edges, selected]);

  // A new import starts with a clean slate for the toast.
  useEffect(() => {
    if (!storeError || phase === 'importing') setDismissedError(null);
  }, [storeError, phase]);

  // The inspector's Open button and Ctrl+O ask for the picker through the store;
  // the hidden file input lives here.
  const openRequest = useApp((state) => state.openRequest);
  const handledOpen = useRef(openRequest);
  useEffect(() => {
    if (openRequest === handledOpen.current) return;
    handledOpen.current = openRequest;
    importer.openPicker();
  }, [openRequest, importer]);

  // Dropping outside the viewport must not navigate the window to the file.
  useEffect(() => {
    const guard = (event: globalThis.DragEvent) => {
      if (event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files')) {
        event.preventDefault();
      }
    };

    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
    };
  }, []);

  const hasFileDrag = (event: ReactDragEvent<HTMLDivElement>): boolean =>
    Array.from(event.dataTransfer.types).includes('Files');

  const onDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasFileDrag(event)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };

  const onDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };

  const onDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);

    if (event.dataTransfer.files.length > 0) {
      void importer.loadFiles(Array.from(event.dataTransfer.files));
    }
  };

  const onStageDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (controller.isPointerOverModel(event.clientX, event.clientY)) return;
    controller.frame();
  };

  const hasMesh = Boolean(previewMesh ?? baseMesh);
  const busy = phase === 'importing' || building;
  const error =
    importer.error ?? (storeError && storeError !== dismissedError ? storeError : null);

  const dismissError = () => {
    if (importer.error) importer.dismissError();
    else setDismissedError(storeError);
  };

  return (
    <div
      className={`vp${dragging ? ' is-dragging' : ''}`}
      aria-busy={busy}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div
        ref={hostRef}
        className={`vp-stage${edges && brushing ? ' has-brush' : ''}`}
        onDoubleClick={onStageDoubleClick}
        {...selection}
      />
      <div ref={brushRef} className="vp-brush" aria-hidden="true" />

      {glError ? (
        <div className="vp-center">
          <section className="vp-card">
            <h1 className="vp-title">3D preview unavailable</h1>
            <p className="vp-sub">{glError}</p>
          </section>
        </div>
      ) : (
        <>
          {!hasMesh && !busy && (
            <div className="vp-center">
              <section
                className={`vp-card vp-card--welcome${dragging ? ' is-drop' : ''}`}
                aria-labelledby="vp-empty-title"
              >
                <CubeGlyph />
                <h1 id="vp-empty-title" className="vp-title">
                  {dragging ? 'Release to load' : 'Round off the edges of an STL'}
                </h1>
                <p className="vp-sub">Drop a file anywhere in this window, or choose one.</p>

                <ol className="vp-steps">
                  <li>
                    <span className="vp-step-no">1</span>
                    Open a model
                  </li>
                  <li>
                    <span className="vp-step-no">2</span>
                    Paint the edges
                  </li>
                  <li>
                    <span className="vp-step-no">3</span>
                    Tune and export
                  </li>
                </ol>

                <button type="button" className="vp-primary" onClick={importer.openPicker}>
                  Open STL
                  <kbd className="vp-kbd">Ctrl+O</kbd>
                </button>
                <button
                  type="button"
                  className="vp-link"
                  onClick={() => void importer.loadSample()}
                  disabled={importer.busy}
                >
                  Try the sample hook
                </button>

                <p className="vp-foot">
                  <span className="vp-foot-mono">STL · binary or ASCII · millimetres</span>
                  <span>Runs on this computer. Nothing is uploaded.</span>
                </p>
              </section>
            </div>
          )}

          {busy && (
            <div className="vp-center">
              <div className="vp-card vp-card--loading" role="status" aria-live="polite">
                <span className="vp-spinner" aria-hidden="true" />
                <h1 className="vp-title vp-title--sm">
                  {phase === 'importing'
                    ? `Reading ${importingName ?? 'STL'}`
                    : 'Preparing model'}
                </h1>
                <p className="vp-sub">
                  {phase === 'importing'
                    ? 'Parsing triangles and measuring the model.'
                    : 'Building the shaded view.'}
                </p>
              </div>
            </div>
          )}

          {hasMesh && dragging && (
            <div className="vp-drop-pill" aria-hidden="true">
              Release to load
            </div>
          )}
        </>
      )}

      {dragging && <div className="vp-drop-ring" aria-hidden="true" />}

      {error && (
        <div className="vp-toast" role="alert">
          <span className="vp-toast-dot" aria-hidden="true" />
          <p className="vp-toast-text">{error}</p>
          <button
            type="button"
            className="vp-toast-close"
            aria-label="Dismiss error"
            onClick={dismissError}
          >
            ×
          </button>
        </div>
      )}

      <input
        ref={importer.inputRef}
        className="vp-file"
        type="file"
        accept={importer.accept}
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const files = event.currentTarget.files
            ? Array.from(event.currentTarget.files)
            : [];
          event.currentTarget.value = '';
          void importer.loadFiles(files);
        }}
      />
    </div>
  );
}

function CubeGlyph() {
  return (
    <svg className="vp-glyph" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <path className="vp-glyph-top" d="M24 5 42 15 24 25 6 15Z" />
      <path className="vp-glyph-edge" d="M24 5 42 15v18L24 43 6 33V15Z" />
      <path className="vp-glyph-edge" d="M24 25v18M24 25 42 15M24 25 6 15" />
    </svg>
  );
}
