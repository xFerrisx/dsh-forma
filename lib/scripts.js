/**
 * Pure builders for sculta command lines and Sculta-Pipe source.
 *
 * Keeping these functions free of I/O makes the exact argv and script that a
 * tool produces reviewable and unit-testable, including quoting of imported
 * file names and rejection of an operation pipeline that is not a pipe chain.
 */

import path from 'node:path'
import { ScultaError } from './errors.js'

/** Quote a string as a Sculta-Pipe string literal. */
export function quote(value) {
  const text = String(value)
  if (text.includes('\u0000')) throw new ScultaError('a Sculta-Pipe string must not contain NUL', { code: 'INVALID_ARGUMENT' })
  return `"${text.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/\r/gu, '\\r').replace(/\n/gu, '\\n')}"`
}

/** Format a finite number for Sculta-Pipe source. */
export function num(value, label = 'number') {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ScultaError(`${label} must be a finite number`, { code: 'INVALID_ARGUMENT' })
  }
  return String(value)
}

/**
 * Validate an operation pipeline: one or more lines, each an operation that
 * starts with `|`. Statements are rejected so the pipeline cannot redefine a
 * part or run a query with side effects.
 */
export function normalizePipeline(pipeline) {
  if (pipeline === undefined || pipeline === null || pipeline === '') return ''
  if (typeof pipeline !== 'string') {
    throw new ScultaError('pipeline must be a string of Sculta-Pipe operations', { code: 'INVALID_ARGUMENT' })
  }
  const lines = pipeline.replace(/\r\n?/gu, '\n').split('\n').map(line => line.trim()).filter(line => line !== '')
  if (lines.length === 0) return ''
  for (const line of lines) {
    if (!line.startsWith('|')) {
      throw new ScultaError(`pipeline must contain only operations that start with "|"; got "${line}"`, {
        code: 'INVALID_ARGUMENT',
      })
    }
    if (line.includes('\u0000')) throw new ScultaError('pipeline must not contain NUL', { code: 'INVALID_ARGUMENT' })
  }
  return lines.join('\n')
}

/** The operations of `sculta_mesh`, in the order they are applied. */
export function meshOperations({ decimate, remesh, scale, rotate, translate, pipeline } = {}) {
  const ops = []
  if (decimate !== undefined) ops.push(`| decimate(ratio=${num(decimate, 'decimate')})`)
  if (remesh !== undefined) ops.push(`| remesh(voxel_size=${num(remesh, 'remesh')})`)
  if (scale !== undefined) {
    if (!Array.isArray(scale) || scale.length !== 3) {
      throw new ScultaError('scale must be [x, y, z]', { code: 'INVALID_ARGUMENT' })
    }
    ops.push(`| scale(${num(scale[0], 'scale[0]')}, ${num(scale[1], 'scale[1]')}, ${num(scale[2], 'scale[2]')})`)
  }
  if (rotate !== undefined) {
    if (!Array.isArray(rotate) || rotate.length !== 3) {
      throw new ScultaError('rotate must be [rx, ry, rz] in degrees', { code: 'INVALID_ARGUMENT' })
    }
    ops.push(`| rot(${num(rotate[0], 'rotate[0]')}, ${num(rotate[1], 'rotate[1]')}, ${num(rotate[2], 'rotate[2]')})`)
  }
  if (translate !== undefined) {
    if (!Array.isArray(translate) || translate.length !== 3) {
      throw new ScultaError('translate must be [x, y, z]', { code: 'INVALID_ARGUMENT' })
    }
    ops.push(`| move(${num(translate[0], 'translate[0]')}, ${num(translate[1], 'translate[1]')}, ${num(translate[2], 'translate[2]')})`)
  }
  const extra = normalizePipeline(pipeline)
  if (extra !== '') ops.push(extra)
  return ops
}

/** A script that imports one file into a named part and applies operations. */
export function buildImportScript({ inputName, operations = [] } = {}) {
  if (typeof inputName !== 'string' || inputName === '') {
    throw new ScultaError('buildImportScript requires an input file name', { code: 'INVALID_ARGUMENT' })
  }
  const lines = [`part = load(${quote(inputName)})`]
  for (const operation of operations) {
    for (const line of String(operation).replace(/\r\n?/gu, '\n').split('\n')) {
      if (line.trim() !== '') lines.push(`  ${line.trim()}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** Map a requested output path or format to an allowed mesh extension. */
export function meshFormat(format, outputPath) {
  const allowed = ['glb', 'obj', 'stl', '3mf', 'step', 'blend']
  const fromPath = path.extname(outputPath ?? '').replace(/^\./u, '').toLowerCase()
  const chosen = format ?? fromPath
  if (chosen === '') {
    throw new ScultaError(`cannot infer the export format from "${outputPath}"; pass format explicitly`, {
      code: 'INVALID_ARGUMENT',
    })
  }
  const normalized = chosen === 'stp' ? 'step' : chosen
  if (!allowed.includes(normalized)) {
    throw new ScultaError(`format must be one of ${allowed.join(', ')}; got "${chosen}"`, { code: 'INVALID_ARGUMENT' })
  }
  if (fromPath !== '' && fromPath !== normalized && !(normalized === 'step' && fromPath === 'stp')) {
    throw new ScultaError(`output "${outputPath}" does not match format "${normalized}"`, { code: 'INVALID_ARGUMENT' })
  }
  return normalized
}

/**
 * Build `sculta eval` argv. Output paths are relative to the process working
 * directory, which the caller sets to the per-call temporary directory.
 * @param {object} options
 * @param {boolean} options.strict
 * @param {string} options.unit
 * @param {boolean} [options.scene]
 * @param {boolean} [options.critique]
 * @param {string} [options.file] - script file name relative to the working directory.
 * @param {string} [options.out] - mesh export file name.
 * @param {string} [options.render] - PNG file name.
 * @param {string} [options.draw] - SVG file name.
 * @param {number} [options.size]
 * @param {string} [options.view]
 */
export function evalArgs({ strict, unit, scene, critique, file, out, render, draw, size, view }) {
  const args = ['eval', strict ? '--strict' : '--no-strict', '--json', '--unit', unit]
  if (scene) args.push('--scene')
  if (critique) args.push('--critique')
  if (out !== undefined) args.push('--out', out)
  if (render !== undefined) args.push('--render', render)
  if (draw !== undefined) args.push('--draw', draw)
  if (size !== undefined) args.push('--size', String(size))
  if (view !== undefined) args.push('--view', view)
  args.push(file)
  return args
}

/** Build `sculta spec` argv. */
export function specArgs({ topic, dialect, gbnf }) {
  const args = ['spec', '--dialect', dialect]
  if (topic !== undefined && topic !== '') args.push('--topic', topic)
  if (gbnf) args.push('--gbnf')
  return args
}

/** Human-readable operation name for diagnostics. */
export function describeArgs(args) {
  return args.join(' ')
}
