import * as Publish from '@moq/publish'
import * as Moq from '@moq/net'
import { createWebcamCompositor } from './webcam-compositor'

// Screen capture can stop delivering frames when the pixels do not change.
// The watch player treats a 500 ms gap as a video stall, so repeat the latest
// image at a low rate while still passing through every new capture frame.
function keepVideoAlive(source: Publish.Video.Source): Publish.Video.Source {
  const processor = (globalThis as unknown as {
    MediaStreamTrackProcessor?: new (options: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> }
  }).MediaStreamTrackProcessor
  const track = source instanceof MediaStreamTrack ? source.clone() : undefined
  if (track && !processor) return source
  const input = track
    ? new (processor!)({ track }).readable
    : 'frames' in source ? source.frames : undefined
  if (!input) {
    track?.stop()
    return source
  }

  const reader = input.getReader()
  let controller: ReadableStreamDefaultController<VideoFrame> | undefined
  let latest: VideoFrame | undefined
  let lastOutputAt = 0
  let lastTimestamp = 0
  let lastInputAt = performance.now()
  let inputFrameCount = 0
  let inputGapLogged = false
  let stopped = false
  const emit = (frame: VideoFrame) => {
    const now = performance.now()
    const timestamp = Math.max(Math.round(now * 1_000), lastTimestamp + 1)
    lastTimestamp = timestamp
    const output = new VideoFrame(frame, { timestamp })
    if (controller?.desiredSize && controller.desiredSize > 0) {
      controller.enqueue(output)
      lastOutputAt = now
    } else output.close()
  }
  const timer = window.setInterval(() => {
    const now = performance.now()
    const inputGap = now - lastInputAt
    if (!inputGapLogged && inputGap >= 1_000) {
      console.info(`[video capture] no new source frames for ${Math.round(inputGap)}ms; received ${inputFrameCount} frames so far`)
      inputGapLogged = true
    }
    if (latest && now - lastOutputAt >= 250) emit(latest)
  }, 100)
  void (async () => {
    try {
      while (!stopped) {
        const { value, done } = await reader.read()
        if (done) break
        if (inputGapLogged) {
          console.info(`[video capture] source frames resumed after ${Math.round(performance.now() - lastInputAt)}ms`)
          inputGapLogged = false
        }
        lastInputAt = performance.now()
        inputFrameCount++
        latest?.close()
        latest = value.clone()
        emit(value)
        value.close()
      }
      if (!stopped) controller?.close()
    } catch (error) {
      if (!stopped) controller?.error(error)
    }
  })()

  const frames = new ReadableStream<VideoFrame>({
    start(value) { controller = value },
    cancel() {
      stopped = true
      window.clearInterval(timer)
      latest?.close()
      latest = undefined
      void reader.cancel()
      track?.stop()
    },
  }, { highWaterMark: 1 })
  return { frames, frameRate: 'frameRate' in source ? source.frameRate : 30 }
}

export type OverlayPosition = { x: number; y: number; width: number }

export type ScreenShareSession = {
  previewStream: MediaStream
  setOverlay(position: OverlayPosition): OverlayPosition
  publish(url: string, name: string): Promise<void>
  close(): void
}

// Capture the screen in response to a user gesture, then let them preview and
// configure the composition before publishing it.
export async function prepareScreenShare(camera: MediaStream | undefined, onEnded: () => void): Promise<ScreenShareSession> {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 30, max: 30 } },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    systemAudio: 'include',
    windowAudio: 'system',
    selfBrowserSurface: 'exclude',
  } as DisplayMediaStreamOptions)
  let compositor: Awaited<ReturnType<typeof createWebcamCompositor>> | undefined
  let cameraTrack: Publish.Video.StreamTrack | undefined
  let closed = false
  let publishedCleanup: (() => void)[] = []
  const stopPublishing = () => {
    for (const dispose of publishedCleanup.reverse()) dispose()
    publishedCleanup = []
  }
  const close = () => {
    if (closed) return
    closed = true
    stopPublishing()
    for (const track of stream.getTracks()) {
      track.removeEventListener('ended', onEnded)
      track.stop()
    }
    cameraTrack?.removeEventListener('ended', onEnded)
    compositor?.close()
  }

  try {
    const screenTrack = stream.getVideoTracks()[0] as Publish.Video.StreamTrack | undefined
    const audioTrack = stream.getAudioTracks()[0] as Publish.Audio.StreamTrack | undefined
    cameraTrack = camera?.getVideoTracks()[0] as Publish.Video.StreamTrack | undefined
    if (!screenTrack) throw new Error('The browser did not supply a video track. Select a tab, window, or screen and try again.')
    if (!audioTrack) throw new Error('No audio track was supplied. Enable Share tab audio or Share system audio in the picker. If window audio is unavailable, select a browser tab or Entire Screen.')
    if (camera && !cameraTrack) throw new Error('The browser did not supply a webcam video track.')
    if (cameraTrack?.readyState === 'ended') throw new Error('The webcam stopped before the preview could start.')

    const rawVideoSource: Publish.Video.Source = cameraTrack
      ? (compositor = await createWebcamCompositor(screenTrack, cameraTrack)).source
      : screenTrack
    const videoSource = keepVideoAlive(rawVideoSource)
    const previewStream = compositor?.previewStream ?? stream
    const setOverlay = (position: OverlayPosition) => {
      if (!compositor) return position
      return compositor.setOverlay(position.x, position.y, position.width)
    }

    for (const track of stream.getTracks()) track.addEventListener('ended', onEnded, { once: true })
    cameraTrack?.addEventListener('ended', onEnded, { once: true })

    return {
      previewStream,
      setOverlay,
      async publish(url, name) {
        if (closed) throw new Error('The screen share preview has ended.')
        const cleanup: (() => void)[] = []
        try {
          const connection = new Moq.Connection({ url: new URL(url) })
          cleanup.push(() => connection.close())
          const videoCapture = new Publish.Video.Capture({ source: videoSource })
          cleanup.push(() => videoCapture.close())
          const audioCapture = new Publish.Audio.Capture({ source: { track: audioTrack, kind: 'music' }, sampleRate: 48000 })
          cleanup.push(() => audioCapture.close())
          const ready = new Publish.Signals.Signal(false)
          const broadcast = new Publish.Broadcast({ origin: connection.origin, name: Moq.Path.from(name), announce: ready, display: videoCapture.out.display })
          cleanup.push(() => broadcast.close())
          const broadcastPath = Moq.Path.from(name)
          const onCatalogRefreshFetch = (event: Event) => {
            const request = (event as CustomEvent<{ broadcast: string; group: number }>).detail
            if (request?.broadcast !== broadcastPath || request.group !== 67) return
            ;(broadcast.catalog as Publish.CatalogProducer & { refresh(): void }).refresh()
            console.info('[moq fetch] group 67 triggered a fresh catalog snapshot for subscribers')
          }
          window.addEventListener('moq:fetch-catalog-refresh', onCatalogRefreshFetch)
          cleanup.push(() => window.removeEventListener('moq:fetch-catalog-refresh', onCatalogRefreshFetch))
          const video = new Publish.Video.Encoder('video', { broadcast, capture: videoCapture, bandwidth: connection.bandwidth, config: { frameRate: 30, maxPixels: 1920 * 1080, maxBitrate: 4_000_000 } })
          cleanup.push(() => video.close())
          // Batch audio frames into 100 ms groups to reduce QUIC stream churn.
          const audio = new Publish.Audio.Encoder('audio', {
            broadcast,
            capture: audioCapture,
            bandwidth: connection.bandwidth,
            codec: { mime: 'opus', bitrate: 96000 },
            groupDuration: Moq.Time.Milli(100),
          })
          cleanup.push(() => audio.close())
          const effects = new Publish.Signals.Effect()
          cleanup.push(() => effects.close())
          const configured = effects.computed(effect =>
            !!effect.get(video.out.catalog) && !!effect.get(audio.out.catalog))
          // Prime Opus metadata before announcing so viewers get a stable first subscription.
          effects.run(effect => {
            if (!effect.get(configured)) return
            const net = effect.get(broadcast.net)
            if (!net) return
            const warmup = net.track('audio').subscribe()
            effect.cleanup(() => warmup.close())
          })
          effects.run(effect => {
            ready.set(!!effect.get(video.out.catalog) && !!effect.get(audio.out.catalog)?.description)
          })
          publishedCleanup = cleanup
        } catch (error) {
          for (const dispose of cleanup.reverse()) dispose()
          throw error
        }
      },
      close,
    }
  } catch (error) {
    close()
    throw error
  }
}
