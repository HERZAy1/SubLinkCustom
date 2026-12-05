/**
 * 安全配置 REST 接口（设置页）：登录方式、口令、TOTP 设备与 HTTP 基本认证。
 *
 * 全部挂在 `/api/security`，并且**全部**经过 `requireAuth`（见 `app.ts` 的 publicPaths
 * 白名单）—— 这里没有一条公开路径。业务错误一律用 `HttpError` 抛出，由 `app.onError`
 * 统一转成 `{ error, detail }`（detail 是中文，直接给 UI 显示）。
 */
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import { LOGIN_MODES, type CreateTotpDeviceResponse, type LoginMode } from '../../shared/security';
import { clientIp } from '../config';
import { HttpError, parseJsonBody, parseQuery } from '../util/http';
import { shortHash } from '../util/ids';
import type { AppRouteDeps } from './deps';

const modeSchema = z.object({ mode: z.enum(LOGIN_MODES as [LoginMode, ...LoginMode[]]) });

const passwordSchema = z.object({
  currentPassword: z.string().min(1).max(512),
  newPassword: z.string().min(1).max(512),
});

/** 设备名上限交给仓库校验（`422 invalid_label`，中文原因），这里只挡超长 body。 */
const deviceSchema = z.object({ label: z.string().max(200) });

const confirmSchema = z.object({ code: z.string().min(1).max(16) });

const basicAuthSchema = z.object({
  enabled: z.boolean(),
  username: z.string().max(128).optional(),
  password: z.string().max(512).optional(),
});

/** 「登录记录」列表的查询参数：默认最近 100 条，最多 500（与获取记录一致）。 */
const loginLogQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export function createSecurityRoutes(deps: AppRouteDeps): Hono {
  const { security } = deps;
  const app = new Hono();

  /** 当前安全配置总览（不含任何密钥/摘要）。 */
  app.get('/', (c) => c.json(security.view()));

  /** 切换登录方式：前置条件不满足时仓库抛 `422 mode_not_ready`（中文原因）。 */
  app.put('/mode', async (c) => {
    const { mode } = await parseJsonBody(c, modeSchema);
    await security.setLoginMode(mode);
    return c.json(security.view());
  });

  /** 改口令：成功后会话指纹变化，所有旧会话（含当前这条）立刻失效。 */
  app.put('/password', async (c) => {
    const body = await parseJsonBody(c, passwordSchema);
    await security.setPassword(body.currentPassword, body.newPassword);
    // 审计：改口令是风险最高的写操作，顺手带上 IP。
    deps.logger.info('口令已更新', { ip: clientIp(c, deps.config) });
    return c.body(null, 204);
  });

  /** 添加 TOTP 设备：明文密钥与 otpauth 链接只在这里返回一次。 */
  app.post('/totp/devices', async (c) => {
    const { label } = await parseJsonBody(c, deviceSchema);
    const created: CreateTotpDeviceResponse = await security.createDevice(label);
    return c.json(created, 201);
  });

  /** 用一次真实动态码确认设备；确认后登录才会接受它。 */
  app.post('/totp/devices/:id/confirm', async (c) => {
    const { code } = await parseJsonBody(c, confirmSchema);
    await security.confirmDevice(c.req.param('id'), code);
    return c.json(security.view());
  });

  /**
   * 删除设备。仓库本身是幂等的（重复删除不报错），但这里多一道保险：
   * 删掉**最后一台已确认设备**会让当前登录方式立刻不可用 —— 若当前不是「仅口令」，
   * 直接 422 要求先切回口令，否则用户会把自己锁在门外（只能走 reset-security 脚本）。
   */
  app.delete('/totp/devices/:id', async (c) => {
    const id = c.req.param('id');
    const state = security.state();
    const target = state.devices.find((device) => device.id === id);
    const confirmed = state.devices.filter((device) => device.confirmed);
    if (target?.confirmed === true && confirmed.length <= 1 && state.loginMode !== 'password') {
      throw new HttpError(
        422,
        'last_device_required',
        '先切回「仅口令」再删除最后一台设备，否则会把自己锁在门外',
      );
    }
    await security.deleteDevice(id);
    return c.json(security.view());
  });

  /** 基本认证：`enabled: false` 时其余字段可省略（关闭会连摘要一起删掉）。 */
  app.put('/basic-auth', async (c) => {
    const input = await parseJsonBody(c, basicAuthSchema);
    await security.setBasicAuth(input);
    return c.json(security.view());
  });

  /**
   * 登录记录（谁成功登录过面板）。只在登录态下可读 —— `/api/security/*` 已经由
   * `requireAuth` 守住，这里不再开任何公开入口。
   *
   * `currentSessionFp` 取自**当前请求的 cookie**：UI 用它给「你正在用的这一条」打标，
   * 所以递进去的是指纹而不是 token 本身。
   */
  app.get('/logins', (c) => {
    const { limit } = parseQuery(c, loginLogQuerySchema);
    const token = getCookie(c, deps.config.cookieName);
    return c.json(deps.store.loginLog.list(limit, token ? shortHash(token, 8) : undefined));
  });

  app.delete('/logins', async (c) => {
    await deps.store.loginLog.clear();
    deps.logger.info('已清空登录记录');
    return c.body(null, 204);
  });

  return app;
}
