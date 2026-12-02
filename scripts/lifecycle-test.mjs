/**
 * 插件生命周期验收：装载 → 运行 → 卸载，每一步都要有可观证据。
 *
 * 这是任务书第九节「DSH 兼容测试」里能离线做的那一部分：在真实宿主依赖
 * （`DSH_NODE_MODULES` 指向 DSH 的 node_modules）下把插件模块加载起来，验四件事：
 *
 * 1. **导出齐全**：`apply` / `Config` / `inject` 都在，`Config` 接受默认值。
 * 2. **注入段可渲染**：`resolveConfig` + `renderSection` 产出的正文里带框架版本。
 * 3. **四个引擎模块各自可独立导入**，不互相拖累。
 * 4. **资源清理点都在**：源码里每一份需要释放的东西都挂了 `effect`。
 *
 * 第 4 条是静态检查，但它守的是真出过的问题（裁决库、目标本、记忆库各自的
 * 域必须随 fiber 关闭，否则重载会留下没人关的句柄）。
 *
 * 不做的事：不启动 Host、不碰 live `~/.dsh`、不重启任何实例。真机装包验证
 * 走 fork profile（`npm run verify:fork`），那是另一套脚本。
 *
 * Run with `node scripts/lifecycle-test.mjs`（需要 DSH_NODE_MODULES）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

/** Cordis 的 Config 用 accessor 包装取值，直接读字段拿到的是 getter 对象。 */
function readValue(object, key) {
  const value = object?.[key]
  return value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? value.get()
    : value
}

test('模块装载：apply / Config / inject 齐全', async () => {
  const plugin = await import(resolve(root, 'index.js'))
  assert.equal(typeof plugin.apply, 'function', 'apply 必须是函数，否则 Host 装不上')
  assert.equal(typeof plugin.Config, 'function', 'Config 必须是 schema')
  assert.ok(Array.isArray(plugin.inject), 'inject 必须声明所需服务')
  assert.ok(plugin.inject.includes('sessionProjections'), '投影是硬依赖')
  assert.ok(plugin.inject.includes('tools'), '工具注册是硬依赖')
  assert.ok(!plugin.inject.includes('storageDomain'), '存储栈必须是可选的，不然没有它的部署装不上')
})

test('配置：默认值能被 schema 接受，且取值正确', async () => {
  const plugin = await import(resolve(root, 'index.js'))
  const config = new plugin.Config(plugin.DEFAULTS)
  assert.equal(readValue(config, 'frameworkVersion'), plugin.FRAMEWORK_VERSION)
  assert.equal(readValue(config, 'memory'), true)
  assert.equal(readValue(config, 'extractMode'), 'keyword', '默认不调模型')
  assert.equal(readValue(config, 'extractTimeoutMs'), 10000)
  assert.equal(readValue(config, 'deskPanel'), true)
  assert.equal(readValue(config, 'maxRecords'), 800)
  const files = readValue(config, 'injectFiles')
  assert.ok(Array.isArray(files), 'injectFiles 必须是数组')
  for (const file of files) assert.equal(file.startsWith('/'), true, `${file} 必须是绝对路径`)
})

test('注入段：能从解析后的配置渲染出来，且带框架版本', async () => {
  const plugin = await import(resolve(root, 'index.js'))
  const live = plugin.resolveConfig({})
  const text = plugin.renderSection(live, { active: true, records: [], dropped: 0 })
  assert.ok(text.length > 100, '注入段不该是空的')
  assert.equal(text.includes(plugin.FRAMEWORK_VERSION), true, '版本必须可见')
  // 关着的时候必须是空串——"off" 是对可观测量执行的，不是对内部状态。
  assert.equal(plugin.renderSection(live, { active: false, records: [], dropped: 0 }), '')
})

test('四个引擎模块各自可独立导入，互不拖累', async () => {
  for (const name of ['facts', 'cognition', 'tasks', 'action', 'goals']) {
    const module = await import(resolve(root, `lib/${name}.js`))
    assert.ok(Object.keys(module).length > 0, `lib/${name}.js 必须导出东西`)
  }
  // 认知与行动不依赖存储栈：纯函数层独立可用。
  const cognition = await import(resolve(root, 'lib/cognition.js'))
  assert.equal(typeof cognition.deriveCognitions, 'function')
  const action = await import(resolve(root, 'lib/action.js'))
  assert.equal(typeof action.authorize, 'function')
})

test('资源清理：每一份要关的东西都挂了 effect', () => {
  const source = readFileSync(resolve(root, 'index.js'), 'utf8')
  // 四个域/账各自必须有一条 close 的 effect。少一条 = 重载后句柄没人关。
  for (const [what, pattern] of [
    ['裁决先例库', /void verdicts\.close\(\)/u],
    ['目标本', /void goals\.close\(\)/u],
    ['跨会话记忆库', /void memory\.close\(\)/u],
    ['每个 agent 的工具限制', /for \(const lift of \[\.\.\.restrictions\.values\(\)\]\) lift\(\)/u],
  ]) {
    assert.match(source, pattern, `${what} 的清理不见了`)
  }
  // effect 调用点数量：四个清理 + 自动开启那一条（如下有的话）。
  const effects = source.match(/ctx\.effect\(|storageCtx\.effect\(/gu) ?? []
  assert.ok(effects.length >= 4, `effect 调用点只有 ${effects.length} 处，清理不全`)
})

test('卸载可重入：重复调用 close 不抛', async () => {
  // 域句柄的 close 是幂等的（关两次不该炸）——这是重载能不能稳的前提。
  const { createGoalStore } = await import(resolve(root, 'lib/goals.js'))
  const store = createGoalStore({ now: () => new Date('2026-06-01T00:00:00.000Z') })
  await store.close()
  await store.close()
  // 没有域时读目标本该报"未挂载"，这是有意的：静默返回空数组会让人以为
  // "目标本空着"，而不是"根本没连上"。关两次都要是同一个错，不能第二次变成别的。
  // list() 是异步的（走串行队列），所以用 rejects 而不是 throws。
  await assert.rejects(() => store.list(), /未挂载 storageDomain/u)
  await store.close()
  await assert.rejects(() => store.list(), /未挂载 storageDomain/u, '再关一次还是同一个错')

  const { createActionLog } = await import(resolve(root, 'lib/action.js'))
  const log = createActionLog()
  log.clear()
  log.clear()
  assert.equal(log.stats().total, 0)
})