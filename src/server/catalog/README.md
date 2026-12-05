# `src/server/catalog` — rule directory & sync

Turns three upstream rule repositories into one normalized, client-ready rule
directory. The rest of the server only ever touches `RuleCatalog`
(`src/server/contracts.ts`); nothing here knows about HTTP routing or rendering.

```
catalog/catalog.json          manifest: which sets exist, delivery, category, overlays
data/rules/<safeKey>.<yaml|mrs>  normalized payload snapshots (git-ignored)
data/catalog-state.json       per key: sha / entryCount / bytes / etag / fetchedAt / error
data/custom-rulesets.json     user-authored rulesets (`custom/<slug>`, see `custom.ts`)
data/ruleset-overlays.json    人工条目: manual entries appended to synced rulesets (`overlay.ts`)
```

## Wiring

```ts
import { createCatalog } from './catalog/index.js';

const catalog = createCatalog({
  dataDir: path.join(rootDir, 'data'),
  manifestPath: path.join(rootDir, 'catalog', 'catalog.json'),
  fetcher,                     // any SubFetcher from contracts.ts
});
await catalog.init();          // idempotent: reads the manifest + catalog-state.json
await catalog.sync();          // 4 concurrent fetches, per-key failures isolated
const meta = catalog.get('blackmatrix7/YouTube');
const payload = await catalog.payload(meta.key); // undefined when never synced
```

* `fetcher` may additionally implement `fetchTextConditional(url, {ifNoneMatch, ifModifiedSince})`
  and `fetchBytesConditional(...)`. When present the sync sends real conditional
  requests and a `304` short-circuits to `unchanged`; when absent it downloads and
  compares the payload sha instead (same result, more traffic).
* The fetcher must allow responses up to **20 MB**; today the biggest set is
  `loyalsoldier/reject` (~5.8 MB). A 5 MB cap (the default for *subscription*
  fetching) would fail that one key.
* Payload files are written with `write + rename`, so a crash can never leave a
  truncated ruleset behind. `payload()` re-reads on mtime/size change and verifies
  the sha against the state file.

## Deliveries

| delivery | upstream | handling |
|---|---|---|
| `yaml-classical` | blackmatrix7 `.yaml` | `payload:` of mixed rule strings → type whitelist, lowercase domains, validate values, dedupe, count drops |
| `yaml-domain` | Loyalsoldier domain `.txt` | `payload:` of values (`a.com`, `+.a.com`, `*.a.com`) → kept verbatim, trim/dedupe only |
| `yaml-ipcidr` | Loyalsoldier CIDR `.txt` | `payload:` of CIDRs → validated (IPv4/IPv6 family + prefix), invalid lines dropped and counted |
| `mrs` | MetaCubeX `.mrs` | binary, never parsed → base64 in `RulePayload.body`, `entryCount = 0` (= unknown) |

All YAML deliveries are re-emitted with `yaml.stringify({ payload })`, so the served
shape is identical no matter what upstream header block the file carried.

## 人工条目（overlay）

`overlay.ts` 让用户往**上游同步来的**规则集里追加任意合法规则行（`TYPE,value[,flag]`，
类型白名单与自定义规则集相同），只做增加、不能屏蔽上游条目：

* 存储独立于 `sync()`：`sync.ts` 只写 `rules/` 与 `catalog-state.json`，人工条目永远不会被
  上游更新覆盖。
* `payload(key)` 返回「上游快照 + 人工条目」（末尾追加、精确行去重），`yaml-domain` /
  `yaml-ipcidr` 的裸取值先改写成完整规则行，因此合并结果一律按 `yaml-classical` 交付，
  `entryCount` / `bytes` / `sha` 都按合并结果计算（provider 的 ETag 跟着变）。
* 有 人工条目 时 `mrsPayload(key)` 返回 `undefined`（`.mrs` 快照里没有这些行），
  provider 交付回落到 YAML；上游本身就是 `mrs` 时二进制载荷不变，渲染层把人工条目紧跟
  在 `RULE-SET` 规则之后逐条内联。
* local 模式下被 `localRuleLine()` 折叠成 `GEOSITE,code` 的规则集，人工条目紧跟在折叠行
  之后逐条输出（目标为当前组），参与既有的 `type|value` 去重。

## Manifest maintenance

```pwsh
node scripts/gen-catalog.mjs --verify            # GET every upstreamPath (jsDelivr → raw)
node scripts/gen-catalog.mjs --verify --write    # + write back upstreamUpdatedAt/entryCount
```

`--verify` fails on any set whose path answers 404 everywhere, prints the entry count
per set (through the real normalizer) and warns about stale upstream lists. Add a new
set by appending to `catalog/catalog.json` and re-running `--verify`; never commit a
path that has not been verified.
