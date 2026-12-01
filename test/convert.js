/* global describe, before, it */

const { mkdirSync, mkdtempSync, writeFileSync } = require('fs')
const { tmpdir } = require('os')
const { resolve } = require('path')
const { stripTypeScriptTypes } = require('module')
const { convert, SourceNotFoundError } = require('../lib/convert')
const Report = require('../lib/report')

require('chai').should()

// Outside of the repository, so that --all tests don't pick these files up
const directory = mkdtempSync(resolve(tmpdir(), 'c8-convert-'))

function writeFixture (name, code) {
  const path = resolve(directory, name)
  writeFileSync(path, code)
  return path
}

function coverAll (code, count = 1) {
  return [{
    functionName: '',
    ranges: [{ startOffset: 0, endOffset: code.length, count }],
    isBlockCoverage: true
  }]
}

function lineLengths (code) {
  return code.split('\n').map(line => line.length)
}

describe('convert', () => {
  it('parses sloppy mode scripts', async () => {
    const code = 'with (Math) {\n  max(1, 2)\n}\n'
    const path = writeFixture('sloppy.js', code)

    const data = await convert({ path, scriptCov: { functions: coverAll(code) } })

    Object.keys(data[path].statementMap).length.should.equal(2)
  })

  it('parses CommonJS files with top-level return', async () => {
    const code = 'if (process.env.NEVER) return\nmodule.exports = 1\n'
    const path = writeFixture('top-level-return.cjs', code)

    const data = await convert({ path, scriptCov: { functions: coverAll(code) } })

    Object.keys(data[path].statementMap).length.should.equal(3)
  })

  it('rejects files that cannot be parsed', async () => {
    const path = writeFixture('invalid.js', 'const = ;\n')

    let error
    await convert({ path, scriptCov: { functions: coverAll('const = ;\n') } }).catch(err => { error = err })

    error.should.be.instanceOf(SyntaxError)
  })

  it('uses captured code when it matches the executed line lengths', async () => {
    const onDisk = 'export const value: number = 1\n'
    const executed = '"use strict";\nexports.value = 1;\nfunction helper () { return 2 }\n'
    const path = writeFixture('transpiled.ts', onDisk)

    const data = await convert({
      path,
      scriptCov: { functions: coverAll(executed) },
      lineLengths: lineLengths(executed),
      capturedSources: [executed]
    })

    Object.values(data[path].fnMap).map(fn => fn.name).should.deep.equal(['helper'])
  })

  it('throws SourceNotFoundError when no code matches the executed line lengths', async () => {
    const path = writeFixture('not-captured.js', 'module.exports = 1\n')

    let error
    await convert({
      path,
      scriptCov: { functions: coverAll('module.exports = 1\n') },
      lineLengths: [5, 10, 0]
    }).catch(err => { error = err })

    error.should.be.instanceOf(SourceNotFoundError)
    error.path.should.equal(path)
  })

  it('ignores helpers that esbuild injects with keepNames', async () => {
    const code = [
      'var __defProp = Object.defineProperty;',
      'var __name = (target, value) => __defProp(target, "name", { value, configurable: true });',
      'function sum (a, b) { return a + b }',
      '__name(sum, "sum");',
      ''
    ].join('\n')
    const path = writeFixture('esbuild.mjs', code)

    const data = await convert({ path, scriptCov: { functions: coverAll(code) } })

    Object.values(data[path].fnMap).map(fn => fn.name).should.deep.equal(['sum'])
    Object.keys(data[path].statementMap).length.should.equal(1)
  })

  it('ignores lines with counted ignore next hints', async () => {
    const code = [
      'function run () {',
      '  /* c8 ignore next 2 */',
      '  first()',
      '  second()',
      '  third()',
      '}',
      ''
    ].join('\n')
    const path = writeFixture('ignore-next-count.js', code)

    const data = await convert({ path, scriptCov: { functions: coverAll(code, 0) } })

    Object.values(data[path].statementMap).map(statement => statement.start.line).should.deep.equal([5])
  })

  it('excludes remapped files with excludePath', async () => {
    const code = 'module.exports = 1\n'
    const path = writeFixture('excluded.js', code)

    const data = await convert({
      path,
      scriptCov: { functions: coverAll(code) },
      excludePath: (filename) => filename === path
    })

    data.should.deep.equal({})
  })

  describe('TypeScript', function () {
    before(function () {
      if (!stripTypeScriptTypes) this.skip()
    })

    it('strips types of TypeScript files', async () => {
      const code = 'interface Options { verbose: boolean }\nexport function log (options: Options): void {\n  console.log(options)\n}\n'
      const path = writeFixture('strip.ts', code)

      const data = await convert({ path, scriptCov: { functions: coverAll(code, 0) } })

      Object.values(data[path].fnMap).map(fn => fn.name).should.deep.equal(['log'])
      data[path].statementMap['0'].start.line.should.equal(3)
    })

    it('skips TypeScript that cannot be parsed when looking for the executed code', async () => {
      const code = 'const value: = 1\n'
      const path = writeFixture('invalid.ts', code)

      let error
      await convert({
        path,
        scriptCov: { functions: coverAll(code) },
        lineLengths: [1, 2, 3]
      }).catch(err => { error = err })

      error.should.be.instanceOf(SourceNotFoundError)
    })

    it('transforms TypeScript syntax that cannot be stripped', async () => {
      const code = 'export enum Direction {\n  Up,\n  Down\n}\nexport function move (): Direction {\n  return Direction.Up\n}\n'
      const path = writeFixture('enum.ts', code)

      const data = await convert({
        path,
        scriptCov: {
          functions: [{
            functionName: '(empty-report)',
            ranges: [{ startOffset: 0, endOffset: code.length, count: 0 }],
            isBlockCoverage: true
          }]
        }
      })

      Object.values(data[path].fnMap).map(fn => fn.name).should.include('move')
      Object.values(data[path].s).every(count => count === 0).should.equal(true)
    })
  })

  it('ignores captured sources that cannot be read', () => {
    const tempDirectory = resolve(directory, 'coverage')
    mkdirSync(resolve(tempDirectory, 'c8-sources'), { recursive: true })
    writeFileSync(resolve(tempDirectory, 'c8-sources', 'valid.json'), JSON.stringify({ path: '/a.js', source: 'a()' }))
    writeFileSync(resolve(tempDirectory, 'c8-sources', 'corrupt.json'), '{"path":')

    const report = Report({ tempDirectory, reporter: [] })

    Object.fromEntries(report._loadCapturedSources()).should.deep.equal({ '/a.js': ['a()'] })
  })
})
