/**
 * 插件层回归：这一版把 DSH 宿主适配层搬进来了（`index.js`、`client.js`、`locale/`、
 * `cordis.patch.yml`）。这个文件检查的不是账本逻辑，而是"这个包真的能当 DSH 插件装"：
 * 清单里指的文件都在、bundle patch 的名字与包名对得上、浏览器那半边的注册 id 与包名一致、
 * 入口能 import 出 `apply` / `Config` / `inject`，以及整份运行时文件里没有私路径、私地址、
 * 私密钥与私有文档名。
 *
 * 这些断言都是静态读文件，不启动 Harness，也不写任何东西。
 *
 * Run with `node --test tests/plugin-layer.test.mjs`.
 */

import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { test } from 'node:test'

const ROOT = new URL('../', import.meta.url)

/** 读包里的一份文件。 */
function read(relative) {
  return readFileSync(new URL(relative, ROOT), 'utf8')
}

/** 包根下的绝对路径（只用来 existsSync）。 */
function path(relative) {
  return new URL(relative, ROOT)
}

const pkg = JSON.parse(read('package.json'))

/** 运行时文件：装好之后真正被子系统读的那些。 */
const RUNTIME_FILES = ['index.js', 'client.js', 'cordis.patch.yml', 'locale/en.json', 'locale/zh.json', 'icon.svg']

test('manifest: the package names itself life-ledger and points at a Host entry', () => {
  assert.equal(pkg.name, 'life-ledger', '包名是 life-ledger，没带 scope')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.exports['.'], './index.js', 'exports["."] 必须是插件入口，DSH 按它找入口')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./engine'], './lib/index.js', '库的入口留在 ./engine，插件入口让给 .')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.bin['life-ledger'], './bin/life-ledger.mjs')
})

test('manifest: the dsh block mounts the bundle and the browser half', () => {
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.equal(pkg.dsh?.client?.immediately, true)
  assert.deepEqual(pkg.dsh?.client?.inject, [
    '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-settings',
  ])
})

test('manifest: every shipped file exists, locale glob included', () => {
  for (const entry of pkg.files) {
    if (entry.includes('*')) continue
    assert.ok(existsSync(path(entry)), `files 里列的 ${entry} 在盘上不存在`)
  }
  // `files` 可以点目录，也可以点单个文件：只要每一项都能覆盖到运行时文件就算数。
  const covered = relative => pkg.files.includes(relative) || pkg.files.includes(relative.split('/')[0])
  for (const relative of RUNTIME_FILES) {
    assert.ok(covered(relative), `files 必须带上 ${relative}`)
    assert.ok(existsSync(path(relative)), `${relative} 不在盘上`)
  }
  assert.ok(pkg.files.includes('lib'), '引擎目录要打进包里')
  assert.ok(pkg.files.includes('personas'), '预设目录要打进包里')
})

test('bundle patch: rows name this package, and the auto-on list stays empty', () => {
  const yaml = read('cordis.patch.yml')
  assert.match(yaml, /-\s*id:\s*life-ledger\n\s*name:\s*life-ledger\b/u, '本体行 id 与包名一致')
  assert.match(yaml, /id:\s*preset-life-ledger/u, '可选 preset 行单独一个 id')
  assert.match(yaml, /- id:\s*life-ledger\n\s*name:\s*life-ledger\n\s*config: \{\}/u, 'preset 里的组合行也指向本包')
  assert.match(yaml, /autoOnDirs/u, '示例里要写明目录级自动开怎么配')
  assert.doesNotMatch(yaml, /^\s*\/|:\s*\/(?!\*)/mu, '示例里不许出现绝对路径')
  assert.doesNotMatch(yaml, /control/iu, '旧名清零')
})

test('the Host entry imports and exports what a plugin row needs', async () => {
  const entry = await import(new URL('index.js', ROOT))
  assert.equal(typeof entry.apply, 'function', 'apply 是插件的挂载点')
  assert.ok(Array.isArray(entry.inject) && entry.inject.includes('tools'), 'inject 列出必需服务')
  assert.ok(entry.inject.includes('systemPrompt'))
  assert.ok(entry.Config !== undefined, 'Config 让 Host 在激活时校验配置')
  assert.equal(entry.TASK_TOOL_NAME, 'life_ledger_task', '工具名统一成 life_ledger')
  assert.equal(typeof entry.classifyMessage, 'function', '. 入口同时把引擎再导出（库的用法不断）')
  assert.equal(typeof entry.deriveProfile, 'function')
})

test('the browser half registers under the package name', () => {
  const source = read('client.js')
  const registered = source.match(/__ModuleLoader__\.load\(\{\s*id:\s*'([^']+)'/u)
  assert.ok(registered !== null, 'client.js 必须是 __ModuleLoader__.load 的形态')
  assert.equal(registered[1], pkg.name, '浏览器注册 id 必须等于包名，否则装载器对不上')
  assert.match(source, /ctx\.locale\.register\(/u, '界面文案走 Client 语言服务')
  assert.match(source, /ctx\.configForms/u, '设置页的写入走 ctx.configForms')
})

test('locale files parse and carry a real title for each language', () => {
  const en = JSON.parse(read('locale/en.json'))
  const zh = JSON.parse(read('locale/zh.json'))
  for (const [name, meta] of [['en', en.meta], ['zh', zh.meta]]) {
    assert.equal(typeof meta.title, 'string')
    assert.ok(meta.title.trim() !== '', `${name} 的 meta.title 不能是空的`)
    assert.ok(meta.description.length > 200, `${name} 的 meta.description 要讲清这插件干什么`)
  }
  assert.notEqual(en.meta.title, zh.meta.title, '两种语言给各自的标题')
  assert.match(zh.meta.title, /台账/u)
})

test('the runtime files carry no private paths, addresses, keys or private doc names', () => {
  // 这几条字面量拆开写：测试自己不许把它们原样放进仓库，否则下一次扫描会命中这个文件。
  const HOME = '/ho' + 'me/'
  const PRIVATE_NET = '10' + '0.' + '111.'
  // 只认"像密钥"的形状：赋值号后面跟一长串，或 sk- 后面跟一长串。`desk-empty` 这种
  // 界面文案里的 `sk-` 不是密钥，不能拿子串去扫。
  const KEY_SHAPE = /(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*['"][^'"\s]{12,}['"]|\bsk-[A-Za-z0-9_-]{20,}/iu
  const PRIVATE_DOC = 'gover' + 'ness'
  // 旧名一个正则管三种写法，不分大小写：蛇形、连字符、驼峰、帕斯卡都在内。拼起来写，
  // 这个文件里就不会出现能被它自己命中的字面量。
  const OLD_NAME = new RegExp('con' + 'trol[_\\- ]?ledger', 'iu')

  const scanned = [
    ...RUNTIME_FILES,
    'lib/config.js', 'lib/fold.js', 'lib/memory.js', 'lib/tasks.js', 'lib/goals.js',
    'lib/verdicts.js', 'lib/section.js', 'lib/profile.js', 'lib/taxonomy.js',
    'lib/persona.js', 'lib/remote.js', 'lib/extract.js', 'lib/classify-model.js',
    'lib/extraction-cache.js', 'lib/json.js', 'lib/index.js',
    'personas/secretary.json', 'personas/ledger-dom.json',
    'bin/life-ledger.mjs', 'README.md', 'docs/METHOD.md',
  ]
  for (const relative of scanned) {
    const text = read(relative)
    assert.ok(!text.includes(HOME), `${relative} 里有本机绝对路径`)
    assert.ok(!text.includes(PRIVATE_NET), `${relative} 里有私有网段地址`)
    assert.doesNotMatch(text, KEY_SHAPE, `${relative} 里像是有密钥`)
    assert.ok(!text.includes(PRIVATE_DOC), `${relative} 里点了私有文档名`)
    assert.doesNotMatch(text, OLD_NAME, `${relative} 还带着旧名（任意大小写与分隔写法）`)
  }
})

test('the default persona is still the neutral secretary', () => {
  const persona = JSON.parse(read('personas/secretary.json'))
  assert.equal(persona.id, 'secretary')
  assert.ok(!JSON.stringify(persona.framework).includes('狗'), '默认预设不带主从角色')
})

test('locale: 中英文键必须一一对应，漏键会让界面直接显示原始 key', () => {
  const zh = JSON.parse(read('locale/zh.json'))
  const en = JSON.parse(read('locale/en.json'))

  /** 把嵌套字典摊平成 `a.b.c` → 值。 */
  function flatten(value, prefix = '', out = {}) {
    for (const [key, inner] of Object.entries(value ?? {})) {
      const path = prefix === '' ? key : `${prefix}.${key}`
      if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) flatten(inner, path, out)
      else out[path] = inner
    }
    return out
  }

  const zhFlat = flatten(zh)
  const enFlat = flatten(en)
  const zhKeys = new Set(Object.keys(zhFlat))
  const enKeys = new Set(Object.keys(enFlat))

  // 漏键不是"少一句话"——界面会直接把 `desk.brain.title` 这种 key 印出来给人看。
  const missingInEn = [...zhKeys].filter(key => !enKeys.has(key))
  const missingInZh = [...enKeys].filter(key => !zhKeys.has(key))
  assert.deepEqual(missingInEn, [], `en.json 缺这些键：${missingInEn.join(', ')}`)
  assert.deepEqual(missingInZh, [], `zh.json 缺这些键：${missingInZh.join(', ')}`)

  // 两边都不许有空值：空的占位等于把 key 印出来。
  for (const [key, value] of Object.entries(zhFlat)) {
    assert.equal(typeof value === 'string' && value.trim() !== '', true, `zh.${key} 是空的`)
  }
  for (const [key, value] of Object.entries(enFlat)) {
    assert.equal(typeof value === 'string' && value.trim() !== '', true, `en.${key} 是空的`)
  }
})


test('the desk exposes accessible brain views and preserves independent read channels', () => {
  const source = read('client.js')
  for (const view of ['overview', 'planning', 'cognition', 'memory', 'actions', 'audit', 'ledger']) {
    assert.match(source, new RegExp("id: '" + view + "'"), '脑视图导航缺少 ' + view)
  }
  assert.match(source, /role: 'tablist'/u)
  assert.match(source, /role: 'tab'/u)
  assert.ok(source.includes("'aria-selected':") || source.includes('"aria-selected":'))
  assert.ok(source.indexOf("groupLabel('settings.group.runtime'") < source.indexOf("card('roles'"), '基础设置先于采集角色')
  assert.ok(source.indexOf("card('roles'") < source.indexOf("groupLabel('settings.group.storage'"), '采集角色属于基础设置')
  assert.ok(source.indexOf("card('deskPanel'") < source.indexOf("groupLabel('settings.group.storage'"), '账桌显示属于基础设置')
  assert.ok(source.indexOf("groupLabel('settings.group.storage'") < source.indexOf("card('memory'"), '记忆与自动采集先于长期记忆')
  assert.ok(source.indexOf("card('autoOn'") > source.indexOf("groupLabel('settings.group.storage'"), '自动开启属于记忆与自动采集')
  assert.ok(source.indexOf("card('injectFiles'") < source.indexOf("groupLabel('settings.group.safety'"), '注入文件属于记忆与自动采集')
  assert.ok(source.indexOf("card('remote'") > source.indexOf("groupLabel('settings.group.safety'"), '远端出口属于安全与数据')
  assert.ok(source.includes("card('persona'") && source.includes("card('frameworkVersion'"), '高级区管理 Persona 与 Framework Version')
  assert.match(source, /'aria-expanded': advancedOpen/u, '高级区展开状态可访问')
  assert.ok(source.indexOf("'data-cl-advanced': 'true'") < source.indexOf("card('categories'"), '分类关键词仍在高级配置内')
  assert.match(source, /data-cl-metric/u)
  assert.match(source, /task\.dependsOn/u)
  assert.match(source, /task\.blockedBy/u)
  assert.match(source, /goal\.dueAt/u)
  assert.match(source, /readLatest\.current\(sessionId\)/u, '文字账桌仍从 desk 通道独立读取')
  assert.match(source, /readBrainLatest\.current\(sessionId\)/u, '结构化大脑仍从 desk-json 通道独立读取')
  assert.match(source, /data-cl-surface': 'desk'/u, '生活台账 tab 保留只读账桌视图')
  assert.match(source, /ctx\.remote\.commands\.execute\(sessionId, '\/life-ledger desk-json'/u)
  assert.match(source, /ctx\.remote\.commands\.execute\(sessionId, '\/life-ledger desk'/u)
})
