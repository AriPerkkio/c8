'use strict'

/**
 * Whether synchronous module.registerHooks() can be used together with
 * asynchronous module.register() hooks, e.g. tsx. Older versions crash with
 * ERR_METHOD_NOT_IMPLEMENTED. Verified on 22.23.2 and 24.11.1, known to fail
 * on 22.22.0.
 *
 * @param {string} [version] Node.js version, defaults to current one
 * @return {boolean}
 */
function supportsMixedModuleHooks (version = process.versions.node) {
  if (typeof require('module').registerHooks !== 'function') return false

  const [major, minor, patch] = version.split('.').map(Number)
  if (major === 22) return minor > 23 || (minor === 23 && patch >= 2)
  if (major === 24) return minor > 11 || (minor === 11 && patch >= 1)
  return major > 24
}

module.exports = { supportsMixedModuleHooks }
