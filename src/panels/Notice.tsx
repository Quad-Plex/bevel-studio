import { useEffect } from 'react';
import { CheckIcon } from '../ui/icons';
import { useApp } from '../state/store';

const VISIBLE_MS = 5000;

/** A brief confirmation (a file was exported); errors have their own toast. */
export function Notice() {
  const notice = useApp((state) => state.notice);
  const setNotice = useApp((state) => state.setNotice);
  const id = notice?.id;

  useEffect(() => {
    if (id === undefined) return;
    const timer = window.setTimeout(() => setNotice(null), VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [id, setNotice]);

  if (!notice) return null;

  return (
    <div key={notice.id} className="vp-toast vp-toast--ok vp-toast--notice" role="status">
      <span className="vp-toast-icon" aria-hidden="true">
        <CheckIcon size={14} />
      </span>
      <p className="vp-toast-text">{notice.text}</p>
      <button
        type="button"
        className="vp-toast-close"
        aria-label="Dismiss"
        onClick={() => setNotice(null)}
      >
        ×
      </button>
    </div>
  );
}
