import { useId, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { clamp, formatValue } from './format';

export type SliderProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  onChange: (v: number) => void;
  disabled?: boolean;
  hint?: string;
  /** Show the value as a text field so an exact number can be typed. */
  editable?: boolean;
  /**
   * Limits for typed values when they differ from the track: the track stays a
   * comfortable range while a typed number may go beyond it.
   */
  hardMin?: number;
  hardMax?: number;
  /** Replaces the right-hand readout, e.g. "Chamfer"; not used when editable. */
  caption?: string;
  /** Quiet text beside the label, for a hint that should not cost a row. */
  note?: string;
};

/**
 * Native range input under a custom skin: keyboard and screen-reader behaviour
 * come from the platform, the filled track and 14 px thumb are ours. With
 * `editable` the readout is a text field: Enter or blur commits, Escape
 * reverts, Up/Down step.
 */
export function Slider({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
  disabled = false,
  hint,
  editable = false,
  hardMin,
  hardMax,
  caption,
  note,
}: SliderProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const range = max - min;
  const pct = range > 0 ? clamp(((value - min) / range) * 100, 0, 100) : 0;
  const style = { '--_fill': `${pct.toFixed(3)}%` } as CSSProperties;
  const display = `${formatValue(value, step)}${unit ? ` ${unit}` : ''}`;

  const [draft, setDraft] = useState<string | null>(null);
  const cancel = useRef(false);

  const lo = hardMin ?? min;
  const hi = hardMax ?? max;

  const commit = () => {
    if (draft === null) return;
    // Accept a decimal comma: the field is plain text so locale never rewrites it.
    const parsed = Number(draft.trim().replace(',', '.'));
    if (draft.trim() !== '' && Number.isFinite(parsed)) {
      const next = Number(clamp(parsed, lo, hi).toFixed(3));
      if (next !== value) onChange(next);
    }
    setDraft(null);
  };

  const nudge = (direction: 1 | -1) => {
    const next = Number(clamp(value + direction * step, lo, hi).toFixed(3));
    if (next !== value) onChange(next);
    setDraft(null);
  };

  return (
    <div className={`bs-field bs-slider${disabled ? ' is-disabled' : ''}`}>
      <div className="bs-field__head">
        <label className="bs-field__label" htmlFor={id}>
          {label}
        </label>
        {note && <span className="bs-field__note">{note}</span>}

        {editable ? (
          <label className={`bs-value bs-value--input${disabled ? ' is-disabled' : ''}`}>
            <input
              className="bs-value__input"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              aria-label={`${label}${unit ? ` in ${unit}` : ''}`}
              disabled={disabled}
              value={draft ?? formatValue(value, step)}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setDraft(event.currentTarget.value)}
              onBlur={() => {
                if (cancel.current) {
                  cancel.current = false;
                  setDraft(null);
                  return;
                }
                commit();
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  event.currentTarget.blur();
                } else if (event.key === 'Escape') {
                  cancel.current = true;
                  event.currentTarget.blur();
                } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                  event.preventDefault();
                  nudge(event.key === 'ArrowUp' ? 1 : -1);
                }
              }}
            />
            {unit && <span className="bs-value__unit">{unit}</span>}
          </label>
        ) : (
          <span className="bs-value" aria-hidden="true">
            {caption ?? formatValue(value, step)}
            {!caption && unit && <span className="bs-value__unit">{unit}</span>}
          </span>
        )}
      </div>

      <input
        id={id}
        className="bs-slider__input"
        type="range"
        min={min}
        max={max}
        step={step}
        value={clamp(value, min, max)}
        disabled={disabled}
        style={style}
        aria-valuetext={display}
        aria-describedby={hint ? hintId : undefined}
        onChange={(event) => {
          const next = event.currentTarget.valueAsNumber;
          if (Number.isFinite(next)) onChange(next);
        }}
      />

      {hint && (
        <p className="bs-field__hint" id={hintId}>
          {hint}
        </p>
      )}
    </div>
  );
}
