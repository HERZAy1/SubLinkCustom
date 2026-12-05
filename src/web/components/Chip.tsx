/** Chip: toggleable filter / selection pill. */
import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

export interface ChipProps {
  active?: boolean;
  onClick?: () => void;
  children: ReactNode;
  count?: number;
  title?: string;
  disabled?: boolean;
  size?: 'md' | 'sm';
}

export function Chip({ active = false, onClick, children, count, title, disabled = false, size = 'md' }: ChipProps) {
  return (
    <button
      type="button"
      className={cx('chip', active && 'is-active', size === 'sm' && 'chip--sm')}
      aria-pressed={active}
      onClick={onClick}
      title={title}
      disabled={disabled}
    >
      <span className="chip__label">{children}</span>
      {count !== undefined ? <span className="chip__count">{count}</span> : null}
    </button>
  );
}
