/** AddSubscriptionModal: create a subscription from a URL, pasted content or a local YAML file. */
import { useEffect, useState } from 'react';
import type { SubscriptionView } from '@shared/types';
import { api } from '../../lib/api';
import type { CreateSubscriptionInput } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { looksLikeUrl } from '../../lib/detect';
import { applyPickedFile } from '../../lib/upload';
import { Modal } from '../../components/Modal';
import { IconPlus } from '../../components/Icons';
import { useToast } from '../../state/toast';
import { SubscriptionSourceForm } from './SubscriptionSourceForm';
import type { SourceDraft, SourceField } from './SubscriptionSourceForm';

const FORM_ID = 'add-subscription-form';

const EMPTY_DRAFT: SourceDraft = { mode: 'url', label: '', url: '', content: '', ua: '' };

export interface AddSubscriptionModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (sub: SubscriptionView) => void;
}

export function AddSubscriptionModal({ open, onClose, onCreated }: AddSubscriptionModalProps) {
  const toast = useToast();
  const [draft, setDraft] = useState<SourceDraft>(EMPTY_DRAFT);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<SourceField, string>>>({});
  const [error, setError] = useState<string>();
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDraft(EMPTY_DRAFT);
    setFieldErrors({});
    setError(undefined);
    setUploading(false);
    setSubmitting(false);
  }, [open]);

  const patchDraft = (patch: Partial<SourceDraft>) => {
    setDraft((previous) => ({ ...previous, ...patch }));
  };

  const handlePickFile = async (file: File | undefined) => {
    if (!file) {
      setDraft((previous) => ({ ...previous, content: '', fileName: undefined, fileSize: undefined }));
      setFieldErrors((previous) => ({ ...previous, file: undefined }));
      return;
    }
    setUploading(true);
    setFieldErrors((previous) => ({ ...previous, file: undefined, content: undefined }));
    const result = await applyPickedFile(file, { label: draft.label });
    setUploading(false);
    if (!result.ok) {
      setFieldErrors((previous) => ({ ...previous, file: result.error }));
      return;
    }
    setDraft((previous) => ({ ...previous, ...result.patch }));
  };

  const handleSubmit = async () => {
    setError(undefined);
    setFieldErrors({});

    const label = draft.label.trim();
    if (!label) {
      setFieldErrors({ label: '请填写标签，用于区分不同机场' });
      return;
    }

    const payload: CreateSubscriptionInput = { label };
    if (draft.mode === 'url') {
      const url = draft.url.trim();
      if (!url) {
        setFieldErrors({ url: '请填写订阅链接，或切换到「粘贴内容」/「上传文件」' });
        return;
      }
      if (!looksLikeUrl(url)) {
        setFieldErrors({ url: '链接需以 http:// 或 https:// 开头' });
        return;
      }
      payload.url = url;
    } else {
      const content = draft.content.trim();
      if (!content) {
        if (draft.mode === 'file') {
          setFieldErrors({ file: '请选择配置文件，或切换到「粘贴内容」' });
        } else {
          setFieldErrors({ content: '请粘贴订阅内容，或切换到「订阅链接」' });
        }
        return;
      }
      payload.content = content;
      // 只有真的从文件来的时候才带文件名，服务端才会记成「上传文件（…）」。
      if (draft.mode === 'file' && draft.fileName !== undefined) payload.fileName = draft.fileName;
    }

    const ua = draft.ua.trim();
    if (ua) payload.ua = ua;

    setSubmitting(true);
    try {
      const created = await api.subscriptions.create(payload);
      toast.success(`已添加「${created.label}」，共 ${created.proxyCount} 个节点`);
      onCreated(created);
      onClose();
    } catch (cause) {
      setError(toErrorMessage(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open={open} title="新增订阅" onClose={onClose} size="lg" closable={!submitting}>
      <SubscriptionSourceForm
        formId={FORM_ID}
        draft={draft}
        fieldErrors={fieldErrors}
        submitError={error}
        uploading={uploading}
        submitting={submitting}
        submitLabel="添加"
        submitIcon={<IconPlus size={14} />}
        onDraftChange={patchDraft}
        onPickFile={(file) => {
          void handlePickFile(file);
        }}
        onSubmit={() => {
          void handleSubmit();
        }}
        onCancel={onClose}
      />
    </Modal>
  );
}
