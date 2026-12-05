/** Card: surface container with optional title, actions and footer. */
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { cx } from '../lib/cx';
import { IconChevronDown } from './Icons';

export interface CardProps {
  title?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  className?: string;
  bodyClassName?: string;
  id?: string;
  /** 可折叠：标题行变成开关，`defaultExpanded` 决定初始状态（默认展开，保持旧行为）。 */
  collapsible?: boolean;
  defaultExpanded?: boolean;
  /** 折叠时显示在标题右侧的一句话摘要（展开时不显示，避免重复）。 */
  summary?: ReactNode;
}

export function Card({
  title,
  actions,
  footer,
  children,
  className,
  bodyClassName,
  id,
  collapsible = false,
  defaultExpanded = true,
  summary,
}: CardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  // Colon-free id: `aria-controls` must stay addressable from CSS selectors too.
  const generatedId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const bodyId = `card-${id ?? generatedId}-body`;
  // Folded cards eat their body + actions entirely; the parent keeps the draft state.
  const open = !collapsible || expanded;
  const hasHead = collapsible || title !== undefined || actions !== undefined;

  return (
    <section
      className={cx('card', collapsible && 'card--collapsible', collapsible && !expanded && 'is-collapsed', className)}
      id={id}
    >
      {hasHead ? (
        <header className="card__head">
          {title !== undefined ? (
            collapsible ? (
              <h2 className="card__title card__title--toggle">
                <button
                  type="button"
                  className="card__toggle"
                  aria-expanded={expanded}
                  aria-controls={bodyId}
                  onClick={() => setExpanded((current) => !current)}
                >
                  <span className="card__toggle-text">{title}</span>
                  <IconChevronDown size={14} className="card__toggle-icon" />
                  {!expanded && summary !== undefined ? <span className="card__summary">{summary}</span> : null}
                </button>
              </h2>
            ) : (
              <div className="card__heading">
                <h2 className="card__title">{title}</h2>
              </div>
            )
          ) : null}
          {actions !== undefined && open ? <div className="card__actions">{actions}</div> : null}
        </header>
      ) : null}
      {children !== undefined && open ? (
        <div className={cx('card__body', bodyClassName)} id={collapsible ? bodyId : undefined}>
          {children}
        </div>
      ) : null}
      {footer !== undefined ? <footer className="card__footer">{footer}</footer> : null}
    </section>
  );
}
