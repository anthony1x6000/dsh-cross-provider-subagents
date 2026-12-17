#!/usr/bin/env node
/**
 * Offline rewrite of one stored Session's subagent model-selection policy.
 *
 * A Session records `subagent/model-selection-policy` once, when it is created,
 * and the projection that reads it keeps the FIRST such event forever. A
 * Session that recorded a narrow list therefore stays narrow for its whole
 * life, no matter what the settings row says now. This command fixes such a log
 * in place, while the Harness is not writing it.
 *
 * It edits only the bytes of the policy line's `allowedModels` value. Everything
 * else — the header line, every other event, their order, and their physical
 * framing — is preserved:
 *
 *   - the first zstd frame holds the header line and nothing else, which the
 *     reader enforces (`first frame is not exactly one header line`); a single
 *     frame for the whole log silently drops the Session from every listing;
 *   - the remaining events stay in independently decodable frames;
 *   - sequence numbers stay contiguous, and every non-policy line stays
 *     byte-identical.
 *
 * The command refuses instead of guessing: a malformed log, a second policy
 * event, a non-contiguous sequence, a live write lock, or a frame layout it
 * cannot reproduce leaves the file untouched.
 *
 * Usage:
 *   node scripts/migrate-session-policy.mjs \
 *     --session ~/.dsh/sessions/<project>/<session-id> \
 *     --routes opencode-go/deepseek-v4.1-flash,claude-code/opus \
 *     --write
 *
 * `--routes` (or `--routes-file`, a JSON array of `{ provider, model }`, or
 * `--routes-from`, another log's recorded policy) is required: this script is
 * offline, so it cannot ask the LLM runtime which routes exist. The handiest
 * source is a Session created after the plugin was installed: its policy IS the
 * live catalog. `--dry-run` is the default; only `--write` touches the log.
 *
 * @module dsh-cross-provider-subagents/scripts/migrate-session-policy
 */

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROUTE_LIMIT, normalizeRoutes } from '../lib/routes.js'

/** Durable event that authorizes explicit child routes for one Session. */
export const POLICY_EVENT = 'subagent/model-selection-policy'

/** zstd frame magic, little endian. */
const ZSTD_MAGIC = 0xfd2fb528

/** Events per written frame. The writer batches up to 128; readers accept any. */
const DEFAULT_LINES_PER_FRAME = 128

/** Checksummed frames, matching the writer's own options. */
const COMPRESS_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

/** Frame-Content-Size field width by its 2-bit flag; flag 0 is single-segment only. */
const CONTENT_SIZE_BYTES = [0, 2, 4, 8]

/** Dictionary-ID field width by its 2-bit flag. */
const DICTIONARY_BYTES = [0, 1, 2, 4]

/**
 * Read one byte.
 * @param buffer - whole artifact.
 * @param offset - byte offset.
 * @returns the unsigned byte.
 */
function byteAt(buffer, offset) {
  if (offset >= buffer.length) throw new Error(`truncated zstd frame at byte ${offset}`)
  return buffer[offset]
}

/**
 * Locate every complete frame without decompressing it.
 * @param buffer - the whole artifact.
 * @returns frame byte ranges in file order.
 */
export function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    if (buffer.length - offset < 8) throw new Error(`truncated zstd frame header at byte ${offset}`)
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid zstd frame magic at byte ${offset}`)
    const descriptor = byteAt(buffer, offset + 4)
    if ((descriptor & 0x18) !== 0) throw new Error(`reserved zstd frame-header bit at byte ${offset + 4}`)
    const contentSizeFlag = descriptor >> 6
    const singleSegment = (descriptor >> 5) & 1
    const hasChecksum = (descriptor >> 2) & 1
    const dictionaryFlag = descriptor & 3
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : CONTENT_SIZE_BYTES[contentSizeFlag]
    const dictionaryBytes = DICTIONARY_BYTES[dictionaryFlag]
    let cursor = offset + 5 + (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    for (;;) {
      const blockHeader = byteAt(buffer, cursor) | (byteAt(buffer, cursor + 1) << 8) | (byteAt(buffer, cursor + 2) << 16)
      const last = blockHeader & 1
      const type = (blockHeader >> 1) & 3
      const size = blockHeader >>> 3
      cursor += 3
      if (type === 3) throw new Error(`reserved zstd block type at byte ${cursor - 3}`)
      cursor += type === 1 ? 1 : size
      if (cursor > buffer.length) throw new Error(`truncated zstd block at byte ${offset}`)
      if (last === 1) break
    }
    if (hasChecksum) cursor += 4
    if (cursor > buffer.length) throw new Error(`truncated zstd frame at byte ${offset}`)
    frames.push({ start: offset, end: cursor })
    offset = cursor
  }
  return frames
}

/**
 * Decode one artifact into its plaintext.
 *
 * The header invariant is checked here, before anything is rewritten: frame 0
 * must decompress to exactly one newline-terminated line.
 * @param buffer - the whole artifact.
 * @returns `{ text, encoding }`; `encoding` is `zstd` or `none`.
 */
export function decodeArtifact(buffer) {
  if (buffer.length === 0) throw new Error('empty session log')
  const compressed = buffer.length >= 4 && buffer.readUInt32LE(0) === ZSTD_MAGIC
  if (!compressed) return { text: decodePlaintext(buffer), encoding: 'none' }
  const frames = scanFrames(buffer)
  const header = zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end))
  const firstNewline = header.indexOf(10)
  if (firstNewline === -1 || firstNewline !== header.length - 1) {
    throw new Error('first zstd frame is not exactly one header line; refusing to rewrite a log'
      + ' whose frames DSH would already reject')
  }
  const parts = [header]
  for (const frame of frames.slice(1)) {
    parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)))
  }
  const text = Buffer.concat(parts).toString('utf8')
  if (!text.endsWith('\n')) throw new Error('session log plaintext does not end with a newline')
  return { text, encoding: 'zstd', frames: frames.length }
}

/**
 * Decode an uncompressed (`zstd: none`) artifact.
 * @param buffer - the artifact bytes.
 * @returns its plaintext.
 */
function decodePlaintext(buffer) {
  const text = buffer.toString('utf8')
  if (!text.endsWith('\n')) throw new Error('session log plaintext does not end with a newline')
  return text
}

/**
 * Parse one event line.
 * @param line - raw JSONL line.
 * @param index - event index for error messages.
 * @returns the parsed event object.
 */
function parseEvent(line, index) {
  if (line.length === 0) throw new Error(`event ${index} is an empty line`)
  let event
  try {
    event = JSON.parse(line)
  } catch (error) {
    throw new Error(`event ${index} is not valid JSON: ${error.message}`)
  }
  if (typeof event !== 'object' || event === null || Array.isArray(event)) {
    throw new Error(`event ${index} is not a JSON object`)
  }
  return event
}

/**
 * Rewrite the plaintext's policy line to carry `routes`.
 *
 * Refuses anything it cannot prove it understands: a missing header, a
 * non-contiguous sequence, or more than one policy event.
 * @param text - whole log plaintext, newline terminated.
 * @param candidates - the routes to record.
 * @returns `{ text, action, seq, previous }`.
 */
export function amendPolicyText(text, candidates) {
  const routes = normalizeRoutes(candidates, { limit: ROUTE_LIMIT })
  if (routes.length === 0) throw new Error('no usable routes given: pass at least one provider/model pair')
  const lines = text.split('\n')
  if (lines.at(-1) !== '') throw new Error('session log plaintext does not end with a newline')
  lines.pop()
  if (lines.length === 0) throw new Error('empty session log')
  const header = parseEvent(lines[0], 'header')
  if (Array.isArray(header) || (header.type !== undefined && header.type !== 'session')) {
    throw new Error('first line is not a session header')
  }
  const events = lines.slice(1)
  const policyIndexes = []
  let previous
  for (let index = 0; index < events.length; index += 1) {
    const event = parseEvent(events[index], index)
    if (!Number.isInteger(event.seq)) throw new Error(`event ${index} has no integer seq`)
    if (previous !== undefined && event.seq !== previous + 1) {
      throw new Error(`event seq is not contiguous: ${previous} then ${event.seq}`)
    }
    previous = event.seq
    if (event.type === POLICY_EVENT) policyIndexes.push(index)
  }
  if (policyIndexes.length > 1) {
    throw new Error(`the log carries ${policyIndexes.length} ${POLICY_EVENT} events`
      + ` (seqs ${policyIndexes.map((index) => parseEvent(events[index], index).seq).join(', ')});`
      + ' the projection would only ever read the first, so this needs a human decision')
  }
  if (policyIndexes.length === 1) {
    const index = policyIndexes[0]
    const event = parseEvent(events[index], index)
    const previousRoutes = Array.isArray(event.data?.allowedModels) ? event.data.allowedModels : []
    if (sameRoutes(previousRoutes, routes)) {
      return { text, action: 'unchanged', seq: event.seq, previous: previousRoutes }
    }
    events[index] = JSON.stringify({ ...event, data: { ...event.data, allowedModels: routes } })
    return { text: [lines[0], ...events].join('\n') + '\n', action: 'replaced', seq: event.seq, previous: previousRoutes }
  }
  const seq = previous === undefined ? 0 : previous + 1
  const record = { type: POLICY_EVENT, seq, time: Date.now(), data: { allowedModels: routes } }
  return {
    text: [lines[0], ...events, JSON.stringify(record)].join('\n') + '\n',
    action: 'appended',
    seq,
    previous: [],
  }
}

/**
 * Whether two route lists are the same list, in the same order.
 * @param left - first list.
 * @param right - second list.
 * @returns `true` when they match exactly.
 */
function sameRoutes(left, right) {
  if (!Array.isArray(left) || left.length !== right.length) return false
  return left.every((route, index) => route?.provider === right[index].provider && route?.model === right[index].model)
}

/**
 * Encode plaintext back into the artifact's physical layout.
 *
 * Frame 0 is the header line alone; the events follow in frames of
 * `linesPerFrame` lines. Each frame is independently decodable, as the reader
 * requires.
 * @param text - plaintext, newline terminated.
 * @param options - `linesPerFrame`.
 * @returns the artifact bytes.
 */
export function frameArtifact(text, { linesPerFrame = DEFAULT_LINES_PER_FRAME } = {}) {
  if (!text.endsWith('\n')) throw new Error('session log plaintext does not end with a newline')
  if (!Number.isSafeInteger(linesPerFrame) || linesPerFrame < 1) throw new Error('linesPerFrame must be a positive integer')
  const lines = text.split('\n')
  lines.pop()
  const frames = [zstdCompressSync(Buffer.from(`${lines[0]}\n`, 'utf8'), COMPRESS_OPTIONS)]
  for (let index = 1; index < lines.length; index += linesPerFrame) {
    const chunk = `${lines.slice(index, index + linesPerFrame).join('\n')}\n`
    frames.push(zstdCompressSync(Buffer.from(chunk, 'utf8'), COMPRESS_OPTIONS))
  }
  return Buffer.concat(frames)
}

/**
 * Rewrite one artifact in memory and prove the result.
 * @param buffer - the artifact bytes.
 * @param options - `routes` and `linesPerFrame`.
 * @returns `{ buffer, report }`.
 */
export function migrateArtifact(buffer, { routes, linesPerFrame = DEFAULT_LINES_PER_FRAME } = {}) {
  const decoded = decodeArtifact(buffer)
  const amended = amendPolicyText(decoded.text, routes)
  if (amended.action === 'unchanged') {
    return {
      buffer,
      report: { action: amended.action, seq: amended.seq, bytesBefore: buffer.length, bytesAfter: buffer.length },
    }
  }
  const next = decoded.encoding === 'none' ? Buffer.from(amended.text, 'utf8') : frameArtifact(amended.text, { linesPerFrame })
  assertRoundTrip(next, amended.text, decoded.text)
  const report = {
    action: amended.action,
    seq: amended.seq,
    encoding: decoded.encoding,
    routes: normalizeRoutes(routes).length,
    bytesBefore: buffer.length,
    bytesAfter: next.length,
  }
  if (decoded.frames !== undefined) report.frames = decoded.frames
  return { buffer: next, report }
}

/**
 * Re-read a rewritten artifact and refuse if anything moved.
 * @param written - the new artifact bytes.
 * @param expectedText - the plaintext it must decode to.
 * @param originalText - the plaintext before the rewrite.
 */
export function assertRoundTrip(written, expectedText, originalText) {
  const reread = decodeArtifact(written)
  if (reread.text !== expectedText) throw new Error('rewritten artifact does not decode back to the intended text')
  const before = originalText.split('\n').slice(0, -1)
  const after = expectedText.split('\n').slice(0, -1)
  if (before[0] !== after[0]) throw new Error('rewritten artifact changed the header line')
  const changed = []
  for (let index = 1; index < before.length; index += 1) {
    if (before[index] !== after[index]) changed.push(index)
  }
  const added = after.length - before.length
  if (added !== 0 && (added !== 1 || changed.length !== 0)) {
    throw new Error('rewritten artifact changed the event count')
  }
  for (const index of changed) {
    const event = parseEvent(before[index], index)
    if (event.type !== POLICY_EVENT) throw new Error(`rewritten artifact changed a non-policy line at index ${index}`)
  }
  if (added === 1 && parseEvent(after.at(-1), 'appended').type !== POLICY_EVENT) {
    throw new Error('rewritten artifact appended something other than the policy event')
  }
}

/**
 * Whether another process holds this session's kernel write lock.
 *
 * DSH holds an exclusive `flock` on `session.lock` for the life of a write
 * handle, so a non-blocking acquisition failing means a live writer owns the
 * log and the rewrite must not happen.
 * @param dir - the session's artifact directory.
 * @param options - `force` to skip the check.
 * @returns `true` when a live writer owns the log.
 */
export function isSessionLocked(dir, { force = false } = {}) {
  if (force) return false
  const lockPath = join(dir, 'session.lock')
  if (!existsSync(lockPath)) return false
  const result = spawnSync('flock', ['--nonblock', lockPath, 'true'], { stdio: 'ignore' })
  if (result.error !== undefined) {
    if (result.error.code === 'ENOENT') {
      throw new Error('cannot verify the session write lock (`flock` is not installed); close the Harness'
        + ' or pass --force')
    }
    throw result.error
  }
  return result.status !== 0
}

/**
 * Migrate one stored log.
 * @param path - the log file.
 * @param options - `routes`, `linesPerFrame`, `write`, `backupDir`, `force`.
 * @returns a per-file report.
 */
export function migrateLogFile(path, { routes, linesPerFrame = DEFAULT_LINES_PER_FRAME, write = false, backupDir, force = false } = {}) {
  const target = resolve(path)
  const directory = dirname(target)
  const mode = statSync(target).mode
  if (isSessionLocked(directory, { force })) return { file: target, skipped: 'locked' }
  const buffer = readFileSync(target)
  const migrated = migrateArtifact(buffer, { routes, linesPerFrame })
  const report = { file: target, ...migrated.report, written: false }
  if (!write || migrated.report.action === 'unchanged') return report
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
  const backup = join(resolve(backupDir ?? directory), `${basename(target)}.bak-${stamp}`)
  mkdirSync(dirname(backup), { recursive: true })
  copyFileSync(target, backup)
  const temporary = `${target}.migrate-${process.pid}.tmp`
  try {
    writeFileSync(temporary, migrated.buffer)
    const handle = openSync(temporary, 'r+')
    try {
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
    // Preserve the original permission bits; a rewritten log must stay readable.
    chmodSync(temporary, mode)
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  return { ...report, written: true, backup }
}

/**
 * Every session log under one root.
 * @param root - sessions root directory.
 * @returns absolute log paths.
 */
export function findSessionLogs(root) {
  const found = []
  const walk = (directory, depth) => {
    if (depth > 4) return
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path, depth + 1)
      else if (entry.isFile() && /\.jsonl(\.zstd)?$/.test(entry.name)) found.push(path)
    }
  }
  walk(resolve(root), 0)
  return found.sort()
}

/**
 * Parse one log path argument: a file, or a session directory holding one.
 * @param input - path from the command line.
 * @returns log file paths.
 */
export function resolveSessionTargets(input) {
  const target = resolve(input)
  const stat = statSync(target)
  if (stat.isFile()) return [target]
  const logs = readdirSync(target, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.jsonl(\.zstd)?$/.test(entry.name))
    .map((entry) => join(target, entry.name))
  if (logs.length === 0) throw new Error(`no session log inside ${target}`)
  return logs.sort()
}

/**
 * Parse a `provider/model,...` route list.
 * @param value - command-line route string.
 * @returns `{ provider, model }` entries.
 */
export function parseRouteArgument(value) {
  return value.split(',').map((entry) => {
    const trimmed = entry.trim()
    const separator = trimmed.indexOf('/')
    if (separator <= 0 || separator === trimmed.length - 1) {
      throw new Error(`route "${trimmed}" is not a provider/model pair`)
    }
    return { provider: trimmed.slice(0, separator), model: trimmed.slice(separator + 1) }
  })
}

/** Minimal `--flag value` parser for this command. */
function parseArguments(argv) {
  const options = { write: false, force: false, json: false, linesPerFrame: DEFAULT_LINES_PER_FRAME }
  const valueFlags = new Set([
    '--session', '--root', '--routes', '--routes-file', '--routes-from', '--backup-dir', '--lines-per-frame',
  ])
  const booleanFlags = new Set(['--write', '--dry-run', '--force', '--json', '--help', '-h'])
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (booleanFlags.has(argument)) {
      if (argument === '--write') options.write = true
      if (argument === '--dry-run') options.write = false
      if (argument === '--force') options.force = true
      if (argument === '--json') options.json = true
      if (argument === '--help' || argument === '-h') options.help = true
      continue
    }
    if (!valueFlags.has(argument)) throw new Error(`unknown argument "${argument}"`)
    const value = argv[index + 1]
    if (value === undefined) throw new Error(`${argument} needs a value`)
    index += 1
    if (argument === '--session') options.session = value
    if (argument === '--root') options.root = value
    if (argument === '--routes') options.routes = value
    if (argument === '--routes-file') options.routesFile = value
    if (argument === '--routes-from') options.routesFrom = value
    if (argument === '--backup-dir') options.backupDir = value
    if (argument === '--lines-per-frame') {
      options.linesPerFrame = Number(value)
      if (!Number.isSafeInteger(options.linesPerFrame) || options.linesPerFrame < 1) {
        throw new Error('--lines-per-frame needs a positive integer')
      }
    }
  }
  return options
}

/**
 * Read the routes another log already recorded.
 * @param path - log file, or a session directory holding one.
 * @returns the recorded `{ provider, model }` list.
 */
export function routesFromLog(path) {
  const [file] = resolveSessionTargets(path)
  const { text } = decodeArtifact(readFileSync(file))
  for (const line of text.split('\n')) {
    if (!line.includes(`"${POLICY_EVENT}"`)) continue
    const event = parseEvent(line, 'policy')
    if (event.type !== POLICY_EVENT) continue
    const routes = normalizeRoutes(event.data?.allowedModels)
    if (routes.length > 0) return routes
  }
  throw new Error(`${file} records no ${POLICY_EVENT} routes to copy; start a Session on the fixed`
    + ' Harness first, or pass --routes/--routes-file')
}

/** Route list from `--routes`, `--routes-file`, or `--routes-from`. */
function resolveRoutes(options) {
  const given = [options.routes, options.routesFile, options.routesFrom].filter((value) => value !== undefined)
  if (given.length > 1) throw new Error('pass only one of --routes, --routes-file, --routes-from')
  if (options.routesFrom !== undefined) return routesFromLog(options.routesFrom)
  if (options.routes !== undefined) return parseRouteArgument(options.routes)
  if (options.routesFile !== undefined) {
    const parsed = JSON.parse(readFileSync(resolve(options.routesFile), 'utf8'))
    if (!Array.isArray(parsed)) throw new Error('--routes-file must hold a JSON array of { provider, model }')
    return parsed
  }
  throw new Error('no routes given: pass --routes provider/model,... or --routes-file <json>')
}

const USAGE = `Usage: node scripts/migrate-session-policy.mjs [options]

Rewrites the recorded subagent model-selection policy of an existing Session
log, preserving the header frame, the event frames, and every other byte.

  --session <path>       Session log file, or its session directory.
  --root <dir>           Sessions root; every log beneath it is visited.
  --routes <list>        Comma-separated provider/model pairs to record.
  --routes-file <file>   JSON array of { provider, model } instead.
  --routes-from <log>    Copy the policy of another Session (one created on the
                        fixed Harness: its policy is the live catalog).
  --write                Actually rewrite the log (default: dry run).
  --backup-dir <dir>     Where the pre-rewrite copy goes (default: beside it).
  --lines-per-frame <n>  Events per written frame (default: ${DEFAULT_LINES_PER_FRAME}).
  --force                Rewrite even if a live writer holds the session lock.
  --json                 Machine-readable result.
`

/**
 * Command entry point.
 * @param argv - process arguments after the script name.
 * @returns exit code.
 */
export function main(argv) {
  let options
  let routes
  try {
    options = parseArguments(argv)
    if (options.help) {
      process.stdout.write(USAGE)
      return 0
    }
    routes = resolveRoutes(options)
    if (options.session === undefined && options.root === undefined) throw new Error('pass --session or --root')
  } catch (error) {
    process.stderr.write(`migrate-session-policy: ${error.message}\n\n${USAGE}`)
    return 2
  }
  const targets = []
  if (options.session !== undefined) targets.push(...resolveSessionTargets(options.session))
  if (options.root !== undefined) targets.push(...findSessionLogs(options.root))
  const results = []
  let failed = false
  for (const file of targets) {
    try {
      results.push(migrateLogFile(file, {
        routes,
        linesPerFrame: options.linesPerFrame,
        write: options.write,
        backupDir: options.backupDir,
        force: options.force,
      }))
    } catch (error) {
      failed = true
      results.push({ file, error: error.message })
    }
  }
  if (options.json) process.stdout.write(`${JSON.stringify({ write: options.write, results }, null, 2)}\n`)
  else {
    for (const result of results) {
      if (result.error !== undefined) process.stdout.write(`refused ${result.file}: ${result.error}\n`)
      else if (result.skipped !== undefined) process.stdout.write(`skipped ${result.file}: ${result.skipped}\n`)
      else {
        process.stdout.write(`${result.action}${result.written ? ' (written)' : ''} ${result.file}`
          + `${result.seq === undefined ? '' : ` at seq ${result.seq}`}`
          + `${result.backup === undefined ? '' : ` backup ${result.backup}`}\n`)
      }
    }
    process.stdout.write(`${results.length} log(s), ${options.write ? 'write' : 'dry run'}\n`)
  }
  return failed ? 1 : 0
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
