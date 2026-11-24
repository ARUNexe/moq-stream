// Run with an isolated Chrome on port 9224 and the Axum server on port 3000.
// Only generated pixels and a generated tone are published. No desktop is captured.
import assert from 'node:assert/strict'
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const sampleCount = Number(process.env.RELAY_TEST_SAMPLES || 12)
const surface = process.env.RELAY_TEST_SURFACE || 'monitor'
assert.ok(['monitor', 'browser', 'window'].includes(surface))
const runId = Date.now()
const tabs = []
async function tab() {
  const target = await (await fetch('http://localhost:9224/json/new?http://localhost:3000', { method: 'PUT' })).json()
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }))
  let id = 0
  const pending = new Map()
  const errors = []
  socket.addEventListener('message', event => {
    const data = JSON.parse(event.data)
    if (data.id) { pending.get(data.id)?.(data); pending.delete(data.id) }
    if (data.method === 'Runtime.consoleAPICalled') {
      const message = data.params.args.map(arg => arg.value ?? arg.description ?? '').join(' ')
      if (/skipping slow groups|publish done|spawn error|subscribe error|cleanup error|InvalidAccessError/i.test(message)) errors.push(message.replace(/https?:\/\/\S+/g, '[URL]'))
    }
    if (data.method === 'Runtime.exceptionThrown') errors.push(data.params.exceptionDetails.text)
  })
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id
    const timeout = setTimeout(() => { pending.delete(requestId); reject(new Error(`Timeout: ${method}`)) }, 20000)
    pending.set(requestId, result => { clearTimeout(timeout); result.error ? reject(new Error(result.error.message)) : resolve(result.result) })
    socket.send(JSON.stringify({ id: requestId, method, params }))
  })
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  await call('Runtime.enable')
  await call('Emulation.setFocusEmulationEnabled', { enabled: true })
  const item = { target, socket, evaluate, errors }
  tabs.push(item)
  return item
}
try {
  const publisher = await tab()
  await pause(2500)
  await publisher.evaluate(`(() => {
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas'); canvas.width=640; canvas.height=360;
      const ctx=canvas.getContext('2d'); let frame=0;
      window.testTimer=setInterval(() => { ctx.fillStyle=frame++ % 2 ? '#286bbb' : '#aa6633'; ctx.fillRect(0,0,640,360); ctx.fillStyle='white'; ctx.fillText(String(frame),40,40) },33);
      const stream=canvas.captureStream(30); const track=stream.getVideoTracks()[0];
      const settings=track.getSettings.bind(track); track.getSettings=()=>({...settings(),displaySurface:'${surface}'});
      const audio=window.testAudio=new AudioContext({sampleRate:48000}); await audio.resume();
      const oscillator=audio.createOscillator(); oscillator.frequency.value=440;
      const gain=audio.createGain(); gain.gain.value=0.15; const dest=audio.createMediaStreamDestination();
      oscillator.connect(gain).connect(dest); oscillator.start(); stream.addTrack(dest.stream.getAudioTracks()[0]);
      return stream;
    };
    document.querySelector('#open-live').click();
    document.querySelector('#stream-title').value='Relay test ${runId}';
    document.querySelector('#start-broadcast').click();
  })()`)
  let path
  for (let i=0;i<20;i++) {
    await pause(1000)
    path=await publisher.evaluate(`[...document.querySelectorAll('.stream-card')].find(c=>c.dataset.path.startsWith('live/relay-test-${runId}-'))?.dataset.path`)
    if (path) break
  }
  assert.ok(path, 'Publisher was not announced')
  const viewer=await tab()
  await pause(2500)
  await viewer.evaluate(`location.hash='watch/'+encodeURIComponent(${JSON.stringify(path)})`)
  await pause(1000)
  await viewer.evaluate(`document.querySelector('#watch-sound').click()`)
  const samples=[]
  for(let i=0;i<sampleCount;i++) {
    await pause(5000)
    const sample=await viewer.evaluate(`(() => {
      const p=document.querySelector('moq-watch'); const root=p.audio.out.root.peek();
      if(root && !window.testAnalyser){window.testAnalyser=root.context.createAnalyser();root.connect(window.testAnalyser)}
      const data=new Float32Array(2048); window.testAnalyser?.getFloatTimeDomainData(data);
      const context=p.audio.out.context.peek();
      return { audio:p.audio.out.stats.peek(), video:p.video.out.stats.peek(), audioTime:p.audio.out.timestamp.peek(), videoTime:p.video.out.timestamp.peek(), renderedTime:p.renderer.out.timestamp.peek(), outputLatency:context ? (context.baseLatency+(context.outputLatency||0))*1000 : 0, context:context?.state, rms:Math.sqrt(data.reduce((s,x)=>s+x*x,0)/data.length), muted:p.muted };
    })()`)
    samples.push(sample); console.log(JSON.stringify(sample))
  }
  console.log(JSON.stringify({publisherErrors:publisher.errors,viewerErrors:viewer.errors}))
  const first=samples[1],last=samples.at(-1)
  assert.ok(last.audio?.bytesReceived > first.audio?.bytesReceived, 'Audio did not advance')
  assert.ok(last.video?.frameCount > first.video?.frameCount, 'Video did not advance')
  assert.ok(samples.slice(2).every((sample,index)=>sample.video?.frameCount>samples[index+1].video?.frameCount), 'Video stopped between samples')
  assert.ok(samples.slice(1).every(s=>s.context==='running' && s.rms>0.01), 'Audio output became silent')
  const skew=samples.slice(1).map(s=>s.renderedTime-s.audioTime+s.outputLatency)
  console.log(JSON.stringify({avSkewMs:skew}))
  assert.ok(skew.every(ms=>Number.isFinite(ms) && Math.abs(ms)<100), 'Rendered video differs from the audio playhead by at least 100 ms')
  // The library can cancel a pending subscription when the initial catalog changes.
  // Keep that message in the report. All other transport errors fail this test.
  const failures=[...publisher.errors,...viewer.errors].filter(message=>!message.includes('subscribe abandoned before it was accepted'))
  assert.deepEqual(failures,[],'Relay reported errors')
  console.log(`PASS: audio and video remained active for ${sampleCount*5} seconds`)
  await viewer.evaluate(`document.querySelector('#watch-sound').click()`)
  assert.equal(await viewer.evaluate(`document.querySelector('moq-watch').muted`),true)
  await viewer.evaluate(`document.querySelector('#watch-sound').click()`)
  assert.equal(await viewer.evaluate(`document.querySelector('moq-watch').muted`),false)
  await pause(5000)
  const resumed=await viewer.evaluate(`(()=>{
    const p=document.querySelector('moq-watch'); const data=new Float32Array(2048);
    window.testAnalyser.getFloatTimeDomainData(data);
    const c=p.audio.out.context.peek();
    return {time:p.audio.out.timestamp.peek(),skew:p.renderer.out.timestamp.peek()-p.audio.out.timestamp.peek()+(c.baseLatency+(c.outputLatency||0))*1000,rms:Math.sqrt(data.reduce((s,x)=>s+x*x,0)/data.length)};
  })()`)
  assert.ok(resumed.time>last.audioTime && resumed.rms>0.01,'Audio did not resume after mute')
  assert.ok(Math.abs(resumed.skew)<100,'A/V sync did not recover after mute')
  await publisher.evaluate(`document.querySelector('#dock-stop').click()`)
  await viewer.evaluate(`location.hash='streams'`)
  await pause(500)
  assert.deepEqual([...publisher.errors,...viewer.errors].filter(message=>/cleanup error|InvalidAccessError/i.test(message)),[], 'Audio cleanup failed')
  const rejected=await publisher.evaluate(`(async()=>{
    navigator.mediaDevices.getDisplayMedia=async()=>{
      const canvas=document.createElement('canvas');
      window.noAudioStream=canvas.captureStream(30); return window.noAudioStream;
    };
    document.querySelector('#open-live').click();
    document.querySelector('#start-broadcast').click();
    await new Promise(resolve=>setTimeout(resolve,100));
    return {message:document.querySelector('#toast').textContent, ended:window.noAudioStream.getTracks().every(t=>t.readyState==='ended'),live:!document.querySelector('#live-dock').hidden};
  })()`)
  assert.match(rejected.message,/No audio track/)
  assert.equal(await publisher.evaluate(`document.querySelector('#capture-error').hidden`),false)
  assert.equal(rejected.ended,true)
  assert.equal(rejected.live,false)
  console.log('PASS: mute controls, stop, and rejection of capture without audio')
} finally {
  for(const item of tabs) {
    await fetch(`http://localhost:9224/json/close/${item.target.id}`).catch(()=>{})
    item.socket.close()
  }
}
