/**
 * Persona presets.
 *
 * A persona is the injected framing, not the data model: it supplies the six
 * framework parts the section quotes (identity, authority, release,
 * prohibitions, nonPunishment, supply), the six labels those parts are rendered
 * under, and the words the profile line uses for the quota state.
 *
 * The default is `secretary` — a neutral ledger secretary with no master/pet
 * roles. `ledger-dom` is the original ownership framing and is only ever used
 * when a deployment selects it explicitly (persona: 'ledger-dom').
 *
 * Presets live in `personas/*.json` so a deployment can copy one, edit the
 * text, and point `config.persona` at the copy without touching code. The
 * loader is synchronous and runs once at import time; a missing or malformed
 * preset fails loudly here rather than surfacing as a blank section later.
 *
 * @module life-ledger/persona
 */

import{   readFileSync } from 'node:fs'

/** Preset files, in declaration order. The first one is the default. */
const PRESET_FILES = ['secretary', 'ledger-dom']

/** The six framework parts every persona must define. */
export const FRAMEWORK_KEYS = Object.freeze([
  'identity', 'authority', 'release', 'prohibitions', 'nonPunishment', 'supply',
])

/** The six section labels, in the same order. */
export const LABEL_KEYS = FRAMEWORK_KEYS

/** The quota-state words the profile line renders. */
export const TERM_KEYS = Object.freeze(['release', 'held', 'released', 'none', 'last', 'limit'])

function loadPreset(id) {
  const file = 'personas/' + id + '.json'
  let raw
  try {
    raw = JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'))
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : cause
    throw new Error('life-ledger persona: cannot load ' + file + ' (' + detail + ')')
  }
  if (raw.id !== id) {
    throw new Error('life-ledger persona: ' + file + ' declares id "' + raw.id + '"')
  }
  if (typeof raw.name !== 'string' || raw.name.trim() === '') {
    throw new Error('life-ledger persona: ' + file + ' needs a name')
  }
  for (const group of ['framework', 'labels', 'terms']) {
    const value = raw[group]
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('life-ledger persona: ' + file + ' needs a ' + group + ' object')
    }
    const keys = group === 'terms' ? TERM_KEYS : FRAMEWORK_KEYS
    for (const key of keys) {
      if (typeof value[key] !== 'string' || value[key].trim() === '') {
        throw new Error('life-ledger persona: ' + file + ' is missing ' + group + '.' + key)
      }
    }
  }
  return Object.freeze({
    id,
    name: raw.name,
    description: typeof raw.description === 'string' ? raw.description : '',
    heading: typeof raw.heading === 'string' && raw.heading.trim() !== '' ? raw.heading : '台账（本会话已开启）',
    labels: Object.freeze({ ...raw.labels }),
    terms: Object.freeze({ ...raw.terms }),
    framework: Object.freeze({ ...raw.framework }),
  })
}

/** Every preset, keyed by id. */
export const PERSONAS = Object.freeze(
  Object.fromEntries(PRESET_FILES.map(id => [id, loadPreset(id)])),
)

/** Valid config.persona values, in declaration order. */
export const PERSONA_IDS = Object.freeze(PRESET_FILES.slice())

/** The preset a deployment gets when it does not name one. */
export const DEFAULT_PERSONA = PERSONA_IDS[0]

/**
 * Resolve a persona id, falling back to the default for unknown values.
 *
 * Config validation rejects an unknown id before it reaches this function; the
 * fallback exists so a stale stored id still renders a section instead of
 * throwing inside prompt assembly.
 *
 * @param{ unknown} id
 * @returns{ object} the preset record.
 */
export function resolvePersona(id) {
  const key = typeof id === 'string' ? id : ''
  return PERSONAS[key] ?? PERSONAS[DEFAULT_PERSONA]
}

/** Section labels for a persona id. */
export function labelsOf(id) {
  return resolvePersona(id).labels
}

/** Profile-line words for a persona id. */
export function termsOf(id) {
  return resolvePersona(id).terms
}
