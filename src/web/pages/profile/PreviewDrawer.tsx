/** PreviewDrawer: right-side panel showing the generated preview of one saved profile. */
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PreviewResponse } from '@shared/types';
import { api } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { copyText } from '../../lib/clipboard';
import { Button } from '../../components/Button';
import { LoadingBlock } from '../../components/Spinner';
import { NodeTable } from '../../components/NodeTable';
import { IconAlert, IconClose, IconCopy } from '../../components/Icons';
import { useToast } from '../../state/toast';

export interface PreviewDrawerProps {
  open: boolean;
  profileId: string;
  /** Warn that the preview reflects the saved config, not the local draft. */
  dirty: boolean;
  onClose: () => void;
}

interface PreviewState {
  loading: boolean;
  error?: string;
  data?: PreviewResponse;
}

export function PreviewDrawer({ open, profileId, dirty, onClose }: PreviewDrawerProps) {
  const toast = useToast();
  const titleId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [state, setState] = useState<PreviewState>({ loading: false });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setState({ loading: true });
    api.profiles.preview(profileId).then(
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
  }, [open, profileId, attempt]);

  useEffect(() => {
    if (!open) return undefined;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    const timer = window.setTimeout(() => panelRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus();
    };
  }, [open]);

  if (!open) return null;

  const data = state.data;

  const handleCopyYaml = async () => {
    if (!data) return;
    const ok = await copyText(data.yaml);
    if (ok) toast.success('已复制完整 YAML');
    else toast.error('复制失败，请手动选择代码块内容');
  };

  return createPortal(
    <div
      className="drawer-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeRef.current();
      }}
    >
      <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={panelRef}>
        <header className="drawer__head">
          <div>
            <h2 className="drawer__title" id={titleId}>
              配置预览
            </h2>
          </div>
          <button type="button" className="btn btn--ghost btn--icon" onClick={() => closeRef.current()} aria-label="关闭预览">
            <IconClose />
          </button>
        </header>

        <div className="drawer__body">
          {dirty ? <p className="alert alert--warn">当前有未保存的修改，预览仍然使用上一次保存的配置。</p> : null}

          {state.loading ? <LoadingBlock message="正在生成预览…" /> : null}

          {state.error ? (
            <div className="alert alert--danger alert--block" role="alert">
              <span className="alert__icon">
                <IconAlert size={16} />
              </span>
              <div>
                <strong>预览失败</strong>
                <p>{state.error}</p>
              </div>
              <Button variant="secondary" size="sm" onClick={() => setAttempt((value) => value + 1)}>
                重试
              </Button>
            </div>
          ) : null}

          {data ? (
            <>
              <div className="stat-grid">
                <div className="stat">
                  <span className="stat__label">节点</span>
                  <span className="stat__value">{data.nodes.length}</span>
                </div>
                <div className="stat">
                  <span className="stat__label">规则条数</span>
                  <span className="stat__value">{data.ruleCount}</span>
                </div>
                <div className="stat">
                  <span className="stat__label">分组</span>
                  <span className="stat__value">{data.groups.length}</span>
                </div>
                <div className="stat">
                  <span className="stat__label">去重移除</span>
                  <span className="stat__value">{data.duplicatesRemoved}</span>
                </div>
                <div className="stat">
                  <span className="stat__label">冲突</span>
                  <span className={data.conflicts.length > 0 ? 'stat__value text-warn' : 'stat__value'}>
                    {data.conflicts.length}
                  </span>
                </div>
              </div>

              <section className="drawer__section">
                <h3 className="drawer__section-title">节点（{data.nodes.length}）</h3>
                <NodeTable nodes={data.nodes} emptyText="这份配置还没有节点。" />
              </section>

              <section className="drawer__section">
                <h3 className="drawer__section-title">分组规则条数</h3>
                {data.groups.length === 0 ? (
                  <p className="muted">还没有应用组，生成的配置只有基础规则。</p>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th scope="col">分组</th>
                          <th scope="col">规则数</th>
                          <th scope="col">代理组</th>
                          <th scope="col">默认选择</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.groups.map((group) => (
                          <tr key={group.id}>
                            <td>{group.name}</td>
                            <td className="mono">{group.ruleCount}</td>
                            <td className="truncate-cell" title={group.policy}>
                              {group.policy}
                            </td>
                            <td className="truncate-cell" title={group.defaultPolicy}>
                              {group.defaultPolicy}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {data.conflicts.length > 0 ? (
                <section className="drawer__section">
                  <h3 className="drawer__section-title">冲突规则（同一值命中多个分组）</h3>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th scope="col">类型</th>
                          <th scope="col">值</th>
                          <th scope="col">涉及分组</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.conflicts.slice(0, 50).map((conflict) => (
                          <tr key={`${conflict.type}-${conflict.value}`}>
                            <td className="mono">{conflict.type}</td>
                            <td className="mono truncate-cell" title={conflict.value}>
                              {conflict.value}
                            </td>
                            <td>{conflict.groups.join(' / ')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {data.conflicts.length > 50 ? (
                    <p className="field__hint">仅显示前 50 条冲突，共 {data.conflicts.length} 条。</p>
                  ) : null}
                </section>
              ) : null}

              {data.warnings.length > 0 ? (
                <section className="drawer__section">
                  <h3 className="drawer__section-title">Warnings</h3>
                  <ul className="warn-list">
                    {data.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </>
          ) : null}
        </div>

        <footer className="drawer__foot">
          <Button variant="ghost" onClick={() => closeRef.current()}>
            关闭
          </Button>
          <Button variant="secondary" onClick={() => void handleCopyYaml()} disabled={data === undefined}>
            <IconCopy size={14} />
            复制 YAML
          </Button>
        </footer>
      </aside>
    </div>,
    document.body,
  );
}

