/** Toast viewport: transient notifications rendered by the ToastProvider. */
import { IconAlert, IconCheck, IconClose, IconInfo } from './Icons';

export type ToastKind = 'success' | 'error' | 'info' | 'warning';

export interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

export interface ToastViewportProps {
  items: ToastItem[];
  onDismiss: (id: number) => void;
}

function ToastIcon({ kind }: { kind: ToastKind }) {
  if (kind === 'success') return <IconCheck size={15} />;
  if (kind === 'error') return <IconAlert size={15} />;
  if (kind === 'warning') return <IconAlert size={15} />;
  return <IconInfo size={15} />;
}

export function ToastViewport({ items, onDismiss }: ToastViewportProps) {
  if (items.length === 0) return null;
  return (
    <div className="toaster" role="region" aria-label="通知">
      {items.map((item) => (
        <div key={item.id} className={`toast toast--${item.kind}`} role="status" aria-live="polite">
          <span className="toast__icon" aria-hidden="true">
            <ToastIcon kind={item.kind} />
          </span>
          <span className="toast__message">{item.message}</span>
          <button type="button" className="toast__close" onClick={() => onDismiss(item.id)} aria-label="关闭通知">
            <IconClose size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
