import { useMemo } from 'react';
import { Button, IconButton, Segmented, Slider, Toggle, Tooltip } from '../ui';
import { CheckIcon, DownloadIcon, FileIcon, FolderOpenIcon, WarningIcon } from '../ui/icons';
import { formatDelta, formatNumber } from '../ui/format';
import { exportBlocker } from '../engine/exportGate';
import { DEFAULT_BEVEL, type MeshWarning, type RepairRecord } from '../engine/types';
import {
  BRUSH_MAX,
  BRUSH_MIN,
  countCandidates,
  countSelected,
  useApp,
  type SelectionMode,
} from '../state/store';
import { exportModel } from '../state/export';
import { checksStatus } from './checks';
import { Notes, type Note } from './Notes';
import { Section } from './Section';

const SEGMENT_OPTIONS = [1, 2, 3, 4, 6, 8].map((n) => ({ value: String(n), label: String(n) }));

const BRUSH_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'outside', label: 'Outside' },
  { value: 'inside', label: 'Inside' },
];

const SELECT_MODE_OPTIONS = [
  { value: 'brush', label: 'Brush' },
  { value: 'loop', label: 'Loop' },
];

/**
 * Docked right-hand inspector: the model, which edges, how to bevel them and
 * what came out, with Export pinned at the bottom so it never scrolls away.
 * Every control writes straight to the store; the live-preview hook watches the
 * store, so nothing needs an apply button.
 */
export function Inspector() {
  const meta = useApp((state) => state.meta);
  const edges = useApp((state) => state.edges);
  const fileName = useApp((state) => state.fileName);
  const preview = useApp((state) => state.preview);
  const importWarnings = useApp((state) => state.warnings);
  const repairs = useApp((state) => state.repairs);
  const params = useApp((state) => state.params);
  const setParams = useApp((state) => state.setParams);
  const resetParams = useApp((state) => state.resetParams);
  const selected = useApp((state) => state.selected);
  const phase = useApp((state) => state.phase);
  const importingName = useApp((state) => state.importingName);
  const exporting = useApp((state) => state.exporting);
  const progress = useApp((state) => state.progress);
  const documentLost = useApp((state) => state.documentLost);
  const showPreview = useApp((state) => state.showPreview);
  const brush = useApp((state) => state.brush);
  const setBrush = useApp((state) => state.setBrush);
  const selectionMode = useApp((state) => state.selectionMode);
  const setSelectionMode = useApp((state) => state.setSelectionMode);
  const setTool = useApp((state) => state.setTool);
  const selectSharp = useApp((state) => state.selectSharp);
  const clearSelection = useApp((state) => state.clearSelection);
  const requestOpen = useApp((state) => state.requestOpen);

  const candidates = useMemo(() => countCandidates(edges), [edges]);
  const previewFresh = preview !== null && !preview.stale;
  const notes = useMemo(
    () =>
      buildNotes(
        importWarnings,
        repairs,
        showPreview && preview && !preview.stale ? preview.warnings : undefined,
        params.clampOverlap,
      ),
    [importWarnings, repairs, showPreview, preview, params.clampOverlap],
  );

  if (!meta) return null;

  const count = countSelected(selected);
  const showResult = showPreview && count > 0 && preview !== null;
  // A stale preview is still the mesh on screen; its numbers are dimmed and the
  // Checks line says "Updating" until the matching result arrives.
  const shown = preview ? preview.meta : meta;
  const computing = phase === 'beveling' || (preview?.stale ?? false);
  const importing = phase === 'importing';
  const crossingsDeferred =
    previewFresh && preview
      ? preview.warnings.some((warning) => warning.code === 'bevel.crossingsDeferred')
      : false;
  const delta = showResult && meta.volume > 0 ? (shown.volume - meta.volume) / meta.volume : 0;
  const [sx, sy, sz] = meta.bbox.size;

  // A lost document is the first thing to say: its mesh is still on screen,
  // but reopening the file is the only cure.
  const lostNote = 'The document must be reopened before it can be exported.';
  // What would be written is the bevel, whichever of the two the viewport shows:
  // the Original view must not make a result that cannot be exported look fine.
  // A broken source is the first thing to say, even before "select an edge":
  // selecting edges cannot fix it. A stale preview's facts are ignored: the
  // worker is the only source that can judge the new parameters.
  const shownMeta = previewFresh && preview ? preview.meta : meta;
  const blocked = documentLost
    ? lostNote
    : (exportBlocker(
        shownMeta.watertight,
        previewFresh && preview ? preview.selfIntersections : 0,
        shownMeta.degenerateTriangles,
      ) ?? (count === 0 ? 'Select at least one edge to export a bevel.' : null));

  const exportProgress =
    exporting && progress?.job === 'export'
      ? `${progress.stage} · ${Math.round(Math.min(1, Math.max(0, progress.value)) * 100)} %`
      : null;

  const checks = checksStatus(
    shownMeta,
    previewFresh && preview ? preview.selfIntersections : 0,
    crossingsDeferred,
    { documentLost, computing },
  );
  const checksIcon =
    checks.tone === 'is-bad' ? (
      <WarningIcon size={14} />
    ) : checks.tone === 'is-pending' ? (
      <span className="bs-spinner" aria-hidden="true" />
    ) : (
      <CheckIcon size={14} />
    );
  const paramsAtDefault =
    params.width === DEFAULT_BEVEL.width &&
    params.segments === DEFAULT_BEVEL.segments &&
    params.profile === DEFAULT_BEVEL.profile &&
    params.clampOverlap === DEFAULT_BEVEL.clampOverlap;

  return (
    <aside className="inspector" aria-label="Bevel inspector">
      <header className="inspector-head">
        <span className="model-icon" aria-hidden="true">
          <FileIcon size={18} />
        </span>
        <div className="model-text">
          <h1 className="model-name" title={fileName ?? undefined}>
            {fileName ?? 'Untitled'}
          </h1>
          <p className="model-sub">
            {formatNumber(sx, 1)} × {formatNumber(sy, 1)} × {formatNumber(sz, 1)} mm
            <span aria-hidden="true"> · </span>
            {formatNumber(meta.triangles)} triangles
          </p>
        </div>
        <IconButton
          label="Open another STL (Ctrl+O)"
          icon={<FolderOpenIcon size={17} />}
          variant="secondary"
          tooltipSide="bottom"
          disabled={importing}
          onClick={requestOpen}
        />
      </header>

      <div className="inspector-body">
        <Section
          title="Edges"
          meta={`${formatNumber(candidates)} outside ${candidates === 1 ? 'edge' : 'edges'} detected`}
        >
          <div className="edge-summary" data-edge-summary="" data-selected={count} data-candidates={candidates}>
            <p className="edge-count">
              <span className="swatch swatch--selection" aria-hidden="true" />
              <strong className="inspector-title">
                {count === 0 ? 'No edges selected' : `${formatNumber(count)} ${count === 1 ? 'edge' : 'edges'} selected`}
              </strong>
            </p>
          </div>

          <div className="edge-actions">
            <Tooltip content="Add every sharp outside (convex) edge">
              <Button size="sm" block onClick={() => selectSharp('outside', true)} disabled={documentLost}>
                All outside
              </Button>
            </Tooltip>
            <Tooltip content="Add every sharp inside (concave) edge">
              <Button size="sm" block onClick={() => selectSharp('inside', true)} disabled={documentLost}>
                All inside
              </Button>
            </Tooltip>
            <Button
              size="sm"
              variant="ghost"
              block
              onClick={clearSelection}
              disabled={count === 0 || documentLost}
            >
              Clear
            </Button>
          </div>

          <div className="field-inline">
            <span className="bs-field__label">Select mode</span>
            <Segmented
              size="sm"
              label="Select mode"
              value={selectionMode}
              options={SELECT_MODE_OPTIONS}
              onChange={(mode) => {
                setSelectionMode(mode as SelectionMode);
                setTool('select');
              }}
            />
          </div>

          <div className="field-inline">
            <span className="bs-field__label">Brush picks</span>
            <Segmented
              size="sm"
              label="Brush picks"
              value={brush.filter}
              options={BRUSH_OPTIONS}
              onChange={(filter) => setBrush({ filter: filter as typeof brush.filter })}
            />
          </div>

          <Slider
            label={selectionMode === 'loop' ? 'Pick radius' : 'Brush size'}
            value={brush.radius}
            min={BRUSH_MIN}
            max={BRUSH_MAX}
            step={1}
            unit="px"
            onChange={(radius) => setBrush({ radius })}
          />
        </Section>

        <Section
          title="Bevel"
          meta={
            <div className="section-tools">
              {computing && (
                <span className="busy" role="status">
                  <span className="bs-spinner" aria-hidden="true" />
                  Updating
                </span>
              )}
              <button
                type="button"
                className="section-reset"
                title="Restore the default width, segments, profile and Auto-limit"
                disabled={paramsAtDefault || documentLost}
                onClick={resetParams}
              >
                Reset
              </button>
            </div>
          }
        >
          <Slider
            label="Width"
            value={params.width}
            min={0.05}
            max={3}
            step={0.05}
            hardMin={0.01}
            hardMax={10}
            unit="mm"
            editable
            disabled={documentLost}
            onChange={(width) => setParams({ width })}
          />

          <div className="field">
            <div className="bs-field__head">
              <span className="bs-field__label">Segments</span>
              <span className="field-caption">{params.segments === 1 ? 'Chamfer' : 'Rounded'}</span>
            </div>
            <Segmented
              label="Segments"
              value={String(params.segments)}
              options={SEGMENT_OPTIONS}
              disabled={documentLost}
              onChange={(value) => setParams({ segments: Number(value) })}
            />
          </div>

          <Slider
            label="Profile"
            value={params.profile}
            min={0}
            max={1}
            step={0.05}
            hardMin={0}
            hardMax={1}
            editable
            onChange={(profile) => setParams({ profile })}
            disabled={params.segments === 1 || documentLost}
            note={params.segments === 1 ? 'a chamfer has none' : '0.5 = circular'}
          />

          <Toggle
            label="Auto-limit width"
            checked={params.clampOverlap}
            onChange={(clampOverlap) => setParams({ clampOverlap })}
            description="Shrink a bevel where walls or gaps are too tight for it."
            disabled={documentLost}
          />
        </Section>

        {/* Warnings live in the scrolling body, right under the controls that cause
            them; only the numbers and Export are pinned. */}
        <Section title="Checks">
          <p className={`mesh-status ${checks.tone}`}>
            {checksIcon}
            {checks.text}
          </p>

          <Notes notes={notes} />
        </Section>
      </div>

      <footer className="inspector-foot">
        <dl
          className={`stats${computing ? ' is-stale' : ''}`}
          aria-label={showResult ? 'Result' : 'Original model'}
        >
          <div>
            <dt>Triangles</dt>
            <dd>{formatNumber(shown.triangles)}</dd>
          </div>
          <div>
            <dt>Volume mm³</dt>
            <dd>{formatNumber(shown.volume, 1)}</dd>
          </div>
          <div>
            <dt>Change</dt>
            <dd>{showResult ? formatDelta(delta) : '—'}</dd>
          </div>
        </dl>

        <Button
          variant="primary"
          size="lg"
          block
          icon={<DownloadIcon size={16} />}
          onClick={() => void exportModel()}
          disabled={blocked !== null || importing}
          loading={exporting}
        >
          Export STL
        </Button>
        <p className={`inspector-note${blocked && !importing ? ' is-blocked' : ''}`} role="status">
          {importing
            ? `Reading ${importingName ?? 'STL'}…`
            : exporting
              ? (exportProgress ?? 'Preparing export…')
              : (blocked ?? (
                  <>
                    Binary STL in millimetres, origin kept. <kbd>Ctrl</kbd> <kbd>S</kbd>
                  </>
                ))}
        </p>
      </footer>
    </aside>
  );
}

/**
 * Fold the three sources of messages into one list: what the file needed on
 * import, what the importer repaired, and what the kernel reported for the
 * current bevel. Routine welding is left out: every STL needs it.
 */
function buildNotes(
  imported: MeshWarning[],
  repairs: RepairRecord[],
  bevel: MeshWarning[] | undefined,
  clampOverlap: boolean,
): Note[] {
  const notes = new Map<string, Note>();
  const add = (id: string, severity: Note['severity'], message: string) => {
    if (!notes.has(id)) notes.set(id, { id, severity, message });
  };

  for (const warning of imported) add(`import:${warning.code}`, warning.severity, warning.message);

  for (const repair of repairs) {
    // the routine weld of duplicate corners is not news; a looser one that moved vertices is
    if (repair.code === 'weld' && !repair.detail.includes('apart')) continue;
    add(`repair:${repair.code}`, 'info', `Repaired on import: ${repair.detail}.`);
  }

  for (const warning of bevel ?? []) {
    if (warning.code === 'bevel.clamped') {
      // The advice only applies while Auto-limit is what clamped the width;
      // with it off, keep the fact but do not tell the user to turn it off.
      add(
        `bevel:${warning.code}`,
        clampOverlap ? 'warning' : 'info',
        clampOverlap
          ? `${warning.message} Turn off Auto-limit to force the full width.`
          : warning.message,
      );
    } else {
      add(`bevel:${warning.code}`, warning.severity, warning.message);
    }
  }

  return [...notes.values()];
}
