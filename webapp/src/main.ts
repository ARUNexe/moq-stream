import '@moq/watch/element'
import '@moq/watch/ui'
import { prepareScreenShare, type OverlayPosition, type ScreenShareSession } from './screen-broadcast'
import type MoqWatch from '@moq/watch/element'
import { joinCatalog } from './catalog-join'
import './style.css'


const app = document.querySelector<HTMLDivElement>('#app')!
const isPhone = (() => {
  const userAgentData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData
  return userAgentData?.mobile ?? /iPhone|iPod|Android.*Mobile|Windows Phone|webOS|BlackBerry|Opera Mini/i.test(navigator.userAgent)
})()
const appStartupAt = performance.now()
const markAppStartup = (stage: string) => console.info('[app startup] ' + Math.round(performance.now() - appStartupAt) + 'ms ' + stage)
let watchRouteSeen = false
let initialStreamListLoaded = false

app.innerHTML = `
  <header class="topbar">
    <a class="brand" href="#streams" aria-label="Moq Live home"><span class="brand-mark">m</span><span>moq<span class="brand-dot">.</span>live</span></a>
    <nav class="main-nav" aria-label="Main navigation"><a class="nav-link" data-route="browse" href="#streams">Browse</a><a class="nav-link" data-route="about" href="#about">About</a></nav>
    <div class="topbar-actions"><span class="relay-status"><i></i> SERVER</span><button class="go-live-button" id="open-live"><span class="plus">+</span> Go live</button><button class="profile-button" id="open-profile" type="button" aria-label="Edit username"><span class="avatar" id="username-avatar">G</span><span id="username-label">Guest</span></button></div>
  </header>

  <main class="page-shell" id="streams">
    <section class="browse-heading">
      <div><p class="eyebrow">MOQ LIVE</p><h1>Live streams</h1><p class="subheading">Find something happening right now.</p></div>
      <label class="search-box"><span aria-hidden="true">&#x2315;</span><input id="stream-search" type="search" placeholder="Search live streams" autocomplete="off" aria-label="Search live streams"></label>
    </section>
    <p class="desktop-live-note" id="desktop-live-note" hidden>Going live is available on PC web. You can still watch streams here.</p>

    <section class="stream-section" aria-labelledby="streams-title">
      <div class="section-heading"><div><h2 id="streams-title">Live now</h2><span id="stream-count" class="stream-count">Connecting to server…</span></div><span class="section-live"><i></i> LIVE</span></div>
      <div id="stream-grid" class="stream-grid" aria-live="polite"></div>
      <div id="empty-state" class="empty-state" hidden><div class="empty-icon">&#x223F;</div><h3 id="empty-title">No live streams yet</h3><p id="empty-copy">Start a broadcast and it will appear here.</p><button class="empty-action" id="empty-go-live">Go live <span>&#x2197;</span></button></div>
    </section>
    <footer class="site-footer"><span>LOW LATENCY VIDEO, POWERED BY <b>MOQ</b> <span class="footer-spark">&#x2733;</span> CLOUDFLARE</span></footer>
  </main>

  <main class="about-page" id="about-page" hidden>
    <p class="eyebrow">ABOUT MOQ LIVE</p>
    <h1>Live video, built for low delay.</h1>
    <p class="about-intro">Moq Live lets people start a live stream and watch it with low delay in a web browser.</p>
    <section class="about-card" aria-labelledby="about-how-title">
      <h2 id="about-how-title">How it works</h2>
      <p>The website uses a small Rust server to load the app, list active streams, and issue access details. When a creator goes live, the server asks Cloudflare to create a MoQ relay for that stream. The creator’s browser sends the media to the relay, and viewers’ browsers connect to the same relay to receive it.</p>
      <p>The relay carries the live media between browsers. The Rust server manages stream details and access; it does not process the video.</p>
    </section>
    <div class="about-links"><a class="about-link" href="https://arunix.in/blogs/live-moq.html" target="_blank" rel="noopener noreferrer">Read the detailed blog <span aria-hidden="true">&#x2197;</span></a><a class="about-link" href="https://arunix.in/" target="_blank" rel="noopener noreferrer">Visit arunix.in <span aria-hidden="true">&#x2197;</span></a></div>
  </main>

  <section class="watch-page" id="watch-page" hidden aria-live="polite">
    <div class="watch-toolbar"><button class="back-button" id="back-to-streams" type="button">&#x2190;<span>All streams</span></button></div>
    <div class="watch-heading"><div><p class="eyebrow">NOW WATCHING</p><h1 id="watch-title"></h1></div><span class="watch-live"><i></i> LIVE <span class="watch-viewer-count" id="watch-viewer-count">0 watching</span></span></div>
    <div class="watch-stage">
      <div class="watch-player" id="watch-player"></div>
      <div class="watch-footer"><span id="watch-creator">Live creator</span></div>
    </div>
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
  <dialog class="profile-dialog" id="profile-dialog" aria-labelledby="profile-title">
    <div class="profile-card">
      <button class="profile-close" id="close-profile" type="button" aria-label="Close">×</button>
      <p class="eyebrow">YOUR PROFILE</p>
      <h2 id="profile-title">Choose a username</h2>
      <p class="profile-copy">This name appears beside your live streams.</p>
      <label class="field-label" for="username-input">USERNAME</label>
      <input class="title-input" id="username-input" minlength="3" maxlength="32" pattern="[A-Za-z0-9_-]+" autocomplete="nickname" required>
      <p class="profile-error" id="username-error" role="alert" hidden></p>
      <div class="profile-actions"><button class="source-button" id="cancel-profile" type="button">Cancel</button><button class="start-button" id="save-username" type="button">Save username</button></div>
    </div>
  </dialog>
  <div class="live-dock" id="live-dock" hidden><span class="dock-pulse"></span><div><b>You’re live</b><small id="dock-title"></small></div><button id="manage-live">Manage</button><button class="dock-stop" id="dock-stop" aria-label="Stop broadcast">×</button></div>
  <div class="toast" id="toast" role="status"></div>
`

type StreamInfo = { stream_id: string; path: string; title: string; username: string; thumbnail_updated_at: string | null; viewer_count: number }
const streams = new Map<string, StreamInfo>()
const streamGrid = document.querySelector<HTMLDivElement>('#stream-grid')!
const browsePage = document.querySelector<HTMLElement>('#streams')!
const aboutPage = document.querySelector<HTMLElement>('#about-page')!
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
const watchCreator = document.querySelector<HTMLSpanElement>('#watch-creator')!
const watchViewerCount = document.querySelector<HTMLSpanElement>('#watch-viewer-count')!
const openProfileButton = document.querySelector<HTMLButtonElement>('#open-profile')!
const profileDialog = document.querySelector<HTMLDialogElement>('#profile-dialog')!
const usernameInput = document.querySelector<HTMLInputElement>('#username-input')!
const usernameError = document.querySelector<HTMLParagraphElement>('#username-error')!
const usernameLabel = document.querySelector<HTMLSpanElement>('#username-label')!
const usernameAvatar = document.querySelector<HTMLSpanElement>('#username-avatar')!
const saveUsernameButton = document.querySelector<HTMLButtonElement>('#save-username')!
const desktopLiveNote = document.querySelector<HTMLParagraphElement>('#desktop-live-note')!
const openLiveButtons = document.querySelectorAll<HTMLButtonElement>('#open-live, #empty-go-live')

if (isPhone) {
  desktopLiveNote.hidden = false
  openLiveButtons.forEach(button => { button.hidden = true })
  document.querySelector<HTMLParagraphElement>('#empty-copy')!.textContent = 'Going live is available on PC web.'
}

type RelayCredentials = { relay_url: string; token: string }
type ViewerPresence = { streamId: string; sessionId: string; timer: number }
let viewerPresence: ViewerPresence | undefined

function startViewerPresence(streamId: string) {
  if (viewerPresence?.streamId === streamId) return
  stopViewerPresence()
  const sessionId = crypto.randomUUID()
  const sendHeartbeat = () => {
    if (watchStreamId() !== streamId) return
    void apiRequest<void>(`/api/streams/${encodeURIComponent(streamId)}/viewers`, {
      method: 'POST',
      body: JSON.stringify({ session_id: sessionId }),
    }).catch(error => console.warn('Could not update viewer presence', error))
  }
  viewerPresence = { streamId, sessionId, timer: window.setInterval(sendHeartbeat, 15_000) }
  sendHeartbeat()
}

function stopViewerPresence() {
  if (!viewerPresence) return
  const current = viewerPresence
  viewerPresence = undefined
  window.clearInterval(current.timer)
  void apiRequest<void>(`/api/streams/${encodeURIComponent(current.streamId)}/viewers`, {
    method: 'DELETE',
    body: JSON.stringify({ session_id: current.sessionId }),
  }).catch(() => {})
}

type GuestSessionResponse = { guest_id: string; username: string; created: boolean }
type PublishCredentials = RelayCredentials & {
  stream_id: string
  title: string
  path: string
  heartbeat_interval_seconds: number
}
let publisher: { close(): void } | null = null
let starting = false
let guestSessionReady = false
let activeStreamId: string | null = null
let heartbeatTimer = 0
let heartbeatPending = false
let thumbnailTimer = 0
let thumbnailPending = false
let pendingCreateRequestId: string | null = null
let guestUsername = ''
let toastTimeout = 0
let webcamStream: MediaStream | null = null
let webcamLoading = false
let shareSession: ScreenShareSession | null = null
let overlayPosition: OverlayPosition = { x: 0.735, y: 0.84, width: 0.24 }
type WakeLockSentinelLike = { released: boolean; release(): Promise<void>; addEventListener(type: 'release', listener: () => void): void }
const screenWakeLock = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> } }).wakeLock
let watchWakeLock: WakeLockSentinelLike | null = null
let wakeLockRequestPending = false

async function syncWatchWakeLock() {
  const shouldHold = Boolean(watchStreamId()) && document.visibilityState === 'visible'
  if (!shouldHold) {
    const currentLock = watchWakeLock
    watchWakeLock = null
    if (currentLock && !currentLock.released) await currentLock.release().catch(() => undefined)
    return
  }
  if (!screenWakeLock || watchWakeLock && !watchWakeLock.released || wakeLockRequestPending) return
  wakeLockRequestPending = true
  try {
    const lock = await screenWakeLock.request('screen')
    if (!watchStreamId() || document.visibilityState !== 'visible') {
      await lock.release().catch(() => undefined)
      return
    }
    watchWakeLock = lock
    lock.addEventListener('release', () => {
      if (watchWakeLock === lock) watchWakeLock = null
    })
  } catch {
    // Wake locks can be unavailable or denied by the browser or device.
  } finally {
    wakeLockRequestPending = false
  }
}

function releaseWebcam() {
  webcamStream?.getTracks().forEach(track => track.stop())
  webcamStream = null
}

async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
  })
  if (!response.ok) {
    let message = `Request failed (${response.status})`
    try {
      const body = await response.json() as { error?: string }
      if (body.error) message = body.error
    } catch { /* Keep the status message when the response has no JSON body. */ }
    throw new Error(message)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

function relayUrl(credentials: RelayCredentials) {
  return `${credentials.relay_url.replace(/\/$/, '')}/${credentials.token}`
}

function showUsername(username: string) {
  guestUsername = username
  usernameLabel.textContent = username
  usernameAvatar.textContent = username.slice(0, 1).toUpperCase()
}

openProfileButton.addEventListener('click', () => {
  if (!guestSessionReady) {
    showToast('The guest session is still loading. Please try again.')
    return
  }
  usernameInput.value = guestUsername
  usernameError.hidden = true
  profileDialog.showModal()
  usernameInput.focus()
})

document.querySelector<HTMLButtonElement>('#close-profile')!.addEventListener('click', () => profileDialog.close())
document.querySelector<HTMLButtonElement>('#cancel-profile')!.addEventListener('click', () => profileDialog.close())
saveUsernameButton.addEventListener('click', async () => {
  usernameError.hidden = true
  if (!usernameInput.reportValidity()) return
  saveUsernameButton.disabled = true
  try {
    const result = await apiRequest<{ username: string }>('/api/guest/username', {
      method: 'PATCH',
      body: JSON.stringify({ username: usernameInput.value.trim() }),
    })
    showUsername(result.username)
    profileDialog.close()
    void refreshStreams().catch(error => console.error('Could not refresh live stream names', error))
    showToast('Username updated.')
  } catch (error) {
    usernameError.textContent = error instanceof Error ? error.message : 'Could not update username.'
    usernameError.hidden = false
  } finally {
    saveUsernameButton.disabled = false
  }
})

function makeStreamCard(stream: StreamInfo) {
  const card = document.createElement('button')
  card.className = 'stream-card'
  card.type = 'button'
  card.dataset.streamId = stream.stream_id
  const media = document.createElement('span')
  media.className = 'stream-card-media'
  const thumbnail = document.createElement('img')
  thumbnail.className = 'stream-thumbnail'
  thumbnail.alt = ''
  thumbnail.hidden = true
  const thumbnailFallback = document.createElement('span')
  thumbnailFallback.className = 'stream-thumbnail-fallback'
  thumbnailFallback.setAttribute('aria-hidden', 'true')
  thumbnail.addEventListener('error', () => {
    thumbnail.hidden = true
    thumbnailFallback.hidden = false
  })
  const liveBadge = document.createElement('span')
  liveBadge.className = 'stream-card-live'
  const liveDot = document.createElement('i')
  liveDot.setAttribute('aria-hidden', 'true')
  const liveLabel = document.createElement('span')
  liveLabel.textContent = 'LIVE'
  const viewers = document.createElement('span')
  viewers.className = 'stream-card-viewers'
  viewers.textContent = `${stream.viewer_count} watching`
  liveBadge.append(liveDot, liveLabel, viewers)
  media.append(thumbnailFallback, thumbnail, liveBadge)
  const details = document.createElement('span')
  details.className = 'stream-card-details'
  const avatar = document.createElement('span')
  avatar.className = 'creator-avatar'
  avatar.textContent = stream.username.slice(0, 1).toUpperCase()
  const copy = document.createElement('span')
  copy.className = 'card-copy'
  const title = document.createElement('h3')
  title.className = 'stream-card-title'
  title.textContent = stream.title
  const owner = document.createElement('p')
  owner.className = 'stream-card-owner'
  owner.textContent = `by ${stream.username}`
  copy.append(title, owner)
  details.append(avatar, copy)
  card.append(media, details)
  card.addEventListener('click', () => {
    location.hash = `watch/${encodeURIComponent(stream.stream_id)}`
  })
  return card
}

function watchStreamId() {
  const prefix = '#watch/'
  if (!location.hash.startsWith(prefix)) return undefined
  try {
    return decodeURIComponent(location.hash.slice(prefix.length))
  } catch {
    return undefined
  }
}

async function renderWatchPage() {
  const streamId = watchStreamId()
  if (viewerPresence && viewerPresence.streamId !== streamId) stopViewerPresence()
  const aboutIsActive = !streamId && location.hash === '#about'
  browsePage.hidden = Boolean(streamId) || aboutIsActive
  aboutPage.hidden = !aboutIsActive
  document.querySelectorAll<HTMLAnchorElement>('.nav-link').forEach(link => {
    const active = link.dataset.route === (aboutIsActive ? 'about' : 'browse')
    link.classList.toggle('active', active)
    if (active) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  })
  void syncWatchWakeLock()
  if (streamId && !watchRouteSeen) {
    watchRouteSeen = true
    markAppStartup('watch route detected')
  }
  if (!streamId) {
    stopViewerPresence()
    watchPage.hidden = true
    watchHost.replaceChildren()
    delete watchHost.dataset.streamId
    return
  }

  const stream = streams.get(streamId)
  watchTitle.textContent = stream?.title ?? 'Live stream'
  watchCreator.textContent = stream ? `Live creator · ${stream.username}` : 'Live creator'
  watchViewerCount.textContent = `${stream?.viewer_count ?? 0} watching`
  watchPage.hidden = false
  if (watchHost.dataset.streamId === streamId && watchHost.childNodes.length > 0) return
  watchHost.replaceChildren()
  watchPage.style.removeProperty('--watch-aspect')
  watchHost.dataset.streamId = streamId
  if (!stream) return
  const startupAt = performance.now()
  const mark = (stage: string) => console.info('[watch startup] ' + Math.round(performance.now() - startupAt) + 'ms ' + stage)
  watchHost.textContent = 'Connecting to stream…'

  try {
    const credentials = await apiRequest<RelayCredentials>(`/api/streams/${encodeURIComponent(streamId)}/subscribe`)
    if (watchStreamId() !== streamId) return
    mark('subscribe credentials ready')
    const player = document.createElement('moq-watch') as MoqWatch
    const playerUi = document.createElement('moq-watch-ui')
    player.setAttribute('url', relayUrl(credentials))
    player.setAttribute('name', stream.path)
    joinCatalog(player, mark)
    let connectionStatus = ''
    let hasBroadcast = false
    let hasCatalog = false
    let hasVideoFrame = false
    let hasRenderedFrame = false
    player.signals.run(effect => {
      const status = effect.get(player.connection.status)
      if (status !== connectionStatus) {
        connectionStatus = status
        mark('relay ' + status)
      }
      if (status === 'connected') startViewerPresence(streamId)
      if (effect.get(player.broadcast.out.active) && !hasBroadcast) {
        hasBroadcast = true
        mark('broadcast active')
      }
      if (effect.get(player.broadcast.out.catalog) && !hasCatalog) {
        hasCatalog = true
        mark('catalog available')
      }
      if (effect.get(player.video.out.frame) && !hasVideoFrame) {
        hasVideoFrame = true
        mark('first video frame decoded')
      }
      if (effect.get(player.renderer.out.frame) && !hasRenderedFrame) {
        hasRenderedFrame = true
        mark('first video frame rendered')
      }
    })
    player.signals.run(effect => {
      const display = effect.get(player.video.out.display)
      if (!display?.width || !display.height) return
      watchPage.style.setProperty('--watch-aspect', String(display.width / display.height))
    })
    player.setAttribute('muted', '')
    player.setAttribute('delay', '750ms')
    player.setAttribute('buffer', '0ms')
    player.setAttribute('visible', 'always')
    const canvas = document.createElement('canvas')
    player.append(canvas)
    playerUi.append(player)
    // The live subscription restarts when sound returns. Discard queued audio
    // and re-anchor the clock before playing from the new live position.
    let soundWasOff = true
    player.signals.run(effect => {
      const paused = effect.get(player.controls.paused)
      const muted = effect.get(player.controls.muted)
      const soundIsOff = paused || muted
      if (soundWasOff && !soundIsOff) player.reset()
      soundWasOff = soundIsOff
    })
    watchHost.replaceChildren(playerUi)
    mark('player attached to page')
  } catch (error) {
    if (watchStreamId() === streamId) {
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'empty-action'
      retry.textContent = 'Retry connection'
      retry.addEventListener('click', () => {
        delete watchHost.dataset.streamId
        void renderWatchPage()
      })
      watchHost.replaceChildren(retry)
      showToast(error instanceof Error ? error.message : 'Could not join this stream.')
    }
  }
}


function renderStreams() {
  const query = searchInput.value.trim().toLowerCase()
  const visibleStreams = [...streams.values()].filter((stream) => stream.title.toLowerCase().includes(query))
  const visibleStreamIds = new Set(visibleStreams.map((stream) => stream.stream_id))

  for (const child of [...streamGrid.children]) {
    const card = child as HTMLElement
    if (!streams.has(card.dataset.streamId ?? '')) card.remove()
    else card.hidden = !visibleStreamIds.has(card.dataset.streamId ?? '')
  }
  for (const stream of visibleStreams) {
    let card = streamGrid.querySelector<HTMLButtonElement>(`[data-stream-id="${CSS.escape(stream.stream_id)}"]`)
    if (!card) {
      card = makeStreamCard(stream)
      streamGrid.append(card)
    }
    card.querySelector('.stream-card-title')!.textContent = stream.title
    card.querySelector('.stream-card-owner')!.textContent = `by ${stream.username}`
    card.querySelector('.stream-card-viewers')!.textContent = `${stream.viewer_count} watching`
    const thumbnail = card.querySelector<HTMLImageElement>('.stream-thumbnail')!
    const fallback = card.querySelector<HTMLElement>('.stream-thumbnail-fallback')!
    if (stream.thumbnail_updated_at) {
      const imageUrl = `/api/streams/${encodeURIComponent(stream.stream_id)}/thumbnail?v=${encodeURIComponent(stream.thumbnail_updated_at)}`
      if (thumbnail.dataset.src !== imageUrl) {
        thumbnail.dataset.src = imageUrl
        thumbnail.hidden = false
        fallback.hidden = true
        thumbnail.src = imageUrl
      }
    } else {
      thumbnail.removeAttribute('src')
      delete thumbnail.dataset.src
      thumbnail.hidden = true
      fallback.hidden = false
    }
  }

  streamCount.textContent = query
    ? `${visibleStreams.length} ${visibleStreams.length === 1 ? 'match' : 'matches'}`
    : `${streams.size} ${streams.size === 1 ? 'stream' : 'streams'}`
  emptyState.hidden = visibleStreams.length > 0
  document.querySelector('#empty-title')!.textContent = streams.size === 0 ? 'No live streams yet' : 'No streams match your search'
  document.querySelector('#empty-copy')!.textContent = isPhone
    ? 'Going live is available on PC web.'
    : streams.size === 0 ? 'Start a broadcast and it will appear here.' : 'Try another search.'
  document.querySelector<HTMLButtonElement>('#empty-go-live')!.hidden = isPhone || streams.size > 0
  void renderWatchPage()
}

async function refreshStreams() {
  const firstLoad = !initialStreamListLoaded
  if (firstLoad) markAppStartup('stream list request sent')
  const liveStreams = await apiRequest<StreamInfo[]>('/api/streams')
  if (firstLoad) {
    initialStreamListLoaded = true
    markAppStartup('stream list response received')
  }
  streams.clear()
  for (const stream of liveStreams) streams.set(stream.stream_id, stream)
  renderStreams()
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
  if (isPhone && !publisher) {
    showToast('Going live is available on PC web.')
    return
  }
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

async function stopBroadcast() {
  const streamId = activeStreamId
  publisher?.close()
  publisher = null
  activeStreamId = null
  window.clearInterval(heartbeatTimer)
  heartbeatTimer = 0
  window.clearInterval(thumbnailTimer)
  thumbnailTimer = 0
  clearScreenPreview()
  releaseWebcam()
  webcamCheckbox.checked = false
  webcamCheckbox.disabled = false
  studioSetup.hidden = false
  publisherPanel.hidden = true
  document.querySelector<HTMLDivElement>('#live-dock')!.hidden = true
  broadcastPage.hidden = true
  browsePage.hidden = false
  renderStreams()
  if (streamId) {
    try {
      await apiRequest(`/api/streams/${encodeURIComponent(streamId)}`, { method: 'DELETE' })
      await refreshStreams()
      showToast('Broadcast stopped.')
    } catch (error) {
      showToast(error instanceof Error ? `Broadcast stopped. Server cleanup will retry: ${error.message}` : 'Broadcast stopped. Server cleanup will retry.')
    }
  } else {
    showToast('Broadcast stopped.')
  }
}

async function uploadStreamThumbnail(streamId: string) {
  if (thumbnailPending || activeStreamId !== streamId || !previewVideo.videoWidth || !previewVideo.videoHeight) return
  thumbnailPending = true
  try {
    let width = Math.min(960, previewVideo.videoWidth)
    let image: Blob
    do {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = Math.round(width * previewVideo.videoHeight / previewVideo.videoWidth)
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Could not capture a stream thumbnail.')
      context.drawImage(previewVideo, 0, 0, canvas.width, canvas.height)
      image = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Could not encode a stream thumbnail.')), 'image/jpeg', 0.68)
      })
      if (image.size > 512 * 1024) width = Math.round(width * 0.8)
    } while (image.size > 512 * 1024 && width >= 320)
    if (image.size > 512 * 1024) throw new Error('Could not compress the stream thumbnail enough.')
    if (activeStreamId !== streamId) return
    const response = await fetch(`/api/streams/${encodeURIComponent(streamId)}/thumbnail`, {
      method: 'PUT',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'image/jpeg' },
      body: image,
    })
    if (!response.ok) throw new Error(`Thumbnail upload failed (${response.status}).`)
    void refreshStreams().catch(error => console.error('Could not refresh stream thumbnails', error))
  } catch (error) {
    console.error('Could not upload stream thumbnail', error)
  } finally {
    thumbnailPending = false
  }
}

let heartbeatWarningShown = false
async function sendHeartbeat(streamId: string) {
  if (heartbeatPending || activeStreamId !== streamId) return
  heartbeatPending = true
  try {
    await apiRequest(`/api/streams/${encodeURIComponent(streamId)}/heartbeat`, { method: 'POST' })
    heartbeatWarningShown = false
  } catch (error) {
    if (!heartbeatWarningShown) {
      showToast(error instanceof Error ? `Could not renew the live stream: ${error.message}` : 'Could not renew the live stream.')
      heartbeatWarningShown = true
    }
  } finally {
    heartbeatPending = false
  }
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
  if (isPhone) {
    showToast('Going live is available on PC web.')
    return
  }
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
      if (publisher) void stopBroadcast()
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
    clearScreenPreview()
    captureError.textContent = error instanceof Error ? error.message : 'Screen sharing failed.'
    captureError.hidden = false
  }
})

document.querySelector<HTMLButtonElement>('#start-broadcast')!.addEventListener('click', async () => {
  if (isPhone) {
    showToast('Going live is available on PC web.')
    return
  }
  if (publisher || starting) return
  if (!guestSessionReady) {
    showToast('The guest session is still loading. Please try again.')
    return
  }
  if (!shareSession) {
    showToast('Choose a screen and preview it before going live.')
    return
  }
  const session = shareSession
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
  let createdStreamId: string | undefined
  try {
    pendingCreateRequestId ??= crypto.randomUUID()
    const credentials = await apiRequest<PublishCredentials>('/api/streams', {
      method: 'POST',
      body: JSON.stringify({ title, request_id: pendingCreateRequestId }),
    })
    pendingCreateRequestId = null
    createdStreamId = credentials.stream_id
    await session.publish(relayUrl(credentials), credentials.path)
    await apiRequest(`/api/streams/${encodeURIComponent(credentials.stream_id)}/start`, { method: 'POST' })
    publisher = session
    activeStreamId = credentials.stream_id
    heartbeatWarningShown = false
    heartbeatTimer = window.setInterval(() => void sendHeartbeat(credentials.stream_id), credentials.heartbeat_interval_seconds * 1000)
    void uploadStreamThumbnail(credentials.stream_id)
    thumbnailTimer = window.setInterval(() => void uploadStreamThumbnail(credentials.stream_id), 120_000)
    studioSetup.hidden = true
    publisherPanel.hidden = false
    document.querySelector<HTMLSpanElement>('#publisher-title')!.textContent = title
    document.querySelector<HTMLSpanElement>('#dock-title')!.textContent = title
    document.querySelector<HTMLDivElement>('#live-dock')!.hidden = false
    void refreshStreams().catch(error => console.error('Could not refresh live streams', error))
    showToast(webcamCheckbox.checked ? 'You’re live with your screen and webcam.' : 'You’re live.')
  } catch (error) {
    session.close()
    clearScreenPreview()
    if (createdStreamId) {
      void apiRequest(`/api/streams/${encodeURIComponent(createdStreamId)}`, { method: 'DELETE' })
        .catch(cleanupError => console.error('Could not clean up failed stream start', cleanupError))
    }
    captureError.textContent = error instanceof Error ? error.message : 'Screen sharing failed.'
    captureError.hidden = false
    showToast(captureError.textContent)
  } finally {
    starting = false
    startBroadcastButton.disabled = !shareSession
  }
})

window.addEventListener('pagehide', () => {
  window.clearInterval(thumbnailTimer)
  thumbnailTimer = 0
  if (!activeStreamId) return
  void fetch(`/api/streams/${encodeURIComponent(activeStreamId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    keepalive: true,
  })
})

function showToast(message: string) {
  toast.textContent = message
  toast.classList.add('show')
  window.clearTimeout(toastTimeout)
  toastTimeout = window.setTimeout(() => toast.classList.remove('show'), 3000)
}

searchInput.value = ''
renderStreams()
window.addEventListener('hashchange', () => void renderWatchPage())
document.addEventListener('visibilitychange', () => void syncWatchWakeLock())
void (async () => {
  try {
    markAppStartup('guest session request sent')
    const session = await apiRequest<GuestSessionResponse>('/api/guest/session', { method: 'POST' })
    markAppStartup('guest session ready')
    showUsername(session.username)
    guestSessionReady = true
    await refreshStreams()
    window.setInterval(() => {
      void refreshStreams().catch(error => {
        console.error('Could not refresh live streams', error)
        streamCount.textContent = 'Could not refresh streams'
      })
    }, 15_000)
  } catch (error) {
    console.error('Could not initialize the guest session or load streams', error)
    streamCount.textContent = 'Backend unavailable'
    showToast(error instanceof Error ? error.message : 'Could not connect to the stream server.')
  }
})()
