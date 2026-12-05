/** PageHeader: page title plus the page-level action slot (no description line). */
import type { ReactNode } from 'react';

export interface PageHeaderProps {
  title: string;
  actions?: ReactNode;
}

export function PageHeader({ title, actions }: PageHeaderProps) {
  return (
    <header className="page-head">
      <div className="page-head__main">
        <h1 className="page-head__title">{title}</h1>
      </div>
      {actions !== undefined ? <div className="page-head__actions">{actions}</div> : null}
    </header>
  );
}
