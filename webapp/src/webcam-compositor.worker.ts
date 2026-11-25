type WorkerMessage =
  | { type: 'start'; screenFrames: ReadableStream<VideoFrame>; cameraFrames: ReadableStream<VideoFrame>; width: number; height: number; pageTimeOrigin: number }
  | { type: 'overlay'; x: number; y: number; width: number }

const scope = self as unknown as {
  addEventListener(type: 'message', listener: (event: MessageEvent<WorkerMessage>) => void): void
  postMessage(message: unknown, transfer?: Transferable[]): void
}

let screenReader: ReadableStreamDefaultReader<VideoFrame> | undefined
let cameraReader: ReadableStreamDefaultReader<VideoFrame> | undefined
let cameraFrame: VideoFrame | undefined
let canvas: OffscreenCanvas | undefined
let context: OffscreenCanvasRenderingContext2D | undefined
let lastTimestamp = 0
let pageTimeOrigin = 0
let overlay = { x: 0.735, y: 0.84, width: 0.24 }

function reportError(error: unknown) {
  scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) })
}

function drawCamera(frame: VideoFrame, x: number, y: number, width: number, height: number) {
  if (!context) return
  if (!frame.displayWidth || !frame.displayHeight) return
  const boxAspect = width / height
  const frameAspect = frame.displayWidth / frame.displayHeight
  const cropWidth = frameAspect > boxAspect ? frame.displayHeight * boxAspect : frame.displayWidth
  const cropHeight = frameAspect > boxAspect ? frame.displayHeight : frame.displayWidth / boxAspect
  const cropX = (frame.displayWidth - cropWidth) / 2
  const cropY = (frame.displayHeight - cropHeight) / 2
  context.drawImage(frame, cropX, cropY, cropWidth, cropHeight, x, y, width, height)
}

async function pumpCamera() {
  if (!cameraReader) return
  try {
    while (true) {
      const { value, done } = await cameraReader.read()
      if (done) return
      cameraFrame?.close()
      cameraFrame = value
    }
  } catch (error) {
    reportError(error)
  }
}

async function pumpScreen() {
  if (!screenReader || !context || !canvas) return
  try {
    while (true) {
      const { value, done } = await screenReader.read()
      if (done) throw new Error('The shared screen stopped producing video frames.')
      try {
        const insetWidth = Math.round(canvas.width * overlay.width)
        const insetHeight = Math.round(insetWidth * 9 / 16)
        const x = Math.round(canvas.width * overlay.x)
        const y = Math.round(canvas.height * overlay.y)
        const margin = Math.round(canvas.width * 0.006)
        context.drawImage(value, 0, 0, canvas.width, canvas.height)
        if (cameraFrame) {
          context.save()
          context.shadowColor = '#000a'
          context.shadowBlur = Math.max(6, margin / 2)
          context.fillStyle = '#111'
          context.fillRect(x - 2, y - 2, insetWidth + 4, insetHeight + 4)
          context.shadowBlur = 0
          drawCamera(cameraFrame, x, y, insetWidth, insetHeight)
          context.restore()
        }
        // FrameSource timestamps share the page's performance.now() epoch used by audio.
        const pageTime = performance.timeOrigin + performance.now() - pageTimeOrigin
        const timestamp = Math.max(Math.round(pageTime * 1_000), lastTimestamp + 1)
        lastTimestamp = timestamp
        const frame = new VideoFrame(canvas, { timestamp })
        try {
          scope.postMessage({ type: 'frame', frame }, [frame])
        } catch (error) {
          frame.close()
          throw error
        }
      } finally {
        value.close()
      }
    }
  } catch (error) {
    reportError(error)
  }
}

scope.addEventListener('message', event => {
  const message = event.data
  if (message.type === 'overlay') {
    overlay = { x: message.x, y: message.y, width: message.width }
    return
  }
  try {
    screenReader = message.screenFrames.getReader()
    cameraReader = message.cameraFrames.getReader()
    pageTimeOrigin = message.pageTimeOrigin
    canvas = new OffscreenCanvas(message.width, message.height)
    overlay.y = 1 - overlay.width * (canvas.width / canvas.height) * 9 / 16 - 0.025
    context = canvas.getContext('2d') ?? undefined
    if (!context) throw new Error('Could not create the webcam compositor canvas.')
    void pumpCamera()
    scope.postMessage({ type: 'ready' })
    void pumpScreen()
  } catch (error) {
    reportError(error)
  }
})
