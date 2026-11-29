import { useMemo } from 'react';
import { Button, IconButton, Segmented, Slider, Toggle, Tooltip } from '../ui';
import { CheckIcon, DownloadIcon, FileIcon, FolderOpenIcon, WarningIcon } from '../ui/icons';
import { formatDelta, formatNumber } from '../ui/format';
import { exportBlocker } from '../engine/exportGate';
import type { MeshWarning, RepairRecord } from '../engine/types';
import { BRUSH_MAX, BRUSH_MIN, countCandidates, countSelected, useApp } from '../state/store';
import { exportModel } from '../state/export';
import { Notes, type Note } from './Notes';
import { Section } from './Section';

const SEGMENT_OPTIONS = [1, 2, 3, 4, 6, 8].map((n) => ({ value: String(n), label: String(n) }));

const BRUSH_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'outside', label: 'Outside' },
  { value: 'inside', label: 'Inside' },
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
  const selected = useApp((state) => state.selected);
  const phase = useApp((state) => state.phase);
  const exporting = useApp((state) => state.exporting);
  const showPreview = useApp((state) => state.showPreview);
  const brush = useApp((state) => state.brush);
  const setBrush = useApp((state) => state.setBrush);
  const selectSharp = useApp((state) => state.selectSharp);
  const clearSelection = useApp((state) => state.clearSelection);
  const requestOpen = useApp((state) => state.requestOpen);

  const candidates = useMemo(() => countCandidates(edges), [edges]);
  const notes = useMemo(
    () => buildNotes(importWarnings, repairs, showPreview ? preview?.warnings : undefined),
    [importWarnings, repairs, showPreview, preview],
  );

  if (!meta) return null;

  const count = countSelected(selected);
  const showResult = showPreview && count > 0 && preview !== null;
  const shown = showResult ? preview.meta : meta;
  const crossings = preview?.selfIntersections ?? 0;
  const computing = phase === 'beveling';
  const delta = showResult && meta.volume > 0 ? (shown.volume - meta.volume) / meta.volume : 0;
  const [sx, sy, sz] = meta.bbox.size;

  // What would be written is the bevel, whichever of the two the viewport shows:
  // the Original view must not make a result that cannot be exported look fine.
  const blocked =
    count === 0
      ? 'Select at least one edge to export a bevel.'
      : exportBlocker((preview?.meta ?? meta).watertight, crossings);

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
              <Button size="sm" block onClick={() => selectSharp('outside', true)}>
                All outside
              </Button>
            </Tooltip>
            <Tooltip content="Add every sharp inside (concave) edge">
              <Button size="sm" block onClick={() => selectSharp('inside', true)}>
                All inside
              </Button>
            </Tooltip>
            <Button size="sm" variant="ghost" block onClick={clearSelection} disabled={count === 0}>
              Clear
            </Button>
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
            label="Brush size"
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
            computing && (
              <span className="busy" role="status">
                <span className="bs-spinner" aria-hidden="true" />
                Updating
              </span>
            )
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
            disabled={params.segments === 1}
            note={params.segments === 1 ? 'a chamfer has none' : '0.5 = circular'}
          />

          <Toggle
            label="Auto-limit width"
            checked={params.clampOverlap}
            onChange={(clampOverlap) => setParams({ clampOverlap })}
            description="Shrink a bevel where walls or gaps are too tight for it."
          />
        </Section>

        {/* Warnings live in the scrolling body, right under the controls that cause
            them; only the numbers and Export are pinned. */}
        <Section title="Checks">
          <p className={`mesh-status${shown.watertight ? ' is-ok' : ' is-bad'}`}>
            {shown.watertight ? <CheckIcon size={14} /> : <WarningIcon size={14} />}
            {shown.watertight ? 'Watertight, ready to print' : 'Not watertight'}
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
          disabled={blocked !== null}
          loading={exporting}
        >
          Export STL
        </Button>
        <p className={`inspector-note${blocked ? ' is-blocked' : ''}`} role="status">
          {blocked ?? (
            <>
              Binary STL in millimetres, origin kept. <kbd>Ctrl</kbd> <kbd>S</kbd>
            </>
          )}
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
      // The one note a user can act on: say how.
      add(
        `bevel:${warning.code}`,
        'warning',
        `${warning.message} Turn off Auto-limit to force the full width.`,
      );
    } else {
      add(`bevel:${warning.code}`, warning.severity, warning.message);
    }
  }

  return [...notes.values()];
}
