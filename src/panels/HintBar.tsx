import { Fragment } from 'react';
import { useApp } from '../state/store';
import { HINTS_LOOP, HINTS_ORBIT, HINTS_SELECT } from './shortcuts';

/**
 * A short, permanent legend under the viewport. It follows the active tool, so
 * it only ever lists what the pointer will actually do right now; the full map
 * is one click (or `?`) away. Permanent because the left/right button split is
 * the one interaction nobody guesses.
 */
export function HintBar() {
  const meta = useApp((state) => state.meta);
  const orbiting = useApp((state) => state.tool === 'orbit' || state.navHeld);
  const selectionMode = useApp((state) => state.selectionMode);
  const setHelpOpen = useApp((state) => state.setHelpOpen);
  if (!meta) return null;

  const hints = orbiting ? HINTS_ORBIT : selectionMode === 'loop' ? HINTS_LOOP : HINTS_SELECT;

  return (
    <div className="hintbar" role="note" aria-label="Controls">
      {hints.map((hint) => (
        <span key={hint.label} className="hint">
          <span className="hint-keys">
            {hint.keys.map((key, index) => (
              <Fragment key={key}>
                {index > 0 && <span className="hint-sep">/</span>}
                <kbd>{key}</kbd>
              </Fragment>
            ))}
          </span>
          <span className="hint-label">{hint.label}</span>
        </span>
      ))}
      <button type="button" className="hint hint-more" onClick={() => setHelpOpen(true)}>
        <kbd>?</kbd>
        <span className="hint-label">All shortcuts</span>
      </button>
    </div>
  );
}
