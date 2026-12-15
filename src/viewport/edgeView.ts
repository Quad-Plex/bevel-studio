import {
  BufferAttribute,
  BufferGeometry,
  DynamicDrawUsage,
  GreaterDepth,
  Group,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  Sphere,
  Vector3,
} from 'three';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import {
  EDGE_BOUNDARY,
  EDGE_NON_MANIFOLD,
  type EdgeTable,
} from '../engine/types';

/** Above this many selected edges, fat lines cost more than they are worth. */
export const FAT_EDGE_LIMIT = 30_000;

const EDGE_COLOR = 0x7f8f97;
const EDGE_OPACITY = 0.22;
const FAT_WIDTH = 2.2;
const HOVER_WIDTH = 4;
/** Hidden dabs are a touch thinner than the solid line so they read as a ghost of it. */
const HIDDEN_WIDTH_FACTOR = 0.78;
const HIDDEN_SELECTION_OPACITY = 0.64;
const HIDDEN_HOVER_OPACITY = 0.82;
/** Dash pattern in CSS pixels: a short dab and a clear gap read as dotted at any zoom. */
export const HIDDEN_DASH_PX = 3;
export const HIDDEN_GAP_PX = 4;

/**
 * Clip-space pull toward the camera (in NDC z) for the thin dashed hidden
 * pass. GL_LINES ignores `polygonOffset`, so without this a thin hidden line
 * lying on a visible surface can win a depth tie and speckle through as dots.
 * About four 24-bit depth units: enough to break ties, tiny enough that edges
 * actually behind the model still pass the GreaterDepth test.
 */
export const THIN_HIDDEN_DEPTH_BIAS = 5e-7;

const EMPTY_IDS: readonly number[] = [];

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function copyIds(target: number[], source: readonly number[]): void {
  target.length = source.length;
  for (let i = 0; i < source.length; i++) target[i] = source[i];
}

function applyThinHiddenDepthBias(material: LineDashedMaterial): void {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace(
      '#include <project_vertex>',
      `#include <project_vertex>\n\tgl_Position.z -= ${THIN_HIDDEN_DEPTH_BIAS.toExponential(6)} * gl_Position.w;`,
    );
  };
  material.customProgramCacheKey = () => `edge-thin-hidden-depth-bias:${THIN_HIDDEN_DEPTH_BIAS}`;
  material.needsUpdate = true;
}

function createThinHiddenMaterial(color: string, opacity: number): LineDashedMaterial {
  const material = new LineDashedMaterial({
    color,
    transparent: true,
    opacity,
    depthWrite: false,
    depthTest: true,
    depthFunc: GreaterDepth,
    toneMapped: false,
    dashSize: HIDDEN_DASH_PX,
    gapSize: HIDDEN_GAP_PX,
    scale: 1,
  });
  applyThinHiddenDepthBias(material);
  return material;
}

export type HoverMode = 'add' | 'remove';

/**
 * Edge overlay.
 *
 * Two base layers:
 *  - every edge as a thin `LineSegments` (one static buffer, zero-copy from the
 *    edge table's packed positions);
 *  - selected edges as screen-space fat lines (`LineSegments2`).
 *
 * Every highlighted layer (selection and both hover colours) has two passes
 * sharing one geometry: a visible solid pass depth-tested against the model,
 * and a hidden dashed pass that only passes where the edge is behind the model
 * (`depthFunc: GreaterDepth`). The hidden pass is toggled by `showOccludedEdges`
 * without touching the buffers, so the full loop reads through the part.
 *
 * The table-dependent buffers are built once per `EdgeTable`. Selection changes
 * only rewrite the selection buffer (fat lines) or the draw range of the thin
 * fallback, so a click never rebuilds the 1 M-edge base layer.
 */
export class EdgeView {
  readonly group = new Group();

  private readonly baseMaterial: LineBasicMaterial;
  private readonly fatMaterial: LineMaterial;
  private readonly fatHiddenMaterial: LineMaterial;
  private readonly fallbackMaterial: LineBasicMaterial;
  private readonly fallbackHiddenMaterial: LineDashedMaterial;
  private worldPerPixel = 0.05;
  private showOccludedEdges = true;

  private table: EdgeTable | null = null;
  private selection: Uint8Array | null = null;
  private edgeCount = 0;

  private baseGeometry: BufferGeometry | null = null;
  private baseLines: LineSegments<BufferGeometry, LineBasicMaterial> | null = null;

  private fatGeometry: LineSegmentsGeometry | null = null;
  private fatBuffer: InstancedInterleavedBuffer | null = null;
  private fatData: Float32Array | null = null;
  private fatDistanceBuffer: InstancedInterleavedBuffer | null = null;
  private fatDistanceData: Float32Array | null = null;
  private fatCore: LineSegments2 | null = null;
  private fatHiddenCore: LineSegments2 | null = null;

  /** Hover preview: unselected edges (a click adds them) and selected ones (removable). */
  private readonly hover: Record<HoverMode, HoverLayer>;
  private hoverMode: HoverMode | null = null;
  private hoverRevision: number | undefined;
  private hoverVisible = false;
  private readonly hoverAddIds: number[] = [];
  private readonly hoverRemoveIds: number[] = [];

  private fallbackGeometry: BufferGeometry | null = null;
  private fallbackData: Float32Array | null = null;
  private fallbackDistanceData: Float32Array | null = null;
  private fallbackCapacity = 0;
  private fallbackLines: LineSegments<BufferGeometry, LineBasicMaterial> | null = null;
  private fallbackHiddenLines: LineSegments<BufferGeometry, LineDashedMaterial> | null = null;

  constructor(
    private readonly invalidate: () => void,
    selectionColor: string,
    hoverColors: Record<HoverMode, string> = { add: '#7de2c3', remove: '#ff6b6b' },
  ) {
    this.hover = {
      add: new HoverLayer(this.group, hoverColors.add, 'edges-hover-add'),
      remove: new HoverLayer(this.group, hoverColors.remove, 'edges-hover-remove'),
    };
    this.group.name = 'edge-overlay';

    this.baseMaterial = new LineBasicMaterial({
      color: EDGE_COLOR,
      transparent: true,
      opacity: EDGE_OPACITY,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    this.fatMaterial = new LineMaterial({
      color: selectionColor,
      linewidth: FAT_WIDTH,
      worldUnits: false,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      depthTest: true,
      toneMapped: false,
      alphaToCoverage: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.fatHiddenMaterial = new LineMaterial({
      color: selectionColor,
      linewidth: FAT_WIDTH * HIDDEN_WIDTH_FACTOR,
      worldUnits: false,
      transparent: true,
      opacity: HIDDEN_SELECTION_OPACITY,
      depthWrite: false,
      depthTest: true,
      depthFunc: GreaterDepth,
      toneMapped: false,
      alphaToCoverage: true,
      dashed: true,
      dashSize: HIDDEN_DASH_PX,
      gapSize: HIDDEN_GAP_PX,
      dashScale: 1,
      // Pull the hidden pass slightly toward the camera, less than the visible
      // pass does, so an edge lying on the visible face fails the Greater depth
      // test instead of leaking speckles through as dashes.
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    this.fallbackMaterial = new LineBasicMaterial({
      color: selectionColor,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.fallbackHiddenMaterial = createThinHiddenMaterial(
      selectionColor,
      HIDDEN_SELECTION_OPACITY,
    );

    this.setDashScale();
  }

  /** The material resolution is in CSS pixels; call this whenever the canvas resizes. */
  setResolution(width: number, height: number): void {
    this.fatMaterial.resolution.set(width, height);
    this.fatHiddenMaterial.resolution.set(width, height);
    this.hover.add.setResolution(width, height);
    this.hover.remove.setResolution(width, height);
  }

  /**
   * Edges under the selection brush, drawn on top: `add` are not selected yet
   * (a left click adds them), `remove` are selected (a right click removes
   * them). The group matching the pending action `mode` is drawn at full
   * strength, the other one dimmed. `null` hides both.
   *
   * `revision` is an optional caller token for the hover content. When it and
   * `mode` are unchanged the call returns before comparing or uploading
   * anything, so a hovered loop that stays under the cursor across camera
   * frames costs no O(loop) work. Without it the ids are compared directly
   * (allocation-free) against the previous snapshot; unchanged layers are not
   * rewritten, and a mode-only change updates materials without touching the
   * geometry buffers.
   */
  setHover(
    groups: { add: readonly number[]; remove: readonly number[] } | null,
    mode: HoverMode = 'add',
    revision?: number,
  ): void {
    const add = groups ? groups.add : EMPTY_IDS;
    const remove = groups ? groups.remove : EMPTY_IDS;
    if (add.length === 0 && remove.length === 0) {
      if (!this.hoverVisible && this.hoverMode === null) return;
      this.hoverVisible = false;
      this.hoverMode = null;
      this.hoverRevision = undefined;
      this.hoverAddIds.length = 0;
      this.hoverRemoveIds.length = 0;
      this.hover.add.show(this.table, EMPTY_IDS, false);
      this.hover.remove.show(this.table, EMPTY_IDS, false);
      this.invalidate();
      return;
    }

    if (
      this.hoverVisible &&
      mode === this.hoverMode &&
      revision !== undefined &&
      revision === this.hoverRevision
    ) {
      return;
    }

    const addChanged = !sameIds(this.hoverAddIds, add);
    const removeChanged = !sameIds(this.hoverRemoveIds, remove);
    const modeChanged = mode !== this.hoverMode;
    if (!addChanged && !removeChanged && !modeChanged && this.hoverVisible) {
      if (revision !== undefined) this.hoverRevision = revision;
      return;
    }

    if (addChanged || !this.hoverVisible) {
      copyIds(this.hoverAddIds, add);
      this.hover.add.show(this.table, add, mode === 'add');
    } else if (modeChanged) {
      this.hover.add.setActive(mode === 'add');
    }
    if (removeChanged || !this.hoverVisible) {
      copyIds(this.hoverRemoveIds, remove);
      this.hover.remove.show(this.table, remove, mode === 'remove');
    } else if (modeChanged) {
      this.hover.remove.setActive(mode === 'remove');
    }
    this.hoverVisible = true;
    this.hoverMode = mode;
    this.hoverRevision = revision;
    this.invalidate();
  }

  /**
   * Show or hide the dotted occluded pass of every highlighted edge layer.
   * The buffers stay intact; re-enabling shows the current selection and hover
   * immediately, without waiting for the pointer to move.
   */
  setShowOccludedEdges(on: boolean): void {
    if (this.showOccludedEdges === on) return;
    this.showOccludedEdges = on;
    if (this.fatHiddenCore) {
      this.fatHiddenCore.visible = on && Boolean(this.fatCore?.visible);
    }
    if (this.fallbackHiddenLines) {
      this.fallbackHiddenLines.visible = on && Boolean(this.fallbackLines?.visible);
    }
    this.hover.add.setOccluded(on);
    this.hover.remove.setOccluded(on);
    this.invalidate();
  }

  /** World units per screen pixel at the model, used to overlap fat segments. */
  setPixelScale(worldPerPixel: number): void {
    if (!Number.isFinite(worldPerPixel) || worldPerPixel <= 0) return;
    this.worldPerPixel = worldPerPixel;
    this.setDashScale();
  }

  /** Zoom changes the overlap needed to close segment joins; refill when it drifts. */
  refreshScale(worldPerPixel: number): void {
    if (!(worldPerPixel > 0)) return;
    const drifted = Math.abs(worldPerPixel - this.worldPerPixel) / this.worldPerPixel >= 0.05;
    this.worldPerPixel = worldPerPixel;
    // Keep the dash pattern the same number of screen pixels even for small zooms.
    this.setDashScale();
    if (!drifted) return;
    this.applySelection();
    this.invalidate();
  }

  setEdges(table: EdgeTable | null, selection: Uint8Array | null): void {
    if (table !== this.table) this.rebuild(table);
    this.selection = selection;
    this.applySelection();
    this.invalidate();
  }

  /** Selection-only update. Does nothing when no table has been set yet. */
  setSelection(selection: Uint8Array | null): void {
    this.selection = selection;
    this.applySelection();
    this.invalidate();
  }

  dispose(): void {
    this.releaseTable();
    this.baseMaterial.dispose();
    this.fatMaterial.dispose();
    this.fatHiddenMaterial.dispose();
    this.fallbackMaterial.dispose();
    this.fallbackHiddenMaterial.dispose();
    this.hover.add.dispose();
    this.hover.remove.dispose();
    this.group.removeFromParent();
  }

  private setDashScale(): void {
    const scale = 1 / this.worldPerPixel;
    this.fatHiddenMaterial.dashScale = scale;
    this.fallbackHiddenMaterial.scale = scale;
    this.hover.add.setDashScale(scale);
    this.hover.remove.setDashScale(scale);
  }

  private rebuild(table: EdgeTable | null): void {
    this.releaseTable();
    this.table = table;
    this.selection = null;
    if (!table) return;

    const edgeCount = Math.min(table.count, Math.floor(table.position.length / 6));
    this.edgeCount = edgeCount;
    if (edgeCount <= 0) return;

    // Base layer: only feature edges. Drawing every triangle diagonal turns a
    // curved wall into a moiré of faint lines; flat edges carry no information.
    const feature: number[] = [];
    for (let i = 0; i < edgeCount; i++) {
      const flags = table.flags[i];
      if (table.dihedral[i] >= 15 || (flags & (EDGE_BOUNDARY | EDGE_NON_MANIFOLD)) !== 0) {
        feature.push(i);
      }
    }
    const featurePositions = new Float32Array(feature.length * 6);
    for (let i = 0; i < feature.length; i++) {
      const from = feature[i] * 6;
      featurePositions.set(table.position.subarray(from, from + 6), i * 6);
    }

    const baseGeometry = new BufferGeometry();
    baseGeometry.setAttribute('position', new BufferAttribute(featurePositions, 3));
    this.baseGeometry = baseGeometry;
    this.baseLines = new LineSegments(baseGeometry, this.baseMaterial);
    this.baseLines.name = 'edges-feature';
    this.baseLines.frustumCulled = false;
    this.baseLines.renderOrder = 1;
    this.group.add(this.baseLines);

    // Fat layer: room for the cap only, positions are written on selection change.
    const capacity = Math.min(FAT_EDGE_LIMIT, edgeCount);
    const data = new Float32Array(capacity * 6);
    const buffer = new InstancedInterleavedBuffer(data, 6, 1);
    buffer.setUsage(DynamicDrawUsage);

    const distanceData = new Float32Array(capacity * 2);
    const distanceBuffer = new InstancedInterleavedBuffer(distanceData, 2, 1);
    distanceBuffer.setUsage(DynamicDrawUsage);

    const fatGeometry = new LineSegmentsGeometry();
    fatGeometry.setAttribute('instanceStart', new InterleavedBufferAttribute(buffer, 3, 0));
    fatGeometry.setAttribute('instanceEnd', new InterleavedBufferAttribute(buffer, 3, 3));
    fatGeometry.setAttribute('instanceDistanceStart', new InterleavedBufferAttribute(distanceBuffer, 1, 0));
    fatGeometry.setAttribute('instanceDistanceEnd', new InterleavedBufferAttribute(distanceBuffer, 1, 1));
    fatGeometry.instanceCount = 0;
    fatGeometry.boundingSphere = new Sphere(new Vector3(), Infinity);

    this.fatGeometry = fatGeometry;
    this.fatBuffer = buffer;
    this.fatData = data;
    this.fatDistanceBuffer = distanceBuffer;
    this.fatDistanceData = distanceData;

    this.fatCore = new LineSegments2(fatGeometry, this.fatMaterial);
    this.fatCore.name = 'edges-selected';
    this.fatCore.frustumCulled = false;
    this.fatCore.renderOrder = 3;
    this.fatCore.visible = false;

    this.fatHiddenCore = new LineSegments2(fatGeometry, this.fatHiddenMaterial);
    this.fatHiddenCore.name = 'edges-selected-hidden';
    this.fatHiddenCore.frustumCulled = false;
    this.fatHiddenCore.renderOrder = 4;
    this.fatHiddenCore.visible = false;

    this.group.add(this.fatCore, this.fatHiddenCore);
  }

  private applySelection(): void {
    const table = this.table;
    const selection = this.selection;

    if (!table || !selection || this.edgeCount <= 0) {
      this.hideFat();
      return;
    }

    const count = this.edgeCount;
    let selectedCount = 0;
    for (let i = 0; i < count; i++) {
      if (selection[i]) selectedCount++;
    }

    if (selectedCount === 0) {
      this.hideFat();
      return;
    }

    if (selectedCount <= FAT_EDGE_LIMIT) {
      this.fillFat(table, selection, count, selectedCount);
    } else {
      this.fillFallback(table, selection, count, selectedCount);
    }
  }

  private fillFat(
    table: EdgeTable,
    selection: Uint8Array,
    count: number,
    selectedCount: number,
  ): void {
    const data = this.fatData;
    const buffer = this.fatBuffer;
    const distance = this.fatDistanceData;
    const distanceBuffer = this.fatDistanceBuffer;
    const geometry = this.fatGeometry;
    const core = this.fatCore;
    const hiddenCore = this.fatHiddenCore;
    if (!data || !buffer || !distance || !distanceBuffer || !geometry || !core || !hiddenCore) return;

    // LineSegments2 draws each segment as an independent screen-space quad with
    // square caps. At a joint the outer corner leaves a wedge that shows the
    // background through it, which reads as a notch along a curve. Overlap the
    // segments by half a line width to close those wedges.
    const overlap = Math.max(this.worldPerPixel * FAT_WIDTH * 0.6, 1e-4);

    const positions = table.position;
    let offset = 0;
    let distanceOffset = 0;
    let running = 0;
    for (let i = 0; i < count; i++) {
      if (!selection[i]) continue;
      const p = i * 6;
      const x0 = positions[p];
      const y0 = positions[p + 1];
      const z0 = positions[p + 2];
      const x1 = positions[p + 3];
      const y1 = positions[p + 4];
      const z1 = positions[p + 5];

      const dx = x1 - x0;
      const dy = y1 - y0;
      const dz = z1 - z0;
      const length = Math.hypot(dx, dy, dz);
      const extend = length > overlap * 2 ? overlap / length : 0;

      data[offset] = x0 - dx * extend;
      data[offset + 1] = y0 - dy * extend;
      data[offset + 2] = z0 - dz * extend;
      data[offset + 3] = x1 + dx * extend;
      data[offset + 4] = y1 + dy * extend;
      data[offset + 5] = z1 + dz * extend;
      offset += 6;

      distance[distanceOffset] = running;
      distance[distanceOffset + 1] = running + length;
      running += length;
      distanceOffset += 2;
    }

    buffer.clearUpdateRanges();
    buffer.addUpdateRange(0, offset);
    buffer.needsUpdate = true;
    distanceBuffer.clearUpdateRanges();
    distanceBuffer.addUpdateRange(0, distanceOffset);
    distanceBuffer.needsUpdate = true;
    geometry.instanceCount = selectedCount;

    core.visible = true;
    hiddenCore.visible = this.showOccludedEdges;
    if (this.fallbackLines) this.fallbackLines.visible = false;
    if (this.fallbackHiddenLines) this.fallbackHiddenLines.visible = false;
  }

  /**
   * More than the fat-line cap: draw the selection as thin amber lines instead.
   * The buffer is only allocated once the user actually selects that many edges.
   */
  private fillFallback(
    table: EdgeTable,
    selection: Uint8Array,
    count: number,
    selectedCount: number,
  ): void {
    if (!this.fallbackGeometry || this.fallbackCapacity < selectedCount) {
      this.releaseFallback();
      const capacity = Math.max(selectedCount, Math.ceil(selectedCount * 1.25));
      const data = new Float32Array(capacity * 6);
      const distance = new Float32Array(capacity * 2);
      const geometry = new BufferGeometry();
      const attribute = new BufferAttribute(data, 3);
      attribute.setUsage(DynamicDrawUsage);
      const distanceAttribute = new BufferAttribute(distance, 1);
      distanceAttribute.setUsage(DynamicDrawUsage);
      geometry.setAttribute('position', attribute);
      geometry.setAttribute('lineDistance', distanceAttribute);
      geometry.setDrawRange(0, 0);
      geometry.boundingSphere = new Sphere(new Vector3(), Infinity);

      const lines = new LineSegments(geometry, this.fallbackMaterial);
      lines.name = 'edges-selected-thin';
      lines.frustumCulled = false;
      lines.renderOrder = 3;
      lines.visible = false;
      const hidden = new LineSegments(geometry, this.fallbackHiddenMaterial);
      hidden.name = 'edges-selected-thin-hidden';
      hidden.frustumCulled = false;
      hidden.renderOrder = 4;
      hidden.visible = false;
      this.group.add(lines, hidden);

      this.fallbackGeometry = geometry;
      this.fallbackData = data;
      this.fallbackDistanceData = distance;
      this.fallbackCapacity = capacity;
      this.fallbackLines = lines;
      this.fallbackHiddenLines = hidden;
    }

    const data = this.fallbackData;
    const distance = this.fallbackDistanceData;
    const geometry = this.fallbackGeometry;
    const lines = this.fallbackLines;
    const hidden = this.fallbackHiddenLines;
    if (!data || !distance || !geometry || !lines || !hidden) return;

    const positions = table.position;
    let offset = 0;
    let distanceOffset = 0;
    let running = 0;
    for (let i = 0; i < count; i++) {
      if (!selection[i]) continue;
      const p = i * 6;
      data[offset] = positions[p];
      data[offset + 1] = positions[p + 1];
      data[offset + 2] = positions[p + 2];
      data[offset + 3] = positions[p + 3];
      data[offset + 4] = positions[p + 4];
      data[offset + 5] = positions[p + 5];
      const length = Math.hypot(
        positions[p + 3] - positions[p],
        positions[p + 4] - positions[p + 1],
        positions[p + 5] - positions[p + 2],
      );
      distance[distanceOffset] = running;
      distance[distanceOffset + 1] = running + length;
      running += length;
      offset += 6;
      distanceOffset += 2;
    }

    const attribute = geometry.getAttribute('position') as BufferAttribute;
    attribute.clearUpdateRanges();
    attribute.addUpdateRange(0, offset);
    attribute.needsUpdate = true;
    const distanceAttribute = geometry.getAttribute('lineDistance') as BufferAttribute;
    distanceAttribute.clearUpdateRanges();
    distanceAttribute.addUpdateRange(0, distanceOffset);
    distanceAttribute.needsUpdate = true;
    geometry.setDrawRange(0, selectedCount * 2);

    this.hideFat(true);
    lines.visible = true;
    hidden.visible = this.showOccludedEdges;
  }

  /** Hide the fat layer; optionally keep the thin fallback untouched. */
  private hideFat(keepFallback = false): void {
    if (this.fatCore) this.fatCore.visible = false;
    if (this.fatHiddenCore) this.fatHiddenCore.visible = false;
    if (this.fatGeometry) this.fatGeometry.instanceCount = 0;
    if (!keepFallback) {
      if (this.fallbackLines) this.fallbackLines.visible = false;
      if (this.fallbackHiddenLines) this.fallbackHiddenLines.visible = false;
    }
  }

  private releaseTable(): void {
    this.group.clear();
    this.baseGeometry?.dispose();
    this.baseGeometry = null;
    this.baseLines = null;

    this.fatGeometry?.dispose();
    this.fatGeometry = null;
    this.fatBuffer = null;
    this.fatData = null;
    this.fatDistanceBuffer = null;
    this.fatDistanceData = null;
    this.fatCore = null;
    this.fatHiddenCore = null;

    this.releaseFallback();
    this.releaseHover();
    this.table = null;
    this.selection = null;
    this.edgeCount = 0;
  }

  private releaseHover(): void {
    this.hover.add.release();
    this.hover.remove.release();
    this.hoverMode = null;
    this.hoverRevision = undefined;
    this.hoverVisible = false;
    this.hoverAddIds.length = 0;
    this.hoverRemoveIds.length = 0;
  }

  private releaseFallback(): void {
    this.fallbackLines?.removeFromParent();
    this.fallbackHiddenLines?.removeFromParent();
    this.fallbackGeometry?.dispose();
    this.fallbackGeometry = null;
    this.fallbackData = null;
    this.fallbackDistanceData = null;
    this.fallbackCapacity = 0;
    this.fallbackLines = null;
    this.fallbackHiddenLines = null;
  }
}

/** One colour of the brush preview: solid where visible, dotted where occluded. */
class HoverLayer {
  private readonly material: LineMaterial;
  private readonly hiddenMaterial: LineMaterial;
  private readonly thinMaterial: LineBasicMaterial;
  private readonly thinHiddenMaterial: LineDashedMaterial;
  private lines: LineSegments2 | null = null;
  private hiddenLines: LineSegments2 | null = null;
  private geometry: LineSegmentsGeometry | null = null;
  private buffer: InstancedInterleavedBuffer | null = null;
  private data: Float32Array | null = null;
  private distanceBuffer: InstancedInterleavedBuffer | null = null;
  private distanceData: Float32Array | null = null;
  private thinLines: LineSegments<BufferGeometry, LineBasicMaterial> | null = null;
  private thinHiddenLines: LineSegments<BufferGeometry, LineDashedMaterial> | null = null;
  private thinGeometry: BufferGeometry | null = null;
  private thinData: Float32Array | null = null;
  private thinDistanceData: Float32Array | null = null;
  private thinCapacity = 0;
  private shown = false;
  private usingFallback = false;
  private showOccluded = true;

  constructor(
    private readonly group: Group,
    color: string,
    private readonly name: string,
  ) {
    this.material = new LineMaterial({
      color,
      linewidth: HOVER_WIDTH,
      worldUnits: false,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      depthTest: true,
      toneMapped: false,
      alphaToCoverage: true,
      // Same small pull toward the camera as the selection layer. The brush
      // already rejected hidden edges, and a source edge can sit inside the
      // beveled preview surface's display depth.
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.hiddenMaterial = new LineMaterial({
      color,
      linewidth: HOVER_WIDTH * HIDDEN_WIDTH_FACTOR,
      worldUnits: false,
      transparent: true,
      opacity: HIDDEN_HOVER_OPACITY,
      depthWrite: false,
      depthTest: true,
      depthFunc: GreaterDepth,
      toneMapped: false,
      alphaToCoverage: true,
      dashed: true,
      dashSize: HIDDEN_DASH_PX,
      gapSize: HIDDEN_GAP_PX,
      dashScale: 1,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.thinMaterial = new LineBasicMaterial({
      color,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.thinHiddenMaterial = createThinHiddenMaterial(color, HIDDEN_HOVER_OPACITY);
  }

  setResolution(width: number, height: number): void {
    this.material.resolution.set(width, height);
    this.hiddenMaterial.resolution.set(width, height);
  }

  setDashScale(scale: number): void {
    this.hiddenMaterial.dashScale = scale;
    this.thinHiddenMaterial.scale = scale;
  }

  setOccluded(on: boolean): void {
    this.showOccluded = on;
    this.syncVisibility();
  }

  /** Update full/dimmed styling without rewriting the geometry buffers. */
  setActive(active: boolean): void {
    this.applyStyle(active);
  }

  private applyStyle(active: boolean): void {
    const width = active ? HOVER_WIDTH : HOVER_WIDTH * 0.8;
    const opacity = active ? 0.95 : 0.85;
    const hiddenOpacity = active ? HIDDEN_HOVER_OPACITY : HIDDEN_HOVER_OPACITY * 0.82;
    this.material.linewidth = width;
    this.material.opacity = opacity;
    this.hiddenMaterial.linewidth = width * HIDDEN_WIDTH_FACTOR;
    this.hiddenMaterial.opacity = hiddenOpacity;
    this.thinMaterial.opacity = opacity;
    this.thinHiddenMaterial.opacity = hiddenOpacity;
  }

  private syncVisibility(): void {
    const visible = this.shown;
    const fat = visible && !this.usingFallback;
    const thin = visible && this.usingFallback;
    if (this.lines) this.lines.visible = fat;
    if (this.hiddenLines) this.hiddenLines.visible = fat && this.showOccluded;
    if (this.thinLines) this.thinLines.visible = thin;
    if (this.thinHiddenLines) this.thinHiddenLines.visible = thin && this.showOccluded;
  }

  show(table: EdgeTable | null, ids: readonly number[], active: boolean): void {
    this.applyStyle(active);
    if (!table || ids.length === 0) {
      this.shown = false;
      this.syncVisibility();
      return;
    }
    if (ids.length > FAT_EDGE_LIMIT) {
      this.usingFallback = true;
      this.fillThin(table, ids);
    } else {
      this.usingFallback = false;
      this.fillFat(table, ids);
    }
    this.syncVisibility();
  }

  private fillFat(table: EdgeTable, ids: readonly number[]): void {
    if (!this.data || this.data.length < ids.length * 6) {
      this.releaseFat();
      // Room for the current batch without the old 2x overallocation; the fat
      // path only ever runs at or below FAT_EDGE_LIMIT.
      const capacity = Math.max(64, Math.min(FAT_EDGE_LIMIT, Math.ceil(ids.length * 1.25)));
      const data = new Float32Array(capacity * 6);
      const buffer = new InstancedInterleavedBuffer(data, 6, 1);
      buffer.setUsage(DynamicDrawUsage);
      const distanceData = new Float32Array(capacity * 2);
      const distanceBuffer = new InstancedInterleavedBuffer(distanceData, 2, 1);
      distanceBuffer.setUsage(DynamicDrawUsage);
      const geometry = new LineSegmentsGeometry();
      geometry.setAttribute('instanceStart', new InterleavedBufferAttribute(buffer, 3, 0));
      geometry.setAttribute('instanceEnd', new InterleavedBufferAttribute(buffer, 3, 3));
      geometry.setAttribute('instanceDistanceStart', new InterleavedBufferAttribute(distanceBuffer, 1, 0));
      geometry.setAttribute('instanceDistanceEnd', new InterleavedBufferAttribute(distanceBuffer, 1, 1));
      geometry.boundingSphere = new Sphere(new Vector3(), Infinity);
      const lines = new LineSegments2(geometry, this.material);
      lines.name = this.name;
      lines.frustumCulled = false;
      lines.renderOrder = 5;
      lines.visible = false;
      const hiddenLines = new LineSegments2(geometry, this.hiddenMaterial);
      hiddenLines.name = `${this.name}-hidden`;
      hiddenLines.frustumCulled = false;
      hiddenLines.renderOrder = 6;
      hiddenLines.visible = false;
      this.group.add(lines, hiddenLines);
      this.data = data;
      this.buffer = buffer;
      this.distanceData = distanceData;
      this.distanceBuffer = distanceBuffer;
      this.geometry = geometry;
      this.lines = lines;
      this.hiddenLines = hiddenLines;
    }

    const positions = table.position;
    const data = this.data!;
    const distance = this.distanceData!;
    let offset = 0;
    let distanceOffset = 0;
    let running = 0;
    let count = 0;
    for (const id of ids) {
      if (!Number.isInteger(id) || id < 0) continue;
      const p = id * 6;
      if (p + 5 >= positions.length) continue;
      data[offset] = positions[p];
      data[offset + 1] = positions[p + 1];
      data[offset + 2] = positions[p + 2];
      data[offset + 3] = positions[p + 3];
      data[offset + 4] = positions[p + 4];
      data[offset + 5] = positions[p + 5];
      offset += 6;
      const length = Math.hypot(
        positions[p + 3] - positions[p],
        positions[p + 4] - positions[p + 1],
        positions[p + 5] - positions[p + 2],
      );
      distance[distanceOffset] = running;
      distance[distanceOffset + 1] = running + length;
      running += length;
      distanceOffset += 2;
      count++;
    }

    this.buffer!.clearUpdateRanges();
    this.buffer!.addUpdateRange(0, offset);
    this.buffer!.needsUpdate = true;
    this.distanceBuffer!.clearUpdateRanges();
    this.distanceBuffer!.addUpdateRange(0, distanceOffset);
    this.distanceBuffer!.needsUpdate = true;
    this.geometry!.instanceCount = count;
    this.shown = count > 0;
  }

  /** Above the fat-line cap: thin lines with the same solid and dotted passes. */
  private fillThin(table: EdgeTable, ids: readonly number[]): void {
    if (!this.thinGeometry || this.thinCapacity < ids.length) {
      this.releaseThin();
      const capacity = Math.max(ids.length, Math.ceil(ids.length * 1.25));
      const data = new Float32Array(capacity * 6);
      const distance = new Float32Array(capacity * 2);
      const geometry = new BufferGeometry();
      const position = new BufferAttribute(data, 3);
      position.setUsage(DynamicDrawUsage);
      const lineDistance = new BufferAttribute(distance, 1);
      lineDistance.setUsage(DynamicDrawUsage);
      geometry.setAttribute('position', position);
      geometry.setAttribute('lineDistance', lineDistance);
      geometry.setDrawRange(0, 0);
      geometry.boundingSphere = new Sphere(new Vector3(), Infinity);
      const lines = new LineSegments(geometry, this.thinMaterial);
      lines.name = `${this.name}-thin`;
      lines.frustumCulled = false;
      lines.renderOrder = 5;
      lines.visible = false;
      const hiddenLines = new LineSegments(geometry, this.thinHiddenMaterial);
      hiddenLines.name = `${this.name}-thin-hidden`;
      hiddenLines.frustumCulled = false;
      hiddenLines.renderOrder = 6;
      hiddenLines.visible = false;
      this.group.add(lines, hiddenLines);
      this.thinData = data;
      this.thinDistanceData = distance;
      this.thinGeometry = geometry;
      this.thinCapacity = capacity;
      this.thinLines = lines;
      this.thinHiddenLines = hiddenLines;
    }

    const data = this.thinData!;
    const distance = this.thinDistanceData!;
    const geometry = this.thinGeometry!;
    const positions = table.position;
    let offset = 0;
    let distanceOffset = 0;
    let running = 0;
    let count = 0;
    for (const id of ids) {
      if (!Number.isInteger(id) || id < 0) continue;
      const p = id * 6;
      if (p + 5 >= positions.length) continue;
      data[offset] = positions[p];
      data[offset + 1] = positions[p + 1];
      data[offset + 2] = positions[p + 2];
      data[offset + 3] = positions[p + 3];
      data[offset + 4] = positions[p + 4];
      data[offset + 5] = positions[p + 5];
      const length = Math.hypot(
        positions[p + 3] - positions[p],
        positions[p + 4] - positions[p + 1],
        positions[p + 5] - positions[p + 2],
      );
      distance[distanceOffset] = running;
      distance[distanceOffset + 1] = running + length;
      running += length;
      offset += 6;
      distanceOffset += 2;
      count++;
    }

    const attribute = geometry.getAttribute('position') as BufferAttribute;
    attribute.clearUpdateRanges();
    attribute.addUpdateRange(0, offset);
    attribute.needsUpdate = true;
    const distanceAttribute = geometry.getAttribute('lineDistance') as BufferAttribute;
    distanceAttribute.clearUpdateRanges();
    distanceAttribute.addUpdateRange(0, distanceOffset);
    distanceAttribute.needsUpdate = true;
    geometry.setDrawRange(0, count * 2);
    this.shown = count > 0;
  }

  private releaseFat(): void {
    this.lines?.removeFromParent();
    this.hiddenLines?.removeFromParent();
    this.geometry?.dispose();
    this.lines = null;
    this.hiddenLines = null;
    this.geometry = null;
    this.buffer = null;
    this.data = null;
    this.distanceBuffer = null;
    this.distanceData = null;
  }

  private releaseThin(): void {
    this.thinLines?.removeFromParent();
    this.thinHiddenLines?.removeFromParent();
    this.thinGeometry?.dispose();
    this.thinLines = null;
    this.thinHiddenLines = null;
    this.thinGeometry = null;
    this.thinData = null;
    this.thinDistanceData = null;
    this.thinCapacity = 0;
  }

  release(): void {
    this.releaseFat();
    this.releaseThin();
    this.shown = false;
    this.usingFallback = false;
  }

  dispose(): void {
    this.release();
    this.material.dispose();
    this.hiddenMaterial.dispose();
    this.thinMaterial.dispose();
    this.thinHiddenMaterial.dispose();
  }
}
