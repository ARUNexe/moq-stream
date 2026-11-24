import { readFileSync, writeFileSync } from 'node:fs'

// @moq/publish 0.5.6 closes the parent audio source before its child effect.
// Track that disconnect so the child does not disconnect an absent edge.
// Keep the destination-specific disconnect when only the child is restarted.
const directory = new URL('../node_modules/@moq/publish/', import.meta.url)
const { version } = JSON.parse(readFileSync(new URL('package.json', directory), 'utf8'))
if (version !== '0.5.6') throw new Error('Review the audio cleanup patch before changing @moq/publish versions.')

const file = new URL('encoder-rLv2ovr2.js', directory)
let source = readFileSync(file, 'utf8')
const edits = [
  [
    't.cleanup(() => l.disconnect());',
    'let captureSourceDisconnected = false; t.cleanup(() => { l.disconnect(); captureSourceDisconnected = true; });',
  ],
  [
    'l.connect(r), e.cleanup(() => l.disconnect(r));',
    'l.connect(r), e.cleanup(() => { if (!captureSourceDisconnected) l.disconnect(r); });',
  ],
]
for (const [before, after] of edits) {
  if (source.includes(after)) continue
  if (source.split(before).length !== 2) throw new Error('Unexpected @moq/publish source; audio cleanup patch was not applied.')
  source = source.replace(before, after)
}
if (source !== readFileSync(file, 'utf8')) writeFileSync(file, source)
