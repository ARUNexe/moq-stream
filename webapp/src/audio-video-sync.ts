import type MoqWatch from '@moq/watch/element'
import type { Time } from '@moq/net'

// The audio ring reports the next sample to render every 50 ms. Interpolate
// between reports with the AudioContext clock, then account for device latency.
export function audioPlaybackTime(
  timestamp: number,
  observedContextTime: number,
  contextTime: number,
  latencySeconds: number,
) {
  return timestamp + (contextTime - observedContextTime - latencySeconds) * 1000
}

// ADMIN CHANGE: optional diagnostic override layered over moq-watch's shared sync clock.
export function synchronizeVideoToAudio(player: MoqWatch, initiallyEnabled = true) {
  const originalWait = player.sync.wait.bind(player.sync)
  let closed = false
  let enabled = initiallyEnabled
  let context: AudioContext | undefined
  let timestamp: number | undefined
  let observedContextTime = 0
  const pending = new Map<ReturnType<typeof setTimeout>, () => void>()

  player.signals.run(effect => {
    context = effect.get(player.audio.out.context) as AudioContext | undefined
    timestamp = effect.get(player.audio.out.timestamp) as number | undefined
    observedContextTime = context?.currentTime ?? 0
  })

  const sleep = () => new Promise<void>(resolve => {
    const timer = setTimeout(() => { pending.delete(timer); resolve() }, 10)
    pending.set(timer, resolve)
  })

  player.sync.wait = async (target: Time.Milli) => {
    while (!closed) {
      if (!enabled) return originalWait(target)
      // With audio off, retain the normal video-only playback clock.
      if (player.muted || player.paused || !context || context.state !== 'running') {
        return originalWait(target)
      }
      // Do not let video run ahead while audio starts or refills its ring.
      if (timestamp !== undefined && timestamp > 0 && !player.audio.out.stalled.peek()) {
        const latency = context.baseLatency + (context.outputLatency || 0)
        const audible = audioPlaybackTime(timestamp, observedContextTime, context.currentTime, latency)
        if (target <= audible + 5) return
      }
      await sleep()
    }
  }

  player.signals.cleanup(() => {
    closed = true
    player.sync.wait = originalWait
    for (const [timer, resolve] of pending) { clearTimeout(timer); resolve() }
    pending.clear()
  })

  return {
    setEnabled(value: boolean) { enabled = value },
  }
}
