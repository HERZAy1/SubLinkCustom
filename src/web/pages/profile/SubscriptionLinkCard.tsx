/** SubscriptionLinkCard: the profile's subscription URL, token rotation and client import notes. */
import { useState } from 'react';
import type { ProfileView } from '@shared/types';
import { api } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { CopyField } from '../../components/CopyField';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { ConfirmModal } from '../../components/ConfirmModal';
import { IconKey, IconSearch } from '../../components/Icons';
import { useToast } from '../../state/toast';
import { FetchLogModal } from './FetchLogModal';

export interface SubscriptionLinkCardProps {
  profile: ProfileView;
  /** The editor has unsaved changes, so the link content is one save behind. */
  dirty: boolean;
  onUpdated: (profile: ProfileView) => void;
}

const CLIENTS: readonly { name: string; steps: string }[] = [
  { name: 'Clash Meta / mihomo', steps: '配置 → 新建 → 从 URL 导入，粘贴订阅链接' },
  { name: 'FlClash', steps: '配置 → 添加 → 从链接导入，粘贴订阅链接' },
  { name: 'Clash Verge Rev', steps: '订阅 → 新建 → 填入订阅链接后导入' },
];

export function SubscriptionLinkCard({ profile, dirty, onUpdated }: SubscriptionLinkCardProps) {
  const toast = useToast();
  const [rotateOpen, setRotateOpen] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState<string>();
  const [fetchesOpen, setFetchesOpen] = useState(false);

  const handleRotate = async () => {
    setRotating(true);
    setRotateError(undefined);
    try {
      const updated = await api.profiles.rotateToken(profile.id);
      onUpdated(updated);
      setRotateOpen(false);
      toast.success('订阅 token 已轮换，请重新导入新链接');
    } catch (cause) {
      setRotateError(toErrorMessage(cause));
    } finally {
      setRotating(false);
    }
  };

  return (
    <Card
      title="订阅链接"
      actions={
        <>
          <Button variant="ghost" size="sm" onClick={() => setFetchesOpen(true)}>
            <IconSearch size={14} />
            获取记录
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setRotateError(undefined);
              setRotateOpen(true);
            }}
          >
            <IconKey size={14} />
            轮换 token
          </Button>
        </>
      }
    >
      <div className="stack">
        <CopyField value={profile.subscriptionUrl} label="订阅地址" />
        {dirty ? <p className="alert alert--warn">有未保存的修改：链接内容仍是上次保存的配置，保存后生效。</p> : null}

        <div className="stats-line">
          <span>
            规则 <strong className="text-strong">{profile.ruleCount}</strong> 条
          </span>
          <span>
            节点源 <strong className="text-strong">{profile.providerCount}</strong> 个
          </span>
          <span className="mono">token …{profile.token.slice(-6)}</span>
        </div>

        <div className="import-guide">
          <h3 className="import-guide__title">在客户端导入</h3>
          <ul className="import-guide__list">
            {CLIENTS.map((client) => (
              <li key={client.name}>
                <span className="import-guide__client">{client.name}</span>
                <span className="import-guide__steps">{client.steps}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <FetchLogModal
        open={fetchesOpen}
        profile={profile}
        onClose={() => setFetchesOpen(false)}
      />

      <ConfirmModal
        open={rotateOpen}
        title="轮换订阅 token"
        message={
          <>
            轮换后旧订阅链接<strong>立即失效</strong>，所有已导入的客户端都需要改用新链接。确定继续吗？
          </>
        }
        confirmLabel="轮换 token"
        loading={rotating}
        error={rotateError}
        onConfirm={() => void handleRotate()}
        onClose={() => {
          if (rotating) return;
          setRotateOpen(false);
        }}
      />
    </Card>
  );
}
