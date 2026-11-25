import '@moq/watch/element'
import '@moq/watch/ui'
import * as Moq from '@moq/net'
import { prepareScreenShare, type OverlayPosition, type ScreenShareSession } from './screen-broadcast'
import { synchronizeVideoToAudio } from './audio-video-sync'
import type MoqWatch from '@moq/watch/element'
import './style.css'


const app = document.querySelector<HTMLDivElement>('#app')!

app.innerHTML = `
  <header class="topbar">
    <a class="brand" href="#streams" aria-label="Moq Live home"><span class="brand-mark">m</span><span>moq<span class="brand-dot">.</span>live</span></a>
    <nav class="main-nav" aria-label="Main navigation"><a class="nav-link active" href="#streams">Browse</a></nav>
    <div class="topbar-actions"><span class="relay-status"><i></i> RELAY</span><button class="go-live-button" id="open-live"><span class="plus">+</span> Go live</button><span class="avatar" aria-label="Your profile">G</span></div>
  </header>

  <main class="page-shell" id="streams">
    <section class="browse-heading">
      <div><p class="eyebrow">MOQ LIVE</p><h1>Live streams</h1><p class="subheading">Find something happening right now.</p></div>
      <label class="search-box"><span aria-hidden="true">&#x2315;</span><input id="stream-search" type="search" placeholder="Search live streams" autocomplete="off" aria-label="Search live streams"></label>
    </section>

    <section class="stream-section" aria-labelledby="streams-title">
      <div class="section-heading"><div><h2 id="streams-title">Live now</h2><span id="stream-count" class="stream-count">Connecting to relay…</span></div><span class="section-live"><i></i> LIVE</span></div>
      <div id="stream-grid" class="stream-grid" aria-live="polite"></div>
      <div id="empty-state" class="empty-state" hidden><div class="empty-icon">&#x223F;</div><h3 id="empty-title">No live streams yet</h3><p id="empty-copy">Start a broadcast and it will appear here.</p><button class="empty-action" id="empty-go-live">Go live <span>&#x2197;</span></button></div>
    </section>
    <footer class="site-footer"><span>LOW LATENCY VIDEO, POWERED BY <b>MOQ</b> <span class="footer-spark">&#x2733;</span> CLOUDFLARE</span></footer>
  </main>

  <section class="watch-page" id="watch-page" hidden aria-live="polite">
    <div class="watch-toolbar"><button class="back-button" id="back-to-streams" type="button">&#x2190;<span>All streams</span></button></div>
    <div class="watch-heading"><div><p class="eyebrow">NOW WATCHING</p><h1 id="watch-title"></h1></div><span class="watch-live"><i></i> LIVE</span></div>
    <div class="watch-player" id="watch-player"></div>
    <div class="watch-footer"><span>Live creator</span></div>
  </section>

  <section class="broadcast-page" id="broadcast-page" hidden>
    <div class="broadcast-toolbar"><button class="back-button" id="broadcast-back" type="button">&#x2190;<span>Back to streams</span></button><span class="eyebrow">LIVE STUDIO</span></div>
    <div class="broadcast-heading"><p class="eyebrow">CREATE A BROADCAST</p><h1>Set up your stream</h1><p>Choose what to share, arrange your preview, then go live.</p></div>
    <div class="studio-layout">
      <div class="studio-preview-column">
        <div class="studio-preview-stage" id="studio-preview-stage">
          <video id="studio-preview" autoplay muted playsinline hidden></video>
          <div class="studio-placeholder" id="studio-placeholder"><span class="studio-placeholder-icon">◉</span><b>Your preview will appear here</b><span>Choose a screen or tab to start setting up.</span></div>
          <div class="overlay-editor" id="overlay-editor" hidden aria-label="Webcam overlay; drag to move, use the corner to resize"><span class="overlay-editor-label">CAM</span><span class="overlay-resize-handle" aria-hidden="true"></span></div>
        </div>
        <div class="preview-caption"><span id="preview-status">No source selected</span><span id="overlay-hint" hidden>Drag webcam to move · drag corner to resize</span></div>
      </div>
      <aside class="studio-settings">
       <div id="studio-setup">
        <label class="field-label" for="stream-title">STREAM TITLE</label>
        <input class="title-input" id="stream-title" maxlength="48" placeholder="What are you streaming?" autocomplete="off">
        <p class="field-help">Select a tab, window, or entire screen. Enable audio sharing in the picker.</p>
        <label class="webcam-option"><input id="webcam-overlay" type="checkbox"><span><b>Add webcam overlay</b><small>Move and resize it anywhere in the preview.</small></span></label>
        <p class="field-help" id="capture-error" role="alert" hidden></p>
        <button class="source-button" id="choose-screen" type="button">Choose screen &amp; preview <span>&#x2197;</span></button>
        <button class="start-button" id="start-broadcast" type="button" disabled>Go live <span>&#x2197;</span></button>
       </div>
        <div class="publisher-panel" id="publisher-panel" hidden>
          <div class="publisher-state"><span class="live-badge"><i></i> LIVE</span><span id="publisher-title"></span></div>
          <button class="stop-button" id="stop-broadcast" type="button">Stop broadcast</button>
        </div>
      </aside>
    </div>
  </section>
  <div class="live-dock" id="live-dock" hidden><span class="dock-pulse"></span><div><b>You’re live</b><small id="dock-title"></small></div><button id="manage-live">Manage</button><button class="dock-stop" id="dock-stop" aria-label="Stop broadcast">×</button></div>
  <div class="toast" id="toast" role="status"></div>
`

type StreamInfo = { path: string; title: string }
const streams = new Map<string, StreamInfo>()
const streamGrid = document.querySelector<HTMLDivElement>('#stream-grid')!
const browsePage = document.querySelector<HTMLElement>('#streams')!
const emptyState = document.querySelector<HTMLDivElement>('#empty-state')!
const streamCount = document.querySelector<HTMLSpanElement>('#stream-count')!
const searchInput = document.querySelector<HTMLInputElement>('#stream-search')!
const broadcastPage = document.querySelector<HTMLElement>('#broadcast-page')!
const titleInput = document.querySelector<HTMLInputElement>('#stream-title')!
const webcamCheckbox = document.querySelector<HTMLInputElement>('#webcam-overlay')!
const captureError = document.querySelector<HTMLParagraphElement>('#capture-error')!
const chooseScreenButton = document.querySelector<HTMLButtonElement>('#choose-screen')!
const startBroadcastButton = document.querySelector<HTMLButtonElement>('#start-broadcast')!
const studioSetup = document.querySelector<HTMLElement>('#studio-setup')!
const publisherPanel = document.querySelector<HTMLDivElement>('#publisher-panel')!
const previewVideo = document.querySelector<HTMLVideoElement>('#studio-preview')!
const previewStage = document.querySelector<HTMLDivElement>('#studio-preview-stage')!
const previewPlaceholder = document.querySelector<HTMLDivElement>('#studio-placeholder')!
const previewStatus = document.querySelector<HTMLSpanElement>('#preview-status')!
const overlayEditor = document.querySelector<HTMLDivElement>('#overlay-editor')!
const overlayHint = document.querySelector<HTMLSpanElement>('#overlay-hint')!
const toast = document.querySelector<HTMLDivElement>('#toast')!
const watchPage = document.querySelector<HTMLElement>('#watch-page')!
const watchHost = document.querySelector<HTMLDivElement>('#watch-player')!
const watchTitle = document.querySelector<HTMLHeadingElement>('#watch-title')!

type RelayCredentials = { relay_url: string; token: string }
let subscriberUrl = ''
let publishUrl = ''
let relayCredentialsReady = false
let publisher: { close(): void } | null = null
let starting = false
let publishedPath: string | null = null
let toastTimeout = 0
let webcamStream: MediaStream | null = null
let webcamLoading = false
let shareSession: ScreenShareSession | null = null
let overlayPosition: OverlayPosition = { x: 0.735, y: 0.84, width: 0.24 }

function releaseWebcam() {
  webcamStream?.getTracks().forEach(track => track.stop())
  webcamStream = null
}

async function fetchRelayCredentials(operation: 'publish' | 'subscribe'): Promise<RelayCredentials> {
  const response = await fetch(`/api/relay/${operation}`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`Could not load ${operation} credentials (${response.status})`)
  return response.json() as Promise<RelayCredentials>
}

function relayUrl(credentials: RelayCredentials) {
  return `${credentials.relay_url.replace(/\/$/, '')}/${credentials.token}`
}

function displayTitle(path: string) {
  const slug = path.slice('live/'.length).replace(/-[a-f0-9]{8}(?:\.hang)?$/i, '')
  return slug.split('-').filter(Boolean).map((word) => word[0]?.toUpperCase() + word.slice(1)).join(' ') || 'Live stream'
}

function makeStreamCard(stream: StreamInfo) {
  const card = document.createElement('button')
  card.className = 'stream-card'
  card.type = 'button'
  card.dataset.path = stream.path
  const title = document.createElement('h3')
  title.className = 'stream-card-title'
  title.textContent = stream.title
  card.append(title)
  card.addEventListener('click', () => {
    location.hash = `watch/${encodeURIComponent(stream.path)}`
  })
  return card
}

function watchPath() {
  const prefix = '#watch/'
  if (!location.hash.startsWith(prefix)) return undefined
  try {
    return decodeURIComponent(location.hash.slice(prefix.length))
  } catch {
    return undefined
  }
}

function renderWatchPage() {
  const path = watchPath()
  if (!path) {
    watchPage.hidden = true
    watchHost.replaceChildren()
    delete watchHost.dataset.path
    return
  }

  const stream = streams.get(path) ?? { path, title: displayTitle(path) }
  watchTitle.textContent = stream.title
  watchPage.hidden = false
  if (!subscriberUrl) return
  if (watchHost.dataset.path === path) return

  const player = document.createElement('moq-watch') as MoqWatch
  const playerUi = document.createElement('moq-watch-ui')
  synchronizeVideoToAudio(player)
  player.setAttribute('url', subscriberUrl)
  player.setAttribute('name', path)
  player.setAttribute('muted', '')
  player.setAttribute('delay', '750ms')
  player.setAttribute('buffer', '750ms')
  const canvas = document.createElement('canvas')
  player.append(canvas)
  playerUi.append(player)
  // Keep audio delivery active while this page is open. Mute can then stop
  // playback without racing an unsubscribe against the next subscribe.
  player.signals.run(effect => {
    const broadcast = effect.get(player.broadcast.out.active) as Moq.Broadcast.Consumer | undefined
    const track = effect.get(player.audio.source.out.track) as string | undefined
    if (!broadcast || !track) return
    const subscription = broadcast.track(track).subscribe()
    effect.cleanup(() => subscription.close())
  })
  watchHost.replaceChildren(playerUi)
  watchHost.dataset.path = path
}

function renderStreams() {
  const query = searchInput.value.trim().toLowerCase()
  const visibleStreams = [...streams.values()].filter((stream) => stream.title.toLowerCase().includes(query))
  const visiblePaths = new Set(visibleStreams.map((stream) => stream.path))

  for (const child of [...streamGrid.children]) {
    const card = child as HTMLElement
    if (!streams.has(card.dataset.path ?? '')) card.remove()
    else card.hidden = !visiblePaths.has(card.dataset.path ?? '')
  }
  for (const stream of visibleStreams) {
    if (!streamGrid.querySelector(`[data-path="${CSS.escape(stream.path)}"]`)) streamGrid.append(makeStreamCard(stream))
  }

  streamCount.textContent = query
    ? `${visibleStreams.length} ${visibleStreams.length === 1 ? 'match' : 'matches'}`
    : `${streams.size} ${streams.size === 1 ? 'stream' : 'streams'}`
  emptyState.hidden = visibleStreams.length > 0
  document.querySelector('#empty-title')!.textContent = streams.size === 0 ? 'No live streams yet' : 'No streams match your search'
  document.querySelector('#empty-copy')!.textContent = streams.size === 0 ? 'Start a broadcast and it will appear here.' : 'Try another search.'
  document.querySelector<HTMLButtonElement>('#empty-go-live')!.hidden = streams.size > 0
  renderWatchPage()
}

function startDiscovery() {
  const connection = new Moq.Connection({ url: new URL(subscriberUrl), discovery: true })
  const announcements = connection.announced()
  void (async () => {
    try {
      for await (const update of announcements) {
        const path = String(update.prefix)
        if (!path.startsWith('live/') || path === 'live/') continue
        if (update.kind === 'retracted') streams.delete(path)
        else streams.set(path, { path, title: displayTitle(path) })
        renderStreams()
      }
    } catch (error) {
      console.error('Live stream discovery stopped', error)
      showToast('Could not load live streams. Check the relay connection.')
    }
  })()
}

function slugify(value: string) {
  return value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36) || 'stream'
}

function previewContentRect() {
  const bounds = previewStage.getBoundingClientRect()
  const aspect = previewVideo.videoWidth && previewVideo.videoHeight
    ? previewVideo.videoWidth / previewVideo.videoHeight
    : 16 / 9
  let width = bounds.width
  let height = bounds.height
  if (width / height > aspect) width = height * aspect
  else height = width / aspect
  return { left: (bounds.width - width) / 2, top: (bounds.height - height) / 2, width, height, aspect }
}

function updateOverlayEditor() {
  if (overlayEditor.hidden || !previewVideo.videoWidth || !previewVideo.videoHeight) return
  const area = previewContentRect()
  const width = overlayPosition.width * area.width
  const height = overlayPosition.width * area.aspect * 9 / 16 * area.height
  overlayEditor.style.left = `${area.left + overlayPosition.x * area.width}px`
  overlayEditor.style.top = `${area.top + overlayPosition.y * area.height}px`
  overlayEditor.style.width = `${width}px`
  overlayEditor.style.height = `${height}px`
}

let overlayDrag: { pointerId: number; mode: 'move' | 'resize'; startX: number; startY: number; start: OverlayPosition } | undefined
overlayEditor.addEventListener('pointerdown', event => {
  if (!shareSession || overlayEditor.hidden) return
  event.preventDefault()
  overlayDrag = {
    pointerId: event.pointerId,
    mode: (event.target as HTMLElement).closest('.overlay-resize-handle') ? 'resize' : 'move',
    startX: event.clientX,
    startY: event.clientY,
    start: { ...overlayPosition },
  }
  overlayEditor.setPointerCapture(event.pointerId)
})
overlayEditor.addEventListener('pointermove', event => {
  if (!overlayDrag || overlayDrag.pointerId !== event.pointerId || !shareSession) return
  const area = previewContentRect()
  if (!area.width || !area.height) return
  const dx = (event.clientX - overlayDrag.startX) / area.width
  const dy = (event.clientY - overlayDrag.startY) / area.height
  const resizeY = dy / (area.aspect * 9 / 16)
  const resizeDelta = Math.abs(dx) >= Math.abs(resizeY) ? dx : resizeY
  const next = overlayDrag.mode === 'resize'
    ? { ...overlayDrag.start, width: Math.max(0.1, Math.min(0.6, overlayDrag.start.width + resizeDelta)) }
    : { ...overlayDrag.start, x: overlayDrag.start.x + dx, y: overlayDrag.start.y + dy }
  overlayPosition = shareSession.setOverlay(next)
  updateOverlayEditor()
})
overlayEditor.addEventListener('pointerup', event => {
  if (overlayDrag?.pointerId === event.pointerId) overlayDrag = undefined
})
overlayEditor.addEventListener('pointercancel', () => { overlayDrag = undefined })
previewVideo.addEventListener('loadedmetadata', updateOverlayEditor)
new ResizeObserver(updateOverlayEditor).observe(previewStage)

function openBroadcastPage() {
  browsePage.hidden = true
  watchPage.hidden = true
  broadcastPage.hidden = false
  studioSetup.hidden = !!publisher
  publisherPanel.hidden = !publisher
}

function clearScreenPreview() {
  shareSession?.close()
  shareSession = null
  previewVideo.pause()
  previewVideo.srcObject = null
  previewVideo.hidden = true
  previewPlaceholder.hidden = false
  overlayEditor.hidden = true
  overlayHint.hidden = true
  previewStatus.textContent = 'No source selected'
  chooseScreenButton.textContent = 'Choose screen & preview'
  startBroadcastButton.disabled = true
  chooseScreenButton.disabled = false
}

function leaveBroadcastPage() {
  if (!publisher) {
    clearScreenPreview()
    releaseWebcam()
    webcamCheckbox.checked = false
    webcamCheckbox.disabled = false
  }
  broadcastPage.hidden = true
  browsePage.hidden = false
}

function stopBroadcast() {
  publisher?.close()
  publisher = null
  clearScreenPreview()
  releaseWebcam()
  webcamCheckbox.checked = false
  webcamCheckbox.disabled = false
  studioSetup.hidden = false
  publisherPanel.hidden = true
  if (publishedPath) streams.delete(publishedPath)
  publishedPath = null
  document.querySelector<HTMLDivElement>('#live-dock')!.hidden = true
  broadcastPage.hidden = true
  browsePage.hidden = false
  renderStreams()
  showToast('Broadcast stopped.')
}

document.querySelectorAll<HTMLButtonElement>('#open-live, #empty-go-live').forEach((button) => button.addEventListener('click', openBroadcastPage))
document.querySelector<HTMLButtonElement>('#broadcast-back')!.addEventListener('click', leaveBroadcastPage)
webcamCheckbox.addEventListener('change', async () => {
  captureError.hidden = true
  if (!webcamCheckbox.checked) {
    releaseWebcam()
    return
  }

  webcamLoading = true
  webcamCheckbox.disabled = true
  try {
    webcamStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
    if (!webcamCheckbox.checked) releaseWebcam()
  } catch (error) {
    webcamCheckbox.checked = false
    captureError.textContent = error instanceof Error ? `Could not access the webcam: ${error.message}` : 'Could not access the webcam.'
    captureError.hidden = false
  } finally {
    webcamLoading = false
    webcamCheckbox.disabled = false
  }
})
document.querySelector<HTMLButtonElement>('#stop-broadcast')!.addEventListener('click', stopBroadcast)
document.querySelector<HTMLButtonElement>('#dock-stop')!.addEventListener('click', stopBroadcast)
document.querySelector<HTMLButtonElement>('#manage-live')!.addEventListener('click', openBroadcastPage)
document.querySelector<HTMLButtonElement>('#back-to-streams')!.addEventListener('click', () => { location.hash = 'streams' })
searchInput.addEventListener('input', renderStreams)

chooseScreenButton.addEventListener('click', async () => {
  if (webcamLoading || (webcamCheckbox.checked && !webcamStream)) {
    showToast('Wait for webcam access to finish, or turn off the webcam overlay.')
    return
  }
  clearScreenPreview()
  captureError.hidden = true
  chooseScreenButton.disabled = true
  try {
    const camera = webcamCheckbox.checked ? webcamStream ?? undefined : undefined
    webcamCheckbox.disabled = true
    const session = await prepareScreenShare(camera, () => {
      if (publisher) stopBroadcast()
      else {
        clearScreenPreview()
        releaseWebcam()
        webcamCheckbox.checked = false
        webcamCheckbox.disabled = false
        showToast('Screen sharing ended.')
      }
    })
    shareSession = session
    previewVideo.srcObject = session.previewStream
    previewVideo.hidden = false
    previewPlaceholder.hidden = true
    previewStatus.textContent = webcamCheckbox.checked ? 'Screen and webcam preview' : 'Screen preview'
    webcamCheckbox.disabled = true
    chooseScreenButton.disabled = false
    chooseScreenButton.textContent = 'Choose another source'
    await previewVideo.play().catch(() => undefined)
    if (webcamCheckbox.checked) {
      await new Promise<void>(resolve => {
        if (previewVideo.videoWidth) resolve()
        else previewVideo.addEventListener('loadedmetadata', () => resolve(), { once: true })
      })
      overlayPosition = {
        x: 0.735,
        y: 1 - 0.24 * (previewVideo.videoWidth / previewVideo.videoHeight) * 9 / 16 - 0.025,
        width: 0.24,
      }
      overlayPosition = session.setOverlay(overlayPosition)
      overlayEditor.hidden = false
      overlayHint.hidden = false
      updateOverlayEditor()
    }
    startBroadcastButton.disabled = false
  } catch (error) {
    chooseScreenButton.disabled = false
    webcamCheckbox.disabled = false
    captureError.textContent = error instanceof Error ? error.message : 'Screen sharing failed.'
    captureError.hidden = false
  }
})

document.querySelector<HTMLButtonElement>('#start-broadcast')!.addEventListener('click', async () => {
  if (publisher || starting) return
  if (!shareSession) {
    showToast('Choose a screen and preview it before going live.')
    return
  }
  const session = shareSession
  if (!relayCredentialsReady) {
    showToast('Relay credentials are still loading. Please try again.')
    return
  }
  const title = titleInput.value.trim()
  if (!title) {
    titleInput.focus()
    showToast('Add a title for your stream first.')
    return
  }
  captureError.hidden = true
  captureError.textContent = ''
  starting = true
  startBroadcastButton.disabled = true
  const path = `live/${slugify(title)}-${crypto.randomUUID().slice(0, 8)}.hang`
  try {
    await session.publish(publishUrl, path)
    publisher = session
    publishedPath = path
    studioSetup.hidden = true
    publisherPanel.hidden = false
    document.querySelector<HTMLSpanElement>('#publisher-title')!.textContent = title
    document.querySelector<HTMLSpanElement>('#dock-title')!.textContent = title
    document.querySelector<HTMLDivElement>('#live-dock')!.hidden = false
    showToast(webcamCheckbox.checked ? 'You’re live with your screen and webcam.' : 'You’re live.')
  } catch (error) {
    captureError.textContent = error instanceof Error ? error.message : 'Screen sharing failed.'
    captureError.hidden = false
    showToast(captureError.textContent)
  } finally {
    starting = false
    startBroadcastButton.disabled = !shareSession
  }
})

function showToast(message: string) {
  toast.textContent = message
  toast.classList.add('show')
  window.clearTimeout(toastTimeout)
  toastTimeout = window.setTimeout(() => toast.classList.remove('show'), 3000)
}

searchInput.value = ''
renderStreams()
window.addEventListener('hashchange', renderWatchPage)
renderWatchPage()
void (async () => {
  try {
    const [publishCredentials, subscribeCredentials] = await Promise.all([
      fetchRelayCredentials('publish'),
      fetchRelayCredentials('subscribe'),
    ])
    publishUrl = relayUrl(publishCredentials)
    subscriberUrl = relayUrl(subscribeCredentials)
    relayCredentialsReady = true
    startDiscovery()
    renderWatchPage()
  } catch (error) {
    console.error('Could not load relay credentials', error)
    streamCount.textContent = 'Relay unavailable'
    showToast('Could not connect to the relay. Check the server configuration.')
  }
})()
