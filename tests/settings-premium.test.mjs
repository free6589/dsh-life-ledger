/**
 * 设置页回归（premium_settings_ui 之后）：断言的是页面真实跑出来的行为，不是源码里
 * 有没有某个字符串。
 *
 * 这一版把设置页从「五张卡片 + 折叠高级区 + 整页保存」换成「四个分组 + 每组一条
 * 保存栏 + 默认合上的高级区」，并且每组各自保存、各自撤销、各自报结果。这些性质
 * 只有把组件真的挂起来、点一下、等一次写回才看得见，所以这个文件自带一个极简的
 * React 运行时（只实现 `createElement` / `useState` / `useEffect` / `useRef`，也就是
 * client.js 真正用到的那四个），把 `__ModuleLoader__` 的注册项取出来渲染成普通对象
 * 树，再在树上找节点、点按钮、敲输入、等微任务。
 *
 * 这不是把组件换成一个假的：跑的是 client.js 里那份 `LifeLedgerSettingsPage`，
 * 包括 `buildRuntime` / `buildStorage` / `buildSafety` / `buildAdvanced` 的组包、
 * `commit` 的拒绝码映射、`SaveRow` 的状态文案、以及 `advancedOpen` 的折叠。
 * 假的只有两处：React 的调度（同步渲染，够用）与宿主（`configForms` 镜像给一个
 * 可编程的 form 桩，`locale` 用包内真实字典，`slots` 只记录注册）。
 *
 * 最后一段守技术边界：后端协议（生命周期、存储协议、默认值 Schema、字段语义）
 * 这次不许动，所以这里把它们按现在的值钉住——哪天有人顺手改了，这几条会先红。
 *
 * Run with `node --test tests/settings-premium.test.mjs`.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { CONFIG_FIELDS, DEFAULTS, resolveConfig } from '../lib/config.js'
import {
  COMMAND_NAME,
  PROJECTION_KEY,
  STATE_VERSION,
  TOOL_NAME,
} from '../lib/fold.js'
import {
  DOMAIN_NAME as MEMORY_DOMAIN,
  MEMORY_DOMAIN_VERSION,
  TABLE_FACTS,
  TABLE_PROFILE,
  TABLE_VERSIONS,
} from '../lib/memory.js'
import { TABLE_TASKS, TASKS_DOMAIN_NAME, TASKS_DOMAIN_VERSION } from '../lib/tasks.js'
import { CASE_TYPES, DOMAIN_NAME as VERDICT_DOMAIN, TABLE_VERDICTS } from '../lib/verdicts.js'
import { GOALS_DOMAIN_NAME, TABLE_GOALS } from '../lib/goals.js'

const ROOT = new URL('../', import.meta.url)

/* ------------------------------------------------------------------------- *
 * 1. 极简 React 运行时
 *
 * React 18 在事件回调里会批量更新；这里同步渲染。对被测代码没有区别：它只在
 * setState 之后重画，从来不依赖"同一批里只画一次"。
 * ------------------------------------------------------------------------- */

/** 当前的渲染面。只有渲染期间非 null，hook 调用都落在它身上。 */
let active = null

function flattenChildren(children) {
  const out = []
  const push = (value) => {
    if (value === null || value === undefined || typeof value === 'boolean') return
    if (Array.isArray(value)) {
      for (const item of value) push(item)
      return
    }
    out.push(value)
  }
  for (const child of children) push(child)
  return out
}

/** `React.createElement`：属性原样留着，children 按 React 的规则折进 props。 */
function createElement(type, rawProps, ...children) {
  const props = { ...(rawProps ?? {}) }
  const flat = flattenChildren(children)
  if (flat.length === 1) props.children = flat[0]
  else if (flat.length > 1) props.children = flat
  return { type, props, children: flat }
}

const React = {
  createElement,
  useState(initial) {
    const surface = active
    const cell = surface.hook('state')
    if (cell.ready !== true) {
      cell.value = typeof initial === 'function' ? initial() : initial
      cell.ready = true
    }
    if (cell.set === undefined) {
      cell.set = (next) => {
        const value = typeof next === 'function' ? next(cell.value) : next
        // React 对同一个值会 bail out。照做：镜像每次 sync 回同一个对象时，
        // 少了这一步就会无限重画。
        if (Object.is(value, cell.value)) return
        cell.value = value
        surface.touch()
      }
    }
    return [cell.value, cell.set]
  },
  useRef(initial) {
    const cell = active.hook('ref')
    if (cell.ready !== true) {
      cell.value = { current: initial }
      cell.ready = true
    }
    return cell.value
  },
  useEffect(effect, deps) {
    const cell = active.hook('effect')
    const list = Array.isArray(deps) ? deps : null
    const same = cell.ready === true
      && list !== null
      && Array.isArray(cell.deps)
      && cell.deps.length === list.length
      && list.every((dep, index) => Object.is(dep, cell.deps[index]))
    if (!same) {
      active.queue.push({ cell, effect })
      cell.deps = list
    }
    cell.ready = true
  },
}

function isElement(node) {
  return node !== null && typeof node === 'object' && typeof node.type !== 'undefined'
}

/** 把元素树画成普通对象树；函数组件当场调用，宿主标签原样保留。 */
function renderNode(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node.type === 'function') return renderNode(node.type(node.props))
  return {
    type: node.type,
    props: node.props,
    children: node.children.map(renderNode).filter(child => child !== null),
  }
}

/**
 * 一个挂着的组件。
 *
 * hook 槽按调用顺序排；顺序一变就报错（React 也是这个约束），所以把条件 hook
 * 塞进来不会静默通过。
 */
function createSurface(component, props) {
  const cells = []
  let cursor = 0
  let dirty = false

  const surface = {
    tree: null,
    cells,
    /** 本轮渲染排下的 effect；渲染期间由 hook 往里塞。 */
    queue: [],
    hook(kind) {
      const at = cursor
      cursor += 1
      if (cells[at] === undefined) cells[at] = { kind }
      assert.equal(cells[at].kind, kind, `hook 顺序在第 ${at} 个槽位上变了：${cells[at].kind} → ${kind}`)
      return cells[at]
    },
    touch() {
      dirty = true
    },
    render() {
      cursor = 0
      surface.queue = []
      active = surface
      let tree
      try {
        tree = renderNode(createElement(component, props))
      } finally {
        active = null
      }
      for (const item of surface.queue) {
        if (typeof item.cell.cleanup === 'function') item.cell.cleanup()
        const cleanup = item.effect()
        item.cell.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      }
      surface.tree = tree
      return tree
    },
    /** 画到稳定：setState 会把 dirty 再挂上，最多重画 40 轮。 */
    settle() {
      let tree = surface.render()
      let rounds = 0
      while (dirty === true) {
        dirty = false
        rounds += 1
        assert.ok(rounds < 40, 'setState 停不下来：这一轮渲染可能自己触发自己')
        tree = surface.render()
      }
      return tree
    },
  }
  return surface
}

/* ------------------------------------------------------------------------- *
 * 2. 树上的查询与交互
 * ------------------------------------------------------------------------- */

function attr(node, name) {
  return isElement(node) ? node.props[name] : undefined
}

function walk(node, visit, ancestors = []) {
  if (!isElement(node)) return
  visit(node, ancestors)
  const next = [...ancestors, node]
  for (const child of node.children) walk(child, visit, next)
}

/** 所有匹配的元素，带祖先链（用来判断"这个按钮挂在谁里面"）。 */
function findAll(tree, predicate) {
  const found = []
  walk(tree, (node, ancestors) => {
    if (predicate(node)) found.push({ node, ancestors })
  })
  return found
}

function allOf(tree, name) {
  return findAll(tree, node => attr(node, name) !== undefined).map(entry => entry.node)
}

function valuesOf(tree, name) {
  return allOf(tree, name).map(node => attr(node, name))
}

function one(tree, name) {
  const found = allOf(tree, name)
  assert.equal(found.length, 1, `期望正好一个 ${name}，实际 ${found.length} 个`)
  return found[0]
}

/** 节点的文字内容（子节点里的字符串拼起来）。 */
function text(node) {
  if (typeof node === 'string') return node
  if (!isElement(node)) return ''
  return node.children.map(text).join('')
}

function statusOf(tree, group) {
  const found = findAll(tree, node => attr(node, 'data-cl-status') === group)
  assert.equal(found.length, 1, `分组 ${group} 应该正好一条状态行，实际 ${found.length}`)
  return found[0].node
}

/** 某个分组的保存栏。 */
function saveBars(tree, group) {
  return findAll(tree, node => attr(node, 'data-cl-savebar') === group).map(entry => entry.node)
}

function saveButton(tree, group) {
  const found = findAll(tree, node => attr(node, 'data-cl-save') === group)
  assert.equal(found.length, 1, `分组 ${group} 应该正好一个保存按钮，实际 ${found.length}`)
  return found[0].node
}

function findSwitch(tree, field) {
  const found = findAll(tree, node => attr(node, 'data-cl-switch') !== undefined && attr(node, 'data-cl-field') === field)
  assert.equal(found.length, 1, `期望正好一个开关 ${field}，实际 ${found.length}`)
  return found[0].node
}

function findField(tree, field) {
  const found = findAll(tree, node => attr(node, 'data-cl-field') === field)
  assert.equal(found.length, 1, `期望正好一个输入 ${field}，实际 ${found.length}`)
  return found[0].node
}

function advancedToggle(tree) {
  return one(tree, 'data-cl-advanced-toggle')
}

/** 点一下，然后画到稳定。 */
function click(surface, node) {
  const handler = node.props.onClick
  assert.equal(typeof handler, 'function', `${node.type} 上没有 onClick`)
  assert.notEqual(node.props.disabled, true, `点了一个 disabled 的节点：${node.type}`)
  handler()
  return surface.settle()
}

/** 往输入框里敲字（受控输入就是 onChange 带 target.value）。 */
function type(surface, node, value) {
  const handler = node.props.onChange
  assert.equal(typeof handler, 'function', '这个输入没有 onChange')
  assert.notEqual(node.props.disabled, true, '改了一个 disabled 的输入')
  handler({ target: { value } })
  return surface.settle()
}

/** 勾选/取消一个复选框。 */
function check(surface, node, checked) {
  const handler = node.props.onChange
  assert.equal(typeof handler, 'function', '这个复选框没有 onChange')
  handler({ target: { checked } })
  return surface.settle()
}

/** 微任务清空：桥的 mutate 是 async，结果是 Promise.then 里落的。 */
async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

async function save(surface, group) {
  const button = saveButton(surface.tree, group)
  assert.equal(button.props.disabled, false, `分组 ${group} 的保存按钮是 disabled 的，点不动`)
  button.props.onClick()
  await flush()
  return surface.settle()
}

function revert(surface, group) {
  const found = findAll(surface.tree, node => attr(node, 'data-cl-revert') === group)
  assert.equal(found.length, 1, `分组 ${group} 应该正好一个撤销按钮，实际 ${found.length}`)
  return click(surface, found[0].node)
}

/* ------------------------------------------------------------------------- *
 * 3. 宿主桩：configForms 镜像 + locale + slots
 * ------------------------------------------------------------------------- */

/** 可编程的 form：行为（接受/拒绝/抛错/通道缺失）由用例指定。 */
function createForm(options = {}) {
  const calls = []
  const listeners = new Set()
  let snapshot = {
    status: 'ready',
    writable: options.writable !== false,
    revision: options.revision ?? 3,
    value: options.value ?? servedValue(),
  }
  const form = {
    calls,
    /** 'accept' | 'reject' | 'throw' */
    behaviour: options.behaviour ?? 'accept',
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    mutate: async (ops, revision) => {
      calls.push({ ops, revision })
      if (form.behaviour === 'reject') return false
      if (form.behaviour === 'throw') throw new Error(options.message ?? 'revision conflict')
      return true
    },
    /** 宿主把新快照推下来（写成功后的值、或别处改过之后的版本号）。 */
    push(next) {
      snapshot = { ...snapshot, ...next }
      for (const listener of [...listeners]) listener()
    },
    setBehaviour(next) {
      form.behaviour = next
    },
    dropMutate() {
      form.mutate = undefined
    },
  }
  return form
}

/** 服务端快照的值：字段与 lib/config.js 的 Config 同名同义。 */
function servedValue(overrides = {}) {
  return {
    roles: ['user', 'assistant'],
    deskPanel: true,
    memory: true,
    autoOn: true,
    autoOnDirs: ['/srv/ledger'],
    injectFiles: ['/srv/ledger/AGENTS.md'],
    actionGrants: [],
    remote: { enabled: false, url: '', sealMode: 'sealed' },
    categories: [
      { id: 'weight', label: '体重', keywords: ['秤', 'kg'] },
      { id: 'sleep', label: '睡眠', keywords: ['睡', '困'] },
    ],
    persona: 'secretary',
    frameworkVersion: '1.8.0',
    framework: {
      identity: '身份段落',
      authority: '三权交出段落',
      release: '释放权段落',
      prohibitions: '禁项段落',
      nonPunishment: '不罚段落',
      supply: '供给段落',
    },
    detailDoc: 'docs/METHOD.md',
    ...overrides,
  }
}

function interpolate(template, params) {
  return String(template).replace(/\{(\w+)\}/gu, (whole, name) => (
    params !== null && params !== undefined && Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : whole
  ))
}

/** 宿主桩。`form` 为 null 表示镜像没挂上（只读清单的降级路径）。 */
function createCtx(options = {}) {
  const registrations = []
  const dictionaries = []
  const effects = []
  const lang = options.lang ?? 'zh'
  const form = options.form ?? null

  return {
    registrations,
    dictionaries,
    effects,
    get(name) {
      if (name !== 'configForms') return undefined
      if (form === null) return undefined
      return { get: id => (id === 'life-ledger' ? form : null) }
    },
    // 宿主的 effect 是"挂载时跑一次，卸载时执行返回的清理"；这里照做，否则
    // client.js 在 effect 里注册的字典根本不会落地。
    effect(fn, label) {
      const cleanup = fn()
      effects.push({ label, cleanup })
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    locale: {
      register(ns, dictionary) {
        dictionaries.push({ ns, dictionary })
        return () => {}
      },
      bind(ns) {
        const bundle = dictionaries.find(entry => entry.ns === ns)
        return (key, params) => {
          const table = bundle === undefined ? {} : bundle.dictionary[lang] ?? {}
          const template = table[key]
          return template === undefined ? key : interpolate(template, params)
        }
      },
    },
    slots: {
      inject(name, run) {
        assert.equal(typeof name, 'string')
        run()
      },
      register(def, component) {
        registrations.push({ def, component })
        return () => {}
      },
    },
    remote: {
      commands: {
        execute: async () => ({ ok: false, error: { message: 'no session', code: 'no-session' } }),
      },
    },
  }
}

/* ------------------------------------------------------------------------- *
 * 4. 载入浏览器半边
 *
 * client.js 是 `__ModuleLoader__.load({ id, factory })` 的形态：给一个装着 load
 * 的 window，import 一次就能拿到工厂。工厂只 require('react')。
 * ------------------------------------------------------------------------- */

const loaded = []
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      loaded.push(entry)
    },
  },
}
await import('../client.js')

assert.equal(loaded.length, 1, 'client.js 应该注册一个模块')
assert.equal(loaded[0].id, 'life-ledger')
const plugin = loaded[0].factory(name => {
  assert.equal(name, 'react', '浏览器半边只应该 require react')
  return React
})
assert.equal(typeof plugin.apply, 'function')

/** 挂一个设置页：真的走 apply() → slots.register → 组件。 */
function mountPage(options = {}) {
  // 默认给一个可写的镜像；要测"镜像没挂上"就显式传 `form: null`。
  const form = Object.prototype.hasOwnProperty.call(options, 'form') ? options.form : createForm()
  const ctx = createCtx({ ...options, form })
  plugin.apply(ctx)
  const registration = ctx.registrations.find(entry => entry.def.name === 'settings.section')
  assert.ok(registration, '设置页必须注册在 settings.section 上')
  const t = ctx.locale.bind('life-ledger')
  const props = { ...registration.def.inject(), t, mode: options.mode ?? 'section' }
  const surface = createSurface(registration.component, props)
  surface.settle()
  return { ctx, form, t, surface }
}

/** 确认高级区是合上的，然后点开。 */
function openAdvanced(surface) {
  const toggle = advancedToggle(surface.tree)
  assert.equal(toggle.props['aria-expanded'], false, '高级区默认必须是合上的')
  return click(surface, toggle)
}

/* ------------------------------------------------------------------------- *
 * 5. 用例：信息架构
 * ------------------------------------------------------------------------- */

test('页头是 Life Ledger + 设置 + 副标题，内容宽度统一 1000px', () => {
  const { surface, t } = mountPage()
  const header = one(surface.tree, 'data-cl-header')
  assert.equal(text(header).includes(t('section.title')), true)
  assert.equal(text(one(surface.tree, 'data-cl-subtitle')), t('section.subtitle'))
  assert.equal(text(one(surface.tree, 'data-cl-intro')), t('section.intro'))
  assert.equal(surface.tree.props.style.maxWidth, 1000, '内容宽度统一 1000px')
  assert.equal(attr(surface.tree, 'data-cl-settings-page'), 'section')

  // 同一个组件也挂在 Plugins 页的标签里，只换了 mode，页面本身不变。
  const tab = mountPage({ mode: 'tab' })
  assert.equal(attr(tab.surface.tree, 'data-cl-settings-page'), 'tab')
  assert.deepEqual(valuesOf(tab.surface.tree, 'data-cl-group'), valuesOf(surface.tree, 'data-cl-group'))
})

test('四个分组按 基础设置 → 记忆与自动采集 → 安全与数据 → 高级配置 排列，每组都有抬头', () => {
  const { surface, t } = mountPage()
  assert.deepEqual(valuesOf(surface.tree, 'data-cl-group'), ['runtime', 'storage', 'safety', 'advanced'])
  for (const group of ['runtime', 'storage', 'safety']) {
    const section = findAll(surface.tree, node => attr(node, 'data-cl-group') === group)[0].node
    const head = one(section, 'data-cl-group-head')
    assert.ok(head.children.some(child => child.type === 'h3'), `${group} 分组要有标题 h3`)
    assert.equal(text(head).includes(t(`settings.group.${group}`)), true, `${group} 抬头用字典里的分组名`)
    assert.equal(text(head).includes(t(`settings.group.${group}Note`)), true, `${group} 抬头带一句说明`)
  }
})

test('去掉卡片嵌套：行里不再套第二个框，只留分组的分隔线', () => {
  const { surface } = mountPage()
  const nested = findAll(surface.tree, node => attr(node, 'data-cl-card') !== undefined)
    .filter(entry => entry.ancestors.some(ancestor => attr(ancestor, 'data-cl-card') !== undefined))
    .map(entry => attr(entry.node, 'data-cl-card'))
  assert.deepEqual(nested, [], '卡片不该再套卡片')
})

test('行式布局：窄内容行铺进双列网格，块状内容行整行铺开', () => {
  const { surface } = mountPage()
  const wideCards = findAll(surface.tree, node => attr(node, 'data-cl-wide') === 'true').map(entry => attr(entry.node, 'data-cl-card'))
  // 目录清单、注入文件、预授权、远端、数据进出口都是块状内容，整行铺开。
  assert.deepEqual(wideCards, ['autoOnDirs', 'injectFiles', 'grants', 'remote', 'data'])

  // 三个分组的行网格：自己不写内联网格（双列由样式表的 @media 880px 决定）。
  const grids = findAll(surface.tree, node => attr(node, 'data-cl-rows') === 'true').map(entry => entry.node)
  assert.equal(grids.length, 3, '每个分组各有一层行网格')
  for (const grid of grids) assert.equal(grid.props.style, undefined, '行网格自己不写内联网格，交给样式表')
})

/* ------------------------------------------------------------------------- *
 * 6. 用例：每组一条保存栏，没有整页保存
 * ------------------------------------------------------------------------- */

test('保存栏只挂在分组里：每个可见分组一条，页面上没有整页保存按钮', () => {
  const { surface } = mountPage()
  assert.deepEqual(valuesOf(surface.tree, 'data-cl-savebar'), ['runtime', 'storage', 'safety'], '合上的高级区不带保存栏')

  const saves = findAll(surface.tree, node => attr(node, 'data-cl-save') !== undefined)
  assert.equal(saves.length, 3, '保存按钮数必须等于保存栏数')
  for (const entry of saves) {
    const group = attr(entry.node, 'data-cl-save')
    assert.ok(['runtime', 'storage', 'safety', 'advanced'].includes(group), `未知分组 ${group}`)
    const owner = entry.ancestors.find(ancestor => attr(ancestor, 'data-cl-savebar') !== undefined)
    assert.ok(owner !== undefined, `保存按钮 ${group} 不在任何保存栏里`)
    assert.equal(attr(owner, 'data-cl-savebar'), group, '保存按钮必须挂在自己那组的保存栏里')
  }
  // 整页保存的形态：根节点或某个分组节点上带保存动作。
  assert.equal(attr(surface.tree, 'data-cl-save'), undefined)
  for (const group of ['page', 'all', 'settings', '']) {
    assert.equal(findAll(surface.tree, node => attr(node, 'data-cl-save') === group).length, 0, `出现了整页保存 ${group}`)
  }
})

test('打开高级区后多出一条保存栏，四组各一条，仍然只有组内保存', () => {
  const { surface, t } = mountPage()
  openAdvanced(surface)
  assert.deepEqual(valuesOf(surface.tree, 'data-cl-savebar'), ['runtime', 'storage', 'safety', 'advanced'])
  for (const group of ['runtime', 'storage', 'safety', 'advanced']) {
    assert.equal(saveButton(surface.tree, group).props.disabled, true, `${group} 没草稿时保存按钮该是 disabled`)
    assert.equal(text(statusOf(surface.tree, group)), t('group.clean'), `${group} 初始是「已是最新」`)
    assert.equal(attr(statusOf(surface.tree, group), 'data-cl-tone'), 'muted')
  }
})

/* ------------------------------------------------------------------------- *
 * 7. 用例：分组独立保存与撤销
 * ------------------------------------------------------------------------- */

test('一组有草稿不影响别组：只脏自己那一条，别组仍在「已是最新」', () => {
  const { surface, t } = mountPage()
  const tree = click(surface, findSwitch(surface.tree, 'deskPanel'))
  assert.equal(text(statusOf(tree, 'runtime')), t('group.dirty'))
  assert.equal(text(statusOf(tree, 'storage')), t('group.clean'))
  assert.equal(text(statusOf(tree, 'safety')), t('group.clean'))
  assert.equal(saveButton(tree, 'runtime').props.disabled, false, '脏了就能存')
  assert.equal(saveButton(tree, 'storage').props.disabled, true, '别组没草稿，按钮不该亮')
})

test('保存只提交本组字段，并把本轮快照的 revision 一起交上去', async () => {
  const form = createForm({ revision: 11 })
  const { surface, t } = mountPage({ form })
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  const tree = await save(surface, 'runtime')

  assert.equal(form.calls.length, 1, '只该有一次写入')
  assert.deepEqual(form.calls[0].ops, [{ op: 'set', path: ['deskPanel'], value: false }], '一点不带别组的值')
  assert.equal(form.calls[0].revision, 11, 'revision 必须是这一页画出来的那一版')
  assert.equal(text(statusOf(tree, 'runtime')), t('saved'))
  assert.equal(attr(statusOf(tree, 'runtime'), 'data-cl-tone'), 'success')
  assert.equal(saveButton(tree, 'runtime').props.disabled, true, '成功后草稿清了，按钮回到 disabled')
})

test('两组各有草稿时各存各的，互不吞并', async () => {
  const form = createForm()
  const { surface, t } = mountPage({ form })
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  click(surface, findSwitch(surface.tree, 'memory'))

  await save(surface, 'runtime')
  assert.equal(form.calls.length, 1)
  assert.deepEqual(form.calls[0].ops.map(op => op.path.join('.')), ['deskPanel'])
  assert.equal(text(statusOf(surface.tree, 'storage')), t('group.dirty'), '别组的草稿不能被一次保存带走')

  await save(surface, 'storage')
  assert.equal(form.calls.length, 2)
  assert.deepEqual(form.calls[1].ops.map(op => op.path.join('.')), ['memory'])
  assert.equal(form.calls[1].revision, 3)
})

test('两组同时脏着、先存后一组：提交里不许夹带前一组还没存的草稿', async () => {
  const form = createForm()
  const { surface, t } = mountPage({ form })
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  click(surface, findSwitch(surface.tree, 'memory'))

  // 反过来先存 storage：runtime 的草稿这时还在，串组会立刻露出来。
  await save(surface, 'storage')
  assert.deepEqual(form.calls[0].ops.map(op => op.path.join('.')), ['memory'], 'storage 只带自己的字段')
  assert.equal(text(statusOf(surface.tree, 'runtime')), t('group.dirty'), 'runtime 的草稿还在自己那组')

  await save(surface, 'runtime')
  assert.deepEqual(form.calls[1].ops.map(op => op.path.join('.')), ['deskPanel'])
})

test('撤销只清本组草稿，别组照旧脏着', () => {
  const { surface, t } = mountPage()
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  click(surface, findSwitch(surface.tree, 'memory'))
  assert.equal(text(statusOf(surface.tree, 'storage')), t('group.dirty'))

  const tree = revert(surface, 'storage')
  assert.equal(text(statusOf(tree, 'storage')), t('group.clean'), '撤销后这一组回到已是最新')
  assert.equal(saveButton(tree, 'storage').props.disabled, true)
  assert.equal(text(statusOf(tree, 'runtime')), t('group.dirty'), 'runtime 的草稿不能跟着被撤掉')
  assert.equal(saveButton(tree, 'runtime').props.disabled, false)
})

test('撤销也清掉上一次的失败文案：状态回到这一组自己的判断', async () => {
  const form = createForm({ behaviour: 'reject' })
  const { surface, t } = mountPage({ form })
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  const failed = await save(surface, 'runtime')
  assert.notEqual(text(statusOf(failed, 'runtime')), t('group.dirty'), '失败后显示的是拒绝句')

  const tree = revert(surface, 'runtime')
  assert.equal(text(statusOf(tree, 'runtime')), t('group.clean'), '撤销之后不该还挂着上一条错误')
})

/* ------------------------------------------------------------------------- *
 * 8. 用例：非法输入只提示，不提交
 * ------------------------------------------------------------------------- */

test('roles 清空：不进写入通道，只报字段名', async () => {
  const form = createForm()
  const { surface, t } = mountPage({ form })
  check(surface, findField(surface.tree, 'roles.user'), false)
  const tree = check(surface, findField(surface.tree, 'roles.assistant'), false)
  assert.equal(text(statusOf(tree, 'runtime')), t('group.dirty'), '只是脏了，还没提交')

  const after = await save(surface, 'runtime')
  assert.equal(form.calls.length, 0, '非法输入不该发出任何一次写入')
  assert.equal(text(statusOf(after, 'runtime')), t('invalid', { fields: 'roles' }))
  assert.equal(attr(statusOf(after, 'runtime'), 'data-cl-tone'), 'error')
  assert.equal(saveButton(after, 'runtime').props.disabled, false, '草稿还在，用户能改完再存')
})

test('目录清单里出现相对路径：整组不提交，报 autoOnDirs', async () => {
  const form = createForm()
  const { surface, t } = mountPage({ form })
  const tree = type(surface, findField(surface.tree, 'autoOnDirs.0'), 'relative/dir')
  assert.equal(text(statusOf(tree, 'storage')), t('group.dirty'))

  const after = await save(surface, 'storage')
  assert.equal(form.calls.length, 0, '坏路径不许被送去 Host 换一个更含糊的拒绝')
  assert.equal(text(statusOf(after, 'storage')), t('invalid', { fields: 'autoOnDirs' }))
})

test('注入文件出现相对路径：同样拦在本地，报 injectFiles', async () => {
  const form = createForm()
  const { surface, t } = mountPage({ form })
  type(surface, findField(surface.tree, 'injectFiles.0'), 'AGENTS.md')
  const after = await save(surface, 'storage')
  assert.equal(form.calls.length, 0)
  assert.equal(text(statusOf(after, 'storage')), t('invalid', { fields: 'injectFiles' }))
})

test('高级区：版本号不是三段式、框架段空白、Persona 为空，三种都拦在本地', async () => {
  const form = createForm()
  const { surface, t } = mountPage({ form })
  openAdvanced(surface)

  type(surface, findField(surface.tree, 'frameworkVersion'), 'v2')
  let tree = await save(surface, 'advanced')
  assert.equal(form.calls.length, 0, '坏版本号不许提交')
  assert.equal(text(statusOf(tree, 'advanced')), t('invalid', { fields: 'frameworkVersion' }))

  revert(surface, 'advanced')
  type(surface, findField(surface.tree, 'framework.identity'), '   ')
  tree = await save(surface, 'advanced')
  assert.equal(form.calls.length, 0, '空白框架段不许提交')
  assert.equal(text(statusOf(tree, 'advanced')), t('invalid', { fields: 'framework.identity' }))

  revert(surface, 'advanced')
  type(surface, findField(surface.tree, 'persona'), '')
  tree = await save(surface, 'advanced')
  assert.equal(form.calls.length, 0, '空 Persona 不许提交')
  assert.equal(text(statusOf(tree, 'advanced')), t('invalid', { fields: 'persona' }))
})

test('合法的高级改动写本组的路径：关键词按逗号切开，索引段是字符串', async () => {
  const form = createForm()
  const { surface } = mountPage({ form })
  openAdvanced(surface)
  type(surface, findField(surface.tree, 'categories.0.keywords'), '秤, kg, 体重')
  type(surface, findField(surface.tree, 'frameworkVersion'), '1.9.0')
  await save(surface, 'advanced')

  assert.equal(form.calls.length, 1)
  assert.deepEqual(form.calls[0].ops, [
    { op: 'set', path: ['categories', '0', 'keywords'], value: ['秤', 'kg', '体重'] },
    { op: 'set', path: ['frameworkVersion'], value: '1.9.0' },
  ])
})

/* ------------------------------------------------------------------------- *
 * 9. 用例：Host 拒绝、版本冲突、通道与抛错
 * ------------------------------------------------------------------------- */

test('Host 拒了这次的写入：草稿留着，文案给码与字段名，还点明版本冲突这条路', async () => {
  const form = createForm({ behaviour: 'reject' })
  const { surface, t } = mountPage({ form })
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  const tree = await save(surface, 'runtime')

  const sentence = text(statusOf(tree, 'runtime'))
  assert.equal(sentence, t('rejected', { code: 'rejected', fields: 'deskPanel' }))
  assert.equal(attr(statusOf(tree, 'runtime'), 'data-cl-tone'), 'error')
  assert.equal(sentence.includes('版本冲突'), true, '拒绝句要提到这一页读到的版本可能已被别处改过')
  assert.equal(sentence.includes('rejected'), true, '拒绝码要能照着念')
  assert.equal(saveButton(tree, 'runtime').props.disabled, false, '写没落下去，草稿必须还在')
})

test('写成功后把新快照推下来：下一次保存带的是新 revision', async () => {
  const form = createForm({ revision: 5 })
  const { surface } = mountPage({ form })
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  await save(surface, 'runtime')
  assert.equal(form.calls[0].revision, 5)

  // 宿主把值真的改了，版本号往前走一格。
  form.push({ revision: 6, value: servedValue({ deskPanel: false }) })
  surface.settle()
  // 换一个字段再存一次：这回提交的基线必须是 6，不是 5。
  click(surface, findSwitch(surface.tree, 'memory'))
  await save(surface, 'storage')
  assert.equal(form.calls.length, 2)
  assert.equal(form.calls[1].revision, 6, '新快照之后不能用旧 revision 去写')
})

test('写入抛错：显示 threw 码与宿主原话，不吞成一句"失败"', async () => {
  const form = createForm({ behaviour: 'throw', message: 'stale revision 3 -> 7' })
  const { surface, t } = mountPage({ form })
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  const tree = await save(surface, 'runtime')

  const sentence = text(statusOf(tree, 'runtime'))
  assert.equal(sentence, t('saveFailed', { code: 'mutate-threw', reason: 'stale revision 3 -> 7' }))
  assert.equal(sentence.includes('stale revision 3 -> 7'), true, '宿主的话要原样带出来')
  assert.equal(sentence.includes('mutate-threw'), true, '抛错与"Host 拒了"必须是两个码')
  assert.equal(sentence.includes('rejected'), false)
})

test('通道缺失（镜像在、mutate 没了）：报 form-unavailable，不假装保存成功', async () => {
  const form = createForm()
  const { surface, t } = mountPage({ form })
  form.dropMutate()
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  const tree = await save(surface, 'runtime')

  assert.equal(text(statusOf(tree, 'runtime')), t('unavailable', { code: 'form-unavailable' }))
  assert.equal(form.calls.length, 0)
})

test('镜像整块没挂上：页面降级成只读清单，一个保存栏都没有', () => {
  const { surface, t } = mountPage({ form: null })
  assert.equal(allOf(surface.tree, 'data-cl-savebar').length, 0, '没有镜像就没有写入，连按钮都不该出现')
  assert.equal(allOf(surface.tree, 'data-cl-save').length, 0)
  const mirror = findAll(surface.tree, node => attr(node, 'data-cl-group') === 'mirror')
  assert.equal(mirror.length, 1, '要有一段说明为什么只能看')
  const body = text(mirror[0].node)
  assert.equal(body.includes(t('form.unavailable')), true)
  assert.equal(body.includes(t('form.unavailableWhy')), true)
  assert.equal(body.includes('life-ledger'), true, '骨架里点明改哪一行 config')
})

test('只读 profile：能看不能改，按钮与输入全 disabled，仍然没有整页保存', () => {
  const { surface } = mountPage({ form: createForm({ writable: false }) })
  assert.equal(allOf(surface.tree, 'data-cl-savebar').length, 0, '不可写时不留保存栏')
  const switches = allOf(surface.tree, 'data-cl-switch')
  assert.ok(switches.length > 0)
  for (const node of switches) assert.equal(node.props.disabled, true)
  for (const node of allOf(surface.tree, 'data-cl-remove')) assert.equal(node.props.disabled, true)
})

/* ------------------------------------------------------------------------- *
 * 10. 用例：高级区默认合上
 * ------------------------------------------------------------------------- */

test('高级区默认合上：不画字段、不带保存栏，但风险提示常驻', () => {
  const { surface, t } = mountPage()
  const toggle = advancedToggle(surface.tree)
  assert.equal(toggle.props['aria-expanded'], false)
  assert.equal(toggle.props['aria-controls'], 'll-advanced-body')
  assert.equal(text(toggle).includes(t('advanced.title')), true)
  assert.equal(findAll(surface.tree, node => attr(node, 'data-cl-field') === 'persona').length, 0, '合上时不画 Persona')
  assert.equal(findAll(surface.tree, node => attr(node, 'data-cl-field') === 'framework.identity').length, 0)
  assert.equal(findAll(surface.tree, node => attr(node, 'id') === 'll-advanced-body').length, 0)
  assert.equal(saveBars(surface.tree, 'advanced').length, 0, '没有展开也没有草稿时不该有保存栏')
  assert.equal(text(one(surface.tree, 'data-cl-advanced-warning')), t('advanced.warning'), '风险提示不跟着折叠')
})

test('展开后画字段与保存栏，再合上又收干净', () => {
  const { surface } = mountPage()
  const opened = openAdvanced(surface)
  assert.equal(advancedToggle(opened).props['aria-expanded'], true)
  for (const field of ['persona', 'frameworkVersion', 'categories.0.keywords', 'framework.identity', 'detailDoc']) {
    assert.equal(findAll(opened, node => attr(node, 'data-cl-field') === field).length, 1, `展开后应有 ${field}`)
  }
  assert.equal(saveBars(opened, 'advanced').length, 1)

  const closed = click(surface, advancedToggle(opened))
  assert.equal(advancedToggle(closed).props['aria-expanded'], false)
  assert.equal(findAll(closed, node => attr(node, 'data-cl-field') === 'persona').length, 0)
  assert.equal(saveBars(closed, 'advanced').length, 0)
})

test('合上但还有草稿：字段收起来，保存栏留着（否则草稿既看不见也存不掉）', async () => {
  const form = createForm()
  const { surface, t } = mountPage({ form })
  openAdvanced(surface)
  type(surface, findField(surface.tree, 'frameworkVersion'), '1.9.1')
  const closed = click(surface, advancedToggle(surface.tree))

  assert.equal(findAll(closed, node => attr(node, 'data-cl-field') === 'frameworkVersion').length, 0, '字段仍然收起')
  assert.equal(saveBars(closed, 'advanced').length, 1, '有草稿时保存栏必须还在')
  assert.equal(text(statusOf(closed, 'advanced')), t('group.dirty'))

  const saved = await save(surface, 'advanced')
  assert.deepEqual(form.calls[0].ops, [{ op: 'set', path: ['frameworkVersion'], value: '1.9.1' }])
  // 存完、草稿清空、区还合着：这一组的保存栏随之收走，不再占位。
  assert.equal(saveBars(saved, 'advanced').length, 0)
})

test('删除一个空的高级草稿不把分组永远顶在「有未保存的改动」上', async () => {
  const form = createForm()
  const { surface, t } = mountPage({ form })
  openAdvanced(surface)
  // 把版本号改成原值：组包结果为空，草稿按组清掉，状态回到已是最新。
  type(surface, findField(surface.tree, 'frameworkVersion'), '1.8.0')
  assert.equal(text(statusOf(surface.tree, 'advanced')), t('group.dirty'))
  const tree = await save(surface, 'advanced')
  assert.equal(form.calls.length, 0, '改回原值不该发一条空写入')
  assert.equal(text(statusOf(tree, 'advanced')), t('group.clean'))
})

/* ------------------------------------------------------------------------- *
 * 11. 用例：只读行与远端默认关闭
 * ------------------------------------------------------------------------- */

test('会话开关不摆假开关：只读标签 + 命令原文', () => {
  const { surface, t } = mountPage()
  const readonly = one(surface.tree, 'data-cl-readonly')
  assert.equal(text(readonly).includes(t('row.readonly')), true)
  assert.equal(text(readonly).includes('/life-ledger on | off | status'), true)
  assert.equal(findAll(readonly, node => attr(node, 'data-cl-switch') !== undefined).length, 0, '只读行里不该有能拨的开关')
})

test('远端默认关着：行内常驻提示；打开后提示消失，字段仍在', () => {
  const { surface, t } = mountPage()
  const notices = () => findAll(surface.tree, node => text(node) === t('remote.offNotice')).length
  assert.equal(notices(), 1, '关着的时候要有一句"现在什么都不往外发"')

  const opened = click(surface, findSwitch(surface.tree, 'remote.enabled'))
  assert.equal(findAll(opened, node => text(node) === t('remote.offNotice')).length, 0, '打开后不该还挂着那句')
  assert.equal(findAll(opened, node => attr(node, 'data-cl-field') === 'remote.url').length, 1)
  assert.equal(findAll(opened, node => attr(node, 'data-cl-field') === 'remote.sealMode').length, 1)
})

test('数据进出口只列命令，不摆没验过的下载按钮', () => {
  const { surface, t } = mountPage()
  const card = findAll(surface.tree, node => attr(node, 'data-cl-card') === 'data')[0].node
  const body = text(card)
  for (const command of ['export', 'import', 'audit', 'search']) {
    assert.equal(body.includes(`/life-ledger ${command}`), true, `数据区要列出 ${command}`)
  }
  assert.equal(body.includes(t('data.note')), true)
  assert.equal(findAll(card, node => node.type === 'button').length, 0, '这一块没有按钮')
})

/* ------------------------------------------------------------------------- *
 * 12. 用例：locale 中英对齐
 * ------------------------------------------------------------------------- */

test('locale：中英字典键完全对齐，四个分组名与说明都在，且各说各的语言', () => {
  const { ctx } = mountPage()
  assert.equal(ctx.dictionaries.length, 1, '只注册一份字典')
  assert.equal(ctx.dictionaries[0].ns, 'life-ledger')
  const dictionaries = ctx.dictionaries[0].dictionary
  const zh = Object.keys(dictionaries.zh).sort()
  const en = Object.keys(dictionaries.en).sort()
  assert.deepEqual(en, zh, '中英键必须一一对应，多一个少一个都是漏翻')

  for (const key of zh) {
    assert.equal(String(dictionaries.zh[key]).trim() === '', false, `zh 的 ${key} 是空的`)
    assert.equal(String(dictionaries.en[key]).trim() === '', false, `en 的 ${key} 是空的`)
  }
  for (const group of ['runtime', 'storage', 'safety']) {
    assert.ok(zh.includes(`settings.group.${group}`), `缺 settings.group.${group}`)
    assert.ok(zh.includes(`settings.group.${group}Note`), `缺 settings.group.${group}Note`)
    assert.notEqual(dictionaries.zh[`settings.group.${group}`], dictionaries.en[`settings.group.${group}`])
  }
  for (const key of ['advanced.title', 'advanced.warning', 'group.dirty', 'group.clean', 'saved', 'writing', 'invalid', 'rejected', 'saveFailed', 'unavailable']) {
    assert.ok(zh.includes(key), `缺 ${key}`)
  }
  // 旧的数据分组键随信息架构一起退场，不许留一条只挂在字典里的死文案。
  const dead = zh.filter(key => key.startsWith('settings.group.')
    && !/^settings\.group\.(runtime|storage|safety)(Note)?$/u.test(key))
  assert.deepEqual(dead, [])
})

test('locale 文件：en/zh 的键路径一一对应，标题与描述各写各的', () => {
  const en = JSON.parse(readFileSync(new URL('locale/en.json', ROOT), 'utf8'))
  const zh = JSON.parse(readFileSync(new URL('locale/zh.json', ROOT), 'utf8'))
  const paths = (node, prefix = '') => {
    if (node === null || typeof node !== 'object') return [prefix]
    return Object.keys(node).sort().flatMap(key => paths(node[key], prefix === '' ? key : `${prefix}.${key}`))
  }
  assert.deepEqual(paths(en), paths(zh), '两份 locale 的键路径必须一致')
  assert.notEqual(en.meta.title, zh.meta.title)
  assert.notEqual(en.meta.description, zh.meta.description)
  assert.ok(String(zh.meta.description).includes('设置'), '中文描述要按新口径讲设置页')
})

test('两种语言都画得出来：结构一致，文案各是各的', () => {
  const zh = mountPage({ lang: 'zh' })
  const en = mountPage({ lang: 'en' })
  const groups = tree => valuesOf(tree, 'data-cl-group')
  assert.deepEqual(groups(en.surface.tree), groups(zh.surface.tree))
  assert.equal(text(one(en.surface.tree, 'data-cl-subtitle')), 'Settings')
  assert.equal(text(one(zh.surface.tree, 'data-cl-subtitle')), '设置')
  assert.notEqual(en.t('settings.group.runtime'), zh.t('settings.group.runtime'))
  assert.notEqual(en.t('advanced.title'), zh.t('advanced.title'))
})

/* ------------------------------------------------------------------------- *
 * 13. 用例：技术边界——后端协议未动
 * ------------------------------------------------------------------------- */

test('边界：生命周期与工具名没动（开关仍在会话日志里，agent 没有翻转工具）', async () => {
  const host = await import('../index.js')
  assert.deepEqual(host.inject, ['tools', 'systemPrompt', 'sessionProjections', 'agents'])
  assert.equal(typeof host.apply, 'function')
  assert.equal(host.TASK_TOOL_NAME, 'life_ledger_task')
  assert.equal(host.GOAL_TOOL_NAME, 'life_ledger_goal')
  assert.equal(host.COGNITION_TOOL_NAME, 'life_ledger_cognition')
  assert.deepEqual([...host.TASK_ACTIONS], ['register', 'complete', 'amend', 'list'])
  assert.equal(COMMAND_NAME, 'life-ledger')
  assert.equal(TOOL_NAME, 'life_ledger')
  assert.equal(PROJECTION_KEY, 'lifeLedger', '投影键就是页面读的那一个')
  assert.equal(STATE_VERSION, 6, '折叠状态版本变了就说明记录形状变了')
})

test('边界：存储协议没动（域、表、版本）', () => {
  assert.equal(MEMORY_DOMAIN, 'life_ledger_memory')
  assert.equal(MEMORY_DOMAIN_VERSION, 1)
  assert.deepEqual([TABLE_FACTS, TABLE_PROFILE, TABLE_VERSIONS], ['facts', 'profile', 'versions'])
  assert.equal(TASKS_DOMAIN_NAME, 'life_ledger_tasks')
  assert.equal(TASKS_DOMAIN_VERSION, 1)
  assert.equal(TABLE_TASKS, 'tasks')
  assert.equal(VERDICT_DOMAIN, 'life_ledger_verdicts')
  assert.equal(TABLE_VERDICTS, 'verdicts')
  assert.deepEqual([...CASE_TYPES], ['lazy', 'fake', 'late'])
  assert.equal(GOALS_DOMAIN_NAME, 'life_ledger_goals')
  assert.equal(TABLE_GOALS, 'goals')
})

test('边界：默认值 Schema 与字段表没动', () => {
  assert.deepEqual(CONFIG_FIELDS, [
    'categories', 'summaryChars', 'maxRecords', 'roles',
    'routine', 'weightTarget', 'releaseLimit', 'detailDoc', 'persona', 'framework',
    'frameworkVersion', 'classifyModel', 'extractMode', 'extractTimeoutMs', 'memory', 'autoOn', 'autoOnDirs',
    'injectFiles', 'deskPanel', 'actionGrants', 'remote',
  ])

  assert.equal(DEFAULTS.summaryChars, 120)
  assert.equal(DEFAULTS.maxRecords, 800)
  assert.deepEqual(DEFAULTS.roles, ['user', 'assistant'])
  assert.deepEqual(DEFAULTS.routine, { wakeBaseline: '07:00', sleepBaseline: '23:30' })
  assert.deepEqual(DEFAULTS.weightTarget, { targetKg: 60, toleranceKg: 1 })
  assert.deepEqual(DEFAULTS.releaseLimit, { windowDays: 30, maxReleases: 4 })
  assert.equal(DEFAULTS.detailDoc, 'docs/METHOD.md')
  assert.equal(DEFAULTS.classifyModel, '')
  assert.equal(DEFAULTS.extractMode, 'keyword', '模型抽取默认仍关着')
  assert.equal(DEFAULTS.extractTimeoutMs, 10000)
  assert.equal(DEFAULTS.memory, true)
  assert.equal(DEFAULTS.autoOn, true)
  assert.deepEqual(DEFAULTS.autoOnDirs, [])
  assert.deepEqual(DEFAULTS.injectFiles, [])
  assert.equal(DEFAULTS.deskPanel, true)
  assert.deepEqual(DEFAULTS.actionGrants, [])
  assert.deepEqual(DEFAULTS.remote, {
    enabled: false,
    url: '',
    timeoutMs: 1200,
    queueLimit: 200,
    sealMode: 'sealed',
    keyPath: '~/.dsh/life-ledger/remote.key',
  })

  const resolved = resolveConfig({})
  for (const [key, value] of Object.entries(DEFAULTS)) {
    assert.deepEqual(resolved[key], value, `resolveConfig({}).${key} 与 DEFAULTS 不一致`)
  }
  assert.equal(resolveConfig({ deskPanel: false }).deskPanel, false, '页面上那个开关写的就是同一份 Schema')
  assert.equal(resolveConfig({ remote: { enabled: true } }).remote.enabled, true)
  assert.equal(resolveConfig({ remote: { enabled: true } }).remote.sealMode, 'sealed', '远端开关不该动别的默认')
})

test('边界：字段语义没变——页面能写的路径全在 Config 字段表里，写进去的就是原字段', async () => {
  const form = createForm()
  const { surface } = mountPage({ form })

  // 四组各动一次，把页面所有能写的路径都收集起来。
  click(surface, findSwitch(surface.tree, 'deskPanel'))
  await save(surface, 'runtime')

  click(surface, findSwitch(surface.tree, 'memory'))
  type(surface, findField(surface.tree, 'autoOnDirs.0'), '/srv/ledger-two')
  type(surface, findField(surface.tree, 'injectFiles.0'), '/srv/ledger/user.md')
  await save(surface, 'storage')

  click(surface, findSwitch(surface.tree, 'remote.enabled'))
  click(surface, findAll(surface.tree, node => attr(node, 'data-cl-add') === 'actionGrants')[0].node)
  type(surface, findField(surface.tree, 'actionGrants.0'), 'run')
  type(surface, findField(surface.tree, 'remote.url'), 'http://127.0.0.1:8000')
  type(surface, findField(surface.tree, 'remote.sealMode'), 'plain')
  await save(surface, 'safety')

  openAdvanced(surface)
  type(surface, findField(surface.tree, 'categories.1.keywords'), '困')
  type(surface, findField(surface.tree, 'persona'), 'ledger-dom')
  type(surface, findField(surface.tree, 'framework.identity'), '换了个开头')
  await save(surface, 'advanced')

  assert.equal(form.calls.length, 4, '四组各一次，没有任何一次被合并成整页保存')
  const written = form.calls.flatMap(call => call.ops.map(op => op.path))
  assert.ok(written.length >= 9, `路径太少（${written.length}），组包可能漏了字段`)

  for (const path of written) {
    assert.ok(CONFIG_FIELDS.includes(path[0]), `页面写了 Config 里没有的字段：${path.join('.')}`)
    for (const segment of path) {
      assert.equal(typeof segment, 'string', `路径段必须是字符串（typert 的 path 是 string[]）：${path.join('.')}`)
    }
    assert.ok(path.length >= 1 && path.length <= 3, `路径深度异常：${path.join('.')}`)
  }

  const tops = new Set(written.map(path => path[0]))
  for (const key of ['deskPanel', 'memory', 'autoOnDirs', 'injectFiles', 'remote', 'actionGrants', 'categories', 'persona', 'framework']) {
    assert.ok(tops.has(key), `这一轮没写到 ${key}，页面可能漏渲染了它的控件`)
  }
  assert.equal(written.filter(path => path[0] === 'remote').every(path => path.length === 2), true, 'remote 只写叶子')

  // 语义：布尔写布尔、清单写数组、枚举写字符串。
  const byPath = new Map(form.calls.flatMap(call => call.ops).map(op => [op.path.join('.'), op.value]))
  assert.equal(byPath.get('deskPanel'), false)
  assert.equal(byPath.get('memory'), false)
  assert.equal(byPath.get('remote.enabled'), true)
  assert.equal(byPath.get('remote.sealMode'), 'plain')
  assert.equal(byPath.get('remote.url'), 'http://127.0.0.1:8000')
  assert.equal(byPath.get('persona'), 'ledger-dom')
  assert.deepEqual(byPath.get('autoOnDirs'), ['/srv/ledger-two'])
  assert.deepEqual(byPath.get('injectFiles'), ['/srv/ledger/user.md'])
  assert.deepEqual(byPath.get('actionGrants'), ['run'])
  assert.deepEqual(byPath.get('categories.1.keywords'), ['困'])
  assert.equal(byPath.get('framework.identity'), '换了个开头')
})
