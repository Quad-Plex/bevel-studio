import { describe, expect, it, vi } from 'vitest';
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  GreaterDepth,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  type InterleavedBufferAttribute,
} from 'three';
import type { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import type { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { EDGE_CONVEX, type EdgeTable } from '../engine/types';
import { EdgeView, FAT_EDGE_LIMIT, THIN_HIDDEN_DEPTH_BIAS } from './edgeView';

function lineTable(count: number): EdgeTable {
  const position = new Float32Array(count * 6);
  const v = new Uint32Array(count * 2);
  for (let i = 0; i < count; i++) {
    position.set([i, 0, 0, i + 1, 0, 0], i * 6);
    v[i * 2] = i;
    v[i * 2 + 1] = i + 1;
  }
  return {
    count,
    v,
    position,
    dihedral: new Float32Array(count).fill(90),
    flags: new Uint8Array(count).fill(EDGE_CONVEX),
    maxWidth: new Float32Array(count).fill(1),
    tris: new Uint32Array(count * 2).fill(0xffffffff),
  };
}

function lineObject(view: EdgeView, name: string): LineSegments2 {
  const object = view.group.getObjectByName(name) as LineSegments2 | undefined;
  expect(object, name).toBeDefined();
  return object!;
}

function expectThinDepthBias(material: LineDashedMaterial): void {
  expect(material.customProgramCacheKey()).toContain('edge-thin-hidden-depth-bias:');
  const shader = {
    vertexShader: '#include <common>\n#include <project_vertex>\nvoid main() {}',
    fragmentShader: 'void main() {}',
  };
  material.onBeforeCompile(shader as never, undefined as never);
  expect(shader.vertexShader).toContain(
    `gl_Position.z -= ${THIN_HIDDEN_DEPTH_BIAS.toExponential(6)} * gl_Position.w;`,
  );
  expect(shader.vertexShader).toContain('#include <project_vertex>');
  expect(shader.fragmentShader).toBe('void main() {}');
}

describe('highlighted edge layers', () => {
  it('draws selected edges solid when visible and dashed behind the model', () => {
    const view = new EdgeView(() => {}, '#ffb65c');
    view.setResolution(800, 600);
    view.setPixelScale(0.1);
    view.setEdges(lineTable(4), Uint8Array.from([1, 0, 1, 0]));

    const solid = lineObject(view, 'edges-selected');
    const hidden = lineObject(view, 'edges-selected-hidden');
    const solidMaterial = solid.material as LineMaterial;
    const hiddenMaterial = hidden.material as LineMaterial;

    expect(solid.visible).toBe(true);
    expect(hidden.visible).toBe(true);
    expect(solidMaterial.dashed).toBe(false);
    expect(hiddenMaterial.dashed).toBe(true);
    expect(hiddenMaterial.depthTest).toBe(true);
    expect(hiddenMaterial.depthFunc).toBe(GreaterDepth);
    expect(hiddenMaterial.depthWrite).toBe(false);
    expect(hiddenMaterial.polygonOffsetFactor).toBeLessThan(0);
    expect(hiddenMaterial.polygonOffsetFactor).toBeGreaterThan(solidMaterial.polygonOffsetFactor);
    expect(hiddenMaterial.dashScale).toBeCloseTo(10, 9);
    expect(hidden.geometry).toBe(solid.geometry);
    expect(hidden.geometry.getAttribute('instanceDistanceStart')).toBeDefined();
    expect(hidden.geometry.getAttribute('instanceDistanceEnd')).toBeDefined();
    expect(hidden.geometry.instanceCount).toBe(2);
    view.dispose();
  });

  it('gives hover layers the same solid and dotted-hidden passes', () => {
    const view = new EdgeView(() => {}, '#ffb65c', { add: '#7de2c3', remove: '#ff6b6b' });
    view.setResolution(800, 600);
    view.setEdges(lineTable(4), new Uint8Array(4));
    view.setHover({ add: [0, 1], remove: [2] }, 'add');

    for (const name of ['edges-hover-add', 'edges-hover-remove']) {
      const solid = lineObject(view, name);
      const hidden = lineObject(view, `${name}-hidden`);
      const hiddenMaterial = hidden.material as LineMaterial;
      expect(solid.visible).toBe(true);
      expect(hidden.visible).toBe(true);
      expect(hiddenMaterial.dashed).toBe(true);
      expect(hiddenMaterial.depthFunc).toBe(GreaterDepth);
      expect(hidden.geometry).toBe(solid.geometry);
      expect(hidden.geometry.instanceCount).toBe(name === 'edges-hover-add' ? 2 : 1);
      expect(hidden.geometry.getAttribute('instanceDistanceStart')).toBeDefined();
    }

    view.setHover(null);
    expect(lineObject(view, 'edges-hover-add').visible).toBe(false);
    expect(lineObject(view, 'edges-hover-add-hidden').visible).toBe(false);
    view.dispose();
  });

  it('toggles every highlighted hidden pass without clearing the hover geometry', () => {
    const view = new EdgeView(() => {}, '#ffb65c');
    view.setResolution(800, 600);
    view.setEdges(lineTable(4), Uint8Array.from([1, 1, 0, 0]));
    view.setHover({ add: [2], remove: [0] }, 'remove');

    view.setShowOccludedEdges(false);
    expect(lineObject(view, 'edges-selected').visible).toBe(true);
    expect(lineObject(view, 'edges-selected-hidden').visible).toBe(false);
    expect(lineObject(view, 'edges-hover-add').visible).toBe(true);
    expect(lineObject(view, 'edges-hover-add-hidden').visible).toBe(false);
    expect(lineObject(view, 'edges-hover-remove').visible).toBe(true);
    expect(lineObject(view, 'edges-hover-remove-hidden').visible).toBe(false);
    expect(lineObject(view, 'edges-hover-add-hidden').geometry.instanceCount).toBe(1);

    // Selection edits while the dotted pass is off must not turn it back on.
    view.setSelection(Uint8Array.from([1, 0, 1, 0]));
    expect(lineObject(view, 'edges-selected').visible).toBe(true);
    expect(lineObject(view, 'edges-selected-hidden').visible).toBe(false);

    view.setShowOccludedEdges(true);
    expect(lineObject(view, 'edges-selected-hidden').visible).toBe(true);
    expect(lineObject(view, 'edges-hover-add-hidden').visible).toBe(true);
    expect(lineObject(view, 'edges-hover-remove-hidden').visible).toBe(true);
    view.dispose();
  });

  it('skips hover uploads when the ids are unchanged and changes mode without rewriting buffers', () => {
    const invalidate = vi.fn();
    const view = new EdgeView(invalidate, '#ffb65c', { add: '#7de2c3', remove: '#ff6b6b' });
    view.setResolution(800, 600);
    view.setEdges(lineTable(4), new Uint8Array(4));
    invalidate.mockClear();

    view.setHover({ add: [0, 1], remove: [2] }, 'add', 5);
    expect(invalidate).toHaveBeenCalledTimes(1);
    const addSolid = lineObject(view, 'edges-hover-add');
    const addHidden = lineObject(view, 'edges-hover-add-hidden');
    const removeSolid = lineObject(view, 'edges-hover-remove');
    const startAttribute = addSolid.geometry.getAttribute(
      'instanceStart',
    ) as unknown as InterleavedBufferAttribute;
    const distanceAttribute = addHidden.geometry.getAttribute(
      'instanceDistanceStart',
    ) as unknown as InterleavedBufferAttribute;
    const startVersion = startAttribute.data.version;
    const distanceVersion = distanceAttribute.data.version;
    const addMaterial = addSolid.material as LineMaterial;
    const removeMaterial = removeSolid.material as LineMaterial;
    const activeWidth = addMaterial.linewidth;
    expect(activeWidth).toBeGreaterThan(removeMaterial.linewidth);

    // Same revision and mode: no upload, no invalidation.
    view.setHover({ add: [0, 1], remove: [2] }, 'add', 5);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(startAttribute.data.version).toBe(startVersion);
    expect(distanceAttribute.data.version).toBe(distanceVersion);

    // Fresh arrays without a revision still compare ids without uploading.
    view.setHover({ add: [0, 1], remove: [2] }, 'add');
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(startAttribute.data.version).toBe(startVersion);

    // Active mode change only restyles materials.
    view.setHover({ add: [0, 1], remove: [2] }, 'remove', 6);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(startAttribute.data.version).toBe(startVersion);
    expect(distanceAttribute.data.version).toBe(distanceVersion);
    expect(addMaterial.linewidth).toBeLessThan(activeWidth);
    expect(removeMaterial.linewidth).toBeCloseTo(activeWidth, 9);

    // Content change uploads the changed layer.
    view.setHover({ add: [0], remove: [2] }, 'remove', 7);
    expect(invalidate).toHaveBeenCalledTimes(3);
    expect(startAttribute.data.version).toBeGreaterThan(startVersion);
    expect(distanceAttribute.data.version).toBeGreaterThan(distanceVersion);

    // Hiding resets the cache so the same revision can be shown again later.
    view.setHover(null);
    expect(invalidate).toHaveBeenCalledTimes(4);
    expect(lineObject(view, 'edges-hover-add').visible).toBe(false);
    view.setHover({ add: [0], remove: [2] }, 'remove', 7);
    expect(invalidate).toHaveBeenCalledTimes(5);
    expect(lineObject(view, 'edges-hover-add').visible).toBe(true);
    expect(startAttribute.data.version).toBeGreaterThan(startVersion);
    view.dispose();
  });

  it('uses thin hover lines above the fat-line cap with bounded buffers', () => {
    const view = new EdgeView(() => {}, '#ffb65c', { add: '#7de2c3', remove: '#ff6b6b' });
    view.setResolution(800, 600);
    view.setPixelScale(0.2);
    const count = FAT_EDGE_LIMIT + 2;
    view.setEdges(lineTable(count), new Uint8Array(count));
    const ids = Array.from({ length: count }, (_, i) => i);
    view.setHover({ add: ids, remove: [] }, 'add', 1);

    // No fat buffers are allocated for a hover above the cap.
    expect(view.group.getObjectByName('edges-hover-add')).toBeUndefined();
    expect(view.group.getObjectByName('edges-hover-add-hidden')).toBeUndefined();
    const thin = view.group.getObjectByName('edges-hover-add-thin') as
      | LineSegments<BufferGeometry, LineBasicMaterial>
      | undefined;
    const hidden = view.group.getObjectByName('edges-hover-add-thin-hidden') as
      | LineSegments<BufferGeometry, LineDashedMaterial>
      | undefined;
    expect(thin).toBeDefined();
    expect(hidden).toBeDefined();
    expect(thin!.visible).toBe(true);
    expect(hidden!.visible).toBe(true);
    expect(hidden!.geometry).toBe(thin!.geometry);
    expect(thin!.material.isLineBasicMaterial).toBe(true);
    expect(thin!.material.color.getHexString()).toBe(new Color('#7de2c3').getHexString());
    expect(hidden!.material.isLineDashedMaterial).toBe(true);
    expect(hidden!.material.color.getHexString()).toBe(new Color('#7de2c3').getHexString());
    expect(hidden!.material.depthFunc).toBe(GreaterDepth);
    expect(hidden!.material.scale).toBeCloseTo(5, 9);
    expectThinDepthBias(hidden!.material);

    const geometry = thin!.geometry;
    expect(geometry.getAttribute('lineDistance')).toBeDefined();
    expect(geometry.drawRange.count).toBe(count * 2);
    const capacity = (geometry.getAttribute('position') as BufferAttribute).count / 2;
    expect(capacity).toBeGreaterThanOrEqual(count);
    // 1.25x growth, not the old 2x buffer, for a large hover.
    expect(capacity).toBeLessThan(count * 1.5);

    view.setShowOccludedEdges(false);
    expect(thin!.visible).toBe(true);
    expect(hidden!.visible).toBe(false);
    view.setShowOccludedEdges(true);
    expect(thin!.visible).toBe(true);
    expect(hidden!.visible).toBe(true);

    // Back below the cap: fat lines return and the thin pass is hidden but kept.
    view.setHover({ add: [0], remove: [] }, 'add', 2);
    expect(view.group.getObjectByName('edges-hover-add-thin')).toBe(thin);
    expect(view.group.getObjectByName('edges-hover-add-thin-hidden')!.visible).toBe(false);
    const fat = lineObject(view, 'edges-hover-add');
    expect(fat.visible).toBe(true);
    expect(fat.geometry.instanceCount).toBe(1);

    // Above the cap again: the cached thin geometry is reused without rebuilding.
    view.setHover({ add: ids, remove: [] }, 'add', 3);
    expect(view.group.getObjectByName('edges-hover-add-thin')).toBe(thin);
    expect(thin!.visible).toBe(true);
    expect(view.group.getObjectByName('edges-hover-add')!.visible).toBe(false);

    // The remove colour also falls back to thin lines above the cap.
    view.setHover({ add: [], remove: ids }, 'remove', 4);
    const thinRemove = view.group.getObjectByName('edges-hover-remove-thin') as
      | LineSegments<BufferGeometry, LineBasicMaterial>
      | undefined;
    expect(thinRemove).toBeDefined();
    expect(thinRemove!.material.color.getHexString()).toBe(new Color('#ff6b6b').getHexString());
    expect(thinRemove!.visible).toBe(true);
    expect(view.group.getObjectByName('edges-hover-add-thin')!.visible).toBe(false);

    let disposed = false;
    thin!.geometry.addEventListener('dispose', () => {
      disposed = true;
    });
    view.dispose();
    expect(disposed).toBe(true);
  });

  it('keeps dashes the same number of screen pixels as the zoom changes', () => {
    const view = new EdgeView(() => {}, '#ffb65c');
    view.setResolution(800, 600);
    view.setPixelScale(0.1);
    view.setEdges(lineTable(4), Uint8Array.from([1, 0, 0, 0]));
    const hidden = lineObject(view, 'edges-selected-hidden').material as LineMaterial;

    view.setPixelScale(0.25);
    expect(hidden.dashScale).toBeCloseTo(4, 9);

    // A small zoom updates the dash scale without rebuilding selection buffers.
    const geometry = lineObject(view, 'edges-selected').geometry;
    view.refreshScale(0.26);
    expect(hidden.dashScale).toBeCloseTo(1 / 0.26, 9);
    expect(lineObject(view, 'edges-selected').geometry).toBe(geometry);

    view.refreshScale(0.5);
    expect(hidden.dashScale).toBeCloseTo(2, 9);
    view.dispose();
  });

  it('uses a dashed hidden pass on the thin fallback above the fat-line cap', () => {
    const view = new EdgeView(() => {}, '#ffb65c');
    view.setResolution(800, 600);
    view.setPixelScale(0.2);
    const count = FAT_EDGE_LIMIT + 2;
    const selection = new Uint8Array(count).fill(1);
    view.setEdges(lineTable(count), selection);

    const thin = lineObject(view, 'edges-selected-thin');
    const hidden = lineObject(view, 'edges-selected-thin-hidden');
    const material = hidden.material as unknown as LineDashedMaterial;
    expect(lineObject(view, 'edges-selected').visible).toBe(false);
    expect(lineObject(view, 'edges-selected-hidden').visible).toBe(false);
    expect(thin.visible).toBe(true);
    expect(hidden.visible).toBe(true);
    expect(hidden.geometry).toBe(thin.geometry);
    expect(material.isLineDashedMaterial).toBe(true);
    expect(material.depthFunc).toBe(GreaterDepth);
    expect(material.scale).toBeCloseTo(5, 9);
    expect(hidden.geometry.getAttribute('lineDistance')).toBeDefined();
    expectThinDepthBias(material);

    view.setShowOccludedEdges(false);
    expect(thin.visible).toBe(true);
    expect(hidden.visible).toBe(false);
    view.setShowOccludedEdges(true);
    expect(hidden.visible).toBe(true);
    view.dispose();
  });
});
