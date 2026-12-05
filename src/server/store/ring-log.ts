/**
 * 环形流水记录共用的纯逻辑（「获取记录」与「登录记录」都按容量上限淘汰最旧的行）。
 *
 * 抽出来的唯一理由：两个仓库的裁剪规则完全一样，只差「按哪个字段算时间」；聚合
 * 维度不同，所以聚合逻辑各自保留一份，不硬凑成一个泛型。
 */

/**
 * 按 `timeOf` 升序保留最新的 `max` 条（老的先丢）。
 *
 * 输入已经是容量以内时直接浅拷贝返回：既不改调用方的数组，也不做无谓的排序 ——
 * `record()` 每次追加都会走这里，日常路径上应当保持 O(n)。
 */
export function trimByTime<T>(items: readonly T[], max: number, timeOf: (item: T) => string): T[] {
  if (items.length <= max) return [...items];
  return [...items]
    .sort((left, right) => timeOf(left).localeCompare(timeOf(right)))
    .slice(items.length - max);
}
