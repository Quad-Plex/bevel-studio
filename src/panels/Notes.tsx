import { WarningIcon } from '../ui/icons';

export interface Note {
  /** Stable key; also how duplicates are folded. */
  id: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

const ORDER = { error: 0, warning: 1, info: 2 } as const;

/**
 * Everything the engine had to say about the model and the bevel. Errors and
 * warnings are always visible, because they mean something was skipped or the
 * result may be wrong; informational notes fold away so they do not bury them.
 */
export function Notes({ notes }: { notes: Note[] }) {
  if (notes.length === 0) return null;

  const sorted = [...notes].sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
  const loud = sorted.filter((note) => note.severity !== 'info');
  const quiet = sorted.filter((note) => note.severity === 'info');

  return (
    <div className="notes" aria-live="polite">
      {loud.length > 0 && (
        <ul className="notes-list">
          {loud.map((note) => (
            <NoteRow key={note.id} note={note} />
          ))}
        </ul>
      )}

      {quiet.length > 0 && (
        <details className="notes-more">
          <summary>
            {quiet.length} {quiet.length === 1 ? 'note' : 'notes'}
          </summary>
          <ul className="notes-list">
            {quiet.map((note) => (
              <NoteRow key={note.id} note={note} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function NoteRow({ note }: { note: Note }) {
  return (
    <li className={`note note--${note.severity}`}>
      <span className="note-icon" aria-hidden="true">
        {note.severity === 'info' ? <span className="note-dot" /> : <WarningIcon size={14} />}
      </span>
      <span className="note-text">{note.message}</span>
    </li>
  );
}
