import type { ReactNode } from 'react';
import { Tooltip } from './Tooltip';

export type IconButtonProps = {
  label: string;
  icon: ReactNode;
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  active?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  /** Where the tooltip opens; it flips by itself when there is no room. */
  tooltipSide?: 'top' | 'bottom' | 'left' | 'right';
};

export function IconButton({
  label,
  icon,
  variant = 'ghost',
  active,
  disabled = false,
  onClick,
  tooltipSide,
}: IconButtonProps) {
  const isToggle = active !== undefined;
  return (
    <Tooltip content={label} side={tooltipSide}>
      <button
        type="button"
        className={`bs-iconbtn bs-iconbtn--${variant}${active ? ' is-active' : ''}`}
        aria-label={label}
        aria-pressed={isToggle ? active : undefined}
        disabled={disabled}
        onClick={onClick}
      >
        <span className="bs-iconbtn__glyph" aria-hidden="true">
          {icon}
        </span>
      </button>
    </Tooltip>
  );
}
