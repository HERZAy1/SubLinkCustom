/**
 * `node dist/reset-security.mjs [--mode=password] [--keep-devices]` —— 应急重置安全配置。
 *
 * 适用场景：TOTP 设备全丢 / 忘了改过的口令 / 开了「仅动态码」却没有可用的基本认证，
 * 面板再也登不进去。此时只能在服务器上跑这个脚本把 `security.json` 打回安全默认：
 *   - 登录方式回到 `password`（可用 `--mode=password+totp` 保留设备时另选）；
 *   - 删掉已存口令摘要 → 回落到环境变量 `APP_PASSWORD`；
 *   - 清空 HTTP 基本认证；TOTP 设备默认也清空（`--keep-devices` 时保留，密钥仍在，
 *     APP_SECRET 没换过就还能用）。
 *
 * 用法：
 *   # 装成系统用户 sublink 的服务（默认布局 DATA_DIR=/opt/sublink-custom/data）
 *   sudo -u sublink node /opt/sublink-custom/dist/reset-security.mjs
 *   sudo -u sublink node /opt/sublink-custom/dist/reset-security.mjs --keep-devices
 *
 * 不读 .env、不构造完整配置（公网模式体检此时可能正好是坏的，重置脚本不能被它拦下），
 * 只看 `DATA_DIR`（默认 `./data`），与服务的默认值一致。
 *
 * 退出码：0 = 已重置（含「文件本来就不存在」的幂等重置）；1 = 参数错误 / 读写失败。
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { LOGIN_MODES, LOGIN_MODE_LABELS, type LoginMode } from '../../shared/security';
import {
  SECURITY_FILE_NAME,
  emptySecurityState,
  parseSecurityState,
  type SecurityState,
  type TotpDeviceRecord,
} from '../security/store';

const USAGE =
  '用法: node dist/reset-security.mjs [--mode=password|password+totp|totp] [--keep-devices]';

export interface CliArgs {
  mode: LoginMode;
  keepDevices: boolean;
}

/** 解析命令行参数；未知参数直接抛错（宁可失败，也不要「看起来重置了但没重置」）。 */
export function parseArgs(argv: readonly string[]): CliArgs {
  let mode: LoginMode = 'password';
  let keepDevices = false;
  for (const arg of argv) {
    if (arg === '--keep-devices') {
      keepDevices = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      console.log('  --mode=<方式>    重置后的登录方式，默认 password（仅口令）');
      console.log('  --keep-devices   保留已添加的 TOTP 设备（密钥仍加密在 security.json 里）');
      process.exit(0);
    }
    if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length).trim() as LoginMode;
      if (!LOGIN_MODES.includes(value)) {
        throw new Error(`未知的登录方式: ${value}（可选 ${LOGIN_MODES.join(' / ')}）`);
      }
      mode = value;
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }
  return { mode, keepDevices };
}

/** 数据目录：与服务一致（`DATA_DIR`，默认 `./data`）。 */
function resolveDataDir(env: NodeJS.ProcessEnv, cwd: string): string {
  const raw = env.DATA_DIR?.trim();
  return path.resolve(cwd, raw && raw !== '' ? raw : './data');
}

/** 原子落盘：先写临时文件再 rename，避免中途断电留下半个 JSON。 */
async function writeAtomic(filePath: string, value: SecurityState): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, filePath);
}

/** 读现有文件：不存在 / 坏掉都不算失败（重置脚本的职责就是把坏状态救回来）。 */
async function readExisting(
  filePath: string,
): Promise<{ state?: SecurityState; existed: boolean; broken: boolean }> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { existed: false, broken: false };
    throw error;
  }
  try {
    const state = parseSecurityState(JSON.parse(raw) as unknown);
    return { ...(state ? { state } : {}), existed: true, broken: state === undefined };
  } catch {
    return { existed: true, broken: true };
  }
}

/** 重置失败时留下现场：把原文件复制一份带时间戳的备份。 */
async function backup(filePath: string): Promise<string | undefined> {
  const target = `${filePath}.${Date.now()}.bak`;
  try {
    await fs.copyFile(filePath, target);
    return target;
  } catch (error) {
    console.error('备份原文件失败（继续重置）:', error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

function describeDevices(devices: TotpDeviceRecord[]): string {
  if (devices.length === 0) return '无';
  return `${devices.length} 台（${devices.map((device) => device.label).join('、')}）`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = resolveDataDir(process.env, process.cwd());
  const filePath = path.join(dataDir, SECURITY_FILE_NAME);

  const existing = await readExisting(filePath);
  const backupPath = existing.existed ? await backup(filePath) : undefined;

  const previous = existing.state;
  const devices = args.keepDevices ? (previous?.devices ?? []) : [];
  const next: SecurityState = {
    ...emptySecurityState(),
    loginMode: args.mode,
    devices: args.keepDevices ? devices.map((device) => ({ ...device })) : [],
  };
  // 口令摘要与基本认证一律清掉：重置的意义就是把「进不去」的东西全部作废。
  delete next.password;
  delete next.basicAuth;

  await writeAtomic(filePath, next);

  console.log('');
  console.log(`安全配置已重置：${filePath}`);
  if (!existing.existed) console.log('  （原文件不存在，已按默认值新建）');
  if (existing.broken) console.log('  （原文件内容无法解析，已按备份保留原样）');
  if (previous) {
    console.log(`  重置前：登录方式=${previous.loginMode}，设备=${describeDevices(previous.devices)}`);
  }
  console.log(`  登录方式：${args.mode}（${LOGIN_MODE_LABELS[args.mode]}）`);
  console.log('  已存口令：已删除（回落到环境变量 APP_PASSWORD）');
  console.log(
    args.keepDevices
      ? `  TOTP 设备：${devices.length > 0 ? `已保留 ${describeDevices(devices)}` : '已保留（原本就没有设备）'}`
      : `  TOTP 设备：已清空${previous && previous.devices.length > 0 ? `（原有 ${previous.devices.length} 台）` : ''}`,
  );
  console.log('  HTTP 基本认证：已关闭');
  if (backupPath) console.log(`  原文件备份：${backupPath}`);
  if (args.mode !== 'password' && devices.filter((device) => device.confirmed).length === 0) {
    console.log('');
    console.log(
      `⚠ 登录方式「${args.mode}」需要至少一台已确认的 TOTP 设备，但当前没有；` +
        '面板将无法登录。请改用 --mode=password 重新重置。',
    );
  }
  console.log('');
  console.log('下一步：');
  console.log('  1. 重启服务：sudo systemctl restart sublink-custom');
  console.log('  2. 用环境变量 APP_PASSWORD 的口令登录面板');
  console.log('  3. 登录后到「设置 → 安全」重新添加并确认 TOTP 设备（如需要）');
  console.log('');
}

main()
  .then(() => {
    process.exitCode = 0;
  })
  .catch((error: unknown) => {
    console.error('重置失败:', error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 1;
  });
