import assert from 'node:assert/strict'
import { test } from 'node:test'
import { audioPlaybackTime, synchronizeVideoToAudio } from '../src/audio-video-sync.ts'

test('audio output latency delays video instead of advancing it', () => {
  assert.equal(audioPlaybackTime(10000, 1, 1, 0.15), 9850)
})

test('interpolates the 50 ms audio reports using the audio clock', () => {
  assert.equal(audioPlaybackTime(10000, 1, 1.025, 0.025), 10000)
})

test('new reports correct drift without accumulating latency', () => {
  assert.equal(audioPlaybackTime(10050, 1.05, 1.075, 0.025), 10050)
})

function fixture() {
  const context = { currentTime: 1, baseLatency: 0.01, outputLatency: 0.04, state: 'running' }
  const cleanups: (() => void)[] = []
  const originalWaits: number[] = []
  const signal = <T>(value: T) => ({ peek: () => value })
  const player = {
    muted: false, paused: false,
    audio: { out: { context: signal(context), timestamp: signal(10000), stalled: signal(false) } },
    sync: { wait: async (target: number) => { originalWaits.push(target) } },
    signals: {
      run: (fn: (effect: { get: <T>(value: { peek(): T }) => T }) => void) => fn({ get: value => value.peek() }),
      cleanup: (fn: () => void) => cleanups.push(fn),
    },
  }
  synchronizeVideoToAudio(player as unknown as Parameters<typeof synchronizeVideoToAudio>[0])
  return { player, context, originalWaits, close: () => cleanups.forEach(fn => fn()) }
}

test('video waits for audible audio, then advances with its clock', async () => {
  const f = fixture()
  try {
    let presented = false
    const wait = f.player.sync.wait(10000).then(() => { presented = true })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(presented, false, 'Device latency must delay the video frame')
    f.context.currentTime = 1.06
    await wait
    assert.equal(presented, true)
    assert.deepEqual(f.originalWaits, [])
  } finally { f.close() }
})

test('muted playback uses the original video clock', async () => {
  const f = fixture()
  try {
    f.player.muted = true
    await f.player.sync.wait(12000)
    assert.deepEqual(f.originalWaits, [12000])
  } finally { f.close() }
})

test('closing the player releases pending frame waits', async () => {
  const f = fixture()
  const pending = f.player.sync.wait(12000)
  f.close()
  await pending
})
