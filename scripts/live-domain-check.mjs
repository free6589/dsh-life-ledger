/**
 * 真实后端验收：把四个域装进真实的 storageDomain 栈里跑一遍。
 *
 * `npm test` 全程跑在 stub 上——stub 只实现 `entries()`，`list()` 都没有。stub 绿是
 * 必要条件，不充分：它证明不了 schema 会被真实后端接受、记录真的落盘、关掉再打开
 * 还在、坏文件不会炸掉整个库。这个脚本验的就是这四件事。
 *
 * 用的是 DSH 自己挂载的那套 `DomainFacility` + `JsonStorageBackend`，在临时根目录里
 * 开域——不碰 live `~/.dsh`，不启动、不重启任何进程，跑完把临时目录删掉。
 *
 * 不放进 `npm test`：它需要 DSH 安装，且路径每台机器不同。
 *
 *   DSH_NODE_MODULES=<dsh>/node_modules npm run check:live
 *
 * 拿 DSH 安装路径：`readlink -f "$(which dsh)"` 再拼 `/node_modules`。
 *
 * 退出码：0 = 全过；1 = 有断言不成立；未设 DSH_NODE_MODULES 时打印跳过并以 0 退出
 * （与私有仓库的同名脚本一致——CI 没有 DSH 安装，不能因此变红）。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const packages = process.env.DSH_NODE_MODULES
if (packages === undefined || packages === '') {
  console.log('skipped: set DSH_NODE_MODULES=<dsh>/node_modules to run the real-backend check')
  process.exit(0)
}

/** 按安装路径导入一个 DSH 包。 */
async function load(name) {
  return import(pathToFileURL(join(packages, name, 'lib', 'index.js')).href)
}

const { JsonStorageBackend } = await load('@deepseek-ai/dsh-storage-json')
const { DomainFacility } = await load('@deepseek-ai/dsh-storage-domain')

const memory = await import('../lib/memory.js')
const goals = await import('../lib/goals.js')
const tasks = await import('../lib/tasks.js')
const verdicts = await import('../lib/verdicts.js')

const NOW = new Date('2026-06-01T00:00:00.000Z')
const AT = NOW.toISOString()

let passed = 0
let failed = 0

/**
 * 跑一条断言，失败不中断——一次跑完看到全部问题，比红一条改一条快。
 *
 * @param {string} title - 断言名（报告里原样打印）。
 * @param {() => Promise<void>} body
 */
async function check(title, body) {
  try {
    await body()
    passed += 1
    console.log(`  ok   ${title}`)
  } catch (error) {
    failed += 1
    console.log(`  FAIL ${title}`)
    console.log(`       ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 打开一个域；调用方负责 close。 */
async function openDomain(facility, spec) {
  return facility.open(spec)
}

/**
 * 读一张表的全部值。
 *
 * 真实 domain 的 table 只有 `get` / `entries` / `put` / `update`，**没有 `list`**。
 * 测试 stub 也只实现 `entries()`——所以 stubs 绿不代表真实栈能用，这一条就是
 * 这个脚本存在的理由之一。
 *
 * @param {object} table
 * @returns {object[]}
 */
function readAll(table) {
  return [...table.entries()].map(([, value]) => value)
}

const root = await mkdtemp(join(tmpdir(), 'life-ledger-live-'))
console.log(`临时根目录：${root}`)
console.log(`DSH 依赖：${packages}`)

try {
  // 构造方式照抄宿主挂载的那一份：backend 按名字进 Map，facility 用配置里的
  // backend 名取。传 `{ backend }` 或省略 ctx 都会在 openspec 那一步炸
  // （`Cannot read properties of undefined (reading 'routes')`）——因为
  // DomainFacility 的签名是 (ctx, config)，config 里读 `routes`。
  const backend = new JsonStorageBackend(root)
  const logs = []
  const facility = new DomainFacility({
    storage: { backend: new Map([['json', backend]]) },
    logger: {
      info(message) { logs.push(`info: ${message}`) },
      warn(message) { logs.push(`warn: ${message}`) },
      error(message) { logs.push(`error: ${message}`) },
    },
  }, { backend: 'json' })

  /* ---------------------------------------------------------------- *
   * 1. 四份 domain 声明都被真实栈接受
   * ---------------------------------------------------------------- */

  const specs = [
    ['memory', memory.DOMAIN_SPEC, memory.DOMAIN_NAME],
    ['goals', goals.DOMAIN_SPEC, goals.GOALS_DOMAIN_NAME],
    ['tasks', tasks.TASKS_DOMAIN_SPEC, tasks.TASKS_DOMAIN_NAME],
    ['verdicts', verdicts.DOMAIN_SPEC, verdicts.DOMAIN_NAME],
  ]

  for (const [label, spec, name] of specs) {
    await check(`${label} 域被真实栈接受（${name}）`, async () => {
      const domain = await openDomain(facility, spec)
      assert.equal(typeof domain.table, 'function', 'open 后必须拿得到 table()')
      await domain.close()
    })
  }

  /* ---------------------------------------------------------------- *
   * 2. 记录真的落盘：<root>/<domain>/<table>/<key>.json
   * ---------------------------------------------------------------- */

  const factRows = [1, 2, 3].map(seq =>
    memory.factOf('session-live-0001', {
      seq,
      time: new Date(NOW.getTime() - seq * 3600000).toISOString(),
      category: 'weight',
      subtype: 'weigh',
      role: 'user',
      fields: { valueKg: 70 - seq },
      summary: `第 ${seq} 条称重`,
    }, '1.7.1'))

  await check('memory 域：三条事实落成三个文件', async () => {
    const domain = await openDomain(facility, memory.DOMAIN_SPEC)
    const table = domain.table(memory.TABLE_FACTS)
    for (const fact of factRows) {
      await table.put(memory.factKey(fact.sessionId, fact.seq), fact)
    }
    await domain.close()

    const dir = join(root, memory.DOMAIN_NAME, memory.TABLE_FACTS)
    const files = (await readdir(dir)).filter(name => name.endsWith('.json'))
    assert.equal(files.length, 3, `落盘文件数应为 3，实际 ${files.length}`)
  })

  /* ---------------------------------------------------------------- *
   * 3. 关掉再打开：读回来还是原来那几条（真的持久）
   * ---------------------------------------------------------------- */

  await check('memory 域：关掉重开后读得回原记录', async () => {
    const domain = await openDomain(facility, memory.DOMAIN_SPEC)
    const rows = readAll(domain.table(memory.TABLE_FACTS))
    await domain.close()
    assert.equal(rows.length, 3, `重开后应读到 3 条，实际 ${rows.length}`)
    const ids = new Set(rows.map(row => row.id))
    for (const fact of factRows) {
      assert.equal(ids.has(fact.id), true, `重开后丢了 ${fact.id}`)
    }
  })

  /* ---------------------------------------------------------------- *
   * 4. 坏文档被挪走，其余照读
   * ---------------------------------------------------------------- */

  await check('memory 域：坏文档被挪走，好记录照读', async () => {
    const dir = join(root, memory.DOMAIN_NAME, memory.TABLE_FACTS)
    const files = (await readdir(dir)).filter(name => name.endsWith('.json')).sort()
    assert.ok(files.length >= 1, '前置条件：得先有文件')
    // 把第一个文件写成不符合 schema 的内容（缺 id / 生命周期非法）。
    await writeFile(join(dir, files[0]), JSON.stringify({ nonsense: true }), 'utf8')

    const domain = await openDomain(facility, memory.DOMAIN_SPEC)
    const rows = readAll(domain.table(memory.TABLE_FACTS))
    await domain.close()

    // 坏的那条不在结果里，好的那些还在。
    assert.equal(rows.length, 2, `坏记录该被跳过，应读到 2 条，实际 ${rows.length}`)
    for (const row of rows) {
      assert.equal(typeof row.id, 'string', '读回来的每条都得是合法事实')
    }
  })

  /* ---------------------------------------------------------------- *
   * 5. goals 域：建 → 结项 → 重开，状态还在
   * ---------------------------------------------------------------- */

  await check('goals 域：结项状态跨 close/open 保留', async () => {
    const spec = goals.DOMAIN_SPEC
    const domain = await openDomain(facility, spec)
    const registered = goals.registerGoal([], {
      sessionId: 'session-live-0001',
      seq: 1,
      title: '减到 65 公斤',
      growthLine: 'body',
    }, { now: AT })
    const goal = registered.records[0]
    await domain.table(goals.TABLE_GOALS).put(goals.goalKey(goal.goalId), goal)
    await domain.close()

    // 重开、结项、再关。
    const again = await openDomain(facility, spec)
    const readBack = readAll(again.table(goals.TABLE_GOALS))
    assert.equal(readBack.length, 1, '重开后应读到一条目标')
    assert.equal(readBack[0].status, 'active')

    const achieved = goals.achieveGoal(readBack, readBack[0].goalId, { at: AT })
    await again.table(goals.TABLE_GOALS).put(goals.goalKey(achieved.goal.goalId), achieved.goal)
    await again.close()

    // 第三次打开：结项状态在。
    const third = await openDomain(facility, spec)
    const final = readAll(third.table(goals.TABLE_GOALS))
    await third.close()
    assert.equal(final[0].status, 'achieved', '结项状态没落盘')
  })

  /* ---------------------------------------------------------------- *
   * 6. tasks 域：依赖阻塞落盘后仍然成立
   * ---------------------------------------------------------------- */

  await check('tasks 域：阻塞关系跨 close/open 保留', async () => {
    const spec = tasks.TASKS_DOMAIN_SPEC
    const domain = await openDomain(facility, spec)
    const first = tasks.register([], {
      sessionId: 'session-live-0001',
      seq: 1,
      taskContent: '先做的事',
      issuedAt: AT,
      deadline: null,
    }).task
    const second = tasks.register([first], {
      sessionId: 'session-live-0001',
      seq: 2,
      taskContent: '被挡的事',
      issuedAt: AT,
      deadline: null,
      dependsOn: [first.taskId],
    }).task

    const table = domain.table(tasks.TABLE_TASKS)
    await table.put(tasks.taskKey(first.taskId), first)
    await table.put(tasks.taskKey(second.taskId), second)
    await domain.close()

    const again = await openDomain(facility, spec)
    const rows = readAll(again.table(tasks.TABLE_TASKS))
    await again.close()
    assert.equal(rows.length, 2)
    // blockersOf 返回的是**卡住它的依赖 id**（不是上游任务对象）。
    const blocked = tasks.blockersOf(rows.find(row => row.taskId === second.taskId), rows)
    assert.equal(blocked.length, 1, '重开后阻塞关系丢了')
    assert.equal(blocked[0], first.taskId, '卡住的是上游那条')
    // 上游没完成就还是卡着；上游完成了就该放行。
    const done = rows.map(row => (row.taskId === first.taskId ? { ...row, status: 'completed' } : row))
    assert.equal(tasks.blockersOf(done.find(row => row.taskId === second.taskId), done).length, 0, '上游完成后该放行')
  })

  /* ---------------------------------------------------------------- *
   * 7. verdicts 域：裁决卡落盘、按类型召回
   * ---------------------------------------------------------------- */

  await check('verdicts 域：裁决卡落盘并按类型召回', async () => {
    const spec = verdicts.DOMAIN_SPEC
    const domain = await openDomain(facility, spec)
    const card = verdicts.verdictOf({
      caseType: 'lazy',
      reason: '说好练三组，只练了一组。',
      punishment: '记一笔，明天补。',
      ruleReference: null,
      sourceEventRef: { sessionId: 'session-live-0001', seq: 7 },
    }, { now: () => NOW })
    // 裁决卡的键就是它自己的 verdictId（见 lib/verdicts.js 的 store.record）。
    await domain.table(verdicts.TABLE_VERDICTS).put(card.verdictId, card)
    await domain.close()

    const again = await openDomain(facility, spec)
    const rows = readAll(again.table(verdicts.TABLE_VERDICTS))
    await again.close()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].caseType, 'lazy')
  })

  /* ---------------------------------------------------------------- *
   * 8. profile 表：单值表（current.json），读回来是同一份
   * ---------------------------------------------------------------- */

  await check('memory 域：profile 单值表读回同一份', async () => {
    const domain = await openDomain(facility, memory.DOMAIN_SPEC)
    // 手搓的 profile 会被 schema 拒（字段不全），重开就读不回——所以用真实的
    // 派生函数产出，这也顺便验了「派生 → 落盘 → 重开」这条完整链路。
    const { deriveProfile } = await import('../lib/profile.js')
    const { resolveConfig } = await import('../lib/config.js')
    const profile = deriveProfile(factRows, resolveConfig({}), NOW)
    await domain.table(memory.TABLE_PROFILE).put(memory.PROFILE_KEY, profile)
    await domain.close()

    const again = await openDomain(facility, memory.DOMAIN_SPEC)
    const readBack = again.table(memory.TABLE_PROFILE).get(memory.PROFILE_KEY)
    await again.close()
    assert.equal(readBack?.frameworkVersion, profile.frameworkVersion, '重开后 profile 丢了')
    assert.equal(readBack?.weight?.latestKg, profile.weight.latestKg)
  })

  /* ---------------------------------------------------------------- *
   * 9. 域版本不符：拒绝打开而不是静默用旧布局
   * ---------------------------------------------------------------- */

  await check('域版本不符：不静默复用旧数据', async () => {
    // 用一个**全新的** facility：同名域在同一个 facility 里不能重复开，
    // "already open" 不是我们要验的东西。新 facility 指着同一个磁盘根目录，
    // 所以旧数据还在——这正是要验的场景。
    const freshBackend = new JsonStorageBackend(root)
    const fresh = new DomainFacility({
      storage: { backend: new Map([['json', freshBackend]]) },
      logger: { info() {}, warn() {}, error() {} },
    }, { backend: 'json' })
    const bumpSpec = { ...memory.DOMAIN_SPEC, version: memory.DOMAIN_SPEC.version + 99 }

    let threw = false
    let domain = null
    try {
      domain = await openDomain(fresh, bumpSpec)
    } catch {
      threw = true
    }
    // 两种实现都算过：抛（拒绝）或者开一个空的新域（不复用旧布局）。
    // 不许的是：版本不符却把旧布局的行端上来。
    if (!threw) {
      const rows = (() => { try { return readAll(domain.table(memory.TABLE_FACTS)) } catch { return [] } })()
      assert.equal(rows.length, 0, '版本不符却读到了旧布局的数据')
      await domain.close()
    }
    await fresh.closeAll()
  })
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log('')
console.log(`${passed} passed / ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)