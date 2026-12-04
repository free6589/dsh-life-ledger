#!/usr/bin/env node
/**
 * life-ledger CLI — a thin shell over the pure engine.
 *
 *   life-ledger classify "<text>" [--persona id]
 *   life-ledger profile [--persona id]      (records as a JSON array on stdin)
 *   life-ledger section [--persona id]
 *   life-ledger personas
 *
 * No storage, no network: classify a line, derive a profile from records you
 * pipe in, or print the injected section for a persona.
 */

import{  readFileSync } from 'node:fs'
import{  classifyRecordText } from '../lib/fold.js'
import{  deriveProfile, profileLines } from '../lib/profile.js'
import{  renderSection } from '../lib/section.js'
import{  resolveConfig } from '../lib/config.js'
import{  PERSONAS, PERSONA_IDS, termsOf } from '../lib/persona.js'
import{  deriveCognitions, renderCognitionBlock } from '../lib/cognition.js'
import{  discoverCandidates, renderActionBlock } from '../lib/action.js'
import{  findConflicts, importFacts, reconcileRows } from '../lib/facts.js'

function usage() {
  return [
    'life-ledger — a personal life ledger (pure engine CLI)',
    '',
    'Usage:',
    '  life-ledger classify "<text>" [--persona id]   classify one message to JSON',
    '  life-ledger profile [--persona id]             derive a profile from JSON records on stdin',
    '  life-ledger section [--persona id]             print the injected section for an empty ledger',
    '  life-ledger personas                           list persona presets',
    '  life-ledger cognize                            derive cognitions from JSON facts on stdin',
    '  life-ledger actions                            propose actions from JSON facts on stdin',
    '  life-ledger validate-import                    check a JSON fact array on stdin (what import would keep/skip)',
    '  life-ledger reconcile                          diff two fact arrays on stdin ({mine, theirs} — same id, different content)',
    '',
    'Persona ids: ' + PERSONA_IDS.join(', '),
  ].join('\n')
}

function argOf(argv, name) {
  const at = argv.indexOf(name)
  return at >= 0 ? argv[at + 1] : undefined
}

function configFor(argv) {
  const persona = argOf(argv, '--persona')
  const opts = persona === undefined ? {} :{  persona }
  return resolveConfig(opts)
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function main(argv) {
  const command = argv[0]
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    return usage()
  }
  if (command === 'personas') {
    return PERSONA_IDS.map(id => {
      const preset = PERSONAS[id]
      return id + '\t' + preset.name + '\t' + (id === PERSONA_IDS[0] ? '(default)' : preset.description)
    }).join('\n')
  }
  const config = configFor(argv)
  if (command === 'classify') {
    const text = argv[1]
    if (text === undefined || text.startsWith('--')) {
      throw new Error('classify needs a text argument: life-ledger classify "<text>"')
    }
    return JSON.stringify(classifyRecordText(text, config), null, 2)
  }
  if (command === 'section') {
    return renderSection(config,{  active: true, records: [] })
  }
  if (command === 'cognize') {
    const raw = readStdin().trim()
    const facts = raw === '' ? [] : JSON.parse(raw)
    if (!Array.isArray(facts)) throw new Error('cognize expects a JSON array of facts on stdin')
    // 认知是事实的函数：改一条事实就该重算一次，所以不进库、每次现算。
    const items = deriveCognitions(facts, { now: new Date(), conflicts: findConflicts(facts) })
    return items.length === 0 ? '(没有能从这批事实里得出的认知)' : renderCognitionBlock(items)
  }
  if (command === 'actions') {
    const raw = readStdin().trim()
    const facts = raw === '' ? [] : JSON.parse(raw)
    if (!Array.isArray(facts)) throw new Error('actions expects a JSON array of facts on stdin')
    const items = deriveCognitions(facts, { now: new Date(), conflicts: findConflicts(facts) })
    const candidates = discoverCandidates({ cognitions: items, tasks: [], now: new Date() })
    return candidates.length === 0 ? '(没有值得提出的行动)' : renderActionBlock(candidates)
  }
  if (command === 'validate-import') {
    const raw = readStdin().trim()
    if (raw === '') throw new Error('validate-import expects a JSON array of facts on stdin')
    let incoming
    try {
      incoming = JSON.parse(raw)
    } catch {
      throw new Error('validate-import: stdin 不是合法 JSON')
    }
    if (!Array.isArray(incoming)) throw new Error('validate-import expects a JSON array of facts on stdin')
    // CLI 无存储，对着空库验：能验 schema 与批内重复，验不了"库里有没有"。
    // 库里有没有那一关，贴进 /life-ledger import 时宿主会再验一遍。
    const { kept, skipped, remapped } = importFacts([], incoming)
    const lines = [`共 ${incoming.length} 条：能要 ${kept.length} 条，跳过 ${skipped.length} 条，换槽 ${remapped.length} 条（对空库，宿主还会再拦已在库的）。`]
    for (const skip of skipped.slice(0, 20)) {
      lines.push(`- 跳过 ${skip.id}：${skip.reason}`)
    }
    if (skipped.length > 20) lines.push(`……还有 ${skipped.length - 20} 条跳过。`)
    for (const move of remapped.slice(0, 20)) {
      lines.push(`- 换槽 ${move.id}：seq ${move.fromSeq} → ${move.toSeq}`)
    }
    return lines.join('\n')
  }
  if (command === 'reconcile') {
    const raw = readStdin().trim()
    if (raw === '') throw new Error('reconcile expects {mine: [...], theirs: [...]} on stdin')
    let sides
    try {
      sides = JSON.parse(raw)
    } catch {
      throw new Error('reconcile: stdin 不是合法 JSON')
    }
    if (sides === null || typeof sides !== 'object' || Array.isArray(sides)) {
      throw new Error('reconcile expects {mine: [...], theirs: [...]} on stdin')
    }
    const { identical, conflicts, onlyMine, onlyTheirs, skipped } = reconcileRows(sides.mine, sides.theirs)
    const lines = [`共 ${identical.length + conflicts.length} 对同 id：一致 ${identical.length} 对，分歧 ${conflicts.length} 对（只我有 ${onlyMine.length} 条，只对方有 ${onlyTheirs.length} 条${skipped > 0 ? `，跳过非对象 ${skipped} 行` : ''}）。`]
    // 值太长截断看：对账看的是"哪里不一样"，全文用 export 看。
    const show = value => {
      const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
      return text.length > 120 ? text.slice(0, 120) + '……' : text
    }
    for (const conflict of conflicts.slice(0, 20)) {
      lines.push(`分歧 ${conflict.id}：`)
      for (const diff of conflict.diffs.slice(0, 10)) {
        lines.push(`  ~ ${diff.path}: ${show(diff.mine)} → ${show(diff.theirs)}`)
      }
      if (conflict.diffs.length > 10) lines.push(`  ……还有 ${conflict.diffs.length - 10} 处分歧`)
    }
    if (conflicts.length > 20) lines.push(`……还有 ${conflicts.length - 20} 对分歧没摆。`)
    lines.push('机器只摆事实，不替你选：看完手动留一边，重导。')
    return lines.join('\n')
  }
  if (command === 'profile') {
    const raw = readStdin().trim()
    const records = raw === '' ? [] : JSON.parse(raw)
    if (!Array.isArray(records)) throw new Error('profile expects a JSON array of records on stdin')
    // 措辞跟着 persona 走：选了主从预设，画像那几行的用词也得换，不能只换注入段。
    return profileLines(deriveProfile(records, config), { terms: termsOf(config.persona) }).join('\n')
  }
  throw new Error('unknown command: ' + command + '\n\n' + usage())
}

try {
  process.stdout.write(main(process.argv.slice(2)) + '\n')
} catch (error) {
  process.stderr.write('life-ledger: ' + (error instanceof Error ? error.message : String(error)) + '\n')
  process.exit(1)
}
