/**
 * CustomRulesetEditorModal: create or edit one user-authored ruleset
 * (`POST /api/catalog/custom` / `PUT /api/catalog/custom/:key`).
 *
 * The dialog owns only the request lifecycle and the form state. The catalog is the single
 * source of truth for the list — after a successful save `onSaved` lets the page refetch it,
 * so no local copy of the custom sets is kept here.
 *
 * Editing prefills from `GET /api/catalog/:key/preview` (there is no dedicated read
 * endpoint) and warns when the set is longer than the preview limit, because saving
 * replaces the whole list with what the textarea holds.
 */
import { useEffect, useMemo, useState } from 'react';
import type { RuleSetMeta } from '@shared/types';
import { api } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import {
  CUSTOM_EDIT_PREVIEW_LIMIT,
  buildCustomRulesetCreateInput,
  buildCustomRulesetUpdateInput,
  customCategoryOptions,
  customRulesetDraftFrom,
  emptyCustomRulesetDraft,
  hasCustomRulesetErrors,
  validateCustomRulesetDraft,
} from '../../lib/customRulesets';
import type { CustomRulesetDraft, CustomRulesetFieldErrors } from '../../lib/customRulesets';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { CustomRulesetForm } from './CustomRulesetForm';

export type CustomRulesetSaveMode = 'create' | 'update';

export interface CustomRulesetEditorModalProps {
  open: boolean;
  /** Ruleset being edited; `undefined` means "create a new one". */
  target?: RuleSetMeta;
  onClose: () => void;
  /** Called after the server accepted the change, with the stored metadata. */
  onSaved: (set: RuleSetMeta, mode: CustomRulesetSaveMode) => void;
}

const FORM_ID = 'custom-ruleset-form';

export function CustomRulesetEditorModal({
  open,
  target,
  onClose,
  onSaved,
}: CustomRulesetEditorModalProps) {
  const [draft, setDraft] = useState<CustomRulesetDraft>(emptyCustomRulesetDraft);
  const [fieldErrors, setFieldErrors] = useState<CustomRulesetFieldErrors>({});
  /** Server-side rejection (e.g. the Chinese 400 message for a bad rule line). */
  const [submitError, setSubmitError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [loadingEntries, setLoadingEntries] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [loadedEntryCount, setLoadedEntryCount] = useState<number>();
  const [loadAttempt, setLoadAttempt] = useState(0);

  const editing = target !== undefined;
  const categoryOptions = useMemo(() => customCategoryOptions(), []);
  const truncated =
    editing && loadedEntryCount !== undefined && loadedEntryCount > CUSTOM_EDIT_PREVIEW_LIMIT;

  // Reset on every open; editing additionally loads the current entries from the preview API.
  useEffect(() => {
    if (!open) return undefined;
    setDraft(emptyCustomRulesetDraft());
    setFieldErrors({});
    setSubmitError(undefined);
    setSubmitting(false);
    setLoadError(undefined);
    setLoadedEntryCount(target?.entryCount);
    if (target === undefined) {
      setLoadingEntries(false);
      return undefined;
    }
    let cancelled = false;
    setLoadingEntries(true);
    api.catalog.preview(target.key, CUSTOM_EDIT_PREVIEW_LIMIT).then(
      (preview) => {
        if (cancelled) return;
        setDraft(customRulesetDraftFrom(target, preview.entries));
        setLoadedEntryCount(preview.entryCount);
        setLoadingEntries(false);
      },
      (cause: unknown) => {
        if (cancelled) return;
        setLoadError(toErrorMessage(cause));
        setLoadingEntries(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, target, loadAttempt]);

  const patchDraft = (patch: Partial<CustomRulesetDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setSubmitError(undefined);
  };

  const submit = async () => {
    if (submitting || loadingEntries || loadError !== undefined) return;
    const errors = validateCustomRulesetDraft(draft);
    if (hasCustomRulesetErrors(errors)) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    setSubmitError(undefined);
    setSubmitting(true);
    try {
      const saved =
        target === undefined
          ? await api.catalog.createCustom(buildCustomRulesetCreateInput(draft))
          : await api.catalog.updateCustom(target.key, buildCustomRulesetUpdateInput(draft));
      onSaved(saved.set, target === undefined ? 'create' : 'update');
    } catch (cause) {
      // The backend answers 400 with a Chinese validation message — surface it in the dialog.
      setSubmitError(toErrorMessage(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit = !submitting && !loadingEntries && loadError === undefined;

  return (
    <Modal
      open={open}
      title={editing ? `编辑自定义规则集 · ${target.name}` : '新建自定义规则集'}
      onClose={onClose}
      size="lg"
      closable={!submitting}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={FORM_ID}
            loading={submitting}
            disabled={!canSubmit}
          >
            {editing ? '保存修改' : '创建'}
          </Button>
        </>
      }
    >
      <CustomRulesetForm
        formId={FORM_ID}
        draft={draft}
        categoryOptions={categoryOptions}
        fieldErrors={fieldErrors}
        submitError={submitError}
        loadingEntries={loadingEntries}
        loadError={loadError}
        truncatedEntryCount={truncated ? loadedEntryCount : undefined}
        disabled={submitting}
        onChange={patchDraft}
        onSubmit={() => void submit()}
        onRetryLoad={() => setLoadAttempt((attempt) => attempt + 1)}
      />
    </Modal>
  );
}
