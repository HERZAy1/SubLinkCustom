/**
 * Modal: accessible dialog rendered in a portal.
 * Esc closes the top-most modal only, backdrop click closes, focus is restored on exit
 * and body scrolling is locked while open.
 */
import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { cx } from '../lib/cx';
import { IconClose } from './Icons';

/** Open modals, innermost last — Esc only dismisses the innermost one. */
const openStack: string[] = [];

export interface ModalProps {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  closable?: boolean;
}

export function Modal({ open, title, onClose, children, footer, size = 'md', closable = true }: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const stackId = titleId;
    openStack.push(stackId);

    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (openStack[openStack.length - 1] !== stackId) return;
      event.stopPropagation();
      closeRef.current();
    };
    document.addEventListener('keydown', onKeyDown);

    const focusTimer = window.setTimeout(() => dialogRef.current?.focus(), 0);

    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown);
      const index = openStack.lastIndexOf(stackId);
      if (index >= 0) openStack.splice(index, 1);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus();
    };
  }, [open, titleId]);

  if (!open) return null;

  return createPortal(
    <div
      className="overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && closable) closeRef.current();
      }}
    >
      <div
        className={cx('modal', `modal--${size}`)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        ref={dialogRef}
      >
        <header className="modal__head">
          <h2 className="modal__title" id={titleId}>
            {title}
          </h2>
          {closable ? (
            <button type="button" className="btn btn--ghost btn--icon" onClick={() => closeRef.current()} aria-label="关闭">
              <IconClose />
            </button>
          ) : null}
        </header>
        <div className="modal__body">{children}</div>
        {footer !== undefined ? <footer className="modal__foot">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}
