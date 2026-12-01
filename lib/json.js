/**
 * 工具返回值的 JSON 归一。
 *
 * 工具返回不是"随便一个对象"：Host 在交给模型之前用它自己的 `snapshotJsonValue`
 * 做无损 JSON 校验，校验不过就整次调用判成 INVALID_TOOL_OUTPUT——模型看到的不是
 * 数据，而是一句"结果不合法"。
 *
 * 负零是这套校验里最容易被造出来的那一类：`Number.isFinite`、`JSON.stringify` 都
 * 把 `-0` 当正常值（后者还把它写成 `"0"`），可 `snapshotJsonValue` 见到 `-0`
 * 直接返回 `undefined`。而 `-0` 在业务里几乎是必然出现的：`round1(-0.02)`（64.98kg
 * 对 65kg 的目标，差 0.02 四舍五入到一位小数就是负零）、`Number('-0')` 抽出来的
 * 余额、原样回贴的 `fields`。
 *
 * 输入侧已经各归一一次（`lib/taxonomy.js` 的 `set()` 管抽出来的字段，
 * `lib/profile.js` 的 `round1()` 管算式结果），但那两道是逐点设防：新加一个字段要
 * 记得走 `set()`，新写一句算式要记得走 `round1()`，漏一个就漏一个。出口这一关是
 * 结构性的——整份返回值过一次，新字段、新算式、原样透传的值都自动被覆盖，不用谁
 * 记得这条规则。`execute` 的返回值是唯一交给 Host 的东西，它里面没有 `-0`，这条
 * 返回路径就不可能因为负零变成 INVALID。
 *
 * @module @local/control-ledger/json
 */

/**
 * 把一份值里的 `-0` 全部换成 `0`。
 *
 * 只在真的改了东西的地方复制：没有负零的子树按引用原样返回，这样画像缓存里的对象
 * （`createProfileMemo` 命中时返回同一份）不会被每调用一次就复制一遍；折叠状态里的
 * `fields` 也不会被就地改写——台账状态是其他读者共享的，出口归一不能顺手改它。
 *
 * @param {unknown} value - 任意的 JSON 形状的值。
 * @returns {unknown} 负零已归一的同形值；没改动时就是入参本身。
 */
export function normalizeNegativeZero(value) {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map(entry => {
      const clean = normalizeNegativeZero(entry)
      if (!Object.is(clean, entry)) changed = true
      return clean
    })
    return changed ? next : value
  }
  if (typeof value === 'object' && value !== null) {
    let changed = false
    const next = {}
    for (const key of Object.keys(value)) {
      const clean = normalizeNegativeZero(value[key])
      if (!Object.is(clean, value[key])) changed = true
      next[key] = clean
    }
    return changed ? next : value
  }
  return value
}
