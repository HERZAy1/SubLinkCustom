/**
 * RulesetOverlayModal: append manual rule lines to an upstream-synced ruleset
 * (`GET / PUT /api/catalog/:key/overlay`).
 *
 * The dialog owns only the request lifecycle: prefill from `GET /overlay`, submit with
 * `PUT /overlay` (an empty list clears the overlay, which is why「清空全部人工条目」has its
 * own second-step confirmation), and the server's Chinese 400 message. The catalog stays the
 * single source of truth for the list — after success `onSaved` lets the page refetch it and
 * toast, so no local copy of `overlayCount` is patched here.
 */
import { useEffect, useState } from 'react';
import type { RuleSetMeta } from '@shared/types';
import { api } from '../../lib/api';
import type { RuleSetOverlayView } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import {
  overlayEntriesToText,
  overlayModalTitle,
  buildOverlayPayload,
} from '../../lib/overlays';
import type { OverlaySaveMode } from '../../lib/overlays';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { RulesetOverlayForm } from './RulesetOverlayForm';

export interface RulesetOverlayModalProps {
  open: boolean;
  /** Upstream ruleset whose overlay is edited; `undefined` keeps the dialog closed. */
  target?: RuleSetMeta;
  onClose: () => void;
  /** Called after the server accepted the change, with the stored overlay. */
  onSaved: (overlay: RuleSetOverlayView, mode: OverlaySaveMode) => void;
}

const FORM_ID = 'ruleset-overlay-form';

export function RulesetOverlayModal({ open, target, onClose, onSaved }: RulesetOverlayModalProps) {
  const [entriesText, setEntriesText] = useState('');
  const [savedCount, setSavedCount] = useState(0);
  const [savedAt, setSavedAt] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  /** Server-side rejection (the Chinese 400 message for a bad rule line). */
  const [submitError, setSubmitError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  // Reset on every open, then prefill from the stored overlay.
  useEffect(() => {
    if (!open || target === undefined) return undefined;
    let cancelled = false;
    setEntriesText('');
    setSavedCount(0);
    setSavedAt(undefined);
    setLoadError(undefined);
    setSubmitError(undefined);
    setSaving(false);
    setClearing(false);
    setConfirmingClear(false);
    setLoading(true);
    api.catalog.getOverlay(target.key).then(
      (overlay) => {
        if (cancelled) return;
        setEntriesText(overlayEntriesToText(overlay.entries));
        setSavedCount(overlay.entries.length);
        setSavedAt(overlay.updatedAt);
        setLoading(false);
      },
      (cause: unknown) => {
        if (cancelled) return;
        setLoadError(toErrorMessage(cause));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, target, loadAttempt]);

  const entries = buildOverlayPayload(entriesText).entries;

  const submit = async () => {
    if (target === undefined || saving || clearing || loading || loadError !== undefined) return;
    if (entries.length === 0) {
      setSubmitError('请至少填写一条规则，每行一条；如需删除全部人工条目，请用「清空全部人工条目」。');
      return;
    }
    setSubmitError(undefined);
    setSaving(true);
    try {
      const overlay = await api.catalog.setOverlay(target.key, entries);
      onSaved(overlay, 'save');
    } catch (cause) {
      // The backend answers 400 with a Chinese validation message — surface it in the dialog.
      setSubmitError(toErrorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    if (target === undefined || saving || clearing) return;
    setSubmitError(undefined);
    setClearing(true);
    try {
      const overlay = await api.catalog.setOverlay(target.key, []);
      onSaved(overlay, 'clear');
    } catch (cause) {
      setSubmitError(toErrorMessage(cause));
      setConfirmingClear(false);
    } finally {
      setClearing(false);
    }
  };

  const busy = saving || clearing;
  const canSubmit = !busy && !loading && loadError === undefined && entries.length > 0;

  return (
    <Modal
      open={open && target !== undefined}
      title={target !== undefined ? overlayModalTitle(target) : '人工条目'}
      onClose={onClose}
      size="lg"
      closable={!busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={FORM_ID}
            loading={saving}
            disabled={!canSubmit}
            title={
              entries.length === 0
                ? '先填写至少一条规则；清空请用「清空全部人工条目」'
                : '把下方条目追加到这个规则集'
            }
          >
            保存
          </Button>
        </>
      }
    >
      <RulesetOverlayForm
        formId={FORM_ID}
        rulesetName={target?.name ?? ''}
        rulesetKey={target?.key ?? ''}
        entriesText={entriesText}
        savedCount={savedCount}
        savedAt={savedAt}
        loading={loading}
        loadError={loadError}
        submitError={submitError}
        disabled={busy}
        confirmingClear={confirmingClear}
        clearing={clearing}
        onChange={(text) => {
          setEntriesText(text);
          setSubmitError(undefined);
        }}
        onSubmit={() => void submit()}
        onRetryLoad={() => setLoadAttempt((attempt) => attempt + 1)}
        onClearRequest={() => {
          setSubmitError(undefined);
          setConfirmingClear(true);
        }}
        onClearConfirm={() => void clear()}
        onClearCancel={() => setConfirmingClear(false)}
      />
    </Modal>
  );
}
