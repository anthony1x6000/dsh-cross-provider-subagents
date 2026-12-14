/**
 * Offline policy migration.
 *
 * The hard invariant is physical: DSH's reader requires frame 0 to decompress
 * to exactly one newline-terminated header line. A rewrite that compresses the
 * whole log into one frame makes DSH drop the Session from every listing (and
 * prune it from the workspace registry), so every test here reads the artifact
 * back the way the reader does.
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import {
  POLICY_EVENT,
  amendPolicyText,
  decodeArtifact,
  findSessionLogs,
  frameArtifact,
  isSessionLocked,
  main,
  migrateArtifact,
  migrateLogFile,
  parseRouteArgument,
  routesFromLog,
  scanFrames,
} from '../scripts/migrate-session-policy.mjs'

const HEADER = {
  type: 'session',
  version: 4,
  id: 'session-test',
  createdAt: 1797000000000,
  cwd: '/work',
  delegationDepth: 0,
}

/** A contiguous event log; `policy` is placed at `policySeq` when given. */
function eventLog({ count = 10, policySeq, policyRoutes = [{ provider: 'opencode-go', model: 'one' }] } = {}) {
  const events = []
  for (let seq = 0; seq < count; seq += 1) {
    if (seq === policySeq) {
      events.push({ type: POLICY_EVENT, seq, time: 1000 + seq, data: { allowedModels: policyRoutes } })
      continue
    }
    events.push({ type: 'turn/start', seq, time: 1000 + seq, data: { index: seq } })
  }
  return events
}

/** Plaintext exactly as DSH stores it: header line, then one line per event. */
function plaintext(header, events) {
  return `${[JSON.stringify(header), ...events.map((event) => JSON.stringify(event))].join('\n')}\n`
}

/** Compress one chunk with the writer's checksum options. */
function compress(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
}

/** Frame a log independently of the module under test. */
function frame(text, { perFrame = 128 } = {}) {
  const lines = text.split('\n')
  lines.pop()
  const frames = [compress(`${lines[0]}\n`)]
  for (let index = 1; index < lines.length; index += perFrame) {
    frames.push(compress(`${lines.slice(index, index + perFrame).join('\n')}\n`))
  }
  return Buffer.concat(frames)
}

/** The regression: one frame for the whole log. */
function singleFrame(text) {
  return compress(text)
}

const routes = [
  { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  { provider: 'claude-code', model: 'opus' },
]

test('refuses a log whose header is not its own frame', () => {
  // The defect that deleted a live Session from every listing.
  const text = plaintext(HEADER, eventLog({ policySeq: 3 }))
  assert.throws(() => decodeArtifact(singleFrame(text)), /first zstd frame is not exactly one header line/)
  assert.throws(() => migrateArtifact(singleFrame(text), { routes }), /first zstd frame is not exactly one header line/)
})

test('rewrites the policy line and keeps the header frame alone', () => {
  const text = plaintext(HEADER, eventLog({ policySeq: 3 }))
  const before = decodeArtifact(frame(text))
  assert.equal(before.encoding, 'zstd')
  const { buffer, report } = migrateArtifact(frame(text), { routes })
  assert.equal(report.action, 'replaced')
  assert.equal(report.seq, 3)

  const frames = scanFrames(buffer)
  assert.ok(frames.length > 1, 'events must not live in the header frame')
  const headerFrame = zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end)).toString('utf8')
  assert.equal(headerFrame, `${JSON.stringify(HEADER)}\n`)
  assert.equal(headerFrame.indexOf('\n'), headerFrame.length - 1)

  const after = decodeArtifact(buffer)
  const beforeLines = before.text.split('\n').slice(1, -1)
  const afterLines = after.text.split('\n').slice(1, -1)
  assert.equal(afterLines.length, beforeLines.length)
  assert.equal(after.text.split('\n')[0], before.text.split('\n')[0])
  for (let index = 0; index < beforeLines.length; index += 1) {
    const event = JSON.parse(beforeLines[index])
    if (event.type === POLICY_EVENT) continue
    assert.equal(afterLines[index], beforeLines[index], `event line ${index} must not change`)
  }
  const policy = JSON.parse(afterLines[3])
  assert.deepEqual(policy.data.allowedModels, routes)
  assert.equal(policy.seq, 3)
})

test('every written frame decodes on its own', () => {
  const text = plaintext(HEADER, eventLog({ count: 300, policySeq: 7 }))
  const { buffer } = migrateArtifact(frame(text, { perFrame: 128 }), { routes, linesPerFrame: 128 })
  const frames = scanFrames(buffer)
  assert.equal(frames.length, 1 + Math.ceil(300 / 128))
  const parts = frames.map((range) => zstdDecompressSync(buffer.subarray(range.start, range.end)))
  assert.equal(Buffer.concat(parts).toString('utf8'), decodeArtifact(buffer).text)
  for (const part of parts.slice(1)) assert.ok(part.length > 0)
})

test('appends a policy to a Session that never recorded one', () => {
  const events = eventLog({ count: 5 })
  const { buffer, report } = migrateArtifact(frame(plaintext(HEADER, events)), { routes })
  assert.equal(report.action, 'appended')
  assert.equal(report.seq, 5)
  const decoded = decodeArtifact(buffer)
  const lines = decoded.text.split('\n').slice(1, -1).map((line) => JSON.parse(line))
  assert.equal(lines.length, 6)
  assert.deepEqual(lines.map((event) => event.seq), [0, 1, 2, 3, 4, 5])
  assert.equal(lines[5].type, POLICY_EVENT)
  assert.deepEqual(lines[5].data.allowedModels, routes)
})

test('re-running the migration is a no-op', () => {
  const first = migrateArtifact(frame(plaintext(HEADER, eventLog({ policySeq: 2 }))), { routes })
  const second = migrateArtifact(first.buffer, { routes })
  assert.equal(second.report.action, 'unchanged')
  assert.equal(second.buffer, first.buffer)
})

test('refuses a log with two policy events instead of guessing', () => {
  const events = eventLog({ count: 6, policySeq: 1 })
  events[4] = { type: POLICY_EVENT, seq: 4, time: 1004, data: { allowedModels: [] } }
  assert.throws(
    () => amendPolicyText(plaintext(HEADER, events), routes),
    /2 subagent\/model-selection-policy events \(seqs 1, 4\)/,
  )
})

test('refuses a log whose sequence is not contiguous', () => {
  const events = eventLog({ count: 5, policySeq: 1 })
  events[3] = { ...events[3], seq: 99 }
  assert.throws(() => amendPolicyText(plaintext(HEADER, events), routes), /not contiguous/)
})

test('refuses an empty route list', () => {
  assert.throws(() => amendPolicyText(plaintext(HEADER, eventLog({ policySeq: 1 })), []), /no usable routes/)
})

test('refuses an artifact that is not a session log', () => {
  // No zstd magic: read as plaintext, which must still be newline terminated.
  assert.throws(() => decodeArtifact(Buffer.from('not a log')), /does not end with a newline/)
  // zstd magic but a truncated frame: never guess at a torn log.
  const truncated = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(4)])
  assert.throws(() => decodeArtifact(truncated), /truncated zstd|invalid zstd frame magic/)
  assert.throws(() => decodeArtifact(Buffer.alloc(0)), /empty session log/)
})

test('leaves an uncompressed log uncompressed', () => {
  const text = plaintext(HEADER, eventLog({ policySeq: 2 }))
  const { buffer, report } = migrateArtifact(Buffer.from(text, 'utf8'), { routes })
  assert.equal(report.encoding, 'none')
  assert.notEqual(buffer.readUInt32LE(0), 0xfd2fb528)
  const before = text.split('\n').slice(1, -1)
  const after = decodeArtifact(buffer).text.split('\n').slice(1, -1)
  assert.deepEqual(after.slice(0, 2), before.slice(0, 2))
  assert.deepEqual(after.slice(3), before.slice(3))
  assert.deepEqual(JSON.parse(after[2]).data.allowedModels, routes)
})

test('frameArtifact refuses plaintext without a trailing newline', () => {
  assert.throws(() => frameArtifact('{"type":"session"}', {}), /does not end with a newline/)
})

test('migrateLogFile backs up, preserves permissions, and leaves no temp file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-'))
  try {
    const sessionDir = join(dir, 'session-test')
    mkdirSync(sessionDir)
    const logPath = join(sessionDir, 'session.v4.jsonl.zstd')
    const original = frame(plaintext(HEADER, eventLog({ policySeq: 2 })))
    writeFileSync(logPath, original)
    chmodSync(logPath, 0o640)
    writeFileSync(join(sessionDir, 'session.lock'), '')

    const report = migrateLogFile(logPath, { routes, write: true })
    assert.equal(report.written, true)
    assert.equal(report.action, 'replaced')
    assert.equal(statSync(logPath).mode & 0o777, 0o640)
    assert.ok(existsSync(report.backup))
    assert.deepEqual(readFileSync(report.backup), original)
    assert.deepEqual(readdirSync(sessionDir).filter((name) => name.includes('.tmp')), [])
    const after = decodeArtifact(readFileSync(logPath))
    assert.deepEqual(JSON.parse(after.text.split('\n')[3]).data.allowedModels, routes)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a dry run reports the change without touching the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-dry-'))
  try {
    const logPath = join(dir, 'session.v4.jsonl.zstd')
    const original = frame(plaintext(HEADER, eventLog({ policySeq: 1 })))
    writeFileSync(logPath, original)
    const report = migrateLogFile(logPath, { routes })
    assert.equal(report.written, false)
    assert.equal(report.action, 'replaced')
    assert.deepEqual(readFileSync(logPath), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a surviving lock file is not a live writer', () => {
  // DSH never removes the POSIX lock file, so its presence alone must not
  // block the migration; only a held flock does.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-lock-'))
  try {
    writeFileSync(join(dir, 'session.lock'), '')
    assert.equal(isSessionLocked(dir), false)
    assert.equal(isSessionLocked(dir, { force: true }), false)
    assert.equal(isSessionLocked(join(dir, 'absent')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseRouteArgument reads provider/model pairs', () => {
  assert.deepEqual(parseRouteArgument('opencode-go/glm-5.3, claude-code/opus'), [
    { provider: 'opencode-go', model: 'glm-5.3' },
    { provider: 'claude-code', model: 'opus' },
  ])
  assert.throws(() => parseRouteArgument('opus'), /not a provider\/model pair/)
  assert.throws(() => parseRouteArgument('claude-code/'), /not a provider\/model pair/)
})

test('--routes-from copies the policy of a Session created on the fixed Harness', () => {
  // That Session's policy IS the live catalog, so the migration needs no
  // hand-written route list of its own.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-from-'))
  try {
    const live = [
      { provider: 'claude-code', model: 'opus' },
      { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    ]
    const sourceLog = join(dir, 'session-live.v4.jsonl.zstd')
    writeFileSync(sourceLog, frame(plaintext(HEADER, eventLog({ policySeq: 2, policyRoutes: live }))))
    assert.deepEqual(routesFromLog(sourceLog), live)

    const staleDir = join(dir, 'stale')
    mkdirSync(staleDir)
    const staleLog = join(staleDir, 'session.v4.jsonl.zstd')
    writeFileSync(staleLog, frame(plaintext(HEADER, eventLog({ count: 3 }))))
    assert.throws(() => routesFromLog(staleLog), /records no subagent\/model-selection-policy routes to copy/)
    assert.throws(() => routesFromLog(staleDir), /records no subagent\/model-selection-policy routes to copy/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('findSessionLogs walks a sessions root and ignores other files', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-migrate-root-'))
  try {
    const sessionDir = join(root, '--work--', 'session-a')
    mkdirSync(sessionDir, { recursive: true })
    writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), frame(plaintext(HEADER, eventLog({ policySeq: 1 }))))
    writeFileSync(join(sessionDir, 'session.lock'), '')
    writeFileSync(join(sessionDir, 'notes.txt'), 'ignore me')
    assert.deepEqual(findSessionLogs(root), [join(sessionDir, 'session.v4.jsonl.zstd')])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('main needs routes and a target, and defaults to a dry run', () => {
  assert.equal(main(['--session', 'x']), 2)
  assert.equal(main(['--routes', 'p/m']), 2)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-main-'))
  try {
    const logPath = join(dir, 'session.v4.jsonl.zstd')
    const original = frame(plaintext(HEADER, eventLog({ policySeq: 1 })))
    writeFileSync(logPath, original)
    assert.equal(main(['--session', logPath, '--routes', 'p/m']), 0)
    assert.deepEqual(readFileSync(logPath), original)
    assert.equal(main(['--session', logPath, '--routes', 'p/m', '--write', '--json']), 0)
    assert.notDeepEqual(readFileSync(logPath), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
