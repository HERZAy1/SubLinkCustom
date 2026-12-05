/**
 * RulesetPickerModal: searchable, multi-select ruleset picker shared by every
 * "edit this group's rulesets" entry point. It only reports the chosen keys; the
 * caller decides whether to save immediately or fold them into a draft.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import type { RuleCategory, RuleSetMeta } from '@shared/types';
import { CATEGORY_LABELS, CATEGORY_ORDER, SOURCE_LABELS, SOURCE_TONES } from '../lib/labels';
import {
  countlessHint,
  countlessRuleSets,
  isCountlessRuleSet,
  MRS_CHIP_TITLE,
  MRS_SHORT_HINT,
  ruleCountLabel,
  visibleRuleSets,
} from '../lib/catalog';
import { cx } from '../lib/cx';
import { Modal } from './Modal';
import { Button } from './Button';
import { Chip } from './Chip';
import { Input } from './Input';
import { Badge } from './Badge';

export interface RulesetPickerModalProps {
  open: boolean;
  title: string;
  sets: RuleSetMeta[];
  initialKeys: string[];
  /** Disables every control while the caller is committing the selection. */
  busy?: boolean;
  onClose: () => void;
  onConfirm: (keys: string[]) => void;
}

interface PickerSection {
  key: RuleCategory;
  label: string;
  sets: RuleSetMeta[];
}

export function RulesetPickerModal({
  open,
  title,
  sets,
  initialKeys,
  busy = false,
  onClose,
  onConfirm,
}: RulesetPickerModalProps) {
  const baseId = useId();
  const [query, setQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>(initialKeys);
  // Same default as the rules library: hide sets without a usable rule count (mrs binaries),
  // but never hide one that is already part of this group's selection.
  const [showCountless, setShowCountless] = useState(false);

  // Re-seed the dialog when it opens, or when the caller swaps the group being edited.
  // `initialKeys` is often a fresh array, so depend on its contents rather than identity.
  const initialSignature = initialKeys.join('\u0000');
  useEffect(() => {
    if (!open) return;
    setSelectedKeys([...initialKeys]);
    setQuery('');
    setShowCountless(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialSignature]);

  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  const initialSet = useMemo(() => new Set(initialKeys), [initialSignature]);
  const additionCount = useMemo(
    () => selectedKeys.reduce((total, key) => (initialSet.has(key) ? total : total + 1), 0),
    [selectedKeys, initialSet],
  );
  const removalCount = useMemo(
    () => initialKeys.reduce((total, key) => (selectedSet.has(key) ? total : total + 1), 0),
    [initialKeys, selectedSet],
  );

  const countlessSets = useMemo(() => countlessRuleSets(sets), [sets]);
  // Count-less rows that are not on screen: neither currently selected nor part of the
  // selection this dialog opened with (those two groups stay visible).
  const hiddenCountlessCount = useMemo(
    () => countlessSets.filter((set) => !selectedSet.has(set.key) && !initialSet.has(set.key)).length,
    [countlessSets, selectedSet, initialSet],
  );

  const needle = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    // `keepKeys` keeps the rows the user opened this dialog with: unchecking one must not
    // yank it out from under the cursor.
    const pool = visibleRuleSets(sets, {
      showCountless,
      keepKeys: [...initialKeys, ...selectedKeys],
    });
    return pool.filter((set) => {
      if (!needle) return true;
      return `${set.name}\n${set.key}\n${set.notes ?? ''}`.toLowerCase().includes(needle);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sets, showCountless, selectedKeys, initialSignature, needle]);

  const sections = useMemo<PickerSection[]>(() => {
    const buckets = new Map<RuleCategory, RuleSetMeta[]>();
    for (const set of filtered) {
      const bucket = buckets.get(set.category);
      if (bucket) bucket.push(set);
      else buckets.set(set.category, [set]);
    }
    const ordered = CATEGORY_ORDER.filter((key) => buckets.has(key));
    const extras = [...buckets.keys()].filter((key) => !CATEGORY_ORDER.includes(key)).sort();
    return [...ordered, ...extras].map((key) => ({
      key,
      label: CATEGORY_LABELS[key],
      sets: [...(buckets.get(key) ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN')),
    }));
  }, [filtered]);

  const toggle = (key: string) => {
    if (busy) return;
    setSelectedKeys((previous) =>
      previous.includes(key) ? previous.filter((item) => item !== key) : [...previous, key],
    );
  };

  return (
    <Modal
      open={open}
      title={title}
      onClose={onClose}
      size="lg"
      closable={!busy}
      footer={
        <div className="ruleset-picker__foot">
          <span className="ruleset-picker__summary">
            已选 {selectedKeys.length} 个 · 新增 +{additionCount} · 移除 −{removalCount}
          </span>
          <Button
            variant="ghost"
            onClick={onClose}
            disabled={busy}
            title="关闭且不修改规则集"
            aria-label="取消编辑规则集"
          >
            取消
          </Button>
          <Button
            variant="primary"
            onClick={() => onConfirm([...selectedKeys])}
            loading={busy}
            disabled={busy}
            title="保存本组的规则集"
            aria-label="保存规则集选择"
          >
            保存
          </Button>
        </div>
      }
    >
      <div className="ruleset-picker">
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索名称 / key / 备注"
          aria-label="搜索规则集"
          autoFocus
          disabled={busy}
          containerClassName="ruleset-picker__search-field"
        />

        {countlessSets.length > 0 ? (
          <div className="ruleset-picker__notice">
            <Chip
              size="sm"
              active={showCountless}
              count={countlessSets.length}
              onClick={() => setShowCountless((current) => !current)}
              title={MRS_CHIP_TITLE}
            >
              条目未知的规则集
            </Chip>
            <span className="muted">
              {showCountless
                ? MRS_SHORT_HINT
                : `默认隐藏（已选中的仍会显示）${
                    hiddenCountlessCount > 0 ? ` · ${hiddenCountlessCount} 个未显示` : ''
                  }`}
            </span>
          </div>
        ) : null}

        {sections.length === 0 ? (
          <div className="ruleset-picker__empty">
            <p>没有匹配的规则集</p>
            <p className="field__hint">
              换个关键词，或先清空搜索。
              {!showCountless && countlessSets.length > 0
                ? '条目未知的规则集默认隐藏，点上面的「条目未知的规则集」可以显示。'
                : ''}
            </p>
          </div>
        ) : (
          <div className="ruleset-picker__list">
            {sections.map((section) => {
              const titleId = `${baseId}-${section.key}`;
              return (
                <section className="ruleset-picker__group" key={section.key} aria-labelledby={titleId}>
                  <h3 className="ruleset-picker__group-title" id={titleId}>
                    {section.label}
                  </h3>
                  {section.sets.map((set) => {
                    const checked = selectedSet.has(set.key);
                    const countless = isCountlessRuleSet(set);
                    return (
                      <label className={cx('ruleset-picker__item', checked && 'is-selected')} key={set.key}>
                        <input
                          type="checkbox"
                          className="checkbox"
                          checked={checked}
                          disabled={busy}
                          onChange={() => toggle(set.key)}
                        />
                        <span className="ruleset-picker__body">
                          <span className="ruleset-picker__name">{set.name}</span>
                          <span className="ruleset-picker__key" title={set.key}>
                            {set.key}
                          </span>
                        </span>
                        <span className="ruleset-picker__badges">
                          <Badge tone={SOURCE_TONES[set.source]}>{SOURCE_LABELS[set.source]}</Badge>
                          <Badge tone="muted" title={countless ? countlessHint(set) : undefined}>
                            {ruleCountLabel(set)}
                          </Badge>
                        </span>
                      </label>
                    );
                  })}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
