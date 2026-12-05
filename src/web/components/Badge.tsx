/** Badge: compact status / source pill. */
import type { ReactNode } from 'react';
import { cx } from '../lib/cx';
import type { BadgeTone } from '../lib/labels';

export interface BadgeProps {
  tone?: BadgeTone;
  children: ReactNode;
  title?: string;
  dot?: boolean;
}

export function Badge({ tone = 'muted', children, title, dot = false }: BadgeProps) {
  return (
    <span className={cx('badge', `badge--${tone}`)} title={title}>
      {dot ? <span className="badge__dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}
