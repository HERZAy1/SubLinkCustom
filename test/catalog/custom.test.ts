/**
 * Custom rulesets at the catalog level: CRUD, metadata derivation, persistence across a
 * restart, validation limits and survival of a sync run. Everything runs on a temp data
 * directory and a scriptable fake fetcher — no network.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCatalog } from '../../src/server/catalog/index.js';
import { CUSTOM_LIMITS, CustomRuleSetError } from '../../src/server/catalog/custom.js';
import type { RuleCategory } from '../../src/shared/types.js';
import type { RuleCatalog } from '../../src/server/contracts.js';
import { silentLogger } from '../../src/server/logger.js';
import { findBaseKeys } from '../../src/server/render/rules.js';
import {
  FakeFetcher,
  makeTempDir,
  payloadDoc,
  primaryUrl,
  removeDir,
  testSet,
  writeManifest,
} from './helpers.js';

const SET = testSet({
  key: 'loyalsoldier/dom',
  source: 'loyalsoldier',
  delivery: 'yaml-domain',
  upstreamPath: 'dom.txt',
});
const DOM_URL = primaryUrl('loyalsoldier', 'dom.txt');
const DOM_BODY = payloadDoc(['+.example.com']);

const openDirs: string[] = [];

beforeEach(() => {
  // The sync engine logs a summary line; keep the test output readable.
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(openDirs.splice(0).map((dir) => removeDir(dir)));
});

interface Harness {
  catalog: RuleCatalog;
  dir: string;
  dataDir: string;
  manifestPath: string;
}

async function setup(fetcher: FakeFetcher = new FakeFetcher()): Promise<Harness> {
  const dir = await makeTempDir();
  openDirs.push(dir);
  const manifestPath = await writeManifest(dir, [SET]);
  const dataDir = path.join(dir, 'data');
  const catalog = createCatalog({ dataDir, manifestPath, fetcher, logger: silentLogger() });
  await catalog.init();
  return { catalog, dir, dataDir, manifestPath };
}

async function readCustomFile(dataDir: string): Promise<{
  version: number;
  items: {
    key: string;
    name: string;
    category: string;
    entries: string[];
    createdAt: string;
    updatedAt: string;
  }[];
}> {
  return JSON.parse(await fs.readFile(path.join(dataDir, 'custom-rulesets.json'), 'utf8')) as {
    version: number;
    items: {
      key: string;
      name: string;
      category: string;
      entries: string[];
      createdAt: string;
      updatedAt: string;
    }[];
  };
}

/** Run a create that must fail and return the typed, human-readable error. */
async function invalidCreate(
  catalog: RuleCatalog,
  input: { name: string; category?: unknown; entries: unknown },
): Promise<CustomRuleSetError> {
  const error = await catalog
    .createCustom(input as unknown as Parameters<RuleCatalog['createCustom']>[0])
    .catch((err: unknown) => err);
  expect(error).toBeInstanceOf(CustomRuleSetError);
  return error as CustomRuleSetError;
}

/* ------------------------------------------------------------------ */
/* CRUD                                                                */
/* ------------------------------------------------------------------ */

describe('custom rulesets: CRUD', () => {
  it('creates a ruleset that is visible through list/get/payload', async () => {
    const { catalog, dataDir } = await setup();

    const meta = await catalog.createCustom({
      name: 'X 补丁',
      category: 'ai',
      entries: [
        'DOMAIN-SUFFIX,x.ai',
        '',
        '# 注释行不进入规则集',
        'domain-suffix,X.AI',
        'IP-CIDR,1.2.3.0/24,no-resolve',
      ],
    });

    // asciiSlug('X 补丁') = 'x'
    expect(meta.key).toBe('custom/x');
    expect(meta.name).toBe('X 补丁');
    expect(meta.source).toBe('custom');
    expect(meta.category).toBe('ai');
    expect(meta.upstreamPath).toBe('');
    expect(meta.delivery).toBe('yaml-classical');
    expect(meta.behavior).toBe('classical');
    // 域名 + IP 混合 ⇒ classical；纯域名/纯 IP 见下一个用例。
    expect(meta.kind).toBe('classical');
    // 空行/注释丢弃、大小写归一后去重：只剩 2 条。
    expect(meta.entryCount).toBe(2);
    expect(meta.bytes).toBeGreaterThan(0);
    expect(meta.sha).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isNaN(Date.parse(meta.fetchedAt ?? ''))).toBe(false);

    expect(catalog.list().map((item) => item.key)).toContain('custom/x');
    expect(catalog.get('custom/x')?.name).toBe('X 补丁');
    expect(catalog.ready()).toContain('custom/x');
    expect(await catalog.mrsPayload('custom/x')).toBeUndefined();

    const payload = await catalog.payload('custom/x');
    expect(payload).toBeDefined();
    expect(payload?.delivery).toBe('yaml-classical');
    expect(payload?.binary).toBe(false);
    expect(payload?.entryCount).toBe(2);
    expect(payload?.fetchedAt).toBe(meta.fetchedAt);
    expect(payload?.body).toContain('payload:');
    expect(payload?.body).toContain('DOMAIN-SUFFIX,x.ai');
    expect(payload?.body).toContain('IP-CIDR,1.2.3.0/24,no-resolve');

    // 持久化文件形状与接口契约一致：{ version: 1, items: [...] }
    const file = await readCustomFile(dataDir);
    expect(file.version).toBe(1);
    expect(file.items).toHaveLength(1);
    expect(file.items[0]?.key).toBe('custom/x');
    expect(file.items[0]?.entries).toEqual(['DOMAIN-SUFFIX,x.ai', 'IP-CIDR,1.2.3.0/24,no-resolve']);
  });

  it('derives kind from the entries (domain-only / IP-only)', async () => {
    const { catalog } = await setup();

    const domain = await catalog.createCustom({
      name: 'Domain Patch',
      entries: ['DOMAIN-SUFFIX,a.ai', 'DOMAIN,b.ai', 'GEOSITE,openai'],
    });
    expect(domain.kind).toBe('domain');
    expect(domain.behavior).toBe('classical');
    expect(domain.key).toBe('custom/domain-patch');

    const ip = await catalog.createCustom({
      name: 'IP Patch',
      entries: ['IP-CIDR,10.0.0.0/8', 'IP-CIDR6,2001:db8::/32', 'GEOIP,CN'],
    });
    expect(ip.kind).toBe('ipcidr');

    const mixed = await catalog.createCustom({
      name: 'Mixed Patch',
      entries: ['DOMAIN,example.org', 'PROCESS-NAME,curl'],
    });
    expect(mixed.kind).toBe('classical');
  });

  it('adds a numeric suffix when the slug is taken', async () => {
    const { catalog } = await setup();

    const first = await catalog.createCustom({ name: 'Patch', entries: ['DOMAIN,x.ai'] });
    const second = await catalog.createCustom({ name: 'Patch', entries: ['DOMAIN,y.ai'] });
    expect(first.key).toBe('custom/patch');
    expect(second.key).toBe('custom/patch-2');
    expect((await catalog.payload('custom/patch'))?.body).toContain('DOMAIN,x.ai');
    expect((await catalog.payload('custom/patch-2'))?.body).toContain('DOMAIN,y.ai');

    // CJK/emoji-only names fall back to `rs-<8 位哈希>`; the second one still gets a suffix.
    const cjk = await catalog.createCustom({ name: '广告补丁', entries: ['DOMAIN,z.ai'] });
    const cjkAgain = await catalog.createCustom({ name: '广告补丁', entries: ['DOMAIN,w.ai'] });
    expect(cjk.key).toMatch(/^custom\/rs-[0-9a-f]{8}$/);
    expect(cjkAgain.key).toBe(`${cjk.key}-2`);
  });

  it('serializes concurrent creates so two rulesets never share a key', async () => {
    const { catalog } = await setup();

    const [first, second] = await Promise.all([
      catalog.createCustom({ name: 'Race', entries: ['DOMAIN,a.ai'] }),
      catalog.createCustom({ name: 'Race', entries: ['DOMAIN,b.ai'] }),
    ]);

    expect(new Set([first.key, second.key]).size).toBe(2);
    expect([first.key, second.key].sort()).toEqual(['custom/race', 'custom/race-2']);
    expect(catalog.list().filter((item) => item.source === 'custom')).toHaveLength(2);
  });

  it('updates in place: the key stays, updatedAt moves forward', async () => {
    const { catalog } = await setup();
    const created = await catalog.createCustom({
      name: 'AI Patch',
      category: 'ai',
      entries: ['DOMAIN-SUFFIX,x.ai'],
    });
    const before = await catalog.payload(created.key);

    const updated = await catalog.updateCustom(created.key, {
      name: 'AI Patch 2',
      category: 'dev',
      entries: ['DOMAIN-SUFFIX,y.ai', 'DOMAIN-SUFFIX,y.ai'],
    });

    expect(updated.key).toBe(created.key);
    expect(updated.name).toBe('AI Patch 2');
    expect(updated.category).toBe('dev');
    expect(updated.entryCount).toBe(1);
    expect(Date.parse(updated.fetchedAt ?? '')).toBeGreaterThan(Date.parse(before?.fetchedAt ?? ''));
    expect(catalog.get(created.key)?.name).toBe('AI Patch 2');

    const payload = await catalog.payload(created.key);
    expect(payload?.body).toContain('DOMAIN-SUFFIX,y.ai');
    expect(payload?.body).not.toContain('DOMAIN-SUFFIX,x.ai');

    // A partial patch keeps everything it does not mention.
    const renamed = await catalog.updateCustom(created.key, { name: '改名了' });
    expect(renamed.name).toBe('改名了');
    expect(renamed.category).toBe('dev');
    expect(renamed.entryCount).toBe(1);
    expect(renamed.key).toBe(created.key);
  });

  it('deletes a ruleset and reports unknown keys', async () => {
    const { catalog } = await setup();
    const meta = await catalog.createCustom({ name: 'Temp', entries: ['DOMAIN,temp.ai'] });

    expect(await catalog.deleteCustom(meta.key)).toBe(true);
    expect(catalog.get(meta.key)).toBeUndefined();
    expect(await catalog.payload(meta.key)).toBeUndefined();
    expect(catalog.list().map((item) => item.key)).not.toContain(meta.key);
    expect(catalog.ready()).not.toContain(meta.key);

    // Deleting twice / deleting a manifest key is a no-op, not a crash.
    expect(await catalog.deleteCustom(meta.key)).toBe(false);
    expect(await catalog.deleteCustom('loyalsoldier/dom')).toBe(false);
  });

  it('never lets a custom ruleset hijack the builtin base layer', async () => {
    const { catalog } = await setup();
    await catalog.createCustom({ name: 'private', category: 'base', entries: ['DOMAIN,x.lan'] });
    await catalog.createCustom({ name: 'reject', category: 'base', entries: ['DOMAIN,ads.ai'] });

    const base = findBaseKeys(catalog.list());
    expect(base.private).toBeUndefined();
    expect(base.ads).toBeUndefined();
    expect(base.cnIp).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* 持久化                                                              */
/* ------------------------------------------------------------------ */

describe('custom rulesets: persistence', () => {
  it('survives a restart (a fresh catalog reads the same file)', async () => {
    const harness = await setup();
    const created = await harness.catalog.createCustom({
      name: 'Persisted Patch',
      category: 'ai',
      entries: ['DOMAIN-SUFFIX,persisted.ai', '# 注释'],
    });

    const file = await readCustomFile(harness.dataDir);
    expect(file.version).toBe(1);
    expect(file.items).toHaveLength(1);
    expect(file.items[0]).toMatchObject({
      key: 'custom/persisted-patch',
      name: 'Persisted Patch',
      category: 'ai',
      entries: ['DOMAIN-SUFFIX,persisted.ai'],
    });
    expect(file.items[0]?.createdAt).toBe(file.items[0]?.updatedAt);

    const restarted = createCatalog({
      dataDir: harness.dataDir,
      manifestPath: harness.manifestPath,
      fetcher: new FakeFetcher(),
      logger: silentLogger(),
    });
    await restarted.init();

    expect(restarted.get(created.key)?.name).toBe('Persisted Patch');
    expect(restarted.list().map((item) => item.key)).toContain(created.key);
    const payload = await restarted.payload(created.key);
    expect(payload?.body).toContain('DOMAIN-SUFFIX,persisted.ai');
    expect(payload?.entryCount).toBe(1);
  });

  it('treats a missing custom file as an empty list', async () => {
    const { catalog, dataDir } = await setup();
    await expect(fs.stat(path.join(dataDir, 'custom-rulesets.json'))).rejects.toThrow();
    expect(catalog.list().map((item) => item.source)).not.toContain('custom');
  });

  it('ignores a corrupt file instead of failing the boot', async () => {
    const harness = await setup();
    await harness.catalog.createCustom({ name: 'Patch', entries: ['DOMAIN,x.ai'] });
    await fs.writeFile(path.join(harness.dataDir, 'custom-rulesets.json'), '{ not json', 'utf8');

    const restarted = createCatalog({
      dataDir: harness.dataDir,
      manifestPath: harness.manifestPath,
      fetcher: new FakeFetcher(),
      logger: silentLogger(),
    });
    await expect(restarted.init()).resolves.toBeUndefined();
    expect(restarted.list().map((item) => item.source)).not.toContain('custom');
  });
});

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

describe('custom rulesets: validation', () => {
  it('rejects an unknown rule type with a Chinese message', async () => {
    const { catalog } = await setup();
    const error = await invalidCreate(catalog, {
      name: 'Bad',
      entries: ['URL-REGEX,^https://ads\\.example'],
    });
    expect(error.code).toBe('invalid');
    expect(error.message).toContain('规则类型不支持');
    expect(error.message).toContain('URL-REGEX');
    expect(error.message).toMatch(/[\u4e00-\u9fa5]/);
  });

  it('rejects empty / comment-only entry lists', async () => {
    const { catalog } = await setup();

    const empty = await invalidCreate(catalog, { name: 'Empty', entries: [] });
    expect(empty.message).toContain('不能为空');

    const comments = await invalidCreate(catalog, { name: 'Comments', entries: ['# only', '   ', ''] });
    expect(comments.message).toContain('不能为空');
  });

  it('rejects too many lines, over-long lines and oversized payloads', async () => {
    const { catalog } = await setup();

    const tooMany = await invalidCreate(catalog, {
      name: 'TooMany',
      entries: Array.from({ length: CUSTOM_LIMITS.entries + 1 }, (_, index) => `DOMAIN,h${index}.example`),
    });
    expect(tooMany.message).toContain('最多 2000 行');

    const tooLong = await invalidCreate(catalog, {
      name: 'TooLong',
      entries: [`DOMAIN,${'a'.repeat(CUSTOM_LIMITS.lineChars)}`],
    });
    expect(tooLong.message).toContain('超长');

    const tooBig = await invalidCreate(catalog, {
      name: 'TooBig',
      // 1500 行 × ~95 bytes ≈ 142 KB，行数与单行长度都在限制内，只有总字节超了。
      entries: Array.from(
        { length: 1500 },
        (_, index) => `DOMAIN-SUFFIX,${index}${'a'.repeat(80)}.ai`,
      ),
    });
    expect(tooBig.message).toContain('128 KB');
  });

  it('rejects malformed lines and target-bearing rules', async () => {
    const { catalog } = await setup();

    const noComma = await invalidCreate(catalog, { name: 'NoComma', entries: ['not-a-rule'] });
    expect(noComma.message).toContain('格式无效');

    const noValue = await invalidCreate(catalog, { name: 'NoValue', entries: ['DOMAIN-SUFFIX'] });
    expect(noValue.message).toContain('缺少取值');

    const withTarget = await invalidCreate(catalog, {
      name: 'WithTarget',
      entries: ['DOMAIN-SUFFIX,x.ai,我的分组'],
    });
    expect(withTarget.message).toContain('第三段');

    const matchRule = await invalidCreate(catalog, { name: 'Match', entries: ['MATCH,DIRECT'] });
    expect(matchRule.message).toContain('MATCH');

    // Nothing was persisted by the failed attempts.
    expect(catalog.list().map((item) => item.source)).not.toContain('custom');
  });

  it('rejects bad names and categories', async () => {
    const { catalog } = await setup();

    const noName = await invalidCreate(catalog, { name: '   ', entries: ['DOMAIN,x.ai'] });
    expect(noName.message).toContain('名称不能为空');

    const longName = await invalidCreate(catalog, {
      name: 'a'.repeat(CUSTOM_LIMITS.nameChars + 1),
      entries: ['DOMAIN,x.ai'],
    });
    expect(longName.message).toContain('最多 80');

    const badCategory = await invalidCreate(catalog, {
      name: 'BadCategory',
      category: 'nope' as RuleCategory,
      entries: ['DOMAIN,x.ai'],
    });
    expect(badCategory.message).toContain('未知规则分类');
  });

  it('refuses to update a key that is not a custom ruleset', async () => {
    const { catalog } = await setup();
    const error = await catalog
      .updateCustom('loyalsoldier/dom', { name: 'nope' })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CustomRuleSetError);
    expect((error as CustomRuleSetError).code).toBe('not_found');
    expect((error as CustomRuleSetError).message).toContain('不存在');
  });
});

/* ------------------------------------------------------------------ */
/* sync 与自定义互不影响                                               */
/* ------------------------------------------------------------------ */

describe('custom rulesets: sync isolation', () => {
  it('keeps custom rulesets across a sync run', async () => {
    const fetcher = new FakeFetcher();
    fetcher.set(DOM_URL, { body: DOM_BODY });
    const harness = await setup(fetcher);
    const created = await harness.catalog.createCustom({
      name: 'Sync Safe',
      entries: ['DOMAIN-SUFFIX,safe.ai'],
    });
    const before = await harness.catalog.payload(created.key);

    const report = await harness.catalog.sync();
    expect(report.updated).toBe(1);
    expect(report.failed).toBe(0);

    expect(harness.catalog.get(created.key)?.name).toBe('Sync Safe');
    expect(harness.catalog.list().map((item) => item.key)).toContain(created.key);
    const after = await harness.catalog.payload(created.key);
    expect(after?.body).toBe(before?.body);
    expect(after?.fetchedAt).toBe(before?.fetchedAt); // 同步不会刷新 updatedAt

    // The file on disk still holds the custom row.
    const file = await readCustomFile(harness.dataDir);
    expect(file.items.map((item) => item.key)).toEqual([created.key]);

    // Syncing a custom key is a no-op (it is not part of the manifest).
    const scoped = await harness.catalog.sync({ keys: [created.key] });
    expect(scoped.entries[0]?.status).toBe('skipped');
    expect(harness.catalog.get(created.key)).toBeDefined();
  });
});
