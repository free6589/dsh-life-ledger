/**
 * Public entry for life-ledger.
 *
 * The engine is a set of pure modules: classify a message (`taxonomy`), fold a
 * session into a projection (`fold`), derive a conclusions-only profile
 * (`profile`), and render the injected framework for a persona (`section` +
 * `persona`). Persistence and host wiring are deliberately not here — see the
 * README's roadmap.
 *
 * Consumers can import a namespace to avoid name collisions, or the small set
 * of convenience exports at the bottom.
 *
 * @module life-ledger
 */

export * as taxonomy from './taxonomy.js'
export * as fold from './fold.js'
export * as profile from './profile.js'
export * as section from './section.js'
export * as config from './config.js'
export * as persona from './persona.js'
export * as json from './json.js'
export * as tasks from './tasks.js'
export * as goals from './goals.js'
export * as verdicts from './verdicts.js'

// Convenience re-exports for the common path.
export{  FRAMEWORK_VERSION, SUBTYPES, subtypeLabel } from './taxonomy.js'
export{  classify, classifyRecordText } from './fold.js'
export{  deriveProfile, profileLines } from './profile.js'
export{  renderSection } from './section.js'
export{  DEFAULT_FRAMEWORK, DEFAULTS, resolveConfig } from './config.js'
export{  DEFAULT_PERSONA, PERSONAS, PERSONA_IDS, resolvePersona } from './persona.js'

import { classifyRecordText as classifyWithConfig } from './fold.js'
import { resolveConfig as resolveWithDefaults } from './config.js'

/**
 * Classify one message, materializing the default config when none is given.
 * @param{ string} text
 * @param{ object} [config]
 */
export function classifyMessage(text, config) {
  return classifyWithConfig(text, config ?? resolveWithDefaults())
}
