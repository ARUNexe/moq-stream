import type * as Publish from '@moq/publish'

type CompositorMessage =
  | { type: 'ready' }
  | { type: 'frame'; frame: VideoFrame }
  | { type: 'error'; message: string }
type TrackProcessor = { readable: ReadableStream<VideoFrame> }
type TrackProcessorConstructor = new (options: { track: MediaStreamTrack }) => TrackProcessor

export async function createWebcamCompositor(screenTrack: MediaStreamTrack, cameraTrack: MediaStreamTrack) {
  const screenSettings = screenTrack.getSettings()
  const sourceWidth = screenSettings.width || 1280
  const sourceHeight = screenSettings.height || 720
  const scale = Math.min(1, 1920 / sourceWidth, 1080 / sourceHeight)
  const width = Math.max(2, Math.round(sourceWidth * scale / 2) * 2)
  const height = Math.max(2, Math.round(sourceHeight * scale / 2) * 2)
  const previewCanvas = document.createElement('canvas')
  previewCanvas.width = width
  previewCanvas.height = height
  const previewContext = previewCanvas.getContext('2d')
  if (!previewContext) throw new Error('Could not create the webcam overlay preview.')
  const previewStream = previewCanvas.captureStream(30)
  const screenCopy = screenTrack.clone()
  const cameraCopy = cameraTrack.clone()
  const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: TrackProcessorConstructor }).MediaStreamTrackProcessor
  let screenFrames: ReadableStream<VideoFrame>
  let cameraFrames: ReadableStream<VideoFrame>
  let worker: Worker
  try {
    if (!Processor) throw new Error('This browser does not support webcam overlay frame processing.')
    screenFrames = new Processor({ track: screenCopy }).readable
    cameraFrames = new Processor({ track: cameraCopy }).readable
    worker = new Worker(new URL('./webcam-compositor.worker.ts', import.meta.url), { type: 'module' })
  } catch (error) {
    screenCopy.stop()
    cameraCopy.stop()
    previewStream.getTracks().forEach(track => track.stop())
    throw error
  }

  let readyResolve!: () => void
  let readyReject!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })
  let frameController: ReadableStreamDefaultController<VideoFrame> | undefined
  let stopped = false
  worker.addEventListener('message', (event: MessageEvent<CompositorMessage>) => {
    const message = event.data
    if (message.type === 'ready') readyResolve()
    else if (message.type === 'error') {
      const error = new Error(message.message)
      readyReject(error)
      frameController?.error(error)
    } else {
      try {
        previewContext.drawImage(message.frame, 0, 0, width, height)
        if (frameController?.desiredSize && frameController.desiredSize > 0) frameController.enqueue(message.frame)
        else message.frame.close()
      } catch (error) {
        message.frame.close()
        frameController?.error(error)
      }
    }
  })
  worker.addEventListener('error', event => {
    const error = new Error(event.message || 'The webcam compositor worker failed.')
    readyReject(error)
    frameController?.error(error)
  })

  const frames = new ReadableStream<VideoFrame>({
    start(controller) { frameController = controller },
    cancel() { stop() },
  }, { highWaterMark: 1 })

  function stop() {
    if (stopped) return
    stopped = true
    worker.terminate()
    screenCopy.stop()
    cameraCopy.stop()
    previewStream.getTracks().forEach(track => track.stop())
  }

  try {
    worker.postMessage({
      type: 'start', screenFrames, cameraFrames, width, height,
      pageTimeOrigin: performance.timeOrigin,
    }, [screenFrames, cameraFrames])
    await ready
  } catch (error) {
    stop()
    throw error
  }

  const source: Publish.Video.Source = {
    frames,
    frameRate: screenSettings.frameRate || 30,
  }
  function setOverlay(x: number, y: number, overlayWidth: number) {
    const maxWidth = Math.min(0.6, 0.9 / ((width / height) * 9 / 16))
    const widthFraction = Math.max(0.1, Math.min(maxWidth, overlayWidth))
    const heightFraction = widthFraction * (width / height) * 9 / 16
    const position = {
      x: Math.max(0, Math.min(1 - widthFraction, x)),
      y: Math.max(0, Math.min(1 - heightFraction, y)),
      width: widthFraction,
    }
    worker.postMessage({ type: 'overlay', ...position })
    return position
  }

  return { source, previewStream, close: stop, setOverlay }
}
