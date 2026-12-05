/**
 * RulesetPreviewModal: peek at the first entries of one ruleset (GET /api/catalog/:key/preview).
 *
 * The preview returns the merged list (`entries` = upstream payload + manual overlay lines)
 * together with the manual slice (`overlayEntries`). The manual lines are shown in their own
 * 「人工条目」section so it is obvious which rules the user added by hand and which come from
 * upstream. The body is a separate pure component (`RulesetPreviewBody`) because the
 * portal-based `Modal` cannot be rendered in the node test env.
 */
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../lib/api';
import type { RuleSetPreview } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { MRS_DETAIL_HINT } from '../../lib/catalog';
import { splitPreviewEntries } from '../../lib/overlays';
import { formatCount } from '../../lib/format';
import { Badge } from '../../components/Badge';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { LoadingBlock } from '../../components/Spinner';

export interface RulesetPreviewModalProps {
  open: boolean;
  rulesetKey: string | null;
  title: string;
  onClose: () => void;
}

interface PreviewState {
  loading: boolean;
  error?: string;
  data?: RuleSetPreview;
}

/** Manual entries of the overlay, labelled per row so they cannot be mistaken for upstream. */
function OverlayEntriesSection({ entries }: { entries: readonly string[] }) {
  return (
    <section className="overlay-preview" aria-label="人工条目">
      <header className="overlay-preview__head">
        <h3 className="overlay-preview__title">人工条目</h3>
        <Badge tone="accent">人工 {formatCount(entries.length)} 条</Badge>
        <span className="muted">手动追加，上游更新不会覆盖</span>
      </header>
      <ul className="overlay-preview__list">
        {entries.map((entry) => (
          <li className="overlay-preview__item" key={entry}>
            <code className="code-inline">{entry}</code>
            <Badge tone="muted">人工</Badge>
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface RulesetPreviewBodyProps {
  rulesetKey: string | null;
  loading: boolean;
  error?: string;
  data?: RuleSetPreview;
}

/** Dialog body: pure function of the fetched preview, so it can be unit-tested. */
export function RulesetPreviewBody({ rulesetKey, loading, error, data }: RulesetPreviewBodyProps) {
  const split = useMemo(
    () => splitPreviewEntries(data?.entries ?? [], data?.overlayEntries ?? []),
    [data],
  );

  return (
    <div className="stack stack--sm">
      <p className="muted mono">{rulesetKey ?? ''}</p>
      {loading ? <LoadingBlock message="正在读取规则条目…" /> : null}
      {error ? (
        <p className="alert alert--danger" role="alert">
          {error}
        </p>
      ) : null}
      {data ? (
        data.synced === false ? (
          <p className="alert alert--warn">该规则集还没有同步到本地，请先执行全量同步。</p>
        ) : data.delivery === 'mrs' ? (
          <div className="stack stack--sm">
            <p className="muted">
              条目数未知 · 投递格式 <code className="code-inline">mrs</code>
            </p>
            <p className="muted">{MRS_DETAIL_HINT}</p>
            {split.manual.length > 0 ? <OverlayEntriesSection entries={split.manual} /> : null}
          </div>
        ) : (
          <>
            <p className="muted">
              共 {formatCount(data.entryCount)} 条，显示前 {data.entries.length} 条 · 投递格式{' '}
              <code className="code-inline">{data.delivery}</code>
              {split.manual.length > 0 ? ` · 其中人工 ${formatCount(split.manual.length)} 条` : ''}
            </p>
            {data.entries.length === 0 ? (
              <p className="alert alert--warn">该规则集没有任何规则条目。</p>
            ) : (
              <div className="stack stack--sm">
                {split.manual.length > 0 ? <OverlayEntriesSection entries={split.manual} /> : null}
                {split.upstream.length > 0 ? (
                  <div className="preview-entries">
                    {split.manual.length > 0 ? (
                      <h3 className="preview-entries__title">上游条目</h3>
                    ) : null}
                    <pre className="code code--list">{split.upstream.join('\n')}</pre>
                  </div>
                ) : null}
              </div>
            )}
          </>
        )
      ) : null}
    </div>
  );
}

export function RulesetPreviewModal({ open, rulesetKey, title, onClose }: RulesetPreviewModalProps) {
  const [state, setState] = useState<PreviewState>({ loading: false });

  useEffect(() => {
    if (!open || !rulesetKey) return undefined;
    let cancelled = false;
    setState({ loading: true });
    api.catalog.preview(rulesetKey, 30).then(
      (data) => {
        if (!cancelled) setState({ loading: false, data });
      },
      (cause: unknown) => {
        if (!cancelled) setState({ loading: false, error: toErrorMessage(cause) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, rulesetKey]);

  return (
    <Modal
      open={open}
      title={`规则条目 · ${title}`}
      onClose={onClose}
      size="lg"
      footer={
        <Button variant="ghost" onClick={onClose}>
          关闭
        </Button>
      }
    >
      <RulesetPreviewBody
        rulesetKey={rulesetKey}
        loading={state.loading}
        error={state.error}
        data={state.data}
      />
    </Modal>
  );
}
