/**
 * LoginModeCard: 登录方式三态单选（仅口令 / 口令 + 动态码 / 仅动态码）。
 *
 * 纯展示组件：能不能选、为什么不能选、当前是哪个模式，全部来自服务端算好的
 * `SecurityView`（`readiness` / `loginMode`），组件自己不猜规则。真正的切换由
 * `SecuritySection` 发 `PUT /api/security/mode`，成功后用返回的视图整体刷新。
 */
import type { LoginMode, SecurityView } from '@shared/security';
import { Badge } from '../../components/Badge';
import { Card } from '../../components/Card';
import { cx } from '../../lib/cx';
import { STRICT_TOTP_WARNING, securityModeOptions } from '../../lib/security';

export interface LoginModeCardProps {
  view: SecurityView;
  /** 一次 `PUT /api/security/mode` 正在飞行：整组单选临时锁住。 */
  busy?: boolean;
  onSelect: (mode: LoginMode) => void;
}

export function LoginModeCard({ view, busy = false, onSelect }: LoginModeCardProps) {
  const options = securityModeOptions(view);

  return (
    <Card title="登录方式">
      <div className="security-panel">
        <div className="security-mode" role="radiogroup" aria-label="登录方式">
          {options.map((option) => {
            const checked = view.loginMode === option.mode;
            // 当前模式即使 readiness 说不可用也保持可聚焦，否则用户会被锁在一个灰掉的选择上。
            const disabled = busy || (!option.available && !checked);
            return (
              <label
                key={option.mode}
                className={cx(
                  'security-mode__option',
                  checked && 'is-active',
                  !option.available && 'is-unavailable',
                )}
              >
                <input
                  type="radio"
                  className="security-mode__radio"
                  name="security-login-mode"
                  value={option.mode}
                  checked={checked}
                  disabled={disabled}
                  onChange={() => onSelect(option.mode)}
                />
                <span className="security-mode__body">
                  <span className="security-mode__head">
                    <span className="security-mode__label">{option.label}</span>
                    {checked ? <Badge tone="accent">当前</Badge> : null}
                  </span>
                  {option.reason !== undefined ? (
                    <span className="security-mode__reason">{option.reason}</span>
                  ) : null}
                  {option.mode === 'totp' ? (
                    <span className="security-mode__note">{STRICT_TOTP_WARNING}</span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </div>

        {view.loginMode === 'totp' && !view.basicAuth.enabled ? (
          <p className="alert alert--warn" role="status">
            已选择「仅动态码」，但 HTTP 基本认证还没开启：请在下方补上用户名与口令。
          </p>
        ) : null}
      </div>
    </Card>
  );
}
