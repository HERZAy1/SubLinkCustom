/**
 * AboutPane: 设置页「数据与说明」——数据存放方式 / 隐私说明，以及上游规则仓库的署名。
 *
 * 纯静态文案，没有接口调用，所以「刷新状态」在这里无事可做（页头按钮仍然在，只是重读不到东西）。
 */
import { Card } from '../../components/Card';
import { IconDatabase } from '../../components/Icons';

interface CreditEntry {
  name: string;
  role: string;
  url: string;
}

const CREDITS: readonly CreditEntry[] = [
  {
    name: 'blackmatrix7 / ios_rule_script',
    role: 'App 级主源：几百个应用与服务级规则集',
    url: 'https://github.com/blackmatrix7/ios_rule_script',
  },
  {
    name: 'Loyalsoldier / clash-rules',
    role: '基础层：私网、CN 直连、广告拦截、GFW 兜底',
    url: 'https://github.com/Loyalsoldier/clash-rules',
  },
  {
    name: 'MetaCubeX / meta-rules-dat',
    role: '大类补充与 IP 层（geosite / geoip）',
    url: 'https://github.com/MetaCubeX/meta-rules-dat',
  },
];

export function AboutPane() {
  return (
    <>
      <Card title="数据说明">
        <ul className="bullet-list">
          <li>订阅来源（链接或粘贴内容）使用 AES-256-GCM 加密后保存在本机 data 目录，接口只返回脱敏提示。</li>
          <li>
            安全配置存在 data/security.json：管理口令与基本认证口令只存 scrypt 摘要，TOTP 密钥用 APP_SECRET 派生的
            AES-256-GCM 加密；设备密钥只在添加时显示一次，之后面板不再回显。
          </li>
          <li>规则镜像保存在本地 data 目录，不进 Git；本项目不自带任何规则内容，全部来自上游仓库。</li>
          <li>订阅链接里的 token 是随机长串，可随时在「分流配置」页轮换，轮换后旧链接立即失效。</li>
          <li>
            界面不轮询；订阅可在「订阅」页单独开启按分钟自动更新（服务端调度，停用或粘贴的订阅不会更新），规则同步仍由你手动触发。
          </li>
          <li>客户端导入后，节点按 proxy-provider、规则按 rule-provider 的 interval 自动刷新，改规则无需重新导入。</li>
        </ul>
      </Card>

      <Card title="关于">
        <div className="about">
          <p>
            SubLink·Custom 是一个自用的「机场订阅 → 自选分流规则 → 生成 mihomo 订阅链接」工具。
            它只取机场的节点，丢弃机场自带的规则与分组，规则由你从下面的上游仓库中挑选组合。
          </p>
          <ul className="credit-list">
            {CREDITS.map((credit) => (
              <li key={credit.url}>
                <a className="link" href={credit.url} target="_blank" rel="noreferrer noopener">
                  {credit.name}
                </a>
                <span className="credit-list__role">{credit.role}</span>
              </li>
            ))}
          </ul>
          <p className="muted">
            上游规则均为 GPL 许可，本项目仅引用其数据文件并保留署名；如需公开分发请自行评估许可证要求。
          </p>
          <p className="muted">
            <span className="inline-icon" aria-hidden="true">
              <IconDatabase size={14} />
            </span>
            数据仅存放在你自己的服务器上，本工具不收集任何使用数据。
          </p>
        </div>
      </Card>
    </>
  );
}
