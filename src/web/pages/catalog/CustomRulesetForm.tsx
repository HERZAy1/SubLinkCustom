/**
 * CustomRulesetForm: the body of the custom-ruleset editor dialog.
 *
 * Split from `CustomRulesetEditorModal` so the dialog owns only the request lifecycle
 * (prefill from the preview API, POST/PUT, server error) while this component stays a pure
 * function of its props — which is also what makes the markup testable in the node test env.
 */
import { useMemo } from 'react';
import type { RuleCategory } from '@shared/types';
import {
  CUSTOM_EDIT_PREVIEW_LIMIT,
  CUSTOM_ENTRIES_HINT,
  CUSTOM_ENTRIES_PLACEHOLDER,
  CUSTOM_NAME_MAX,
  ruleEntryStats,
} from '../../lib/customRulesets';
import type {
  CustomCategoryOption,
  CustomRulesetDraft,
  CustomRulesetFieldErrors,
} from '../../lib/customRulesets';
import { Input, TextArea } from '../../components/Input';
import { Select } from '../../components/Select';
import { Button } from '../../components/Button';

export interface CustomRulesetFormProps {
  /** Id tying the dialog footer's submit button to this form. */
  formId: string;
  draft: CustomRulesetDraft;
  categoryOptions: readonly CustomCategoryOption[];
  fieldErrors: CustomRulesetFieldErrors;
  /** Server rejection text (the Chinese 400 message) — shown in the dialog. */
  submitError?: string;
  loadingEntries?: boolean;
  /** Failure of the prefill request, with a 重试 action. */
  loadError?: string;
  /** Set when the set is longer than the preview limit: saving would drop the rest. */
  truncatedEntryCount?: number;
  /** The dialog is submitting: every control is locked. */
  disabled?: boolean;
  onChange: (patch: Partial<CustomRulesetDraft>) => void;
  onSubmit: () => void;
  onRetryLoad: () => void;
}

export function CustomRulesetForm({
  formId,
  draft,
  categoryOptions,
  fieldErrors,
  submitError,
  loadingEntries = false,
  loadError,
  truncatedEntryCount,
  disabled = false,
  onChange,
  onSubmit,
  onRetryLoad,
}: CustomRulesetFormProps) {
  const stats = useMemo(() => ruleEntryStats(draft.entriesText), [draft.entriesText]);
  const countText =
    stats.entries === stats.lines
      ? `共 ${stats.lines} 行 · ${stats.entries} 条规则`
      : `共 ${stats.lines} 行 · 去重后 ${stats.entries} 条规则`;
  const entriesHint = loadingEntries
    ? '正在载入现有规则条目…'
    : loadError !== undefined
      ? undefined
      : CUSTOM_ENTRIES_HINT;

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
      <Input
        label="名称"
        required
        value={draft.name}
        onChange={(event) => onChange({ name: event.target.value })}
        placeholder="例如：我的 AI 服务"
        maxLength={CUSTOM_NAME_MAX}
        disabled={disabled}
        error={fieldErrors.name}
        autoFocus
      />

      <Select
        label="分类"
        options={categoryOptions}
        value={draft.category}
        onChange={(event) => onChange({ category: event.target.value as RuleCategory })}
        disabled={disabled || loadingEntries}
      />

      <TextArea
        label="规则条目"
        required
        value={draft.entriesText}
        onChange={(event) => onChange({ entriesText: event.target.value })}
        placeholder={CUSTOM_ENTRIES_PLACEHOLDER}
        rows={12}
        spellCheck={false}
        disabled={disabled || loadingEntries || loadError !== undefined}
        error={fieldErrors.entries}
        hint={entriesHint}
      />

      <div className="custom-ruleset__count" role="status" aria-live="polite">
        {countText}
      </div>

      {loadError !== undefined ? (
        <div className="alert alert--danger" role="alert">
          <div>
            <strong>读取现有规则条目失败</strong>
            <p>{loadError}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={onRetryLoad}>
            重试
          </Button>
        </div>
      ) : null}

      {truncatedEntryCount !== undefined ? (
        <p className="alert alert--warn">
          该规则集共 {truncatedEntryCount} 条，编辑器最多载入 {CUSTOM_EDIT_PREVIEW_LIMIT} 条；
          保存会用下方内容整体替换，超出部分将不再存在。
        </p>
      ) : null}

      {submitError !== undefined ? (
        <p className="alert alert--danger" role="alert">
          {submitError}
        </p>
      ) : null}
    </form>
  );
}
