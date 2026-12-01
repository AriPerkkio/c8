const { readFile } = require('fs/promises')
const { extname } = require('path')
const { pathToFileURL } = require('url')
const { parse } = require('acorn')
const debuglog = require('util').debuglog('c8')

const MODULE_EXTENSIONS = ['.mjs', '.mts']
const COMMONJS_EXTENSIONS = ['.cjs', '.cts']
const TYPESCRIPT_EXTENSIONS = ['.ts', '.mts', '.cts']

let astV8ToIstanbul

/**
 * Converts a V8 script coverage into Istanbul coverage map data, using
 * ast-v8-to-istanbul.
 *
 * @param {object} options
 * @param {string} options.path absolute path of the executed file.
 * @param {object} options.scriptCov V8 ScriptCoverage of the executed file.
 * @param {object} [options.sourceMap] source map of the executed file.
 * @param {number[]} [options.lineLengths] line lengths of the executed code,
 *   as recorded in Node.js' source-map-cache.
 * @param {string[]} [options.capturedSources] code of the file captured at
 *   runtime by lib/capture.cjs, when it differed from file system.
 * @param {number} [options.wrapperLength] length of the execution wrapper.
 * @param {(filename: string) => boolean} [options.excludePath] return true
 *   to exclude a (remapped) file from the results.
 * @return {Promise<object>} Istanbul CoverageMapData.
 */
async function convert ({ path, scriptCov, sourceMap, lineLengths, capturedSources, wrapperLength, excludePath }) {
  if (!astV8ToIstanbul) {
    // ast-v8-to-istanbul is published as ESM only.
    astV8ToIstanbul = await import('ast-v8-to-istanbul')
  }

  const loaded = await resolveExecutedCode({ path, lineLengths, capturedSources })

  const data = await astV8ToIstanbul.convert({
    code: loaded.code,
    ast: parseCode(loaded.code, path),
    // A source map from Node's source-map-cache takes precedence. Otherwise
    // ast-v8-to-istanbul looks up the sourceMappingURL comment of the code.
    sourceMap: sourceMap || loaded.sourceMap,
    wrapperLength: wrapperLength || 0,
    ignoreNode,
    coverage: {
      url: pathToFileURL(path).href,
      functions: fitEmptyReport(scriptCov.functions, loaded.code)
    }
  })

  if (excludePath) {
    for (const filename of Object.keys(data)) {
      if (excludePath(filename)) {
        delete data[filename]
      }
    }
  }

  return data
}

const ESBUILD_HELPER = /^__(defProp|name)\d*$/

/**
 * Ignores helpers that transpilers inject into the code, which would otherwise
 * show up in coverage of the original sources:
 *
 * - esbuild's keepNames, enabled by tsx:
 *   var __defProp = Object.defineProperty;
 *   var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
 *   __name(fn, "fn");
 */
function ignoreNode (node, type) {
  if (type !== 'statement') return

  if (
    node.type === 'VariableDeclarator' &&
    node.id.type === 'Identifier' &&
    ESBUILD_HELPER.test(node.id.name)
  ) {
    return 'ignore-this-and-nested-nodes'
  }

  if (
    node.type === 'ExpressionStatement' &&
    node.expression.type === 'CallExpression' &&
    node.expression.callee.type === 'Identifier' &&
    ESBUILD_HELPER.test(node.expression.callee.name)
  ) {
    return 'ignore-this-and-nested-nodes'
  }
}

class SourceNotFoundError extends Error {
  constructor (path) {
    super(`Unable to find the code that was executed for ${path}`)
    this.name = 'SourceNotFoundError'
    this.path = path
  }
}

/**
 * Finds the code that V8 executed for the given file: either the file on file
 * system, or code captured at runtime when the file was transpiled.
 *
 * When Node.js has recorded line lengths of the executed code, the candidate
 * must match them. This catches files that were transpiled at runtime
 * without being captured, which would produce incorrect coverage.
 *
 * @return {Promise<{ code: string, sourceMap?: object }>}
 */
async function resolveExecutedCode ({ path, lineLengths, capturedSources = [] }) {
  let onDisk
  try {
    onDisk = await readFile(path, 'utf8')
  } catch (err) {
    if (capturedSources.length === 0) throw err
  }

  const candidates = [
    ...capturedSources.map(code => () => ({ code })),
    ...(onDisk === undefined ? [] : [() => ({ code: onDisk }), () => loadCode(onDisk, path)])
  ]

  if (!lineLengths) {
    // Without line lengths there is nothing to verify against. Captured code
    // exists only if the file was transpiled, so it is preferred.
    return capturedSources.length ? candidates[0]() : loadCode(onDisk, path)
  }

  for (const candidate of candidates) {
    let loaded
    try {
      loaded = candidate()
    } catch (err) {
      debuglog(`${err.stack}`)
      continue
    }
    if (hasLineLengths(loaded.code, lineLengths)) return loaded
  }

  throw new SourceNotFoundError(path)
}

/**
 * Matches Node.js' getLineLengths() of lib/internal/source_map/source_map_cache.js
 */
function hasLineLengths (code, lineLengths) {
  const lines = code.split(/\n|\u2028|\u2029/)
  return lines.length === lineLengths.length &&
    lines.every((line, index) => line.length === lineLengths[index])
}

/**
 * Returns the JavaScript that V8 executed for the given file. TypeScript
 * files are run through Node's type stripping, which replaces type
 * annotations with whitespace so that offsets of V8 coverage still match.
 *
 * @param {string} code contents of the file on file system.
 * @param {string} path path of the file.
 * @return {{ code: string, sourceMap?: object }}
 */
function loadCode (code, path) {
  if (!TYPESCRIPT_EXTENSIONS.includes(extname(path))) {
    return { code }
  }

  const { stripTypeScriptTypes } = require('module')
  if (typeof stripTypeScriptTypes !== 'function') {
    throw new Error(`Cannot process TypeScript file ${path}: module.stripTypeScriptTypes() requires Node.js 22.13 or newer.`)
  }

  return withoutExperimentalWarning(() => {
    try {
      return { code: stripTypeScriptTypes(code) }
    } catch (err) {
      if (err.code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') throw err

      // Enums, namespaces etc. require code generation. The inline source map
      // maps the generated code back to the original TypeScript file.
      const transformed = stripTypeScriptTypes(code, {
        mode: 'transform',
        sourceMap: true,
        sourceUrl: pathToFileURL(path).href
      })
      return { code: transformed, sourceMap: readInlineSourceMap(transformed, path) }
    }
  })
}

/**
 * Parses the code into an ESTree compatible AST. Module goal is tried first,
 * as most of modern JavaScript is valid in it, with fallback to script goal
 * for sloppy mode code and CommonJS top-level returns.
 *
 * @param {string} code
 * @param {string} path
 * @return {object} ESTree Program
 */
function parseCode (code, path) {
  const ext = extname(path)
  const options = { ecmaVersion: 'latest', allowHashBang: true }
  const parseModule = () => parse(code, { ...options, sourceType: 'module' })
  const parseScript = () => parse(code, {
    ...options,
    sourceType: 'script',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true
  })

  if (MODULE_EXTENSIONS.includes(ext)) return parseModule()
  if (COMMONJS_EXTENSIONS.includes(ext)) return parseScript()

  try {
    return parseModule()
  } catch (moduleError) {
    try {
      return parseScript()
    } catch {
      throw moduleError
    }
  }
}

/**
 * Empty reports created for --all are sized by the file on file system.
 * When the executed code differs in size, e.g. because of TypeScript
 * transforms, stretch the empty range to cover all of it.
 */
function fitEmptyReport (functions, code) {
  if (
    functions.length === 1 &&
    functions[0].functionName === '(empty-report)' &&
    functions[0].ranges.length === 1
  ) {
    return [{
      ...functions[0],
      ranges: [{ ...functions[0].ranges[0], endOffset: Math.max(code.length, functions[0].ranges[0].endOffset) }]
    }]
  }
  return functions
}

const INLINE_SOURCE_MAP = /\/\/# sourceMappingURL=data:application\/json;base64,(\S+)\s*$/

function readInlineSourceMap (code, path) {
  const match = code.match(INLINE_SOURCE_MAP)
  if (!match) return undefined

  const sourceMap = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'))
  // Node.js leaves sources empty unless sourceUrl is supported.
  sourceMap.sources = sourceMap.sources.map(source => source || pathToFileURL(path).href)
  return sourceMap
}

function withoutExperimentalWarning (fn) {
  const emitWarning = process.emitWarning
  process.emitWarning = function (warning, ...args) {
    const type = typeof args[0] === 'object' ? args[0] && args[0].type : args[0]
    if (type === 'ExperimentalWarning') return
    return emitWarning.call(process, warning, ...args)
  }
  try {
    return fn()
  } finally {
    process.emitWarning = emitWarning
  }
}

module.exports = { convert, SourceNotFoundError }
