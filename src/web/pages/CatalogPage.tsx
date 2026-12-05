/** CatalogPage: browse the rule catalog, filter it and maintain custom rulesets / overlays. */
import { useCallback, useMemo, useState } from 'react';
import type { CatalogResponse, RuleCategory, RuleSetMeta, RuleSource, SyncReport } from '@shared/types';
import { api } from '../lib/api';
import type { RuleSetOverlayView } from '../lib/api';
import { toErrorMessage } from '../lib/errors';
import { useResource } from '../hooks/useResource';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { useToast } from '../state/toast';
import { cx } from '../lib/cx';
import {
  countlessRuleSets,
  isBuiltinLocalRuleSet,
  MRS_CHIP_TITLE,
  MRS_SHORT_HINT,
  visibleRuleSets,
} from '../lib/catalog';
import { customRulesetDeletePrompt, isCustomRuleSet } from '../lib/customRulesets';
import { overlayClearedMessage, overlayCountOf, overlaySavedMessage } from '../lib/overlays';
import type { OverlaySaveMode } from '../lib/overlays';
import { formatDateish, formatDuration, formatRelative } from '../lib/format';
import { CATEGORY_LABELS, CATEGORY_ORDER, SOURCE_LABELS } from '../lib/labels';
import { PageHeader } from '../components/PageHeader';
import { Button } from '../components/Button';
import { ConfirmModal } from '../components/ConfirmModal';
import { EmptyState } from '../components/EmptyState';
import { LoadingBlock, Spinner } from '../components/Spinner';
import { ProgressBar } from '../components/ProgressBar';
import { Chip } from '../components/Chip';
import { IconAlert, IconClose, IconCloud, IconPlus, IconSearch } from '../components/Icons';
import { RulesetCard } from './catalog/RulesetCard';
import { RulesetPreviewModal } from './catalog/RulesetPreviewModal';
import { RulesetOverlayModal } from './catalog/RulesetOverlayModal';
import { CustomRulesetEditorModal } from './catalog/CustomRulesetEditorModal';
import type { CustomRulesetSaveMode } from './catalog/CustomRulesetEditorModal';

interface CategorySection {
  key: RuleCategory;
  label: string;
  sets: RuleSetMeta[];
}

export function CatalogPage() {
  const toast = useToast();
  const catalogRes = useResource<CatalogResponse>(() => api.catalog.list(), []);

  const [query, setQuery] = useState('');
  const debouncedQuery = useDebouncedValue(query, 200);
  const [source, setSource] = useState<RuleSource | 'all'>('all');
  const [category, setCategory] = useState<RuleCategory | 'all'>('all');
  // Rulesets whose payload reports no count (`.mrs` binaries) are hidden by default so the
  // library only lists sets with a known rule count; one click reveals them again.
  const [showCountless, setShowCountless] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncReport, setSyncReport] = useState<SyncReport>();
  const [previewKey, setPreviewKey] = useState<string>();
  // Manual entries of one upstream ruleset: the dialog edits them, the catalog reload then
  // updates the「人工 +N」badge.
  const [overlayTarget, setOverlayTarget] = useState<RuleSetMeta>();
  // Custom ruleset block: one shared editor dialog (create when `customEditTarget` is unset)
  // and one delete confirmation. Both refresh the catalog instead of patching it locally.
  const [customEditorOpen, setCustomEditorOpen] = useState(false);
  const [customEditTarget, setCustomEditTarget] = useState<RuleSetMeta>();
  const [customDeleteTarget, setCustomDeleteTarget] = useState<RuleSetMeta>();
  const [deletingCustom, setDeletingCustom] = useState(false);
  const [deleteCustomError, setDeleteCustomError] = useState<string>();

  const sets = useMemo(() => catalogRes.data?.sets ?? [], [catalogRes.data]);
  /**
   * Rulesets with no usable rule count (mrs binaries) — hidden from the grid by default.
   * User-authored sets live in the same grid as everything else and are never part of it.
   */
  const countlessSets = useMemo(
    () => countlessRuleSets(sets).filter((item) => !isCustomRuleSet(item)),
    [sets],
  );
  /** Every user-authored ruleset: always listed in the grid, whatever its count says. */
  const customKeys = useMemo(() => sets.filter(isCustomRuleSet).map((item) => item.key), [sets]);
  /** What the grid is allowed to list, before the search / source / category filters. */
  const catalogPool = useMemo(
    () =>
      visibleRuleSets(sets, {
        showCountless,
        // Custom sets are the user's own lists: never hide them behind the mrs toggle.
        keepKeys: customKeys,
      }),
    [sets, showCountless, customKeys],
  );
  /** Custom rulesets the grid currently lists (count of the「自定义」filter chip). */
  const customCount = useMemo(() => catalogPool.filter(isCustomRuleSet).length, [catalogPool]);

  /** Sets matching the search box and the source filter (category filter applied later). */
  const baseSets = useMemo(() => {
    const needle = debouncedQuery.trim().toLowerCase();
    return catalogPool.filter((item) => {
      if (source !== 'all' && item.source !== source) return false;
      if (!needle) return true;
      const haystack = `${item.name}\n${item.key}\n${item.notes ?? ''}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [catalogPool, debouncedQuery, source]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<RuleCategory, number>();
    for (const item of baseSets) counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    return counts;
  }, [baseSets]);

  const sections = useMemo<CategorySection[]>(() => {
    const visible = category === 'all' ? baseSets : baseSets.filter((item) => item.category === category);
    const buckets = new Map<RuleCategory, RuleSetMeta[]>();
    for (const item of visible) {
      const bucket = buckets.get(item.category);
      if (bucket) bucket.push(item);
      else buckets.set(item.category, [item]);
    }
    const ordered = CATEGORY_ORDER.filter((key) => buckets.has(key));
    const extras = [...buckets.keys()].filter((key) => !ordered.includes(key)).sort();
    return [...ordered, ...extras].map((key) => ({
      key,
      label: CATEGORY_LABELS[key],
      sets: [...(buckets.get(key) ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN')),
    }));
  }, [baseSets, category]);

  /**
   * Remount key for the result grid: it carries only the top filters (source, category, the
   * 「条目未知」toggle and the debounced query), so reopening a dialog, a toast or a sync
   * report can never replay the grid's entry animation.
   */
  const filterSignature = [
    source,
    category,
    showCountless ? 'show-countless' : 'hide-countless',
    debouncedQuery.trim().toLowerCase(),
  ].join('|');

  const visibleCount = sections.reduce((total, section) => total + section.sets.length, 0);
  /** Would revealing the hidden count-less sets list anything under the current filters? */
  const revealWouldHelp = useMemo(() => {
    if (showCountless) return false;
    const needle = debouncedQuery.trim().toLowerCase();
    return countlessSets.some((item) => {
      if (source !== 'all' && item.source !== source) return false;
      if (category !== 'all' && item.category !== category) return false;
      if (!needle) return true;
      return `${item.name}\n${item.key}\n${item.notes ?? ''}`.toLowerCase().includes(needle);
    });
  }, [showCountless, countlessSets, source, category, debouncedQuery]);
  // `.mrs` sets report entryCount 0 (the binary carries no count), so "synced" must be
  // decided by fetchedAt, never by the entry count. Local-only built-in sets are never
  // synced on purpose, so they must not show up in that counter.
  const unsyncedCount = useMemo(
    () => sets.filter((item) => item.fetchedAt === undefined && !isBuiltinLocalRuleSet(item)).length,
    [sets],
  );

  // Only offer a category chip when it still has entries under the current display mode,
  // except for the active one (so the current filter can always be switched back).
  // The source filter deliberately offers just「全部 / 自定义」: the upstream repository a
  // list comes from is an implementation detail, the user-authored lists are not.
  const categoryOptions = useMemo(
    () =>
      CATEGORY_ORDER.filter(
        (key) => (categoryCounts.get(key) ?? 0) > 0 || key === category,
      ),
    [categoryCounts, category],
  );

  /** `target` unset = create; set = edit that custom ruleset. */
  const openCustomEditor = useCallback((target?: RuleSetMeta) => {
    setCustomEditTarget(target);
    setCustomEditorOpen(true);
  }, []);

  const closeCustomEditor = useCallback(() => {
    setCustomEditorOpen(false);
    setCustomEditTarget(undefined);
  }, []);

  const handleCustomSaved = useCallback(
    (set: RuleSetMeta, mode: CustomRulesetSaveMode) => {
      setCustomEditorOpen(false);
      setCustomEditTarget(undefined);
      toast.success(
        `${mode === 'create' ? '已新建' : '已保存'}自定义规则集「${set.name}」，共 ${set.entryCount} 条规则`,
      );
      // The catalog list is the only source of truth for the grid and the filters —
      // refetch instead of patching a local copy.
      catalogRes.reload();
    },
    [catalogRes, toast],
  );

  const handleCustomDelete = useCallback(async () => {
    const target = customDeleteTarget;
    if (!target || deletingCustom) return;
    setDeletingCustom(true);
    setDeleteCustomError(undefined);
    try {
      await api.catalog.deleteCustom(target.key);
      toast.success(`已删除自定义规则集「${target.name}」`);
      setCustomDeleteTarget(undefined);
      catalogRes.reload();
    } catch (cause) {
      setDeleteCustomError(toErrorMessage(cause));
    } finally {
      setDeletingCustom(false);
    }
  }, [catalogRes, customDeleteTarget, deletingCustom, toast]);

  /** Second-step confirmation wording for the pending delete target. */
  const deletePrompt = useMemo(
    () =>
      customDeleteTarget !== undefined ? customRulesetDeletePrompt(customDeleteTarget) : undefined,
    [customDeleteTarget],
  );

  /**
   * One save or clear of the「人工条目」dialog: close it, toast, then refetch the catalog so
   * the card badge (`overlayCount`) and the preview both pick up the new state.
   */
  const handleOverlaySaved = useCallback(
    (overlay: RuleSetOverlayView, mode: OverlaySaveMode) => {
      const name = overlayTarget?.name ?? overlay.key;
      const removed = overlayTarget !== undefined ? overlayCountOf(overlayTarget) : 0;
      setOverlayTarget(undefined);
      toast.success(
        mode === 'clear'
          ? overlayClearedMessage(name, removed)
          : overlaySavedMessage(name, overlay.entries.length),
      );
      catalogRes.reload();
    },
    [catalogRes, overlayTarget, toast],
  );

  const clearFilters = useCallback(() => {
    setQuery('');
    setSource('all');
    setCategory('all');
  }, []);

  const runSync = useCallback(async () => {
    setSyncing(true);
    setSyncReport(undefined);
    try {
      const report = await api.catalog.sync();
      setSyncReport(report);
      if (report.failed > 0) toast.warning(`同步完成：更新 ${report.updated} 个，失败 ${report.failed} 个`);
      else toast.success(`同步完成：更新 ${report.updated} 个规则集`);
      catalogRes.reload();
    } catch (cause) {
      toast.error(toErrorMessage(cause));
    } finally {
      setSyncing(false);
    }
  }, [catalogRes, toast]);

  const lastSync = syncReport ?? catalogRes.data?.lastSync;
  const lastSyncMs =
    lastSync !== undefined
      ? new Date(lastSync.finishedAt).getTime() - new Date(lastSync.startedAt).getTime()
      : undefined;

  return (
    <div className="page catalog-page">
      <PageHeader
        title="规则库"
        actions={
          <>
            <Button variant="secondary" onClick={() => openCustomEditor()}>
              <IconPlus size={14} />
              新建自定义规则集
            </Button>
            <Button variant="secondary" onClick={() => void runSync()} loading={syncing}>
              <IconCloud size={14} />
              全量同步
            </Button>
          </>
        }
      />

      {catalogRes.error ? (
        <div className="alert alert--danger alert--block" role="alert">
          <span className="alert__icon">
            <IconAlert size={16} />
          </span>
          <div>
            <strong>加载规则库失败</strong>
            <p>{catalogRes.error}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={catalogRes.reload}>
            重试
          </Button>
        </div>
      ) : null}

      {catalogRes.loading && catalogRes.data === undefined ? <LoadingBlock message="正在加载规则目录…" /> : null}

      {catalogRes.data !== undefined ? (
        <>
          <div className="toolbar">
            <div className="search">
              <span className="search__icon" aria-hidden="true">
                <IconSearch size={15} />
              </span>
              <input
                className="input search__input"
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索名称 / key / 备注"
                aria-label="搜索规则集"
              />
              {query ? (
                <button type="button" className="search__clear" onClick={() => setQuery('')} aria-label="清空搜索">
                  <IconClose size={13} />
                </button>
              ) : null}
            </div>
            <div className="toolbar__stats">
              <span
                title={
                  countlessSets.length > 0 && !showCountless
                    ? `目录共 ${sets.length} 个规则集，已隐藏 ${countlessSets.length} 个条目未知的（mrs 二进制）`
                    : undefined
                }
              >
                规则集 <strong className="text-strong">{catalogPool.length}</strong>
                {countlessSets.length > 0 && !showCountless ? (
                  <span className="muted"> / {sets.length}</span>
                ) : null}
              </span>
              <span className={cx(unsyncedCount > 0 && 'text-warn')}>
                未同步 <strong className="text-strong">{unsyncedCount}</strong>
              </span>
              {lastSync ? (
                <span title={`开始 ${formatDateish(lastSync.startedAt)} · 结束 ${formatDateish(lastSync.finishedAt)}`}>
                  上次同步 {formatRelative(lastSync.finishedAt)}
                </span>
              ) : (
                <span className="text-warn">尚未同步</span>
              )}
            </div>
          </div>

          <div className="filter-row">
            <span className="filter-row__label">来源</span>
            <div className="chips">
              <Chip active={source === 'all'} onClick={() => setSource('all')} count={catalogPool.length}>
                全部
              </Chip>
              <Chip
                active={source === 'custom'}
                onClick={() => setSource('custom')}
                count={customCount}
              >
                {SOURCE_LABELS.custom}
              </Chip>
            </div>
          </div>

          <div className="filter-row">
            <span className="filter-row__label">分类</span>
            <div className="chips">
              <Chip active={category === 'all'} onClick={() => setCategory('all')} count={baseSets.length}>
                全部
              </Chip>
              {categoryOptions.map((key) => (
                <Chip
                  key={key}
                  active={category === key}
                  onClick={() => setCategory(key)}
                  count={categoryCounts.get(key) ?? 0}
                >
                  {CATEGORY_LABELS[key]}
                </Chip>
              ))}
            </div>
          </div>

          {countlessSets.length > 0 ? (
            <div className="filter-row">
              <span className="filter-row__label">显示</span>
              <div className="chips">
                <Chip
                  active={showCountless}
                  onClick={() => setShowCountless((current) => !current)}
                  count={countlessSets.length}
                  title={MRS_CHIP_TITLE}
                >
                  条目未知的规则集
                </Chip>
              </div>
              <span className="filter-row__hint">
                {showCountless ? MRS_SHORT_HINT : '默认隐藏（mrs 二进制不携带条数，不是空集）'}
              </span>
            </div>
          ) : null}

          {syncing ? (
            <div className="sync-panel" role="status" aria-live="polite">
              <div className="sync-panel__head">
                <Spinner size="sm" label="同步中" />
                <strong>正在同步上游规则…</strong>
                <span className="muted">首次全量同步可能需要几十秒，请勿关闭页面</span>
              </div>
              <ProgressBar value={0} indeterminate label="同步进度" />
            </div>
          ) : null}

          {!syncing && lastSync ? (
            <div className={cx('sync-panel', 'sync-panel--done', lastSync.failed > 0 && 'sync-panel--warn')}>
              <div className="sync-panel__head">
                <strong>同步报告</strong>
                <span className="muted">
                  共 {lastSync.total} · 更新 {lastSync.updated} · 未变化 {lastSync.unchanged} · 失败 {lastSync.failed}
                  {lastSyncMs !== undefined && lastSyncMs > 0 ? ` · 耗时 ${formatDuration(lastSyncMs)}` : ''}
                </span>
                {syncReport ? (
                  <button type="button" className="sync-panel__close" onClick={() => setSyncReport(undefined)} aria-label="关闭同步报告">
                    <IconClose size={13} />
                  </button>
                ) : null}
              </div>
              {lastSync.entries.some((entry) => entry.status === 'failed') ? (
                <ul className="sync-panel__failures">
                  {lastSync.entries
                    .filter((entry) => entry.status === 'failed')
                    .slice(0, 8)
                    .map((entry) => (
                      <li key={entry.key}>
                        <code className="code-inline">{entry.key}</code>
                        <span className="text-danger">{entry.error ?? '未知错误'}</span>
                      </li>
                    ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {visibleCount === 0 ? (
            <EmptyState
              title={sets.length === 0 ? '规则目录为空' : '没有匹配的规则集'}
              action={
                sets.length > 0 ? (
                  <div className="empty__actions">
                    {revealWouldHelp ? (
                      <Button variant="primary" onClick={() => setShowCountless(true)}>
                        显示条目未知的规则集
                      </Button>
                    ) : null}
                    <Button
                      variant={revealWouldHelp ? 'secondary' : 'primary'}
                      onClick={clearFilters}
                    >
                      清空筛选
                    </Button>
                  </div>
                ) : (
                  <Button variant="secondary" onClick={catalogRes.reload}>
                    重新加载
                  </Button>
                )
              }
            />
          ) : (
            <div className="catalog-sections" key={filterSignature}>
              {sections.map((section, index) => (
                <section
                  className="catalog-section"
                  key={section.key}
                  // Small per-section step so the categories cascade; capped so a long
                  // filter result never makes the last section feel slow.
                  style={{ animationDelay: `${Math.min(index, 5) * 30}ms` }}
                >
                  <header className="catalog-section__head">
                    <h2 className="catalog-section__title">{section.label}</h2>
                    <span className="catalog-section__count">{section.sets.length}</span>
                  </header>
                  <div className="ruleset-grid">
                    {section.sets.map((item) => (
                      <RulesetCard
                        key={item.key}
                        set={item}
                        onPreview={(key) => setPreviewKey(key)}
                        onEditOverlay={setOverlayTarget}
                        onEditCustom={(set) => openCustomEditor(set)}
                        onDeleteCustom={(set) => {
                          setDeleteCustomError(undefined);
                          setCustomDeleteTarget(set);
                        }}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      ) : null}

      <RulesetPreviewModal
        open={previewKey !== undefined}
        rulesetKey={previewKey ?? null}
        title={previewKey !== undefined ? chosenName(sets, previewKey) : ''}
        onClose={() => setPreviewKey(undefined)}
      />

      <RulesetOverlayModal
        open={overlayTarget !== undefined}
        target={overlayTarget}
        onClose={() => setOverlayTarget(undefined)}
        onSaved={handleOverlaySaved}
      />

      <CustomRulesetEditorModal
        open={customEditorOpen}
        target={customEditTarget}
        onClose={closeCustomEditor}
        onSaved={handleCustomSaved}
      />

      <ConfirmModal
        open={deletePrompt !== undefined}
        title={deletePrompt?.title ?? '删除自定义规则集'}
        message={
          <>
            <p>{deletePrompt?.message}</p>
            <p className="muted">{deletePrompt?.hint}</p>
          </>
        }
        confirmLabel={deletePrompt?.confirmLabel ?? '删除'}
        danger={deletePrompt?.danger ?? true}
        loading={deletingCustom}
        error={deleteCustomError}
        onConfirm={() => void handleCustomDelete()}
        onClose={() => {
          if (deletingCustom) return;
          setCustomDeleteTarget(undefined);
          setDeleteCustomError(undefined);
        }}
      />
    </div>
  );
}

function chosenName(sets: RuleSetMeta[], key: string): string {
  return sets.find((item) => item.key === key)?.name ?? key;
}
