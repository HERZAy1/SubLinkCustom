/**
 * UpdateSubscriptionModal: replace the *source* of an existing subscription (换链接 /
 * 上传 YAML / 粘贴内容) and re-parse it immediately.
 *
 * 与「刷新」的区别：刷新只按现有来源重新抓取/解析，这里换的是来源本身。表单体复用
 * `SubscriptionSourceForm`，本组件只负责草稿、文件读取和请求生命周期。
 */
import { useEffect, useState } from 'react';
import type { SubscriptionView } from '@shared/types';
import { api } from '../../lib/api';
import type { ReplaceSubscriptionSourceInput } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { looksLikeUrl } from '../../lib/detect';
import { applyPickedFile } from '../../lib/upload';
import { Modal } from '../../components/Modal';
import { IconSave } from '../../components/Icons';
import { useToast } from '../../state/toast';
import { SubscriptionSourceForm } from './SubscriptionSourceForm';
import type { SourceDraft, SourceField } from './SubscriptionSourceForm';

const FORM_ID = 'update-subscription-form';
const NEED_SOURCE = '请填写新的订阅链接，或上传/粘贴配置内容';

export interface UpdateSubscriptionModalProps {
  open: boolean;
  sub?: SubscriptionView;
  onClose: () => void;
  onUpdated: (sub: SubscriptionView) => void;
}

function initialDraft(sub: SubscriptionView): SourceDraft {
  return {
    // The API never returns the raw link, so a URL row starts with an empty input.
    mode: sub.sourceKind === 'url' ? 'url' : 'paste',
    label: sub.label,
    url: '',
    content: '',
    ua: '',
  };
}

export function UpdateSubscriptionModal({ open, sub, onClose, onUpdated }: UpdateSubscriptionModalProps) {
  const toast = useToast();
  const [draft, setDraft] = useState<SourceDraft>({ mode: 'url', label: '', url: '', content: '', ua: '' });
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<SourceField, string>>>({});
  const [error, setError] = useState<string>();
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const subId = sub?.id;
  useEffect(() => {
    if (!open || !sub) return;
    setDraft(initialDraft(sub));
    setFieldErrors({});
    setError(undefined);
    setUploading(false);
    setSubmitting(false);
    // 只在「打开 / 换了一条订阅」时重置：父组件刷新列表换了对象身份时不能冲掉输入。
  }, [open, subId]);

  if (!open || !sub) return null;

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

    const payload: ReplaceSubscriptionSourceInput = { label };
    if (draft.mode === 'url') {
      const url = draft.url.trim();
      if (!url) {
        setFieldErrors({ url: NEED_SOURCE });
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
        if (draft.mode === 'file') setFieldErrors({ file: NEED_SOURCE });
        else setFieldErrors({ content: NEED_SOURCE });
        return;
      }
      payload.content = content;
      if (draft.mode === 'file' && draft.fileName !== undefined) payload.fileName = draft.fileName;
    }
    // 留空 = 保留已存的 UA（服务端把「不传」和「空串清除」分开处理）。
    const ua = draft.ua.trim();
    if (ua) payload.ua = ua;

    setSubmitting(true);
    try {
      const updated = await api.subscriptions.replaceSource(sub.id, payload);
      if (updated.status === 'error') {
        toast.error(`更新失败：${updated.lastError ?? '未知原因'}`);
      } else {
        toast.success(`已更新「${updated.label}」，共 ${updated.proxyCount} 个节点`);
      }
      onUpdated(updated);
      onClose();
    } catch (cause) {
      setError(toErrorMessage(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open={open} title="更新订阅" onClose={onClose} size="lg" closable={!submitting}>
      <SubscriptionSourceForm
        formId={FORM_ID}
        draft={draft}
        note={
          <>
            这会把「{sub.label}」的来源替换为下面的新来源（当前：{sub.sourceHint}），保存后立即重新解析。
            {sub.sourceKind === 'url' ? (
              <span className="form__note-warn">
                改成上传文件或粘贴内容后，这条订阅的自动更新会被关闭（内容没有可抓取的订阅链接）。
              </span>
            ) : null}
          </>
        }
        fieldErrors={fieldErrors}
        submitError={error}
        uploading={uploading}
        submitting={submitting}
        submitLabel="保存并重新解析"
        submitIcon={<IconSave size={14} />}
        urlHint="填写新的订阅链接（不会显示当前链接）"
        uaHint="留空则保留这条订阅当前的 UA 设置；填写会覆盖它"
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
