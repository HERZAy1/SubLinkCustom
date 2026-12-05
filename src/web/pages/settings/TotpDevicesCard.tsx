/**
 * TotpDevicesCard: 已登记的 TOTP 设备列表（名称 / 已启用 · 待确认 / 添加时间 / 最近使用）。
 *
 * 只是列表 + 两个动作出口：「添加设备」打开两步弹窗，「删除」交给 `SecuritySection`
 * 的 ConfirmModal 二次确认。设备视图里从不包含密钥，密钥只在添加时出现一次。
 */
import type { SecurityView, TotpDeviceView } from '@shared/security';
import { Badge } from '../../components/Badge';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { formatDateish, formatRelative } from '../../lib/format';
import { IconPlus } from '../../components/Icons';

export interface TotpDevicesCardProps {
  view: SecurityView;
  onAdd: () => void;
  onDelete: (device: TotpDeviceView) => void;
}

export function TotpDevicesCard({ view, onAdd, onDelete }: TotpDevicesCardProps) {
  const devices = view.devices;
  const confirmedCount = devices.filter((device) => device.confirmed).length;

  return (
    <Card
      title="TOTP 设备"
      actions={
        <>
          {/* 计数留在卡头，不跟一句解释。 */}
          {devices.length > 0 ? (
            <Badge tone="muted">{`${devices.length} 台设备 · ${confirmedCount} 台已确认`}</Badge>
          ) : null}
          <Button variant="secondary" size="sm" onClick={onAdd}>
            <IconPlus size={14} />
            添加设备
          </Button>
        </>
      }
    >
      <div className="security-panel">
        {devices.length === 0 ? (
          <EmptyState
            size="sm"
            title="还没有 TOTP 设备"
            action={
              <Button variant="secondary" size="sm" onClick={onAdd}>
                添加设备
              </Button>
            }
          />
        ) : (
          <ul className="security-device-list">
            {devices.map((device) => (
              <li className="security-device" key={device.id}>
                <div className="security-device__main">
                  <span className="security-device__head">
                    <span className="security-device__label">{device.label}</span>
                    <Badge tone={device.confirmed ? 'ok' : 'warn'} dot>
                      {device.confirmed ? '已启用' : '待确认'}
                    </Badge>
                  </span>
                  <span className="security-device__meta">
                    添加于 {formatDateish(device.createdAt)} ·{' '}
                    {device.lastUsedAt !== undefined
                      ? `最近使用 ${formatRelative(device.lastUsedAt)}`
                      : '最近使用：从未'}
                  </span>
                </div>
                <Button
                  variant="danger-ghost"
                  size="sm"
                  onClick={() => onDelete(device)}
                  aria-label={`删除设备 ${device.label}`}
                >
                  删除
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
