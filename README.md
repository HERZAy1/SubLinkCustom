<div align="center">

<img src="images/banner.svg" alt="SubLinkCustom —— 机场订阅重组与 mihomo 分流" width="100%">

**把 N 份机场订阅拆成节点，配上你自己勾的 App 规则，重新拼回一份干净的 mihomo 配置。**

![Version](https://img.shields.io/badge/version-0.5.6-2ea043)
![Node](https://img.shields.io/badge/Node-%E2%89%A5%2020-339933?logo=nodedotjs&logoColor=white)
![Hono](https://img.shields.io/badge/Hono-4-E36002?logo=hono&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/tests-987%20passing-2ea043)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Docker-0db7ed?logo=docker&logoColor=white)

[界面](#界面) · [功能](#功能) · [输出模式](#三种输出模式) · [架构](#架构) · [部署](#部署) · [环境变量](#环境变量) · [开发](#本地开发) · [文档](#文档)

</div>

---

> [!WARNING]
> **这是一个自建服务，请把它当成「存放订阅凭据的服务器」。**
>
> - 面板口令、`APP_SECRET`、每份配置的 32 字节 token 都等同于凭据；token 泄露等于把配置交给别人。
> - 默认只应部署在内网；放到公网请自行加 TLS 与访问控制，并把登录方式改成「口令 + 动态码」或「仅动态码」。
> - 代码里内置的默认口令只为本机首次试用。任何别人也能访问的地址（哪怕是内网），**必须**先改掉。
> - 订阅链接由你的机场签发，服务端只做加密保管；本项目不提供、也不代理任何机场服务。

## 它解决什么问题

机场给的订阅里，节点和规则是捆在一起的：规则常年不更新、把「公司内网」和「Netflix」分到同一组，而你真正想要的只是「有哪些节点」加「哪些流量走哪个组」。

SubLinkCustom 把这两件事拆开：

1. **订阅只负责节点** —— 抓取、解析、按协议和地区摊开，界面上能直接看到每份订阅的节点清单（名称、协议、技术栈，不含地址与口令）。
2. **规则只负责分流** —— 从 blackmatrix7、Loyalsoldier、MetaCubeX 三个上游归一化出 97 个规则集，按 App 勾选，每个 App 生成一个独立代理组。
3. **生成时再拼回去** —— 默认输出 4–8 KB 的瘦配置：`proxy-providers` 与 `rule-providers` 都指回本服务，客户端刷新只拉节点和规则，不再整份重下。

## 界面

> 截图来自本地演示数据：一份 88 节点的示例订阅 + 一个 6 个应用组的分流配置。

**订阅** —— 每份订阅独立抓取、独立统计，点「查看节点」看原始节点清单

<img src="images/screenshot-subscriptions.png" alt="订阅页" width="100%">

**分流配置** —— 基本信息、生成选项、地区组、应用组、订阅链接，一个页面走完

<img src="images/screenshot-profile.png" alt="分流配置页" width="100%">

**配置预览** —— 生成前就能确认节点数、规则条数、分组数、去重与冲突

<img src="images/screenshot-preview.png" alt="配置预览" width="100%">

**规则库** —— 规则集按来源与分类摊开，条目数与上游更新时间一目了然

<img src="images/screenshot-catalog.png" alt="规则库" width="100%">

<details>
<summary><b>账号安全（点击展开）</b></summary>

登录方式三态、改口令、多台 TOTP 设备、HTTP 基本认证、登录记录集中在一页。

<img src="images/screenshot-settings.png" alt="账号安全" width="100%">

</details>

## 功能

| 模块 | 能力 |
| :--- | :--- |
| **订阅接入** | URL 抓取（gzip、8 s 超时、5 MB 上限）、Clash YAML、base64 分享链接、直接粘贴；解析后按协议归类，`hosts` 改写可保留 |
| **订阅维护** | 单份订阅可开自动更新（5–1440 分钟，服务端调度，默认关闭）；不限时套餐（`expire=0` / 1970）显示「不限时」而不是「已过期」 |
| **规则库** | 97 个上游规则集（blackmatrix7 65 / MetaCubeX 19 / Loyalsoldier 13），外加两个内置来源 `Microsoft 中国` / `Apple 中国`；按来源、分类筛选，支持搜索与条目数预览，可新建自定义规则集（粘贴 YAML） |
| **规则同步** | 启动时后台同步，也可手动「全量同步」；逐条记录上游更新时间与提示，载荷按需落盘，客户端用到才拉 |
| **应用组** | 每个 App 一个代理组，组名即分组名，规则指向它；组内可选 `Proxies`、`♻️ 自动选择`、每份订阅的「订阅名 / 订阅名 Auto」、REJECT、DIRECT |
| **地区组** | 正则过滤节点名，内置 hk / cn 台湾 / jp / sg / us 等预设，可自己加规则 |
| **分流配置** | 生成选项（输出模式、自动去重、进程规则、广告拦截）、地区组、应用组、预览、订阅链接一次性配好 |
| **订阅链接** | 一个配置一条 `sub/<token>` 链接；token 可随时轮换，旧链接立即失效；旁边直接给出 Clash Meta / FIClash / Clash Verge Rev 的导入步骤 |
| **账号安全** | 改口令（scrypt 摘要落盘，改完踢掉所有会话）、多台 TOTP 设备、三态登录方式；选「仅动态码」时强制开启 HTTP 基本认证，登录接口全局限流 2 次/分钟 |
| **审计** | 「获取记录」记录每次客户端拉取的 UA、IP、状态；「登录记录」记录设备、IP、方式、Accept-Language |

<details>
<summary><b>厂商拆分：把 Microsoft / Apple 拆成「大陆 / 海外」两半（点击展开）</b></summary>

大厂规则集往往把大陆站点和海外站点混在一起。规则库里有两个内置来源 —— `Microsoft 中国`（104 条）、`Apple 中国`（60 条），逐字取自客户端自带 `GeoSite.dat` 的 `.cn` 记录，不下载、不参与同步。

把它们和应用组顺序配合，就能做出「大陆走直连、海外走代理」：

| 应用组 | 规则集 | 结果 |
| :--- | :--- | :--- |
| 1. `Microsoft 中国` | 内置 `.cn` 列表 | 先命中，走直连 |
| 2. `Microsoft 海外` | `blackmatrix7/Microsoft` | 只吃剩下的非 `.cn` 域名，走代理 |

`provider` / `local` / `inline` 三种输出模式行为一致。

</details>

## 三种输出模式

| 模式 | 生成内容 | 典型体积 | 适合 |
| :--- | :--- | ---: | :--- |
| **`provider`（默认）** | 节点与规则都引用本服务（`proxy-providers` / `rule-providers`），配置里只有分组与规则 | 4–8 KB | 大多数情况：客户端刷新快，改规则不用重新导入 |
| **`local` 本地库** | 节点内联进配置，规则优先用客户端自带的 GEOSITE / GEOIP 数据库，没有代号的列表才回落到本服务 | 数十 KB | 想少联网、或机场规则与客户端库重合度高 |
| **`inline` 全量** | 节点 + 全量规则全部写进配置 | 随规则集大小增长 | 离线导入、交给别的工具链处理 |

三种模式共用同一套分组、地区组与应用组；切换模式只影响「节点和规则怎么交付」，不影响分流逻辑。

## 架构

```mermaid
flowchart LR
  subgraph C["客户端"]
    M["mihomo / Clash Verge Rev / FIClash"]
  end

  subgraph S["SubLinkCustom 服务"]
    A["Hono 路由<br/>/api/* · /sub/:token<br/>/p/:token/:subId · /r/:token/:key"]
    W["React 单页<br/>订阅 · 规则库 · 分流配置 · 设置"]
    R["渲染层<br/>provider / local / inline"]
    T[("JSON 文件存储<br/>订阅 URL 加密 · 配置 · 快照")]
    F["抓取<br/>gzip · 5 MB · 8 s"]
    Y["规则同步<br/>上游 → 快照 → 载荷"]
  end

  U["上游：机场订阅 + 三个规则项目"]

  W -->|"登录后的 API"| A
  A --> R
  A --> T
  A --> F
  A --> Y
  F --> U
  Y --> U
  R -->|"4–8 KB 配置"| A
  M -->|"GET /sub/{token}"| A
  A -->|"配置 / 规则载荷"| M
```

**关键约束**

- 面板与订阅端点分离：`/api/*` 要登录会话，`/sub` `/p` `/r` 只认 32 字节 token，且豁免 HTTP 基本认证。
- 订阅 URL 用 AES-256-GCM 加密落盘，接口与日志从不回显明文；token 轮换后旧链接立刻失效。
- 节点清单只出现在面板里，且只含名称、协议、技术栈 —— 不含服务器地址、端口、口令。
- 抓取统一按 gzip 解码（上游会用 0.6 s 断开未压缩的大 YAML），单份订阅失败只影响它自己，并保留上次成功抓到的节点。
- 「生成」是即时渲染：改完配置点保存就有新结果，不落模板缓存、不写临时 YAML。

<details>
<summary><b>技术栈（点击展开）</b></summary>

| 层 | 选型 |
| :--- | :--- |
| 运行时 | Node ≥ 20（实测 24）· 单文件 ESM bundle，运行时零 `node_modules` |
| 服务 | Hono 4 · @hono/node-server · zod 3 请求校验 |
| 渲染 | 自研 mihomo 配置渲染（provider / local / inline）· yaml 2 |
| 界面 | React 18 · Vite 6 · 手写 CSS（暗色单主题，无 UI 框架） |
| 构建 | esbuild（服务端）+ Vite（前端）→ `artifacts/dist/` |
| 质量 | TypeScript 5.9（`strict`）· Vitest 2（987 用例）· `scripts/privacy-check.mjs` 隐私自检 |
| 交付 | Docker（`node:22-alpine`，uid 10001）· systemd 单元 · 一键安装 / 升级 / 备份脚本 |

</details>

## 部署

### Docker 一条命令

```sh
docker run -d --name sublink-custom -p 127.0.0.1:8080:8080 \
  -e APP_PASSWORD='<至少 12 个字符>' -e APP_SECRET="$(openssl rand -hex 32)" \
  -v sublink-data:/var/lib/sublink-custom \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
  tommykon/sublink-custom:0.5.6
```

镜像约 171 MB（`node:22-alpine` + 单文件 bundle，自带 `HEALTHCHECK`，以 uid 10001 非 root 运行）。`latest` 与 `0.5.6` 指向同一个 digest；想自己构建：`docker build -t <用户名>/sublink-custom:0.5.6 .`，然后 `sh deploy/docker-smoke.sh <镜像>` 自检。
数据卷、反向代理、升级、容器内重置见 [`docker-compose.yml`](docker-compose.yml) 与 `deploy/docker-update.sh`；更完整的说明在本地维护的 `docs/docker.md`（不入库）。

### 裸机（systemd）

```sh
# 1. 打包（开发机）：构建 + 打 release 包
pnpm build && node scripts/package-release.mjs
#    → artifacts/release/sublink-custom-<版本>-<时间>.tar.gz

# 2. 目标机（root）：解压后安装
tar xzf /tmp/sublink-custom-<版本>-<时间>.tar.gz -C /tmp
sudo sh /tmp/sublink-custom-<版本>/deploy/install.sh \
  --src /tmp/sublink-custom-<版本> --password '<至少 12 个字符>'
```

安装器会建 `sublink` 用户、把代码装到 `/opt/sublink-custom`（旧代码快照进 `releases/`）、写 `/etc/sublink-custom.env`（含随机 `APP_SECRET`）、注册 `sublink-custom.service`（`NoNewPrivileges` + `ProtectSystem=strict` + 只允许写 `/var/lib/sublink-custom`）。

每日自动备份不在安装器里，需要时手动挂上（单元文件已在 `deploy/` 下）：

```sh
sudo cp /opt/sublink-custom/deploy/sublink-custom-backup.{service,timer} /etc/systemd/system/
sudo systemctl enable --now sublink-custom-backup.timer   # 每日 04:30，保留 7 份
```

日常运维（`su -` 之后）：

```sh
systemctl status sublink-custom
journalctl -u sublink-custom -f
systemctl restart sublink-custom
sh /opt/sublink-custom/deploy/backup.sh --with-env              # 手动备份（含 APP_SECRET）
sh /opt/sublink-custom/deploy/update.sh /tmp/<new>.tar.gz        # 升级，失败自动回滚
```

<details>
<summary><b>示例实例（地址与口令均为占位）</b></summary>

| 项目 | 值 |
| :--- | :--- |
| 面板 | <http://192.0.2.10:8080/> |
| 口令 | `<口令>`（`/etc/sublink-custom.env` 里的 `APP_PASSWORD`） |
| 订阅 | `http://192.0.2.10:8080/sub/<token>`（token 在配置页复制，不进版本库） |
| 运行方式 | systemd `sublink-custom.service`，User=sublink，端口 8080 |
| 数据 | `/var/lib/sublink-custom`（订阅 / 配置 / 规则快照，97 个规则集约 9 MB） |
| 备份 | `/var/backups/sublink-custom-*.tar.gz`，每日 04:30 由 `sublink-custom-backup.timer` 触发，保留 7 份 |
| 服务器 | Debian 13 / 2C2G（可用 929 MB）/ Node v24.21.0 |

</details>

## 环境变量

| 变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `8080` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data` | 订阅 / 配置 / 规则快照存放目录 |
| `APP_PASSWORD` | 内置试用默认值 | 面板登录口令；**公网模式要求 ≥ 12 个字符且不等于内置默认值** |
| `APP_SECRET` | 随机 | 加密订阅 URL、签发会话的密钥；**生产必须固定，公网模式必填且 ≥ 32 字符** |
| `PUBLIC_BASE_URL` | 由请求推导 | 生成订阅链接用的对外地址。填 `https://…` 即进入**公网模式**（自动收紧校验）；内网明文部署填 `http://…` |
| `PUBLIC_MODE` | `false` | 强制进入公网模式（只有「明文 http 也对公网开放」时才需要） |
| `TRUST_PROXY` | `false` | 部署在反向代理后面时设 `1`：才采信 `x-forwarded-for` / `x-forwarded-proto`（否则一律用连接地址，防止伪造头绕过限流） |
| `SYNC_ON_START` | `true` | 启动时后台同步规则 |
| `FETCH_LOG_MAX` | `2000` | 「获取记录」保留的原始拉取条数（100–20000，超出按时间淘汰最旧的） |
| `FETCH_LOG_VISITORS_MAX` | `1000` | 获取记录里保留的访客聚合条数（100–20000） |
| `LOGIN_LOG_MAX` | `1000` | 「登录记录」保留的成功登录条数（100–20000） |
| `LOGIN_LOG_VISITORS_MAX` | `500` | 登录记录里保留的访客聚合条数（100–20000） |

> `APP_SECRET` 一旦丢失，已保存的订阅 URL 就无法解密（只能重新粘贴订阅）。备份时请一并带走 `/etc/sublink-custom.env`。

## 本地开发

```powershell
# 所有命令都在仓库根执行（本文件、Dockerfile、package.json 都在根目录）
# 本机 node / pnpm 不在 PATH 里时，换成你机器上的绝对路径
$node = 'C:\path\to\node.exe'
$pnpm = 'C:\path\to\pnpm.mjs'

& $node $pnpm install
& $node $pnpm typecheck
& $node $pnpm test
& $node scripts/build.mjs          # 产出 artifacts/dist/{server,sync}.mjs + public/ + catalog/
& $node artifacts/dist/server.mjs  # 默认 http://127.0.0.1:8080 ，口令见 APP_PASSWORD
```

前端单独热更新：`& $node node_modules\vite\bin\vite.js`（5173 端口，`/api` 代理到 8080）。

| 命令 | 作用 |
| :--- | :--- |
| `pnpm dev` | 服务端 `--watch` 增量构建（前端热更新另开 `pnpm dev:web`） |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm test` | Vitest 全量（59 个文件 / 987 用例，node 环境，不需要浏览器） |
| `pnpm build` | 构建到 `artifacts/dist/` |
| `pnpm smoke` | 起临时实例跑冒烟用例 |
| `pnpm privacy-check` | 扫描仓库是否混入真实凭据、真实地址、个人信息 |

## 项目结构

```text
<仓库根>                      ← 就是本目录，可 build / 可 run 的最小集合
├─ README.md                 项目说明（这个文件）
├─ images/                   横幅与界面截图（README 引用的素材）
├─ src/
│  ├─ shared/                前后端共享类型与常量（契约）
│  ├─ server/                HTTP 服务、订阅解析、规则渲染、目录同步、存储
│  └─ web/                   React 单页界面（页面 / 组件 / 样式）
├─ test/                     与 src 同构的 Vitest 用例（59 个文件 / 987 用例）
├─ catalog/                  规则清单（ruleset manifest）
├─ deploy/                   systemd 单元、安装 / 升级 / 备份 / 卸载脚本、Docker 入口与自检
├─ scripts/                  构建、打包、冒烟测试、隐私自检
├─ tools/                    运维辅助脚本（远程执行、本地端到端、截图）
├─ fixtures/                 测试用订阅样本（已匿名化：*.airport.example）
├─ Dockerfile                多阶段构建（builder → node:22-alpine 运行镜像）
├─ docker-compose.yml        带加固默认值的 compose 模板
├─ package.json · pnpm-lock.yaml · pnpm-workspace.yaml
├─ tsconfig.json · vite.config.ts · vitest.config.ts
├─ .gitignore · .gitattributes
└─ artifacts/                构建产物（不进 git）：dist/ 服务端 + 前端、release/ 安装包
```

**仓库只放能跑的东西**：源码、测试、构建脚本、规则清单、部署脚本、依赖清单、README 与截图；构建产物在 `artifacts/`（`.gitignore` 忽略），删掉不丢源码，重新 `pnpm build` 即可。设计手记、运维手册、版本记录属于本机开发资料，不随仓库发布。安装包内部的 `dist/` 布局（`install.sh` / `update.sh` 依赖）保持不变，所以 1.30 / AWS 上的部署结构不用动。

## 测试与自检

```bash
pnpm typecheck       # tsc --noEmit，零错误
pnpm test            # 59 个测试文件 / 987 个用例
pnpm privacy-check   # 🔴 必须为 0：真实机场域名、token、口令、个人信息
pnpm build           # 服务端 + 前端产物（artifacts/dist）
```

覆盖重点：订阅解析（Clash YAML / base64 / 粘贴 / 异常 YAML）、三种输出模式的渲染结果、应用组顺序与厂商拆分、地区组正则、token 加密与轮换、登录限流与 TOTP、隐私字段不外泄（预览与节点清单不含服务器 / 端口 / 口令）。

## 安全须知

- **首次部署务必改掉 `APP_PASSWORD`**，并固定 `APP_SECRET`。
- 订阅 URL 视同凭据：服务端以 AES-256-GCM 加密存储，接口与日志不回显明文；token 可随时轮换。
- 登录方式支持三态；选「仅动态码」会强制开启 HTTP 基本认证（`/sub` `/p` `/r` 豁免，客户端照旧只用 token），登录接口全局限流 2 次/分钟。
- TOTP 设备全部丢失时，只能登服务器用 `dist/reset-security.mjs` 重置 —— 没有后门、没有找回邮箱。
- 仓库内不含任何真实机场凭据：`fixtures/` 的域名、口令、`hosts` 改写目标均已替换为占位值；`tools/` 下的远程运维脚本只从环境变量读口令。

## 规则来源与署名

| 上游 | 许可 | 用途 |
| :--- | :--- | :--- |
| [blackmatrix7/ios_rule_script](https://github.com/blackmatrix7/ios_rule_script) | GPL-2.0 | 大部分 `yaml-domain` / `yaml-ipcidr` 规则集 |
| [Loyalsoldier/clash-rules](https://github.com/Loyalsoldier/clash-rules) | GPL-3.0 | 大陆 IP、私网与局域网等基础规则 |
| [MetaCubeX/meta-rules-dat](https://github.com/MetaCubeX/meta-rules-dat) | GPL-3.0 | `mrs` 二进制规则集与部分补全 |

本项目只做归一化与分发，不拥有规则内容。内置的 `Microsoft 中国` / `Apple 中国` 不是上游同步数据，而是从客户端自带 `GeoSite.dat` 逐字抄进代码的 `.cn` 域名列表（104 / 60 条），载荷按普通 `yaml-domain` 规则集即时合成。

## 文档

| 文档 | 内容 |
| :--- | :--- |
| 本 README | 快速开始、三种输出模式、环境变量、部署与安全须知 |
| `deploy/` 脚本 | `install.sh` / `update.sh` / `backup.sh` / `uninstall.sh` 的用法写在各脚本头部注释里 |
| `docs/`（不入库） | 设计手记、运维手册、Docker 部署说明，随开发机本地维护 |

## 已知限制

- 部分机场会在大文件传输中途断开未压缩响应，所以抓取强制 gzip；仍有极少数机场 8 秒内拉不完，此时该订阅会记一次失败，重试通常即可恢复。
- 机场面板轮换凭据后，旧订阅链接会返回上游 400，需要在面板重新粘贴链接。
- `.mrs` 二进制规则集不携带条目数，界面显示「条目未知」，默认折叠隐藏（被当前配置引用的照常生效）。
- 界面是暗色单主题、仅中文，没有多用户 / 多管理员。
- 自动化测试覆盖了解析、渲染、鉴权与隐私字段，但没有真实机场凭据与真实客户端的端到端验证，上线前请自己用客户端拉一次。

## 许可

本仓库暂未附带 `LICENSE` 文件，默认保留所有权利；二次分发或商用前请先联系作者。规则内容的使用请遵循上表中的上游许可。

---

<div align="center">

如果这个项目对你有用，点个 Star ⭐ 是最好的鼓励。

</div>
