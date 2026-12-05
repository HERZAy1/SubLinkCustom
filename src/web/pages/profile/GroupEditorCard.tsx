/**
 * GroupEditorCard: one app group row — order, name, default choice, IP switch and its rulesets.
 *
 * Every card starts expanded, so the whole editor of a group is visible without a click; the
 * chevron folds a group down to name + 启用 + 排序 + 删除. The expand flag is component state,
 * so it lives for the page session only — never saved to the backend nor to localStorage.
 *
 * Expanded, 默认选择 / 启用 / 含 IP 规则 share one toolbar row (`.group-card__row`): the label
 * sits inline on the left of the select, the two switches hug their labels and stay vertically
 * centred with it. The card carries no explanatory paragraphs and no hover tooltips: the
 * controls only show their own labels, and every icon-only button keeps an `aria-label`.
 */
import { useState } from 'react';
import type { GroupTarget, ProfileGroup } from '@shared/types';
import { Button } from '../../components/Button';
import { Input } from '../../components/Input';
import { Select } from '../../components/Select';
import { Switch } from '../../components/Switch';
import { IconChevronDown, IconChevronRight, IconChevronUp, IconClose, IconTrash } from '../../components/Icons';
import type { BlockHintState, TargetOption } from '../../lib/groups';
import { cx } from '../../lib/cx';

export interface GroupEditorCardProps {
  group: ProfileGroup;
  index: number;
  total: number;
  nameError?: string;
  targetOptions: TargetOption[];
  /** catalog key -> display name (falls back to the raw key). */
  rulesetNames: Map<string, string>;
  onPatch: (patch: Partial<ProfileGroup>) => void;
  onMove: (direction: -1 | 1) => void;
  onDelete: () => void;
  onRemoveRuleset: (key: string) => void;
  /** Opens the shared ruleset picker to add (or drop) this group's rulesets. */
  onPickRulesets: () => void;
  /** Ad/tracker rulesets are in this group but not blocked (or covered by the base layer). */
  blockState?: BlockHintState;
  onSetReject?: () => void;
  /** A page save is in flight: the immediate actions must not race it. */
  disabled?: boolean;
  /** Start expanded (the default); pass `false` to render an already folded card. */
  defaultExpanded?: boolean;
}

export function GroupEditorCard({
  group,
  index,
  total,
  nameError,
  targetOptions,
  rulesetNames,
  onPatch,
  onMove,
  onDelete,
  onRemoveRuleset,
  onPickRulesets,
  blockState = 'none',
  onSetReject,
  disabled = false,
  defaultExpanded = true,
}: GroupEditorCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const displayName = group.name || '未命名分组';

  return (
    <div className={cx('group-card', !group.enabled && 'is-muted', !expanded && 'is-collapsed')}>
      <div className="group-card__head">
        <span className="group-card__order" title="生成顺序">
          #{index + 1}
        </span>
        {expanded ? (
          <Input
            value={group.name}
            onChange={(event) => onPatch({ name: event.target.value })}
            placeholder="分组名称"
            aria-label="分组名称"
            maxLength={40}
            error={nameError}
            containerClassName="group-card__name"
          />
        ) : (
          <span className="group-card__title">{displayName}</span>
        )}
        {expanded ? null : (
          <Switch
            checked={group.enabled}
            onChange={(checked) => onPatch({ enabled: checked })}
            label="启用"
            ariaLabel={`启用分组 ${displayName}`}
          />
        )}
        <div className="group-card__order-btns">
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            className={cx('group-card__toggle', expanded && 'is-open')}
            onClick={() => setExpanded((current) => !current)}
            aria-expanded={expanded}
            aria-label={`${expanded ? '收起' : '展开'}分组 ${displayName}`}
          >
            <IconChevronRight size={14} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            onClick={() => onMove(-1)}
            disabled={index === 0}
            title="上移"
            aria-label={`上移 ${group.name}`}
          >
            <IconChevronUp size={14} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            onClick={() => onMove(1)}
            disabled={index === total - 1}
            title="下移"
            aria-label={`下移 ${group.name}`}
          >
            <IconChevronDown size={14} />
          </Button>
        </div>
        <Button
          size="sm"
          variant="danger-ghost"
          iconOnly
          onClick={onDelete}
          title="删除分组"
          aria-label={`删除分组 ${group.name}`}
        >
          <IconTrash size={14} />
        </Button>
      </div>

      {!expanded && nameError !== undefined ? (
        <p className="group-card__error" role="alert">
          {nameError}
        </p>
      ) : null}

      {expanded ? (
        <>
          <div className="group-card__row">
            <Select
              label="默认选择"
              value={group.target}
              onChange={(event) => onPatch({ target: event.target.value as GroupTarget })}
              options={targetOptions.map((option) => ({ value: option.value, label: option.label }))}
              containerClassName="group-card__target"
            />
            <Switch
              checked={group.enabled}
              onChange={(checked) => onPatch({ enabled: checked })}
              label="启用"
            />
            <Switch
              checked={group.includeIp}
              onChange={(checked) => onPatch({ includeIp: checked })}
              label="含 IP 规则"
            />
          </div>

          {blockState === 'uncovered' ? (
            <p className="group-card__notice" role="note">
              <span>含广告 / 拦截类规则集，但默认选择不是 REJECT —— 这些流量没有被阻断。</span>
              <Button
                size="sm"
                variant="secondary"
                onClick={onSetReject}
                disabled={disabled || onSetReject === undefined}
                aria-label={`把分组 ${group.name || '未命名分组'} 的默认选择设为 REJECT`}
              >
                设为 REJECT 阻断
              </Button>
            </p>
          ) : blockState === 'covered' ? (
            <p className="group-card__notice group-card__notice--info" role="note">
              <span>该组的广告规则集已由全局「广告拦截」基础层（RULE-SET,reject,REJECT）覆盖并去重，无需再为它单独设 REJECT。</span>
            </p>
          ) : null}

          <div className="group-card__rulesets">
            <span className="group-card__ruleset-count">{group.rulesetKeys.length} 个规则集</span>
            <Button
              size="sm"
              variant="ghost"
              className="group-card__pick"
              onClick={onPickRulesets}
              disabled={disabled}
              aria-label={`添加规则集到分组 ${group.name || '未命名分组'}`}
            >
              ＋ 添加规则集
            </Button>
            {group.rulesetKeys.length === 0 ? (
              <span className="field__hint">暂无规则集</span>
            ) : (
              <div className="chips">
                {group.rulesetKeys.map((key) => {
                  const label = rulesetNames.get(key) ?? key;
                  return (
                    <span className="chip chip--sm chip--static" key={key} title={key}>
                      {label}
                      <button
                        type="button"
                        className="chip__remove"
                        onClick={() => onRemoveRuleset(key)}
                        aria-label={`从分组移除 ${label}`}
                      >
                        <IconClose size={11} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
