/**
 * A lossless-JSON validator, for tests that assert tool output is JSON-safe.
 *
 * The private checkout resolves this from the host (`@deepseek-ai/dsh-util-values`);
 * the public package has no host, so the same contract is implemented here:
 *
 * - `undefined`, functions, symbols and bigints are not JSON values;
 * - `NaN` and `±Infinity` are not JSON numbers;
 * - `-0` is rejected because `JSON.stringify(-0)` is `"0"`, so a round trip
 *   silently changes the value;
 * - cycles are rejected;
 * - plain objects and arrays are accepted when every member is.
 *
 * This is a test helper, not a public API: it exists so the assertions that
 * guard tool output keep their meaning without a host installation.
 *
 * @module life-ledger/tests/json-value
 */

/**
 * @param{ unknown} value
 * @param{ Set<object>} [seen]
 * @returns{ boolean}
 */
export function isJsonValue(value, seen = new Set()) {
  if (value === null) return true
  const type = typeof value
  if (type === 'string' || type === 'boolean') return true
  if (type === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (type !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      for (const item of value) if (!isJsonValue(item, seen)) return false
      return true
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    for (const key of Object.keys(value)) {
      if (!isJsonValue(value[key], seen)) return false
    }
    return true
  } finally {
    seen.delete(value)
  }
}

/**
 * Validate and return a detached copy, or `undefined` when the value cannot
 * survive a JSON round trip.
 *
 * @param{ unknown} value
 * @returns{ unknown}
 */
export function snapshotJsonValue(value) {
  if (!isJsonValue(value)) return undefined
  return JSON.parse(JSON.stringify(value))
}
