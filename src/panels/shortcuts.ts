/**
 * The user-facing map of every mouse and keyboard gesture, in one place so the
 * hint bar and the shortcuts dialog cannot drift apart. The handlers live in
 * `app/useShortcuts.ts` and `viewport/useEdgeSelection.ts`.
 */

/** One gesture; `combos` are alternatives, each a list of keys pressed together. */
export interface Shortcut {
  combos: string[][];
  label: string;
}

export interface ShortcutGroup {
  title: string;
  items: Shortcut[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: 'Select edges',
    items: [
      { combos: [['Click'], ['Drag']], label: 'Add the edges under the brush' },
      { combos: [['Right-click'], ['Right-drag'], ['Alt', 'Click']], label: 'Remove them again' },
      { combos: [['[']], label: 'Smaller brush' },
      { combos: [[']']], label: 'Larger brush' },
      { combos: [['A']], label: 'Select all detected outside edges' },
      { combos: [['Shift', 'A']], label: 'Deselect all detected outside edges' },
      { combos: [['Ctrl', 'Z']], label: 'Undo selection' },
      { combos: [['Ctrl', 'Shift', 'Z'], ['Ctrl', 'Y']], label: 'Redo selection' },
    ],
  },
  {
    title: 'Move the camera',
    items: [
      { combos: [['Space', 'Drag'], ['R']], label: 'Orbit (hold Space, or switch tool)' },
      { combos: [['Middle-drag']], label: 'Pan' },
      { combos: [['Wheel']], label: 'Zoom towards the cursor' },
      { combos: [['F'], ['Double-click']], label: 'Fit the model (double-click empty space)' },
    ],
  },
  {
    title: 'View',
    items: [
      { combos: [['C']], label: 'Compare the original with the bevel' },
      { combos: [['W']], label: 'Show triangle wireframe' },
      { combos: [['S']], label: 'Select tool (brush)' },
    ],
  },
  {
    title: 'File',
    items: [
      { combos: [['Ctrl', 'O']], label: 'Open an STL' },
      { combos: [['Ctrl', 'S']], label: 'Export the beveled STL' },
      { combos: [['?']], label: 'Show this list' },
    ],
  },
];

/** The short legend under the viewport; it changes with the active tool. */
export const HINTS_SELECT: Array<{ keys: string[]; label: string }> = [
  { keys: ['Click', 'Drag'], label: 'Add edges' },
  { keys: ['Right-click'], label: 'Remove' },
  { keys: ['[', ']'], label: 'Brush size' },
  { keys: ['Space'], label: 'Hold to orbit' },
];

export const HINTS_ORBIT: Array<{ keys: string[]; label: string }> = [
  { keys: ['Drag'], label: 'Orbit' },
  { keys: ['Middle-drag'], label: 'Pan' },
  { keys: ['Wheel'], label: 'Zoom' },
  { keys: ['S'], label: 'Back to select' },
];
