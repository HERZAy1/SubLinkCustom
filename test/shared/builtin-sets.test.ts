/**
 * 内置规则集（`builtin/*`）的共享表：上游不发布的域名列表。
 *
 * 表里有两种东西：(a) 两个厂商拆分的大陆半边——一份**显式的 `*.cn` 域名列表**（取自客户端
 * 自己的 GeoSite.dat），不再是 geosite 属性代号；(b) 一份人工整理的厂商列表 `builtin/muse`
 * ——Meta 的 Muse agent，没有任何上游发布过它。它同时是 catalog、渲染层和规则库 UI 的真相
 * 来源，所以在这里把形状钉住：共享不变量对所有内置集生效，`.cn` 那条只对两个 CN 半边生效。
 */
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_LOCAL_SETS,
  builtinLocalSet,
  isBuiltinLocalKey,
} from '../../src/shared/builtin-sets';
import { localCodeFor, localRuleLabel, localRuleLine } from '../../src/shared/localize';
import { ruleSetMeta } from '../server/fixtures';

/** 厂商拆分的大陆半边：只有这两张表承诺「每条都是 `.cn` 名字」。 */
const CN_SET_KEYS = ['builtin/microsoft-cn', 'builtin/apple-cn'] as const;

describe('BUILTIN_LOCAL_SETS', () => {
  it('declares the CN halves of the two vendor splits plus the curated Muse set', () => {
    expect(
      BUILTIN_LOCAL_SETS.map((set) => [set.key, set.name, set.category, set.entries.length]),
    ).toEqual([
      ['builtin/microsoft-cn', 'Microsoft 中国', 'cloud', 104],
      ['builtin/apple-cn', 'Apple 中国', 'other', 60],
      ['builtin/muse', 'Muse', 'ai', 5],
    ]);
    expect(new Set(BUILTIN_LOCAL_SETS.map((set) => set.key)).size).toBe(BUILTIN_LOCAL_SETS.length);
  });

  it('keeps every entry sorted, unique, lowercase and trimmed', () => {
    // 与来源无关的不变量：三张表都必须是「干净的后缀列表」（`.cn` 与否见下一个用例）。
    for (const set of BUILTIN_LOCAL_SETS) {
      const entries = [...set.entries];
      expect(entries.every((entry) => entry === entry.trim().toLowerCase()), set.key).toBe(true);
      expect(new Set(entries).size, set.key).toBe(entries.length);
      // 表里的顺序必须就是字典序：和 dat 对表时只比内容，不比顺序。
      expect([...entries].sort()).toEqual(entries);
      // 空串 / 裸后缀会让 `+.` 渲染出 `+.` 这种无意义条目。
      expect(entries.every((entry) => entry.length > 0 && entry.includes('.')), set.key).toBe(true);
    }
  });

  it('keeps the extracted .cn records verbatim, so only the CN halves are .cn lists', () => {
    for (const key of CN_SET_KEYS) {
      const set = builtinLocalSet(key);
      expect(set, key).toBeDefined();
      // GeoSite 里这些记录都是后缀；dat 给出的取值都是 `.cn` 名字。
      expect(
        set?.entries.every((entry) => entry.endsWith('.cn')),
        key,
      ).toBe(true);
    }
    // Muse 是人工整理的厂商列表，不是从 GeoSite.dat 抠出来的，`.cn` 与它无关。
    expect(builtinLocalSet('builtin/muse')?.entries.some((entry) => entry.endsWith('.cn'))).toBe(
      false,
    );
  });

  it('keeps what the @cn attribute never carried', () => {
    // `@cn` = 「大陆可达」：它包含 www.apple.com，却没有 microsoft.com.cn；这张表反过来只收 `.cn`。
    const microsoft = builtinLocalSet('builtin/microsoft-cn')?.entries ?? [];
    expect(microsoft).toContain('microsoft.com.cn');
    expect(microsoft).toContain('office.com.cn');
    expect(microsoft).not.toContain('microsoft.com');

    const apple = builtinLocalSet('builtin/apple-cn')?.entries ?? [];
    expect(apple).toContain('apple.com.cn');
    expect(apple).toContain('icloud.com.cn');
    expect(apple).toContain('xn--fiqs8sxootzz.cn');
    expect(apple).not.toContain('apple.com');
  });

  it('carries Muse (muse.ai) as a curated list with no upstream', () => {
    const muse = builtinLocalSet('builtin/muse');
    expect(muse?.name).toBe('Muse');
    expect(muse?.category).toBe('ai');
    expect(muse?.entries).toEqual([
      'agent.meta.ai',
      'auth.meta.com',
      'ecto1.meta.ai',
      'hatch.meta.ai',
      'muse.ai',
    ]);

    // `muse.ai` 是后缀条目：`api.muse.ai` / `auth.muse.ai` / `preview.muse.ai` … 已经被它覆盖，
    // 再列一遍只会让表变长、并在人工维护时先过期。
    expect(muse?.entries).toContain('muse.ai');
    expect(muse?.entries).not.toContain('api.muse.ai');
    expect(muse?.entries).not.toContain('auth.muse.ai');
    // 通用 Meta 域名留给自己的分组：Muse 只需要 `muse.ai` + Meta 登录 + 三个 agent 端点。
    for (const excluded of ['facebook.com', 'instagram.com', 'fbcdn.net', 'meta.ai']) {
      expect(muse?.entries, excluded).not.toContain(excluded);
    }
    // `*.meta.ai` 只收这三个端点，不收整域。
    expect(muse?.entries.filter((entry) => entry.endsWith('.meta.ai'))).toEqual([
      'agent.meta.ai',
      'ecto1.meta.ai',
      'hatch.meta.ai',
    ]);
  });

  it('answers key lookups and ignores everything else', () => {
    expect(isBuiltinLocalKey('builtin/microsoft-cn')).toBe(true);
    expect(builtinLocalSet('builtin/apple-cn')?.name).toBe('Apple 中国');
    expect(isBuiltinLocalKey('builtin/muse')).toBe(true);
    // `builtin/<slug>` 前缀本身不代表内置：只有表里的 key 才算。
    expect(isBuiltinLocalKey('builtin/private')).toBe(false);
    expect(isBuiltinLocalKey('builtin/meta')).toBe(false);
    expect(builtinLocalSet('blackmatrix7/Apple')).toBeUndefined();
  });
});

describe('local mode mapping', () => {
  // 这个循环同时覆盖 `builtin/muse`：Muse 也没有 geosite 代号，local 模式展开载荷。
  it('has no geo code: a built-in set is served by its payload instead', () => {
    for (const set of BUILTIN_LOCAL_SETS) {
      const meta = ruleSetMeta({
        key: set.key,
        name: set.name,
        source: 'builtin',
        upstreamPath: '',
        delivery: 'yaml-domain',
        kind: 'domain',
      });
      // 没有代号 → local 模式不会折叠成 `GEOSITE`，而是把载荷展开（小列表，见
      // `payloadKeysToEmbed`）。这正是厂商拆分在三种输出模式下都能生效的原因。
      expect(localCodeFor(meta)).toBeUndefined();
      expect(localRuleLine(meta, 'Microsoft')).toBeUndefined();
      expect(localRuleLabel(meta)).toBeUndefined();
    }
  });

  it('keeps the plain sets the overseas halves fall back to', () => {
    // 海外半边仍是普通的 geosite 集合，靠组内顺序吃掉大陆半边没命中的记录。
    expect(localCodeFor(ruleSetMeta({ key: 'blackmatrix7/Microsoft', name: 'Microsoft' }))).toEqual({
      type: 'geosite',
      code: 'microsoft',
    });
    expect(localCodeFor(ruleSetMeta({ key: 'blackmatrix7/Apple', name: 'Apple' }))).toEqual({
      type: 'geosite',
      code: 'apple',
    });
  });
});
