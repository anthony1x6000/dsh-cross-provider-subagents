// A child whose turn errors with step input still queued (a background-job
// notice) never settles: the harness waits for an inbox nothing will drain, so
// the parent's subagent/delegate call hangs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'

import { installFailedChildRelease } from '../lib/failed-child.js'

async function endTurn({ kind = 'error', origin = 'subagent' } = {}) {
  const listeners = new Map()
  const inbox = {
    nextStep: [{ id: 'job-notice' }],
    nextTurn: [{ id: 'follow-up' }],
    remove(id) {
      this.nextStep = this.nextStep.filter((message) => message.id !== id)
      this.nextTurn = this.nextTurn.filter((message) => message.id !== id)
    },
  }
  const ctx = {
    on: (name, listener) => listeners.set(name, listener),
    get: (name) => (name === 'agents' ? { get: (id) => (id === 'child' ? { inbox } : undefined) } : undefined),
  }
  installFailedChildRelease(ctx)
  listeners.get('session/event')(
    { id: 'child', header: { origin } },
    { type: 'turn/end', data: { turn: 1, reason: { kind } } },
  )
  await tick()
  return inbox
}

test('a failed child turn drops queued step input so the parent gets the failure', async () => {
  const inbox = await endTurn()
  assert.deepEqual(inbox.nextStep, [])
  assert.deepEqual(inbox.nextTurn, [{ id: 'follow-up' }], 'queued prompts still start their own turn')
})

test('completed child turns and top-level sessions keep their input', async () => {
  assert.equal((await endTurn({ kind: 'completed' })).nextStep.length, 1)
  assert.equal((await endTurn({ origin: undefined })).nextStep.length, 1)
})
