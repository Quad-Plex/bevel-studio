import { lazy, Suspense, useEffect } from 'react';
import { Viewport } from '../viewport/Viewport';
import { Toolbar } from '../panels/Toolbar';
import { Inspector } from '../panels/Inspector';
import { HintBar } from '../panels/HintBar';
import { Notice } from '../panels/Notice';
import { ShortcutsDialog } from '../panels/ShortcutsDialog';
import { useLivePreview } from '../state/useLivePreview';
import { useApp } from '../state/store';
import { useShortcuts } from './useShortcuts';
import '../panels/panels.css';

const Gallery = lazy(() => import('../dev/Gallery').then((m) => ({ default: m.Gallery })));

/**
 * App shell: the stage (viewport plus its floating tool strip and hints) next
 * to the docked inspector. The inspector is a real column, not an overlay, so
 * the canvas resizes with it and the model is always framed in the part you can
 * actually see. Without a model the stage takes the whole window.
 */
export function App() {
  useLivePreview();
  useShortcuts();

  const fileName = useApp((state) => state.fileName);
  const dirty = useApp((state) => state.dirty);

  useEffect(() => {
    const title = fileName ? `${fileName} · Bevel Studio` : 'Bevel Studio';
    document.title = dirty ? `• ${title}` : title;
  }, [fileName, dirty]);

  // Edits that never reached an STL are worth a browser warning before the tab
  // (or desktop window) goes away.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const dev = new URLSearchParams(location.search).has('gallery');

  if (dev) {
    return (
      <Suspense fallback={null}>
        <Gallery />
      </Suspense>
    );
  }

  return (
    <div className="app-shell">
      <main className="stage">
        <Viewport />
        <div className="chrome">
          <Toolbar />
          <HintBar />
          <Notice />
        </div>
      </main>
      <Inspector />
      <ShortcutsDialog />
    </div>
  );
}
