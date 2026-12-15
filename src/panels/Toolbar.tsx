import { IconButton, Segmented } from '../ui';
import {
  BrushIcon,
  FitIcon,
  HelpIcon,
  HiddenEdgesIcon,
  OrbitIcon,
  RedoIcon,
  SmoothShadeIcon,
  UndoIcon,
  WireframeIcon,
} from '../ui/icons';
import { countSelected, useApp } from '../state/store';
import { getActiveViewport } from '../viewport/registry';

const COMPARE_OPTIONS = [
  { value: 'original', label: 'Original' },
  { value: 'bevel', label: 'Bevel' },
];

/**
 * Floating tool and view strip over the viewport: how the pointer behaves, undo,
 * original-versus-bevel, and the display toggles. Document-level things (file,
 * edges, bevel, export) live in the inspector.
 */
export function Toolbar() {
  const meta = useApp((state) => state.meta);
  const tool = useApp((state) => state.tool);
  const navHeld = useApp((state) => state.navHeld);
  const setTool = useApp((state) => state.setTool);
  const canUndo = useApp((state) => state.history.length > 0);
  const canRedo = useApp((state) => state.future.length > 0);
  const undo = useApp((state) => state.undoSelection);
  const redo = useApp((state) => state.redoSelection);
  const showPreview = useApp((state) => state.showPreview);
  const setShowPreview = useApp((state) => state.setShowPreview);
  const hasPreview = useApp((state) => state.preview !== null);
  const showWireframe = useApp((state) => state.showWireframe);
  const setShowWireframe = useApp((state) => state.setShowWireframe);
  const showOccludedEdges = useApp((state) => state.showOccludedEdges);
  const setShowOccludedEdges = useApp((state) => state.setShowOccludedEdges);
  const smooth = useApp((state) => state.params.smoothing === 'creased');
  const setParams = useApp((state) => state.setParams);
  const setHelpOpen = useApp((state) => state.setHelpOpen);
  const hasSelection = useApp((state) => countSelected(state.selected) > 0);

  if (!meta) return null;

  // Holding Space shows the orbit tool as active without changing the choice.
  const orbiting = tool === 'orbit' || navHeld;

  return (
    <div className="toolbar" role="group" aria-label="Tools and view">
      <div className="toolbar-group">
        <IconButton
          label="Select edges (S)"
          icon={<BrushIcon />}
          tooltipSide="bottom"
          active={!orbiting}
          onClick={() => setTool('select')}
        />
        <IconButton
          label="Orbit (R, or hold Space)"
          icon={<OrbitIcon />}
          tooltipSide="bottom"
          active={orbiting}
          onClick={() => setTool('orbit')}
        />
      </div>

      <span className="toolbar-sep" aria-hidden="true" />

      <div className="toolbar-group">
        <IconButton
          label="Undo selection (Ctrl+Z)"
          icon={<UndoIcon />}
          tooltipSide="bottom"
          disabled={!canUndo}
          onClick={undo}
        />
        <IconButton
          label="Redo selection (Ctrl+Shift+Z)"
          icon={<RedoIcon />}
          tooltipSide="bottom"
          disabled={!canRedo}
          onClick={redo}
        />
      </div>

      <span className="toolbar-sep" aria-hidden="true" />

      <Segmented
        size="sm"
        label="Compare original and bevel (C)"
        value={showPreview && hasPreview ? 'bevel' : 'original'}
        options={COMPARE_OPTIONS}
        disabled={!hasSelection || !hasPreview}
        onChange={(value) => setShowPreview(value === 'bevel')}
      />

      <span className="toolbar-sep" aria-hidden="true" />

      <div className="toolbar-group">
        <IconButton
          label="Wireframe (W)"
          icon={<WireframeIcon />}
          tooltipSide="bottom"
          active={showWireframe}
          onClick={() => setShowWireframe(!showWireframe)}
        />
        <IconButton
          label="Dotted hidden edges (H)"
          icon={<HiddenEdgesIcon />}
          tooltipSide="bottom"
          active={showOccludedEdges}
          onClick={() => setShowOccludedEdges(!showOccludedEdges)}
        />
        <IconButton
          label={smooth ? 'Smooth shading: creased at 30°' : 'Flat shading'}
          icon={<SmoothShadeIcon />}
          tooltipSide="bottom"
          active={smooth}
          onClick={() => setParams({ smoothing: smooth ? 'flat' : 'creased' })}
        />
        <IconButton
          label="Fit to view (F)"
          icon={<FitIcon />}
          tooltipSide="bottom"
          onClick={() => getActiveViewport()?.frame()}
        />
      </div>

      <span className="toolbar-sep" aria-hidden="true" />

      <IconButton
        label="Keyboard and mouse help (?)"
        icon={<HelpIcon />}
        tooltipSide="bottom"
        onClick={() => setHelpOpen(true)}
      />
    </div>
  );
}
