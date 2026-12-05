/**
 * SubscriptionSourceForm: the body of the 「新增订阅」/「更新订阅」 dialogs.
 *
 * Presentational by contract — the dialog owns the draft, the request lifecycle and the
 * toasts, this component is a pure function of its props. That split is what makes the
 * markup testable with `renderToStaticMarkup` in the node test env (same pattern as
 * `catalog/CustomRulesetForm`).
 */
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { detectSubscriptionContent } from '../../lib/detect';
import type { PasteDetection } from '../../lib/detect';
import { cx } from '../../lib/cx';
import { Button } from '../../components/Button';
import { FilePicker } from '../../components/FilePicker';
import { Input, TextArea } from '../../components/Input';

export type SourceMode = 'url' | 'paste' | 'file';

export interface SourceDraft {
  mode: SourceMode;
  label: string;
  url: string;
  content: string;
  /** Set only by 上传文件；becomes 「上传文件（…）」 in the stored source hint. */
  fileName?: string;
  fileSize?: number;
  /** Empty = keep the stored UA (「新增订阅」sends nothing, 「更新订阅」keeps it). */
  ua: string;
}

export type SourceField = 'label' | 'url' | 'content' | 'file';

export interface SubscriptionSourceFormProps {
  /** Id of the `<form>`; the submit button lives inside it, `formId` keeps it addressable. */
  formId: string;
  draft: SourceDraft;
  /** Dialog-level explanation rendered above the fields. */
  note?: ReactNode;
  fieldErrors: Partial<Record<SourceField, string>>;
  /** Server rejection text (the Chinese 400/422 message) — shown in the dialog. */
  submitError?: string;
  /** A picked file is being read: the drop zone shows 读取中… and submit is locked. */
  uploading?: boolean;
  submitting?: boolean;
  submitLabel: string;
  submitIcon?: ReactNode;
  /** Overrides the URL field's hint (「更新订阅」must say the current link is not shown). */
  urlHint?: string;
  /**
   * Overrides the UA field's hint: 「新增订阅」leaves it empty to auto-detect, while
   * 「更新订阅」treats an empty field as "keep the stored UA" — different promises.
   */
  uaHint?: string;
  onDraftChange: (patch: Partial<SourceDraft>) => void;
  onPickFile: (file: File | undefined) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

const MODES: { mode: SourceMode; text: string }[] = [
  { mode: 'url', text: '订阅链接' },
  { mode: 'paste', text: '粘贴内容' },
  { mode: 'file', text: '上传文件' },
];

/** File mode starts empty: the generic 「等待粘贴」 badge would be misleading. */
function fileDetection(detection: PasteDetection): PasteDetection {
  if (detection.kind !== 'empty') return detection;
  return {
    kind: 'empty',
    label: '等待选择文件',
    hint: '选择本地文件后会自动识别格式',
    tone: 'muted',
  };
}

export function SubscriptionSourceForm({
  formId,
  draft,
  note,
  fieldErrors,
  submitError,
  uploading = false,
  submitting = false,
  submitLabel,
  submitIcon,
  urlHint,
  uaHint,
  onDraftChange,
  onPickFile,
  onSubmit,
  onCancel,
}: SubscriptionSourceFormProps) {
  const detection = useMemo(() => detectSubscriptionContent(draft.content), [draft.content]);
  const shown = draft.mode === 'file' ? fileDetection(detection) : detection;
  // 换了 UA 语义就一起换占位符：否则同一字段的两句话会互相矛盾（自动探测 vs 保留原值）。
  const uaPlaceholder = uaHint === undefined ? '留空自动探测' : '留空保留当前 UA';

  return (
    <form
      id={formId}
      className="form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {note !== undefined ? <p className="form__note">{note}</p> : null}

      <div className="segmented" role="group" aria-label="来源方式">
        {MODES.map((item) => (
          <button
            key={item.mode}
            type="button"
            className={cx('segmented__item', draft.mode === item.mode && 'is-active')}
            aria-pressed={draft.mode === item.mode}
            onClick={() => onDraftChange({ mode: item.mode })}
          >
            {item.text}
          </button>
        ))}
      </div>

      <Input
        label="标签"
        required
        value={draft.label}
        onChange={(event) => onDraftChange({ label: event.target.value })}
        placeholder="例如：主机场 / 备用机场"
        maxLength={60}
        error={fieldErrors.label}
        autoFocus
      />

      {draft.mode === 'url' ? (
        <Input
          label="订阅链接"
          required
          value={draft.url}
          onChange={(event) => onDraftChange({ url: event.target.value })}
          placeholder="https://example.com/api/subscribe?token=…"
          inputMode="url"
          spellCheck={false}
          error={fieldErrors.url}
          hint={urlHint}
        />
      ) : null}

      {draft.mode === 'paste' ? (
        <>
          <TextArea
            label="订阅内容"
            required
            value={draft.content}
            onChange={(event) => onDraftChange({ content: event.target.value })}
            placeholder={'粘贴 Clash YAML（proxies: …）或机场分享链接（base64 / 明文 ss:// vmess:// …）'}
            rows={9}
            spellCheck={false}
            error={fieldErrors.content}
          />
          <div className={cx('detect', `detect--${shown.tone}`)} role="status">
            <span className="detect__label">{shown.label}</span>
            <span className="detect__hint">{shown.hint}</span>
          </div>
        </>
      ) : null}

      {draft.mode === 'file' ? (
        <>
          <FilePicker
            label="配置文件"
            fileName={draft.fileName}
            fileSize={draft.fileSize}
            error={fieldErrors.file}
            busy={uploading}
            disabled={submitting}
            onPick={onPickFile}
          />
          <div className={cx('detect', `detect--${shown.tone}`)} role="status">
            <span className="detect__label">{shown.label}</span>
            <span className="detect__hint">{shown.hint}</span>
          </div>
        </>
      ) : null}

      <Input
        label="User-Agent（可选）"
        value={draft.ua}
        onChange={(event) => onDraftChange({ ua: event.target.value })}
        placeholder={uaPlaceholder}
        spellCheck={false}
        hint={uaHint}
      />

      {submitError !== undefined ? (
        <p className="alert alert--danger" role="alert">
          {submitError}
        </p>
      ) : null}

      <div className="form__actions">
        <Button variant="ghost" onClick={onCancel} disabled={submitting}>
          取消
        </Button>
        <Button
          variant="primary"
          type="submit"
          loading={submitting}
          disabled={uploading}
        >
          {submitIcon}
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
