/** ProfilePage: pick or create a profile on the left, edit it on the right. */
import { useCallback, useMemo, useState } from 'react';
import type { CatalogResponse, ProfileView, SubscriptionView } from '@shared/types';
import { api } from '../lib/api';
import { toErrorMessage } from '../lib/errors';
import { useResource } from '../hooks/useResource';
import { useToast } from '../state/toast';
import { cx } from '../lib/cx';
import { formatRelative } from '../lib/format';
import { PageHeader } from '../components/PageHeader';
import { Button } from '../components/Button';
import { Modal } from '../components/Modal';
import { Input } from '../components/Input';
import { ConfirmModal } from '../components/ConfirmModal';
import { EmptyState } from '../components/EmptyState';
import { LoadingBlock } from '../components/Spinner';
import { IconAlert, IconPlus, IconProfile, IconTrash } from '../components/Icons';
import { ProfileEditor } from './profile/ProfileEditor';

export function ProfilePage() {
  const toast = useToast();
  const profilesRes = useResource<ProfileView[]>(() => api.profiles.list(), []);
  const subsRes = useResource<SubscriptionView[]>(() => api.subscriptions.list(), []);
  const catalogRes = useResource<CatalogResponse>(() => api.catalog.list(), []);

  const [selectedId, setSelectedId] = useState<string>();
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const [deleting, setDeleting] = useState<ProfileView>();
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();

  const profiles = useMemo(() => profilesRes.data ?? [], [profilesRes.data]);
  const subscriptions = useMemo(() => subsRes.data ?? [], [subsRes.data]);
  const rulesets = useMemo(() => catalogRes.data?.sets ?? [], [catalogRes.data]);
  const active = useMemo(
    () => profiles.find((profile) => profile.id === selectedId) ?? profiles[0],
    [profiles, selectedId],
  );

  const handleSaved = useCallback(
    (updated: ProfileView) => {
      profilesRes.setData((previous) =>
        previous ? previous.map((item) => (item.id === updated.id ? updated : item)) : [updated],
      );
    },
    [profilesRes],
  );

  const openCreate = () => {
    setNewName(`我的配置${profiles.length > 0 ? ` ${profiles.length + 1}` : ''}`);
    setCreateError(undefined);
    setCreateOpen(true);
  };

  const handleCreate = async () => {
    const trimmed = newName.trim();
    if (!trimmed) {
      setCreateError('配置名称不能为空');
      return;
    }
    setCreateBusy(true);
    setCreateError(undefined);
    try {
      const created = await api.profiles.create(trimmed);
      profilesRes.setData((previous) => [...(previous ?? []), created]);
      setSelectedId(created.id);
      setCreateOpen(false);
      toast.success(`已创建配置「${created.name}」`);
    } catch (cause) {
      setCreateError(toErrorMessage(cause));
    } finally {
      setCreateBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(undefined);
    try {
      await api.profiles.remove(deleting.id);
      profilesRes.setData((previous) => previous?.filter((item) => item.id !== deleting.id));
      if (selectedId === deleting.id) setSelectedId(undefined);
      toast.success(`已删除配置「${deleting.name}」`);
      setDeleting(undefined);
    } catch (cause) {
      setDeleteError(toErrorMessage(cause));
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div className="page">
      <PageHeader
        title="分流配置"
        actions={
          <Button variant="primary" onClick={openCreate}>
            <IconPlus size={14} />
            新建配置
          </Button>
        }
      />

      {profilesRes.error ? (
        <div className="alert alert--danger alert--block" role="alert">
          <span className="alert__icon">
            <IconAlert size={16} />
          </span>
          <div>
            <strong>加载配置失败</strong>
            <p>{profilesRes.error}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={profilesRes.reload}>
            重试
          </Button>
        </div>
      ) : null}

      {profilesRes.loading && profilesRes.data === undefined ? <LoadingBlock message="正在加载配置…" /> : null}

      {!profilesRes.loading && !profilesRes.error && profiles.length === 0 ? (
        <EmptyState
          icon={<IconProfile size={26} />}
          title="还没有分流配置"
          action={
            <Button variant="primary" onClick={openCreate}>
              <IconPlus size={14} />
              新建配置
            </Button>
          }
        />
      ) : null}

      {profiles.length > 0 ? (
        <div className="profile-layout">
          <aside className="profile-list" aria-label="配置列表">
            <div className="profile-list__head">
              <span className="profile-list__title">配置</span>
              <Button size="sm" variant="ghost" onClick={openCreate} title="新建配置">
                <IconPlus size={13} />
              </Button>
            </div>
            {profiles.map((profile) => {
              const isActive = active?.id === profile.id;
              return (
                <div className={cx('profile-list__item', isActive && 'is-active')} key={profile.id}>
                  <button
                    type="button"
                    className="profile-list__select"
                    onClick={() => setSelectedId(profile.id)}
                    aria-current={isActive ? 'true' : undefined}
                  >
                    <span className="profile-list__name">{profile.name}</span>
                    <span className="profile-list__meta">
                      {profile.config.groups.length} 个分组 · {formatRelative(profile.updatedAt)}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="profile-list__delete"
                    onClick={() => {
                      setDeleteError(undefined);
                      setDeleting(profile);
                    }}
                    title="删除配置"
                    aria-label={`删除配置 ${profile.name}`}
                  >
                    <IconTrash size={13} />
                  </button>
                </div>
              );
            })}
          </aside>

          <div className="profile-main">
            {active ? (
              <ProfileEditor
                key={active.id}
                profile={active}
                subscriptions={subscriptions}
                subscriptionsLoading={subsRes.loading && subsRes.data === undefined}
                rulesets={rulesets}
                baseKeys={catalogRes.data?.baseKeys}
                onSaved={handleSaved}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      <Modal
        open={createOpen}
        title="新建配置"
        onClose={() => setCreateOpen(false)}
        size="sm"
        closable={!createBusy}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={createBusy}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void handleCreate()} loading={createBusy}>
              创建
            </Button>
          </>
        }
      >
        <div className="form">
          <Input
            label="配置名称"
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            required
            maxLength={60}
            autoFocus
            error={createError}
          />
        </div>
      </Modal>

      <ConfirmModal
        open={deleting !== undefined}
        title="删除配置"
        message={
          <>
            确定删除「<strong>{deleting?.name}</strong>」吗？该配置的订阅链接会立即失效，规则库数据不受影响。
          </>
        }
        confirmLabel="删除配置"
        loading={deleteBusy}
        error={deleteError}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (deleteBusy) return;
          setDeleting(undefined);
        }}
      />
    </div>
  );
}
