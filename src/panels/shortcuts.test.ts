import { describe, expect, it } from 'vitest';
import { HINTS_LOOP, SHORTCUT_GROUPS } from './shortcuts';

describe('selection shortcut copy', () => {
  it('lists the pick radius in loop hints', () => {
    const pickRadius = HINTS_LOOP.find(
      (hint) => hint.keys.includes('[') && hint.keys.includes(']'),
    );
    expect(pickRadius).toBeDefined();
    expect(pickRadius!.label.toLowerCase()).toContain('radius');
    expect(HINTS_LOOP.some((hint) => /loop/i.test(hint.label) && /drag/i.test(hint.label))).toBe(
      false,
    );
  });

  it('distinguishes brush-only drags from clicks in loop mode', () => {
    const items = SHORTCUT_GROUPS.find((group) => group.title === 'Select edges')?.items ?? [];
    const find = (combo: string) =>
      items.find((item) => item.combos.some((keys) => keys.length === 1 && keys[0] === combo));
    expect(find('Click')?.label).toContain('whole loop in loop mode');
    expect(find('Drag')?.label).toMatch(/brush mode only/i);
    expect(find('Right-drag')?.label).toMatch(/brush mode only/i);
    expect(find('Right-click')?.label).toMatch(/remove/i);
    expect(items.find((item) => item.combos.some((keys) => keys.join('+') === 'Alt+Click'))).toBeDefined();
    expect(items.some((item) => item.label.toLowerCase().includes('pick radius'))).toBe(true);
  });
});
