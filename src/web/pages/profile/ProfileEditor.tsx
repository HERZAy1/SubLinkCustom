/** ProfileEditor: edit one profile — info, options, regions, app groups — plus preview, save and link. */
import { useMemo, useState } from 'react';
import type {
  ProfileConfig,
  ProfileGroup,
  ProfileOptions,
  ProfileView,
  RegionGroupConfig,
  RegionKey,
  CatalogBaseKeys,
  RuleSetMeta,
  SubscriptionView,
} from '@shared/types';
import { CORE_GROUP_NAMES } from '@shared/constants';
import { api } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { normalizeProfileConfig } from '../../lib/config';
import { cx } from '../../lib/cx';
import { useToast } from '../../state/toast';
import {
  buildTargetOptions,
  createGroup,
  duplicateGroupNames,
  blockHintState,
  groupNameError,
  moveGroup,
  nextGroupOrder,
  renumberGroups,
  sortGroups,
  targetLabel,
  withStoredTarget,
  type TargetSubscription,
} from '../../lib/groups';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Input, TextArea } from '../../components/Input';
import { Select } from '../../components/Select';
import { Switch } from '../../components/Switch';
import { ConfirmModal } from '../../components/ConfirmModal';
import { EmptyState } from '../../components/EmptyState';
import { RulesetPickerModal } from '../../components/RulesetPickerModal';
import { IconCheck, IconPlay, IconPlus, IconSave } from '../../components/Icons';
import { GroupEditorCard } from './GroupEditorCard';
import { PreviewDrawer } from './PreviewDrawer';
import { SubscriptionLinkCard } from './SubscriptionLinkCard';

export interface ProfileEditorProps {
  profile: ProfileView;
  subscriptions: SubscriptionView[];
  subscriptionsLoading: boolean;
  rulesets: RuleSetMeta[];
  /** Builtin base rulesets; `baseKeys.ads` is rejected globally when adBlock is on. */
  baseKeys?: CatalogBaseKeys;
  onSaved: (profile: ProfileView) => void;
}

/* ------------------------------------------------------------------ */
/* Folded-card summaries (must answer "what is inside right now")      */
/* ------------------------------------------------------------------ */

const MODE_SUMMARY_LABELS: Record<ProfileOptions['mode'], string> = {
  provider: '瘦配置',
  local: '本地库',
  inline: '全内联',
};

/** 模式 + 已开启的开关；UDP 只在被强制开 / 关时出现，跟随上游是常态，不占位置。 */
function optionsSummary(options: ProfileOptions): string {
  const parts = [MODE_SUMMARY_LABELS[options.mode]];
  if (options.dropIp) parts.push('丢弃全部 IP 规则');
  if (options.dedupe) parts.push('自动去重');
  if (options.tun) parts.push('TUN 模式');
  if (options.processRules) parts.push('进程规则');
  if (options.adBlock) parts.push('广告拦截');
  if (options.autoGroup) parts.push('自动选择组');
  if (options.udp !== 'inherit') parts.push(options.udp === 'on' ? 'UDP 强制开启' : 'UDP 强制关闭');
  return parts.join(' · ');
}

/** `已启用 N / M 个地区 · 香港、日本…`，超过四个用「等」收尾。 */
function regionsSummary(regions: readonly RegionGroupConfig[]): string {
  const enabled = regions.filter((region) => region.enabled);
  const head = `已启用 ${enabled.length} / ${regions.length} 个地区`;
  if (enabled.length === 0) return head;
  const names = enabled.slice(0, 4).map((region) => region.name);
  return `${head} · ${names.join('、')}${enabled.length > 4 ? ' 等' : ''}`;
}

function groupsSummary(groups: readonly ProfileGroup[]): string {
  if (groups.length === 0) return '还没有分组';
  const enabled = groups.filter((group) => group.enabled).length;
  return `${groups.length} 个分组 · 启用 ${enabled}`;
}

export function ProfileEditor({
  profile,
  subscriptions,
  subscriptionsLoading,
  rulesets,
  baseKeys,
  onSaved,
}: ProfileEditorProps) {
  const toast = useToast();
  const [draft, setDraft] = useState<ProfileConfig>(() => normalizeProfileConfig(profile.config));
  const [name, setName] = useState(profile.name);
  const [baseline, setBaseline] = useState(() => ({
    name: profile.name,
    configJson: JSON.stringify(normalizeProfileConfig(profile.config)),
  }));
  const [customRulesText, setCustomRulesText] = useState(() => draft.options.customRules.join('\n'));
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string>();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [groupToDelete, setGroupToDelete] = useState<ProfileGroup>();
  const [pickerGroupId, setPickerGroupId] = useState<string>();

  const dirty = name.trim() !== baseline.name || JSON.stringify(draft) !== baseline.configJson;
  const duplicates = useMemo(() => duplicateGroupNames(draft.groups), [draft.groups]);
  const invalidGroups = draft.groups.filter((group) => groupNameError(group, duplicates) !== undefined);
  const invalid = name.trim().length === 0 || invalidGroups.length > 0;
  const orderedGroups = useMemo(() => sortGroups(draft.groups), [draft.groups]);
  const rulesetNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of rulesets) map.set(item.key, item.name);
    return map;
  }, [rulesets]);
  const pickerGroup = pickerGroupId
    ? draft.groups.find((group) => group.id === pickerGroupId)
    : undefined;

  /**
   * `draft.subscriptionIds` 对应的订阅（带 label / proxyCount），顺序就是合并顺序：
   * 默认选择的候选项按这个顺序成对出现。
   */
  const targetSubscriptions = useMemo<TargetSubscription[]>(() => {
    const byId = new Map(subscriptions.map((subscription) => [subscription.id, subscription]));
    return draft.subscriptionIds.flatMap((id) => {
      const subscription = byId.get(id);
      return subscription
        ? [{ id: subscription.id, label: subscription.label, proxyCount: subscription.proxyCount }]
        : [];
    });
  }, [draft.subscriptionIds, subscriptions]);

  /** 基础候选列表：Proxies / DIRECT / REJECT / 地区组 / 每份订阅的「订阅名」与「订阅名 Auto」。 */
  const baseTargetOptions = useMemo(
    () => buildTargetOptions({ regions: draft.regions, subscriptions: targetSubscriptions }),
    [draft.regions, targetSubscriptions],
  );

  const patchOptions = (patch: Partial<ProfileOptions>) => {
    setDraft((previous) => ({ ...previous, options: { ...previous.options, ...patch } }));
  };

  const patchGroup = (id: string, patch: Partial<ProfileGroup>) => {
    setDraft((previous) => ({
      ...previous,
      groups: previous.groups.map((group) => (group.id === id ? { ...group, ...patch } : group)),
    }));
  };

  const handleMoveGroup = (id: string, direction: -1 | 1) => {
    setDraft((previous) => ({ ...previous, groups: moveGroup(previous.groups, id, direction) }));
  };

  const handleDeleteGroup = (id: string) => {
    setDraft((previous) => ({
      ...previous,
      groups: renumberGroups(previous.groups.filter((group) => group.id !== id)),
    }));
  };

  const handleAddGroup = () => {
    setDraft((previous) => ({
      ...previous,
      groups: [
        ...previous.groups,
        createGroup({
          name: `新分组 ${previous.groups.length + 1}`,
          rulesetKeys: [],
          target: 'main',
          order: nextGroupOrder(previous.groups),
        }),
      ],
    }));
  };

  const handleToggleRegion = (key: RegionKey) => {
    setDraft((previous) => ({
      ...previous,
      regions: previous.regions.map((region) =>
        region.key === key ? { ...region, enabled: !region.enabled } : region,
      ),
    }));
  };

  const setAllRegions = (enabled: boolean) => {
    setDraft((previous) => ({ ...previous, regions: previous.regions.map((region) => ({ ...region, enabled })) }));
  };

  const handleToggleSubscription = (id: string) => {
    setDraft((previous) => ({
      ...previous,
      subscriptionIds: previous.subscriptionIds.includes(id)
        ? previous.subscriptionIds.filter((item) => item !== id)
        : [...previous.subscriptionIds, id],
    }));
  };

  const handleRemoveRuleset = (groupId: string, key: string) => {
    setDraft((previous) => ({
      ...previous,
      groups: previous.groups.map((group) =>
        group.id === groupId
          ? { ...group, rulesetKeys: group.rulesetKeys.filter((item) => item !== key) }
          : group,
      ),
    }));
  };

  /** Fold the picker's selection into the draft; nothing is persisted until 保存. */
  const handlePickRulesets = (keys: string[]) => {
    const groupId = pickerGroupId;
    setPickerGroupId(undefined);
    if (!groupId) return;
    const nextKeys = [...new Set(keys)];
    setDraft((previous) => ({
      ...previous,
      groups: previous.groups.map((group) =>
        group.id === groupId ? { ...group, rulesetKeys: nextKeys } : group,
      ),
    }));
  };

  const handleCustomRules = (text: string) => {
    setCustomRulesText(text);
    patchOptions({
      customRules: text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    });
  };

  const handleSave = async () => {
    setFormError(undefined);
    if (!name.trim()) {
      setFormError('配置名称不能为空');
      return;
    }
    if (invalidGroups.length > 0) {
      setFormError('存在空名或重名的分组，请先修正后再保存');
      return;
    }
    setSaving(true);
    try {
      const updated = await api.profiles.update(profile.id, { name: name.trim(), config: draft });
      const nextDraft = normalizeProfileConfig(updated.config);
      setDraft(nextDraft);
      setName(updated.name);
      setCustomRulesText(nextDraft.options.customRules.join('\n'));
      setBaseline({ name: updated.name, configJson: JSON.stringify(nextDraft) });
      onSaved(updated);
      toast.success('配置已保存，订阅链接内容随之更新');
    } catch (cause) {
      const message = toErrorMessage(cause);
      setFormError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="stack profile-editor">
      <Card title="基本信息">
        <div className="form">
          <Input
            label="配置名称"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            maxLength={60}
            error={name.trim() ? undefined : '配置名称不能为空'}
          />

          <div className="field">
            <span className="field__label">参与合并的订阅</span>
            {subscriptionsLoading ? <p className="field__hint">正在加载订阅…</p> : null}
            {!subscriptionsLoading && subscriptions.length === 0 ? (
              <p className="alert alert--warn">还没有订阅：请先到「订阅」页添加，否则生成的配置里没有节点。</p>
            ) : null}
            {subscriptions.length > 0 ? (
              <div className="check-list">
                {subscriptions.map((sub) => {
                  const checkboxId = `profile-${profile.id}-sub-${sub.id}`;
                  const checked = draft.subscriptionIds.includes(sub.id);
                  return (
                    <label className="check-item" key={sub.id} htmlFor={checkboxId}>
                      <input
                        id={checkboxId}
                        type="checkbox"
                        className="checkbox"
                        checked={checked}
                        onChange={() => handleToggleSubscription(sub.id)}
                      />
                      <span className="check-item__body">
                        <span className="check-item__label">{sub.label}</span>
                        <span className="check-item__meta">
                          {sub.proxyCount} 个节点 · {sub.status === 'ok' ? '抓取正常' : sub.status === 'error' ? '抓取异常' : '未抓取'}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : null}
            {subscriptions.length > 0 && draft.subscriptionIds.length === 0 ? (
              <p className="alert alert--warn">未选择任何订阅：生成的配置不含节点。</p>
            ) : null}
          </div>
        </div>
      </Card>

      <Card
        title="生成选项"
        collapsible
        defaultExpanded={false}
        summary={optionsSummary(draft.options)}
      >
        <div className="form">
          <Select
            label="模式"
            value={draft.options.mode}
            onChange={(event) => {
              const mode = event.target.value;
              patchOptions({ mode: mode === 'inline' ? 'inline' : mode === 'local' ? 'local' : 'provider' });
            }}
            options={[
              { value: 'provider', label: '瘦配置（provider）' },
              { value: 'local', label: '本地库（自包含，推荐）' },
              { value: 'inline', label: '全内联（兼容老客户端）' },
            ]}
          />

          <Select
            label="UDP 策略"
            value={draft.options.udp}
            onChange={(event) => {
              const policy = event.target.value;
              patchOptions({ udp: policy === 'on' ? 'on' : policy === 'off' ? 'off' : 'inherit' });
            }}
            options={[
              { value: 'inherit', label: '跟随上游（默认）' },
              { value: 'on', label: '强制开启' },
              { value: 'off', label: '强制关闭' },
            ]}
          />

          <div className="option-grid">
            <Switch
              checked={draft.options.dropIp}
              onChange={(checked) => patchOptions({ dropIp: checked })}
              label="丢弃全部 IP 规则"
            />
            <Switch
              checked={draft.options.dedupe}
              onChange={(checked) => patchOptions({ dedupe: checked })}
              label="自动去重"
            />
            <Switch
              checked={draft.options.tun}
              onChange={(checked) => patchOptions({ tun: checked })}
              label="TUN 模式"
            />
            <Switch
              checked={draft.options.processRules}
              onChange={(checked) => patchOptions({ processRules: checked })}
              label="进程规则"
            />
            <Switch
              checked={draft.options.adBlock}
              onChange={(checked) => patchOptions({ adBlock: checked })}
              label="广告拦截"
            />
            <Switch
              checked={draft.options.autoGroup}
              onChange={(checked) => patchOptions({ autoGroup: checked })}
              label="自动选择组"
            />
          </div>

          <TextArea
            label="自定义规则（可选，每行一条）"
            value={customRulesText}
            onChange={(event) => handleCustomRules(event.target.value)}
            rows={4}
            placeholder={`DOMAIN-SUFFIX,example.com,${CORE_GROUP_NAMES.main}\nDOMAIN,test.local,DIRECT`}
            spellCheck={false}
          />
        </div>
      </Card>

      <Card
        title="地区组"
        collapsible
        defaultExpanded={false}
        summary={regionsSummary(draft.regions)}
        actions={
          <div className="row row--tight">
            <Button size="sm" variant="ghost" onClick={() => setAllRegions(true)}>
              全选
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setAllRegions(false)}>
              全不选
            </Button>
          </div>
        }
      >
        <div className="region-list">
          {draft.regions.map((region) => (
            <button
              key={region.key}
              type="button"
              className={cx('region-chip', region.enabled && 'is-active')}
              aria-pressed={region.enabled}
              onClick={() => handleToggleRegion(region.key)}
            >
              <span className="region-chip__check" aria-hidden="true">
                {region.enabled ? <IconCheck size={12} /> : null}
              </span>
              <span className="region-chip__name">{region.name}</span>
            </button>
          ))}
        </div>
      </Card>

      <Card
        title="应用组"
        collapsible
        defaultExpanded={false}
        summary={groupsSummary(draft.groups)}
        actions={
          <Button size="sm" variant="secondary" onClick={handleAddGroup}>
            <IconPlus size={14} />
            新增分组
          </Button>
        }
      >
        {orderedGroups.length === 0 ? (
          <EmptyState
            size="sm"
            title="还没有应用组"
          />
        ) : (
          <div className="group-list">
            {orderedGroups.map((group, index) => (
              <GroupEditorCard
                key={group.id}
                group={group}
                index={index}
                total={orderedGroups.length}
                nameError={groupNameError(group, duplicates)}
                targetOptions={withStoredTarget(
                  baseTargetOptions,
                  group.target,
                  targetLabel(group.target, {
                    groups: draft.groups,
                    regions: draft.regions,
                    subscriptions: targetSubscriptions,
                  }),
                )}
                rulesetNames={rulesetNames}
                onPatch={(patch) => patchGroup(group.id, patch)}
                onMove={(direction) => handleMoveGroup(group.id, direction)}
                onDelete={() => setGroupToDelete(group)}
                onRemoveRuleset={(key) => handleRemoveRuleset(group.id, key)}
                onPickRulesets={() => setPickerGroupId(group.id)}
                blockState={blockHintState(group, rulesets, { adsKey: baseKeys?.ads, adBlock: draft.options.adBlock })}
                onSetReject={() => patchGroup(group.id, { target: 'reject' })}
                disabled={saving}
              />
            ))}
          </div>
        )}
      </Card>

      {formError ? (
        <p className="alert alert--danger" role="alert">
          {formError}
        </p>
      ) : null}

      <div className="editor-actions">
        <span className={cx('editor-actions__state', dirty && 'is-dirty')}>
          {invalid ? '存在需要修正的字段' : dirty ? '有未保存的修改' : '已保存'}
        </span>
        <div className="row">
          <Button variant="secondary" onClick={() => setPreviewOpen(true)} disabled={saving}>
            <IconPlay size={14} />
            预览
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleSave()}
            loading={saving}
            disabled={invalid || !dirty}
          >
            <IconSave size={14} />
            保存
          </Button>
        </div>
      </div>

      <SubscriptionLinkCard profile={profile} dirty={dirty} onUpdated={onSaved} />

      <PreviewDrawer
        open={previewOpen}
        profileId={profile.id}
        dirty={dirty}
        onClose={() => setPreviewOpen(false)}
      />

      <ConfirmModal
        open={groupToDelete !== undefined}
        title="删除分组"
        message={
          <>
            删除分组「<strong>{groupToDelete?.name}</strong>」？
            该组内的 {groupToDelete?.rulesetKeys.length ?? 0} 个规则集关联会被移除（规则库本身不受影响），保存后生效。
          </>
        }
        confirmLabel="删除分组"
        onConfirm={() => {
          if (groupToDelete) handleDeleteGroup(groupToDelete.id);
          setGroupToDelete(undefined);
        }}
        onClose={() => setGroupToDelete(undefined)}
      />

      <RulesetPickerModal
        open={pickerGroup !== undefined}
        title={`编辑「${pickerGroup?.name || '未命名分组'}」的规则集`}
        sets={rulesets}
        initialKeys={pickerGroup?.rulesetKeys ?? []}
        onClose={() => setPickerGroupId(undefined)}
        onConfirm={handlePickRulesets}
      />
    </div>
  );
}
