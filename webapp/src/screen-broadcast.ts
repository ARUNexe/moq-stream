import * as Publish from '@moq/publish'
import * as Moq from '@moq/net'
import { createWebcamCompositor } from './webcam-compositor'

// Start capture within the button gesture. Never request microphone access.
export async function shareScreen(url: string, name: string, preview: HTMLVideoElement, onEnded: () => void, camera?: MediaStream) {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 30, max: 30 } },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    systemAudio: 'include',
    windowAudio: 'system',
    selfBrowserSurface: 'exclude',
  } as DisplayMediaStreamOptions)
  const cleanup: (() => void)[] = [() => stream.getTracks().forEach(track => track.stop())]
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    for (const dispose of cleanup.reverse()) dispose()
    preview.srcObject = null
  }
  try {
    const screenTrack = stream.getVideoTracks()[0] as Publish.Video.StreamTrack | undefined
    const audioTrack = stream.getAudioTracks()[0] as Publish.Audio.StreamTrack | undefined
    if (!screenTrack) throw new Error('The browser did not supply a video track. Select a tab, window, or screen and try again.')
    if (!audioTrack) throw new Error('No audio track was supplied. Enable Share tab audio or Share system audio in the picker. If window audio is unavailable, select a browser tab or Entire Screen.')

    let videoSource: Publish.Video.Source = screenTrack
    if (camera) {
      cleanup.push(() => camera.getTracks().forEach(track => track.stop()))
      const cameraTrack = camera.getVideoTracks()[0]
      if (!cameraTrack) throw new Error('The browser did not supply a webcam video track.')
      cameraTrack.addEventListener('ended', onEnded, { once: true })
      cleanup.push(() => cameraTrack.removeEventListener('ended', onEnded))

      const composite = await createWebcamCompositor(screenTrack, cameraTrack)
      cleanup.push(composite.close)
      videoSource = composite.source
      preview.srcObject = composite.previewStream
    }

    const connection = new Moq.Connection({ url: new URL(url) })
    cleanup.push(() => connection.close())
    const videoCapture = new Publish.Video.Capture({ source: videoSource })
    cleanup.push(() => videoCapture.close())
    const audioCapture = new Publish.Audio.Capture({ source: { track: audioTrack, kind: 'music' }, sampleRate: 48000 })
    cleanup.push(() => audioCapture.close())
    const ready = new Publish.Signals.Signal(false)
    const broadcast = new Publish.Broadcast({ origin: connection.origin, name: Moq.Path.from(name), announce: ready, display: videoCapture.out.display })
    cleanup.push(() => broadcast.close())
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
    // Opus supplies its header after the first encoded frame. Obtain it locally
    // before announcing, so a viewer does not replace its first subscription
    // when that header arrives. Keep local demand until capture stops.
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
    for (const track of stream.getTracks()) track.addEventListener('ended', onEnded, { once: true })
    cleanup.push(() => stream.getTracks().forEach(track => track.removeEventListener('ended', onEnded)))
    if (!camera) preview.srcObject = stream
    return { close }
  } catch (error) {
    close()
    throw error
  }
}
