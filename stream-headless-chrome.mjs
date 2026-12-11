#!/usr/bin/env node
// Requires Node.js 22+ and Google Chrome or Chromium.
// Usage: node stream-headless-chrome.mjs [video-file] [site-url]
// Set CHROME_BIN if Chrome uses a different path.
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const input = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('./public_domain_cartoons.mp4', import.meta.url))
const site = new URL(process.argv[3] ?? 'http://localhost:3000')
const title = 'Public Domain Cartoons'
const chrome = process.env.CHROME_BIN || (process.platform === 'win32'
  ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe')
  : 'google-chrome')
const shutdown = new AbortController()

function log(message) {
  console.log(`${new Date().toISOString()} ${message}`)
}

function logError(message) {
  console.error(`${new Date().toISOString()} ERROR ${message}`)
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    logError(`Received ${signal}; stopping the broadcast and cleaning up`)
    shutdown.abort(new Error(`Received ${signal}`))
  })
}
// A terminal or SSH session can send SIGHUP when it closes. This process is
// meant to run as a service, so that signal must not stop a live broadcast.
process.on('SIGHUP', () => log('Received SIGHUP; ignoring it to keep the broadcast live'))
process.on('exit', code => {
  // Write synchronously so this final line is not lost during process exit.
  try { writeSync(2, `${new Date().toISOString()} Node process exiting with code ${code}\n`) } catch {}
})

function attach(url) {
  const socket = new WebSocket(url)
  const requests = new Map()
  let nextId = 0
  socket.addEventListener('message', ({ data }) => {
    const response = JSON.parse(data)
    requests.get(response.id)?.(response)
  })
  socket.addEventListener('close', () => {
    for (const finish of requests.values()) finish({ error: { message: 'Chrome closed the page' } })
  })

  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome')), { once: true })
  })
  async function call(method, params = {}) {
    await ready
    return new Promise((resolve, reject) => {
      const id = ++nextId
      const timeout = setTimeout(() => {
        requests.delete(id)
        reject(new Error(`Chrome timed out during ${method}`))
      }, 20_000)
      requests.set(id, response => {
        clearTimeout(timeout)
        requests.delete(id)
        if (response.error) reject(new Error(response.error.message))
        else resolve(response.result)
      })
      try {
        socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        requests.get(id)?.({ error })
      }
    })
  }
  async function evaluate(fn, argument) {
    const result = await call('Runtime.evaluate', {
      expression: `(${fn})(${JSON.stringify(argument) ?? ''})`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0] ?? result.exceptionDetails.text)
    }
    return result.result.value
  }
  return { call, evaluate, close: () => socket.close() }
}

async function waitFor(check, description, timeoutMs, signal = shutdown.signal) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    const result = await check()
    if (result) return result
    await sleep(250, undefined, { signal })
  }
  throw new Error(`Timed out waiting for ${description}`)
}

async function listStreams() {
  log('Checking the current live stream list')
  const response = await fetch(new URL('/api/streams', site), { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`The stream list returned HTTP ${response.status}`)
  return response.json()
}

async function broadcast() {
  const existing = new Set((await listStreams()).map(stream => stream.stream_id))
  const profile = await mkdtemp(join(tmpdir(), 'moq-headless-'))
  let browser, exited, page, stream
  try {
    log(`Launching Chrome from ${chrome}`)
    browser = spawn(chrome, [
      '--headless', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`,
      '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let chromeStderr = ''
    browser.stderr?.on('data', chunk => {
      chromeStderr += chunk.toString()
      const lines = chromeStderr.split(/\r?\n/)
      chromeStderr = lines.pop() ?? ''
      for (const line of lines) if (line) log(`Chrome: ${line}`)
    })
    browser.stderr?.on('end', () => {
      if (chromeStderr) log(`Chrome: ${chromeStderr}`)
    })
    log(`Chrome process started${browser.pid ? ` (pid ${browser.pid})` : ''}`)
    const closed = new AbortController()
    exited = new Promise(resolve => {
      browser.once('error', error => {
        const reason = `Could not run ${chrome}: ${error.code ?? error.message}`
        logError(reason)
        resolve(reason)
      })
      browser.once('exit', (code, signal) => {
        const reason = `Chrome stopped (${signal ?? code})`
        logError(`${reason}; pid ${browser.pid ?? 'unknown'}`)
        resolve(reason)
      })
    })
    void exited.then(reason => closed.abort(new Error(reason)))
    const signal = AbortSignal.any([shutdown.signal, closed.signal])
    const port = await waitFor(async () => {
      const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
      return file.match(/^([0-9]+)\r?\n/)?.[1]
    }, 'Chrome to start', 15_000, signal)
    log(`Chrome DevTools is ready on port ${port}`)

    const inspector = `http://127.0.0.1:${port}`
    const tabs = await (await fetch(`${inspector}/json/list`, { signal: AbortSignal.timeout(5000) })).json()
    const tab = tabs.find(target => target.type === 'page')
    if (!tab?.webSocketDebuggerUrl) throw new Error('Chrome did not open a page')
    page = attach(tab.webSocketDebuggerUrl)
    await page.call('Page.navigate', { url: site.href })
    await waitFor(() => page.evaluate(() => !!document.querySelector('#open-live')).catch(() => false), 'the site publisher', 15_000, signal)
    log('The site publisher page loaded')

    await page.evaluate(() => {
      if (!navigator.mediaDevices) throw new Error('The publisher needs localhost or HTTPS')
      const file = document.createElement('input')
      file.type = 'file'
      file.id = 'headless-video-file'
      file.hidden = true
      document.body.append(file)
    })
    const { root } = await page.call('DOM.getDocument')
    const { nodeId } = await page.call('DOM.querySelector', { nodeId: root.nodeId, selector: '#headless-video-file' })
    await page.call('DOM.setFileInputFiles', { nodeId, files: [input] })

    await page.evaluate(async title => {
      const file = document.querySelector('#headless-video-file').files[0]
      if (!file) throw new Error('Chrome could not open the video file')
      const video = document.createElement('video')
      video.id = 'headless-video-source'
      video.hidden = true
      video.loop = true
      video.src = URL.createObjectURL(file)
      document.body.append(video)
      await video.play()
      const tracks = video.captureStream()
      if (!tracks.getVideoTracks().length || !tracks.getAudioTracks().length) {
        throw new Error('The video file must have audio and video tracks that Chrome can play')
      }
      // Supply the file only in this browser session. The site handles encoding,
      // catalog refresh, relay permissions, and the heartbeat as usual.
      navigator.mediaDevices.getDisplayMedia = async () => tracks
      document.querySelector('#open-live').click()
      document.querySelector('#stream-title').value = title
      document.querySelector('#choose-screen').click()
    }, title)
    log(`Loaded the video file (${input}) and started its preview`)

    const publisherState = () => page.evaluate(() => ({
      ready: document.querySelector('#start-broadcast')?.disabled === false,
      error: document.querySelector('#capture-error')?.hidden ? '' : document.querySelector('#capture-error')?.textContent,
      live: document.querySelector('#live-dock')?.hidden === false,
    }))
    await waitFor(async () => {
      const state = await publisherState()
      if (state.error) throw new Error(state.error)
      return state.ready
    }, 'the file preview', 15_000, signal)
    log('The file preview is ready')

    // Guest initialization runs when the page opens. If it is still pending,
    // the normal button stays available and the site asks us to try again.
    await waitFor(async () => {
      const state = await publisherState()
      if (state.error) throw new Error(state.error)
      if (state.live) return true
      if (state.ready) {
        log('Starting the broadcast from the publisher page')
        await page.evaluate(() => document.querySelector('#start-broadcast').click())
      }
      return false
    }, 'the site to start the stream', 60_000, signal)
    stream = await waitFor(async () => (await listStreams()).find(item => item.title === title && !existing.has(item.stream_id)), 'the new stream in the live list', 10_000, signal)
    log(`Stream is live: ${new URL(`/#watch/${encodeURIComponent(stream.stream_id)}`, site)}`)

    let lastHealthLog = Date.now()
    while (!signal.aborted) {
      await sleep(10_000, undefined, { signal })
      const state = await publisherState()
      if (!state.live) throw new Error('The site publisher stopped')
      if (Date.now() - lastHealthLog >= 60_000) {
        const nodeRssMiB = Math.round(process.memoryUsage().rss / 1024 / 1024)
        log(`Stream healthy (${stream.stream_id}); Node RSS ${nodeRssMiB} MiB; uptime ${Math.round(process.uptime())} s`)
        lastHealthLog = Date.now()
      }
    }
    signal.throwIfAborted()
  } finally {
    log('Cleaning up the browser and stream')
    if (page) {
      try {
        await page.evaluate(() => document.querySelector('#dock-stop')?.click())
        if (stream) {
          await waitFor(async () => !(await listStreams()).some(item => item.stream_id === stream.stream_id),
            'the stream to stop', 6000, new AbortController().signal)
        }
        await page.call('Browser.close').catch(() => {})
      } catch {
        // A closed browser cannot stop the stream. The site will expire its lease.
      } finally {
        page.close()
      }
    }
    if (browser && exited) {
      await Promise.race([exited, sleep(2500)])
      if (browser.exitCode === null && browser.signalCode === null) browser.kill()
      await exited
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
    log('Cleanup complete')
  }
}

async function main() {
  if (!(await stat(input)).isFile()) throw new Error(`Input is not a file: ${input}`)
  log(`Headless streamer starting (pid ${process.pid}, Node ${process.version})`)
  log(`Input file: ${input}; site: ${site.origin}`)
  let attempt = 0
  while (!shutdown.signal.aborted) {
    try {
      attempt += 1
      log(`Broadcast attempt ${attempt} starting`)
      await broadcast()
    } catch (error) {
      if (shutdown.signal.aborted) break
      logError(`${error.message.replace(/https?:\/\/\S+/g, '[URL]')}. Retrying in 10 seconds.`)
      await sleep(10_000, undefined, { signal: shutdown.signal }).catch(() => {})
    }
  }
  log('Headless streamer stopped')
}

main().catch(error => {
  logError(error.message)
  process.exitCode = 1
})
