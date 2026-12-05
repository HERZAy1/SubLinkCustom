/** Spinner: indeterminate loading indicator (coloured by `currentColor`). */
import { cx } from '../lib/cx';

export interface SpinnerProps {
  size?: 'sm' | 'md' | 'lg';
  label?: string;
}

export function Spinner({ size = 'md', label = '加载中' }: SpinnerProps) {
  return <span className={cx('spinner', `spinner--${size}`)} role="status" aria-label={label} />;
}

/** LoadingBlock: centred spinner with an optional message, used while a page boots. */
export function LoadingBlock({ message = '加载中…' }: { message?: string }) {
  return (
    <div className="loading-block" role="status" aria-live="polite">
      <Spinner size="lg" />
      <p>{message}</p>
    </div>
  );
}
