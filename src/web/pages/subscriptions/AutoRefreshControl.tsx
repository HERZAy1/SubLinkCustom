/**
 * AutoRefreshControl: per-subscription "自动更新" switch plus the minutes interval.
 *
 * The interval is edited locally and committed on blur/Enter as a **field-scoped**
 * patch (`{ intervalMinutes }`), so the server can merge it with a concurrent switch
 * toggle instead of overwriting it. Values are clamped to `AUTO_REFRESH_LIMITS`.
 */
import { useEffect, useId, useState } from 'react';
import { AUTO_REFRESH_LIMITS } from '@shared/constants';
import { clampAutoRefreshMinutes } from '@shared/subscription';
import type { SubscriptionAutoRefresh } from '@shared/types';
import { Switch } from '../../components/Switch';

/** Field-scoped patch: the server fills the missing half from the stored row. */
export interface AutoRefreshPatch {
  enabled?: boolean;
  intervalMinutes?: number;
}

export interface AutoRefreshControlProps {
  subscriptionLabel: string;
  value: SubscriptionAutoRefresh;
  /** One-line status under the switch label (next run, pause reason, ...). */
  hint: string;
  /** URL source? A pasted payload has no upstream to pull from. */
  urlSource: boolean;
  /** A PATCH for this subscription is in flight. */
  saving: boolean;
  onChange: (patch: AutoRefreshPatch) => void;
}

export function AutoRefreshControl({
  subscriptionLabel,
  value,
  hint,
  urlSource,
  saving,
  onChange,
}: AutoRefreshControlProps) {
  const inputId = useId();
  const noteId = useId();
  const [draft, setDraft] = useState(() => String(value.intervalMinutes));
  const [note, setNote] = useState<string>();

  // The server is the source of truth: re-sync after every PATCH.
  useEffect(() => {
    setDraft(String(value.intervalMinutes));
  }, [value.intervalMinutes]);

  // A clamped value is announced for a few seconds, then the note disappears.
  useEffect(() => {
    if (note === undefined) return;
    const timer = setTimeout(() => setNote(undefined), 4000);
    return () => clearTimeout(timer);
  }, [note]);

  const commit = (): void => {
    const raw = draft.trim();
    const parsed = Number(raw);
    if (raw === '' || !Number.isFinite(parsed)) {
      setDraft(String(value.intervalMinutes));
      return;
    }
    const minutes = clampAutoRefreshMinutes(parsed);
    if (minutes !== parsed) {
      setNote(`范围 ${AUTO_REFRESH_LIMITS.min}–${AUTO_REFRESH_LIMITS.max} 分钟，已用 ${minutes}`);
    }
    if (minutes === value.intervalMinutes) {
      setDraft(String(minutes));
      return;
    }
    // Keep the typed value visible; the effect above re-syncs once the PATCH lands.
    onChange({ intervalMinutes: minutes });
  };

  return (
    <div className="sub-card__auto">
      <Switch
        checked={value.enabled}
        onChange={(next) => onChange({ enabled: next })}
        label="自动更新"
        hint={saving ? '保存中…' : hint}
        disabled={!urlSource}
        title={urlSource ? undefined : '粘贴的配置没有订阅链接，无法自动更新'}
        ariaLabel={`${subscriptionLabel} 自动更新：${hint}`}
      />
      {value.enabled && urlSource ? (
        <div className="sub-card__interval">
          <label className="sub-card__interval-label" htmlFor={inputId}>
            每隔
          </label>
          <input
            id={inputId}
            className="input sub-card__interval-input"
            type="number"
            inputMode="numeric"
            min={AUTO_REFRESH_LIMITS.min}
            max={AUTO_REFRESH_LIMITS.max}
            step={1}
            value={draft}
            disabled={saving}
            aria-invalid={note !== undefined ? true : undefined}
            aria-describedby={note !== undefined ? noteId : undefined}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              // Enter commits through the blur path so only one PATCH is sent.
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
            aria-label={`${subscriptionLabel} 自动更新间隔（分钟）`}
          />
          <span className="sub-card__interval-unit">分钟</span>
          {note !== undefined ? (
            <span className="sub-card__interval-note" id={noteId} role="status">
              {note}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
