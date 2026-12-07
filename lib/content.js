/**
 * Model-facing text for each tool result.
 *
 * Results stay compact: a header, one line per part with the invariants the
 * model needs to verify geometry, the files written, then warnings and lint.
 * The full sculta observation text is available in the canonical value.
 */

/** Human-readable byte size. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'unknown size'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Short runtime label that stays readable in a result line. */
function runtimeName(runtime) {
  const text = String(runtime ?? 'sculta')
  const binary = /^binary\s+(.+)$/u.exec(text)
  if (binary !== null) {
    const base = binary[1].split(/[\\/]/u).pop() ?? binary[1]
    return `native ${base}`
  }
  return text.length > 90 ? `${text.slice(0, 90)}…` : text
}

function number(value) {
  return Number.isFinite(value) ? String(Number(value.toFixed(3))) : '?'
}

/** One line per part. */
export function partLines(parts, unit) {
  const lines = []
  for (const part of parts) {
    const tris = part.tris > 0 ? `, ${part.tris} tri` : ''
    const flags = part.watertight ? 'watertight' : 'NOT watertight'
    const size = Array.isArray(part.size) && part.size.length === 3 ? part.size.map(number).join(' x ') : '?'
    lines.push(
      `- ${part.name}: ${part.verts} v, ${part.faces} f${tris}, ${flags}, ` +
        `NM ${part.nonManifoldEdges}, genus ${part.genus}, vol ${number(part.volume)}, ${size} ${unit}`,
    )
    if (part.tags !== undefined) {
      const entries = Object.entries(part.tags).slice(0, 8)
      if (entries.length > 0) lines.push(`  tags: ${entries.map(([name, count]) => `${name}(${count})`).join(' ')}`)
    }
  }
  return lines
}

function partsBlock(value) {
  const parts = Array.isArray(value.parts) ? value.parts : []
  if (parts.length === 0) return []
  const lines = partLines(parts, value.unit)
  if (value.partsTotal > parts.length) lines.push(`… ${value.partsTotal - parts.length} more part(s) omitted`)
  return lines
}

function fileBlock(value) {
  const files = Array.isArray(value.files) ? value.files : []
  return files.map(file => `Wrote ${file.path} (${file.format.toUpperCase()}, ${formatBytes(file.bytes)})`)
}

function warningBlock(value) {
  const warnings = Array.isArray(value.warnings) ? value.warnings : []
  return warnings.slice(0, 5).map(warning => `Warning: ${warning}`)
}

function lintBlock(value) {
  if (value.lint === undefined) return []
  if (value.lint.clean) return ['Lint: clean']
  const findings = Array.isArray(value.lint.findings) ? value.lint.findings.slice(0, 5) : []
  const header = `Lint: ${value.lint.findings.length} finding(s)`
  if (findings.length === 0) return [header]
  return [header, ...findings.map(finding => `- [${finding.severity.toUpperCase()}|${finding.code}] ${finding.part}: ${finding.message}`)]
}

function header(verb, value) {
  const parts = value.partsTotal === 1 ? '1 part' : `${value.partsTotal} parts`
  const elapsed = Number.isFinite(value.elapsedMs) && value.elapsedMs > 0 ? ` in ${value.elapsedMs.toFixed(1)} ms` : ''
  return `Sculta ${verb} OK via ${runtimeName(value.runtime)}${elapsed} (${parts}, unit ${value.unit})`
}

/** `sculta_eval` result. */
export function renderEval(_args, value) {
  const lines = [header('eval', value)]
  lines.push(...partsBlock(value))
  if (typeof value.diff === 'string' && value.diff !== '') {
    const diff = value.diff.length > 300 ? `${value.diff.slice(0, 300)}…` : value.diff
    lines.push(`Change: ${diff}`)
  }
  lines.push(...fileBlock(value))
  if (value.image !== undefined) lines.push('Preview attached as an image.')
  lines.push(...warningBlock(value))
  lines.push(...lintBlock(value))
  return [{ type: 'text', text: lines.join('\n') }]
}

/** `sculta_inspect` result. */
export function renderInspect(_args, value) {
  const lines = [header('inspect', value)]
  lines.push(...partsBlock(value))
  lines.push(...warningBlock(value))
  lines.push(...lintBlock(value))
  if (value.parts.length === 0) lines.push(value.text)
  return [{ type: 'text', text: lines.join('\n') }]
}

/** `sculta_export` and `sculta_mesh` result. */
export function renderModel(_args, value) {
  const verb = value.source === 'file' ? 'converted' : 'exported'
  const lines = [`Sculta ${verb} ${value.path} (${value.format.toUpperCase()}, ${formatBytes(value.bytes)}) via ${runtimeName(value.runtime)}`]
  lines.push(...partsBlock(value))
  lines.push(...warningBlock(value))
  return [{ type: 'text', text: lines.join('\n') }]
}

/** `sculta_render` result. */
export function renderRender(_args, value) {
  const kind = value.format === 'png' ? 'PNG preview' : 'SVG blueprint'
  const size = value.format === 'png' && value.width !== undefined ? `, ${value.width}x${value.height}` : ''
  const lines = [`Sculta rendered ${value.path} (${kind}${size}, ${formatBytes(value.bytes)}) via ${runtimeName(value.runtime)}`]
  lines.push(...partsBlock(value))
  if (value.image !== undefined) lines.push('Preview attached as an image.')
  lines.push(...warningBlock(value))
  return [{ type: 'text', text: lines.join('\n') }]
}

/** `sculta_spec` result. */
export function renderSpec(_args, value) {
  const label = value.topic === '' ? 'core language' : `topic "${value.topic}"`
  return [{ type: 'text', text: `Sculta ${label} reference (${value.dialect}${value.gbnf ? ', GBNF' : ''}):\n\n${value.text}` }]
}

/** The image content block for an attached preview. */
export function imageBlock(image) {
  return [{
    type: 'image',
    attachment: {
      attachmentId: image.attachmentId,
      mediaType: image.mediaType,
      bytes: image.bytes,
      width: image.width,
      height: image.height,
    },
  }]
}
