'use strict'

/*
 * Preloaded into processes started by c8 (via NODE_OPTIONS="--require ...").
 *
 * V8 reports coverage offsets against the code it actually executed. When a
 * runtime transpiler (ts-node, tsx, @babel/register, ...) transforms a module,
 * that code never touches the file system and Node.js' source-map-cache keeps
 * only its line lengths. This preload captures the executed code so that the
 * report can map V8 coverage on top of its AST.
 *
 * Code is captured from two places:
 * - Module.prototype._compile: every CommonJS module ends up here, after
 *   require.extensions based transforms (ts-node, pirates, ...) have run.
 * - module.registerHooks() load hook: registered lazily when the entry point
 *   is resolved, so that it runs after all --import'ed loaders and becomes the
 *   outermost hook of the chain. It sees the final code of ES modules.
 *
 * Only code that differs from the file on file system is written.
 */

const { createHash } = require('crypto')
const { mkdirSync, readFileSync, writeFileSync } = require('fs')
const Module = require('module')
const { join } = require('path')
const { fileURLToPath } = require('url')
const { supportsMixedModuleHooks } = require('./node-features')

// Keep in sync with lib/report.js
const CAPTURED_SOURCES_DIRECTORY = 'c8-sources'
const INSTALLED = Symbol.for('c8.capture-sources')

function install () {
  if (globalThis[INSTALLED]) return
  globalThis[INSTALLED] = true

  // Coverage of this process is written to the directory it was started with,
  // even if NODE_V8_COVERAGE is changed later on.
  const coverageDirectory = process.env.NODE_V8_COVERAGE
  if (!coverageDirectory) return

  const outputDirectory = join(coverageDirectory, CAPTURED_SOURCES_DIRECTORY)
  const seen = new Set()

  function capture (filename, source) {
    try {
      if (typeof source !== 'string') {
        if (source == null) return
        source = Buffer.from(source).toString('utf8')
      }

      const hash = createHash('sha1').update(filename).update('\0').update(source).digest('hex')
      if (seen.has(hash)) return
      seen.add(hash)

      if (readFileSync(filename, 'utf8') === source) return

      mkdirSync(outputDirectory, { recursive: true })
      writeFileSync(join(outputDirectory, `${hash}.json`), JSON.stringify({ path: filename, source }))
    } catch {
      // File is not on file system or the directory is not writable, nothing
      // we can do about it. Coverage of the file is reported as before.
    }
  }

  const compile = Module.prototype._compile
  Module.prototype._compile = function (content, filename, ...rest) {
    capture(filename, content)
    return compile.call(this, content, filename, ...rest)
  }

  // Older Node.js versions crash when synchronous hooks are used together with
  // asynchronous module.register() hooks, e.g. tsx. Deregistering the hooks
  // does not help, so don't use them at all.
  if (!supportsMixedModuleHooks()) return

  let loadHookRegistered = false
  Module.registerHooks({
    resolve (specifier, context, nextResolve) {
      if (!loadHookRegistered && context.parentURL === undefined) {
        loadHookRegistered = true
        Module.registerHooks({
          load (url, context, nextLoad) {
            const result = nextLoad(url, context)
            if (url.startsWith('file:') && result.source != null) {
              capture(fileURLToPath(url), result.source)
            }
            return result
          }
        })
      }
      return nextResolve(specifier, context)
    }
  })
}

install()
