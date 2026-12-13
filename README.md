<div align="center">

<img src="images/banner.svg" alt="SubLinkCustom —— 机场订阅重组与 mihomo 分流" width="100%">

**把机场订阅拆成节点，配上你自己勾的 App 规则，重新拼成一份能直接导入客户端的 mihomo 配置。**

![Version](https://img.shields.io/badge/version-0.5.7-2ea043)
![Docker](https://img.shields.io/badge/docker-tommykon%2Fsublink--custom-0db7ed?logo=docker&logoColor=white)
![Tests](https://img.shields.io/badge/tests-987%20passing-2ea043)
![License](https://img.shields.io/badge/license-MIT-2ea043)

[5 分钟跑起来](#5-分钟跑起来docker) · [第一次登录](#第一次登录先做这三件事) · [加订阅](#第-1-步把机场订阅加进来) · [配分流](#第-2-步做一份分流配置) · [导入客户端](#第-3-步把链接导入客户端) · [日常维护](#日常维护) · [常见问题](#常见问题) · [进阶](#进阶可选)

</div>

---

> [!WARNING]
> **这是个自建服务，请把它当成「存放订阅凭据的服务器」。**
>
> - 面板口令、`APP_SECRET`、每条配置的 32 字节 token 都等同于凭据；token 泄露等于把配置交给别人。
> - 默认只监听本机/内网；放到公网请先挂 TLS 反向代理，并把登录方式改成「口令 + 动态码」或「仅动态码」。
> - 内置的默认口令只为本机首次试用。任何别人也能访问的地址（哪怕是内网），**先改掉再干别的**。

## 这东西是干什么的（30 秒）

机场订阅 = 节点 + 一堆你不想要的规则。这个服务把两件事拆开：

- **订阅只管节点** —— 抓取、解析、按协议和地区摊开，随时能看到抓到的是哪些节点；
- **规则只管分流** —— 从三个开源规则项目归一化出 97 个规则集，你按 App 勾选，每个 App 生成一个独立代理组；
- **生成时拼回去** —— 默认只输出 4–8 KB 的瘦配置，客户端刷新时只拉节点和规则。

接下来你只需要走三步：**加订阅 → 配分流 → 把链接导进客户端**。

## 5 分钟跑起来（Docker）

**准备**：一台能跑 Docker 的 Linux 机器（1 核 1G 足够），放行 8080 端口，装好 `openssl`。

```sh
# 1. 起服务：口令 ≥12 位，密钥 ≥32 位且以后不要改（改了已存的订阅就解不开）
docker run -d --name sublink-custom -p 127.0.0.1:8080:8080 \
  -e APP_PASSWORD='换成你自己的口令' \
  -e APP_SECRET="$(openssl rand -hex 32)" \
  -v sublink-data:/var/lib/sublink-custom \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
  tommykon/sublink-custom:0.5.7

# 2. 确认活着
docker ps --filter name=sublink-custom
curl -fsS http://127.0.0.1:8080/healthz
```

浏览器打开 `http://<机器IP>:8080/`，用 `APP_PASSWORD` 登录。

> 首次启动会在后台同步 97 个规则集（约 10 秒）。这段时间打开规则库页看到「还没有同步记录」是正常的，等它跑完再继续。

**想从公网访问**：别直接暴露 8080。前面挂 Caddy / nginx 做 TLS，再把 `PUBLIC_BASE_URL` 设成 `https://你的域名` —— 填 https 会自动进入「公网模式」（弱口令直接拒绝启动），反代后面再加 `TRUST_PROXY=1` 才能拿到真实客户端 IP。

**不用 Docker**：在服务器上解压 release 包，`sh deploy/install.sh --src <解压目录> --password '<口令>'`，装成 systemd 服务（详见[从源码跑 / 打包部署](#进阶可选)）。

## 第一次登录先做这三件事

| 做什么 | 在哪 | 为什么 |
| :--- | :--- | :--- |
| **改口令** | 设置 → 账号安全 → 修改口令 | 环境变量里的口令是明文；改完口令以 scrypt 摘要存进数据目录，并且会踢掉所有已登录会话 |
| **开动态码**（可选，强烈建议） | 设置 → 账号安全 → TOTP 设备 → 添加设备 | 手机扫码或手输 Base32 密钥，可以加多台设备，丢一台不影响 |
| **记下 `APP_SECRET`** | 你的部署环境 / 备份里 | 它丢了，已保存的订阅 URL 就解不开，只能重新粘订阅 |

登录方式有三态：**仅口令** / **口令 + 动态码** / **仅动态码**。选「仅动态码」会强制开启 HTTP 基本认证（订阅端点 `/sub` `/p` `/r` 豁免，客户端照旧只用 token），登录接口全局限流 2 次/分钟。

<details>
<summary><b>账号安全页长这样（点击展开）</b></summary>

<img src="images/screenshot-settings.png" alt="账号安全" width="100%">

</details>

## 第 1 步：把机场订阅加进来

**订阅页 → 新增订阅**，三种方式任选：**填 URL** / **上传 YAML** / **直接粘贴内容**。加完会立刻抓一次。

每张卡片上你会看到：节点数、协议分布、流量与到期、上次抓取时间、抓取状态。

<img src="images/screenshot-subscriptions.png" alt="订阅页" width="100%">

- **点右上角「查看节点」**：把这次抓到的节点原样列出来（名称 / 协议 / 技术栈），确认机场给的到底是什么，不含服务器地址与口令。
- **状态是「抓取异常」**：先点「刷新」；还失败就看错误提示（见[常见问题](#常见问题)）。
- **想让它自己更新**：打开「自动更新」，5–1440 分钟一次，由服务端调度（粘贴内容没有上游，不能自动更新）。
- **换链接 / 换机场**：卡片上的「更新」可以直接换来源，不用删了重建。

## 第 2 步：做一份分流配置

**分流配置页 → 新建配置**，从上往下填：

1. **基本信息**：起个名字，勾上「参与合并的订阅」（多份订阅会自动合并、去重、按订阅名加前缀分组）。
2. **生成选项**：第一次先全部保持默认（瘦配置 / 自动去重 / 广告拦截），跑通再调。
3. **地区组**：留常用的几个（香港 / 日本 / 新加坡 / 美国 / 台湾）。每个地区组按**节点名**筛节点——名字里带「香港 / HK」的才进香港组，不区分大小写；一个都没匹配上的地区组不会生成，名字里不带地区关键词的节点（比如「专线 01」）也不会进任何地区组。
4. **应用组**：给每个 App 建一个组 → 选规则集（可搜索、可预览条目）→ **组名就是客户端里看到的代理组名**。
5. **预览**：确认节点数、规则条数、分组数、去重数量、冲突数量，没问题再保存。
6. **保存**：页面下方「订阅链接」出现一条 `…/sub/<token>`，点「复制」。

<img src="images/screenshot-profile.png" alt="分流配置页" width="100%">

应用组里能选的东西：`Proxies`（主选择组）、`♻️ 自动选择`（默认不生成，可在生成选项里打开）、地区组、每份订阅的「订阅名 / 订阅名 Auto」、`DIRECT`、`REJECT`。应用组的「默认选择」只从这些里挑，避免一进客户端就落到一个空的组。

<details>
<summary><b>规则集从哪来、怎么挑（点击展开）</b></summary>

规则库页把 97 个规则集按来源和分类摊开，可以搜索、看条目数和上游更新时间；上游没有的站就「新建自定义规则集」粘一段 YAML 进去。

<img src="images/screenshot-catalog.png" alt="规则库" width="100%">

</details>

<details>
<summary><b>生成前长什么样：配置预览（点击展开）</b></summary>

<img src="images/screenshot-preview.png" alt="配置预览" width="100%">

</details>

## 第 3 步：把链接导入客户端

| 客户端 | 操作路径 |
| :--- | :--- |
| Clash Meta / mihomo | 配置 → 新建 → 从 URL 导入 → 粘贴订阅链接 |
| FIClash | 配置 → 添加 → 从链接导入 → 粘贴订阅链接 |
| Clash Verge Rev | 订阅 → 新建 → 填入订阅链接后导入 |

导入后自查三件事：

1. 代理组里能看到你建的 **App 组名**，以及 `Proxies` / 地区组；
2. 打开 YouTube、Netflix 或 Telegram，看流量是否落在对应的 App 组；
3. 回面板「分流配置 → 获取记录」，应该刚出现一条你自己的拉取记录（能看到客户端名和 IP）—— 这条记录同时也是「有没有别人在用我的链接」的凭证。

## 日常维护

| 想做的事 | 怎么做 |
| :--- | :--- |
| 换机场 / 换链接 | 订阅页卡片「更新」，或直接新增一份 |
| 节点变了、规则没变 | 等自动更新，或点「刷新」 |
| 规则集更新 | 规则库页「全量同步」（服务启动时也会自动同步一次） |
| 看谁在拉我的配置 | 分流配置 → 获取记录（客户端 / IP / 浏览器告警） |
| 看谁登录过面板 | 设置 → 账号安全 → 登录记录 |
| 备份 | `sh /opt/sublink-custom/deploy/backup.sh --with-env`（含 `APP_SECRET`，别只备份数据不备份它） |
| 升级（systemd） | `sh /opt/sublink-custom/deploy/update.sh /tmp/<new>.tar.gz`，失败自动回滚 |
| 升级（Docker） | `docker pull tommykon/sublink-custom:0.5.7 && docker compose up -d` |
| 看日志 | `journalctl -u sublink-custom -f` 或 `docker logs -f sublink-custom` |

## 常见问题

**订阅一直抓取失败，提示 terminated / socket closed**
上游对大体积 YAML 会中途断开未压缩响应，本服务已强制 gzip 解码；仍有极少数机场 8 秒内拉不完，重试通常就能成。反复失败就先确认链接在浏览器或客户端里还能正常用。

**机场返回 400 / 401**
多半是机场轮换了订阅凭据。回机场面板重新复制链接，用订阅卡片的「更新」替换。

**订阅链接打开是 404**
token 被轮换过（分流配置 → 轮换 token），旧链接立即失效。重新复制新链接导入客户端。

**规则集显示「条目未知」**
`.mrs` 二进制规则集本身不携带条数，界面默认折叠隐藏；被当前配置引用的照常生效。

**配置太大，或者客户端加载慢**
默认 `provider` 模式只输出 4–8 KB；要离线或换工具链时再切 `local` / `inline`（见[进阶](#进阶可选)）。

**忘了口令 / 手机丢了**
只能登服务器用 `dist/reset-security.mjs` 重置 —— 没有后门，也没有找回邮箱。

**面板在反向代理后面，日志里全是反代 IP**
反向代理后面把 `TRUST_PROXY=1`；不开时一律用连接地址，防止伪造头绕过限流。

**第一次打开规则库是空的**
还在同步，等 10 秒左右刷新；或者点「全量同步」。

## 进阶（可选）

<details>
<summary><b>三种输出模式：什么时候切</b></summary>

| 模式 | 生成内容 | 典型体积 | 适合 |
| :--- | :--- | ---: | :--- |
| **`provider`（默认）** | 节点与规则都引用本服务，配置里只有分组和规则 | 4–8 KB | 大多数情况：客户端刷新快，改规则不用重新导入 |
| **`local` 本地库** | 节点内联进配置，规则优先用客户端自带的 GEOSITE / GEOIP，没有代号的列表才回落本服务 | 数十 KB | 想少联网，或机场规则与客户端库重合度高 |
| **`inline` 全量** | 节点 + 全量规则都写进配置 | 随规则集大小增长 | 离线导入、交给别的工具链处理 |

三种模式共用同一套分组与规则，切换只影响「节点和规则怎么交付」。

</details>

<details>
<summary><b>把 Microsoft / Apple 拆成「大陆 / 海外」两半</b></summary>

规则库里有两个内置来源 —— `Microsoft 中国`（104 条）、`Apple 中国`（60 条），是从客户端自带 `GeoSite.dat` 逐字抄进代码的 `.cn` 域名列表，不下载、不参与同步。

把它们和应用组**顺序**配合，就能做出「大陆直连、海外走代理」：

| 应用组顺序 | 规则集 | 结果 |
| :--- | :--- | :--- |
| 1 | `Microsoft 中国`（内置 `.cn` 列表） | 先命中，走直连 |
| 2 | `Microsoft 海外`（`blackmatrix7/Microsoft`） | 只吃剩下的非 `.cn` 域名，走代理 |

</details>

<details>
<summary><b>环境变量一览</b></summary>

| 变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `8080` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data` | 订阅 / 配置 / 规则快照存放目录 |
| `APP_PASSWORD` | 内置试用默认值 | 面板登录口令；公网模式要求 ≥ 12 个字符且不等于默认值 |
| `APP_SECRET` | 随机 | 加密订阅 URL、签发会话的密钥；**生产必须固定，公网模式必填且 ≥ 32 字符** |
| `PUBLIC_BASE_URL` | 由请求推导 | 生成订阅链接用的对外地址；填 `https://…` 即进入公网模式 |
| `PUBLIC_MODE` | `false` | 强制公网模式（只有「明文 http 也对公网开放」时才需要） |
| `TRUST_PROXY` | `false` | 部署在反向代理后面时设 `1`，才采信 `x-forwarded-for` / `x-forwarded-proto` |
| `SYNC_ON_START` | `true` | 启动时后台同步规则 |
| `FETCH_LOG_MAX` | `2000` | 「获取记录」保留的原始拉取条数（100–20000） |
| `FETCH_LOG_VISITORS_MAX` | `1000` | 获取记录里保留的访客聚合条数 |
| `LOGIN_LOG_MAX` | `1000` | 「登录记录」保留的成功登录条数 |
| `LOGIN_LOG_VISITORS_MAX` | `500` | 登录记录里保留的访客聚合条数 |

</details>

<details>
<summary><b>从源码跑 / 打包部署</b></summary>

```sh
# 开发（Windows 用 pwsh 同理，把 node / pnpm 换成绝对路径）
pnpm install
pnpm typecheck && pnpm test
pnpm build                      # 产物在 artifacts/dist/
node artifacts/dist/server.mjs  # 默认 http://127.0.0.1:8080

# 打 systemd 安装包 → 目标机解压安装
node scripts/package-release.mjs
sudo sh /tmp/sublink-custom-<版本>/deploy/install.sh \
  --src /tmp/sublink-custom-<版本> --password '<至少 12 个字符>'
```

安装器会建 `sublink` 用户、把代码装到 `/opt/sublink-custom`（旧代码快照进 `releases/`）、写 `/etc/sublink-custom.env`、注册 `sublink-custom.service`（`NoNewPrivileges` + `ProtectSystem=strict`）。每日自动备份要手动挂：

```sh
sudo cp /opt/sublink-custom/deploy/sublink-custom-backup.{service,timer} /etc/systemd/system/
sudo systemctl enable --now sublink-custom-backup.timer   # 每日 04:30，保留 7 份
```

</details>

<details>
<summary><b>技术栈与项目结构</b></summary>

| 层 | 选型 |
| :--- | :--- |
| 运行时 | Node ≥ 20 · 单文件 ESM bundle，运行时零 `node_modules` |
| 服务 | Hono 4 · zod 3 校验 · yaml 2 渲染 |
| 界面 | React 18 · Vite 6 · 手写 CSS（暗色单主题） |
| 质量 | TypeScript 5.9（`strict`）· Vitest 2（987 用例）· `scripts/privacy-check.mjs` 隐私自检 |
| 交付 | Docker（`node:22-alpine`，uid 10001）· systemd 单元 · 安装 / 升级 / 备份脚本 |

```text
src/shared/    前后端共享类型与常量        src/server/   HTTP 服务、解析、渲染、同步、存储
src/web/       React 单页界面              test/         Vitest 用例
catalog/       规则清单                    deploy/       systemd 单元与运维脚本
scripts/       构建 / 打包 / 冒烟 / 自检    fixtures/     匿名化的测试订阅样本
```

</details>

## 安全须知（务必看）

- **首次部署先改 `APP_PASSWORD`**，并固定 `APP_SECRET`；`APP_SECRET` 丢失 = 已存订阅 URL 无法解密。
- 订阅 URL 视同凭据：服务端用 AES-256-GCM 加密存储，接口与日志不回显明文；token 可随时轮换。
- 「仅动态码」模式会强制 HTTP 基本认证（`/sub` `/p` `/r` 豁免），登录接口全局限流 2 次/分钟。
- TOTP 设备全部丢失时只能登服务器用 `dist/reset-security.mjs` 重置。
- 仓库里不含任何真实机场凭据：`fixtures/` 的域名、口令、`hosts` 改写目标全是占位值。
- 发现安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，别开公开 issue。

## 规则来源与署名

| 上游 | 许可 | 用途 |
| :--- | :--- | :--- |
| [blackmatrix7/ios_rule_script](https://github.com/blackmatrix7/ios_rule_script) | GPL-2.0 | 大部分 `yaml-domain` / `yaml-ipcidr` 规则集 |
| [Loyalsoldier/clash-rules](https://github.com/Loyalsoldier/clash-rules) | GPL-3.0 | 大陆 IP、私网与局域网等基础规则 |
| [MetaCubeX/meta-rules-dat](https://github.com/MetaCubeX/meta-rules-dat) | GPL-3.0 | `mrs` 二进制规则集与部分补全 |

本项目只做归一化与分发，不拥有规则内容。

## 许可

本项目代码以 [MIT](LICENSE) 协议发布，© 2026 HERZAy1。

规则内容不在这份协议里：仓库只带规则清单和两个内置域名列表（`Microsoft 中国` / `Apple 中国`，取自客户端自带的 `GeoSite.dat`），真正的规则载荷是运行时从上游拉取的，使用请遵循[规则来源与署名](#规则来源与署名)里各自的许可。

---

<div align="center">

如果这个项目对你有用，点个 Star ⭐ 是最好的鼓励。

</div>
