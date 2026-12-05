/** ProgressBar: determinate or indeterminate progress bar. */
import { cx } from '../lib/cx';

export type ProgressTone = 'accent' | 'ok' | 'warn' | 'danger';

export interface ProgressBarProps {
  value: number;
  max?: number;
  tone?: ProgressTone;
  indeterminate?: boolean;
  label?: string;
}

export function ProgressBar({
  value,
  max = 100,
  tone = 'accent',
  indeterminate = false,
  label = '进度',
}: ProgressBarProps) {
  const safeMax = max > 0 ? max : 100;
  const percent = Math.min(100, Math.max(0, (value / safeMax) * 100));
  return (
    <div
      className={cx('progress', `progress--${tone}`, indeterminate && 'progress--indeterminate')}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : Math.round(percent)}
    >
      <div className="progress__fill" style={indeterminate ? undefined : { width: `${percent}%` }} />
    </div>
  );
}
