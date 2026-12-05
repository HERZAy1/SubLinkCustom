/** EmptyState: neutral placeholder for an empty collection, with an optional call to action. */
import type { ReactNode } from 'react';
import { cx } from '../lib/cx';

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  action?: ReactNode;
  className?: string;
  size?: 'md' | 'sm';
}

export function EmptyState({ icon, title, action, className, size = 'md' }: EmptyStateProps) {
  return (
    <div className={cx('empty', size === 'sm' && 'empty--sm', className)}>
      {icon !== undefined ? <div className="empty__icon">{icon}</div> : null}
      <p className="empty__title">{title}</p>
      {action !== undefined ? <div className="empty__action">{action}</div> : null}
    </div>
  );
}
