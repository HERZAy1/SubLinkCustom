/** RulesetCard: one rule-catalog entry with its rule count, date line and key hint. */
import type { RuleSetMeta } from '@shared/types';
import { Badge } from '../../components/Badge';
import {
  BUILTIN_LOCAL_NOTE,
  builtinCountHint,
  countIsUnknown,
  countlessHint,
  isBuiltinLocalRuleSet,
  isCountlessRuleSet,
  ruleCountLabel,
} from '../../lib/catalog';
import { formatBytes, formatCount, formatDay, parseDateish } from '../../lib/format';
import { SOURCE_LABELS, SOURCE_TONES } from '../../lib/labels';
import {
  canEditOverlay,
  overlayBadgeLabel,
  overlayBadgeTitle,
  overlayCountOf,
} from '../../lib/overlays';

export interface RulesetCardProps {
  set: RuleSetMeta;
  onPreview: (key: string) => void;
  /** Open the「人工条目」editor; custom sets never show that entry point. */
  onEditOverlay?: (set: RuleSetMeta) => void;
  /** Open the custom-ruleset editor on this card (only rendered for `source: 'custom'`). */
  onEditCustom?: (set: RuleSetMeta) => void;
  /** Ask the page for its delete confirmation (the card never deletes by itself). */
  onDeleteCustom?: (set: RuleSetMeta) => void;
}

export function RulesetCard({
  set,
  onPreview,
  onEditOverlay,
  onEditCustom,
  onDeleteCustom,
}: RulesetCardProps) {
  // A built-in set (`builtin/*`) is never synced: it must not read「未同步」, and it shows a
  // 「本地内置」line instead of a sync / upstream date.
  const builtinLocal = isBuiltinLocalRuleSet(set);
  const neverSynced = !builtinLocal && set.fetchedAt === undefined;
  const countless = isCountlessRuleSet(set);
  const countUnknown = countless && countIsUnknown(set);
  // Shared with the picker so both entry points cannot drift apart.
  const countText = ruleCountLabel(set);
  const countTitle = builtinLocal
    ? builtinCountHint(set)
    : neverSynced
      ? '尚未同步到本地：点右上角「全量同步」拉取上游规则'
      : countless
        ? countlessHint(set)
        : `已同步 ${formatCount(set.entryCount)} 条规则`;
  // A binary mrs set has an unknown (not zero) count: keep it muted instead of warning.
  // The「0 条」case is defensive only — the sync layer rejects empty text payloads.
  const countTone = neverSynced || (countless && !countUnknown) ? 'warn' : 'muted';
  const upstreamDay = set.upstreamUpdatedAt ? formatDay(parseDateish(set.upstreamUpdatedAt)) : undefined;
  const fetchedDay = set.fetchedAt ? formatDay(parseDateish(set.fetchedAt)) : undefined;
  // Manual entries the user appended to this upstream ruleset (custom sets have none).
  const overlayCount = canEditOverlay(set) ? overlayCountOf(set) : 0;
  const overlayEntry = canEditOverlay(set) && onEditOverlay !== undefined;
  // User-authored lists are the only ones that still show a source badge: the upstream
  // repository name adds nothing once the list sits in the same grid as its siblings.
  const isCustom = set.source === 'custom';
  const customEditable = isCustom && onEditCustom !== undefined;
  const customDeletable = isCustom && onDeleteCustom !== undefined;
  const hasBadges = isCustom || overlayCount > 0;
  // Upstream date when published; otherwise only the local sync time (never「上游时间未知」).
  // A built-in set has neither — it shows where its entries come from instead.
  const dateText = builtinLocal
    ? BUILTIN_LOCAL_NOTE
    : upstreamDay
      ? `上游 ${upstreamDay}`
      : fetchedDay
        ? `本地同步 ${fetchedDay}`
        : '未同步';
  const dateTitle = builtinLocal
    ? '本地内置规则集：条目随本服务一起发布，取自客户端 GeoSite.dat 的同名记录，没有上游仓库也不会被同步'
    : `${fetchedDay ? `本地同步于 ${fetchedDay}` : '尚未同步到本地'}${
        set.bytes !== undefined ? `｜文件 ${formatBytes(set.bytes)}` : ''
      }`;

  return (
    <div className="ruleset-card">
      <div className="ruleset-card__head">
        <div className="ruleset-card__title">
          <span className="ruleset-card__name" title={set.name}>
            {set.name}
          </span>
          {/* The rule count belongs to the name, not to the badge row. */}
          <Badge tone={countTone} title={countTitle}>
            {countText}
          </Badge>
        </div>
      </div>

      {hasBadges ? (
        <div className="ruleset-card__badges">
          {isCustom ? <Badge tone={SOURCE_TONES.custom}>{SOURCE_LABELS.custom}</Badge> : null}
          {overlayCount > 0 ? (
            <Badge tone="accent" title={overlayBadgeTitle(set.name, overlayCount)}>
              {overlayBadgeLabel(overlayCount)}
            </Badge>
          ) : null}
        </div>
      ) : null}

      {set.notes ? (
        <p className="ruleset-card__notes" title={set.notes}>
          {set.notes}
        </p>
      ) : null}

      <div className="ruleset-card__foot">
        {/* The byte size moved into the tooltip: with the four pills on the same row, the
            visible date line has to stay short enough to never truncate. */}
        <span className="ruleset-card__date" title={dateTitle}>
          {dateText}
        </span>
        <div className="ruleset-card__actions">
          {overlayEntry ? (
            <button
              type="button"
              className="ruleset-card__action ruleset-card__overlay"
              onClick={() => onEditOverlay?.(set)}
              aria-label={`编辑 ${set.name} 的人工条目`}
            >
              人工条目
            </button>
          ) : null}
          {customEditable ? (
            <button
              type="button"
              className="ruleset-card__action ruleset-card__edit"
              onClick={() => onEditCustom?.(set)}
              aria-label={`编辑自定义规则集 ${set.name}`}
            >
              编辑
            </button>
          ) : null}
          {customDeletable ? (
            <button
              type="button"
              className="ruleset-card__action ruleset-card__delete"
              onClick={() => onDeleteCustom?.(set)}
              aria-label={`删除自定义规则集 ${set.name}`}
            >
              删除
            </button>
          ) : null}
          <button
            type="button"
            className="ruleset-card__action ruleset-card__preview"
            onClick={() => onPreview(set.key)}
          >
            条目
          </button>
        </div>
      </div>

      <span className="ruleset-card__key" title={set.key}>
        {set.key}
      </span>
    </div>
  );
}
