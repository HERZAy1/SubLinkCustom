/**
 * RulesetOverlayForm: the body of the「人工条目」dialog.
 *
 * Split from `RulesetOverlayModal` so the dialog owns only the request lifecycle (prefill
 * from `GET /overlay`, `PUT /overlay`, the server's Chinese 400 message) while this component
 * stays a pure function of its props — which is also what makes the markup testable in the
 * node test env (no jsdom, so the portal-based `Modal` itself cannot be server-rendered).
 *
 * The second step of「清空全部人工条目」is an inline confirmation block rather than a nested
 * dialog: the destructive action happens inside the same form, next to the entries it drops.
 */
import { useMemo } from 'react';
import { Button } from '../../components/Button';
import { TextArea } from '../../components/Input';
import {
  OVERLAY_EMPTY_HINT,
  OVERLAY_ENTRIES_HINT,
  OVERLAY_ENTRIES_PLACEHOLDER,
  overlayClearPrompt,
  overlayCountLabel,
} from '../../lib/overlays';
import { formatDateish } from '../../lib/format';

export interface RulesetOverlayFormProps {
  /** Id tying the dialog footer's submit button to this form. */
  formId: string;
  rulesetName: string;
  rulesetKey: string;
  /** Textarea value: one rule per line. */
  entriesText: string;
  /** Existing manual entries on the server (from `GET /overlay`). */
  savedCount?: number;
  /** Last write time of the stored overlay, shown next to `savedCount`. */
  savedAt?: string;
  loading?: boolean;
  /** Failure of the prefill request, with a 重试 action. */
  loadError?: string;
  /** Server rejection text (the Chinese 400 message) — shown inside the dialog. */
  submitError?: string;
  /** A save or clear request is in flight: every control is locked. */
  disabled?: boolean;
  /**「清空全部人工条目」was clicked once and waits for its confirmation. */
  confirmingClear?: boolean;
  /** The clear request itself is in flight. */
  clearing?: boolean;
  onChange: (text: string) => void;
  onSubmit: () => void;
  onRetryLoad: () => void;
  onClearRequest: () => void;
  onClearConfirm: () => void;
  onClearCancel: () => void;
}

export function RulesetOverlayForm({
  formId,
  rulesetName,
  rulesetKey,
  entriesText,
  savedCount = 0,
  savedAt,
  loading = false,
  loadError,
  submitError,
  disabled = false,
  confirmingClear = false,
  clearing = false,
  onChange,
  onSubmit,
  onRetryLoad,
  onClearRequest,
  onClearConfirm,
  onClearCancel,
}: RulesetOverlayFormProps) {
  const countText = useMemo(() => overlayCountLabel(entriesText), [entriesText]);
  const clearPrompt = useMemo(
    () => overlayClearPrompt({ name: rulesetName, key: rulesetKey }),
    [rulesetName, rulesetKey],
  );
  const savedAtText = formatDateish(savedAt);
  const entriesHint = loading
    ? '正在载入现有的人工条目…'
    : loadError !== undefined
      ? undefined
      : OVERLAY_ENTRIES_HINT;

  return (
    <form
      id={formId}
      className="form overlay-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <p className="overlay-form__target">
        <span>
          规则集 <strong className="text-strong">{rulesetName}</strong>
        </span>
        <code className="code-inline" title="请求路径里的规则集 key">
          {rulesetKey}
        </code>
      </p>

      <p className="muted">
        {savedCount > 0
          ? `该规则集现有 ${savedCount} 条人工条目${savedAtText !== '—' ? `（更新于 ${savedAtText}）` : ''}；保存会用下方内容整体替换。`
          : OVERLAY_EMPTY_HINT}
      </p>

      <TextArea
        label="人工条目"
        value={entriesText}
        onChange={(event) => onChange(event.target.value)}
        placeholder={OVERLAY_ENTRIES_PLACEHOLDER}
        rows={10}
        spellCheck={false}
        disabled={disabled || loading || loadError !== undefined}
        hint={entriesHint}
      />

      <div className="overlay-form__count" role="status" aria-live="polite">
        {countText}
      </div>

      {loadError !== undefined ? (
        <div className="alert alert--danger" role="alert">
          <div>
            <strong>读取现有人工条目失败</strong>
            <p>{loadError}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={onRetryLoad}>
            重试
          </Button>
        </div>
      ) : null}

      {submitError !== undefined ? (
        <p className="alert alert--danger" role="alert">
          {submitError}
        </p>
      ) : null}

      {savedCount > 0 && !confirmingClear ? (
        <div className="overlay-form__danger">
          <Button
            variant="danger-ghost"
            size="sm"
            onClick={onClearRequest}
            disabled={disabled || loading}
            title="删除这个规则集的全部人工条目（上游规则不受影响）"
          >
            清空全部人工条目
          </Button>
        </div>
      ) : null}

      {confirmingClear ? (
        <div className="overlay-form__confirm" role="alertdialog" aria-label={clearPrompt.title}>
          <p className="overlay-form__confirm-title">{clearPrompt.message}</p>
          <p className="muted">{clearPrompt.hint}</p>
          <div className="overlay-form__confirm-actions">
            <Button variant="ghost" size="sm" onClick={onClearCancel} disabled={clearing}>
              取消
            </Button>
            <Button variant="danger" size="sm" onClick={onClearConfirm} loading={clearing}>
              {clearPrompt.confirmLabel}
            </Button>
          </div>
        </div>
      ) : null}
    </form>
  );
}
