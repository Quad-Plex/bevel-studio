import { Fragment, useEffect, useRef } from 'react';
import { IconButton } from '../ui';
import { CloseIcon } from '../ui/icons';
import { useApp } from '../state/store';
import { SHORTCUT_GROUPS } from './shortcuts';

/** Every mouse and keyboard gesture, opened from the toolbar or with `?`. */
export function ShortcutsDialog() {
  const open = useApp((state) => state.helpOpen);
  const setOpen = useApp((state) => state.setHelpOpen);
  const dialogRef = useRef<HTMLElement | null>(null);

  // Move focus in, give it back on close. The close button is the only stop, so
  // Tab stays inside the dialog.
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.querySelector<HTMLElement>('button')?.focus();
    return () => previous?.focus?.();
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="dialog-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOpen(false);
      }}
    >
      <section
        ref={dialogRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        onKeyDown={(event) => {
          if (event.key === 'Tab') event.preventDefault();
        }}
      >
        <header className="dialog-head">
          <h2 id="shortcuts-title" className="dialog-title">
            Keyboard and mouse
          </h2>
          <IconButton label="Close (Esc)" icon={<CloseIcon />} onClick={() => setOpen(false)} />
        </header>

        <div className="dialog-grid">
          {SHORTCUT_GROUPS.map((group) => (
            <div key={group.title} className="shortcut-group">
              <h3 className="shortcut-title">{group.title}</h3>
              <dl className="shortcut-list">
                {group.items.map((item) => (
                  <div key={item.label} className="shortcut">
                    <dt>
                      {item.combos.map((combo, comboIndex) => (
                        <Fragment key={combo.join('+')}>
                          {comboIndex > 0 && <span className="shortcut-or">or</span>}
                          <span className="shortcut-combo">
                            {combo.map((key, keyIndex) => (
                              <Fragment key={key}>
                                {keyIndex > 0 && <span className="shortcut-plus">+</span>}
                                <kbd>{key}</kbd>
                              </Fragment>
                            ))}
                          </span>
                        </Fragment>
                      ))}
                    </dt>
                    <dd>{item.label}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
