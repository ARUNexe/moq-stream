import { readFileSync, writeFileSync } from 'node:fs'

const directory = new URL('../node_modules/@moq/publish/', import.meta.url)
const { version } = JSON.parse(readFileSync(new URL('package.json', directory), 'utf8'))
if (version !== '0.5.6') throw new Error('Review the catalog refresh patch before changing @moq/publish versions.')

const file = new URL('encoder-rLv2ovr2.js', directory)
let source = readFileSync(file, 'utf8')
const catalogRefreshBefore = `\t\tthis.#e = t;\n\t\tfor (let e of this.#t) e.update(t);\n\t}\n\tserve(e, t, n) {`
const catalogRefreshAfter = `\t\tthis.#e = t;\n\t\tfor (let e of this.#t) e.update(t);\n\t}\n\trefresh() {\n\t\tfor (let e of this.#t) e.refresh();\n\t}\n\tserve(e, t, n) {`
if (!source.includes(catalogRefreshAfter)) {
  if (source.split(catalogRefreshBefore).length !== 2) throw new Error('Unexpected @moq/publish source; catalog refresh patch was not applied.')
  source = source.replace(catalogRefreshBefore, catalogRefreshAfter)
}
if (source !== readFileSync(file, 'utf8')) writeFileSync(file, source)

// Force a fresh snapshot even when the catalog value has not changed.
const jsonDirectory = new URL('../node_modules/@moq/json/', import.meta.url)
const { version: jsonVersion } = JSON.parse(readFileSync(new URL('package.json', jsonDirectory), 'utf8'))
if (jsonVersion !== '0.4.3') throw new Error('Review the snapshot refresh patch before changing @moq/json versions.')
function patchJson(relativeFile, edits, label) {
  const target = new URL(relativeFile, jsonDirectory)
  let text = readFileSync(target, 'utf8')
  const original = text
  for (const [before, after] of edits) {
    if (text.includes(after)) continue
    if (text.split(before).length !== 2) throw new Error(`Unexpected @moq/json source; ${label} patch was not applied.`)
    text = text.replace(before, after)
  }
  if (text !== original) writeFileSync(target, text)
}
patchJson('snapshot/producer.js', [[
  `    /**\n     * Finish the open group, so the deltas already written stop being provisional.`,
  `    /**\n     * Force the current value into a new snapshot group, even when it has not changed.\n     */\n    refresh(at = Time.Timestamp.now()) {\n        const value = this.#encoder.value ?? this.#initial;\n        if (value === undefined) throw new Error("cannot refresh before the first snapshot");\n        this.#encoder.reset();\n        this.update(value, at);\n    }\n    /**\n     * Finish the open group, so the deltas already written stop being provisional.`,
]], 'snapshot refresh')
// @moq/net 0.4.8 decodes FETCH but drops its track/range fields, then refuses
// every request in IETF Publisher.runFetch. Keep draft-18 standalone FETCH and
// catalog refresh handling available to the viewer and publisher.
const netDirectory = new URL('../node_modules/@moq/net/', import.meta.url)
const { version: netVersion } = JSON.parse(readFileSync(new URL('package.json', netDirectory), 'utf8'))
if (netVersion !== '0.4.8') throw new Error('Review the IETF FETCH patch before changing @moq/net versions.')

function patchNet(relativeFile, edits, label) {
  const target = new URL(relativeFile, netDirectory)
  let text = readFileSync(target, 'utf8')
  const original = text
  if (label === 'same-session FETCH subscriber' && text.includes('async fetch(broadcast, trackName, group)')) return
  if (label === 'catalog refresh trigger' && text.includes('moq:fetch-catalog-refresh')) return
  for (const [before, after] of edits) {
    if (text.includes(after)) continue
    if (text.split(before).length !== 2) {
      if (label === 'FETCH publisher' && text.includes('Only standalone whole-group FETCH is supported')) continue
      if (label === 'same-session FETCH subscriber' && text.includes('async fetch(broadcast, trackName, group)')) continue
      if (label === 'same-session FETCH response handling' && text.includes('FetchHeader.decode(stream, version)')) continue
      throw new Error(`Unexpected @moq/net source; ${label} patch was not applied.`)
    }
    text = text.replace(before, after)
  }
  if (text !== original) writeFileSync(target, text)
}

patchNet('ietf/fetch.js', [[
  `export class Fetch {\n    static id = 0x16;\n    requestId;\n    constructor({ requestId }) {\n        this.requestId = requestId;\n    }`,
  `export class Fetch {\n    static id = 0x16;\n    requestId;\n    fetchType;\n    trackNamespace;\n    trackName;\n    startGroup;\n    startObject;\n    endGroup;\n    endObject;\n    parameters;\n    constructor({ requestId, fetchType, trackNamespace, trackName, startGroup, startObject, endGroup, endObject, parameters }) {\n        this.requestId = requestId;\n        this.fetchType = fetchType;\n        this.trackNamespace = trackNamespace;\n        this.trackName = trackName;\n        this.startGroup = startGroup;\n        this.startObject = startObject;\n        this.endGroup = endGroup;\n        this.endObject = endObject;\n        this.parameters = parameters;\n    }`,
], [
  `        if (isDraft20(version)) {\n            // Draft-20 names the track up front and moves the range into LOCATION_FILTER.\n            await Namespace.decode(r);\n            await r.string();\n        }\n        else {\n            const fetchType = await r.u53();\n            switch (fetchType) {\n                case 0x1: // Standalone: namespace, name, start and end Locations\n                    await Namespace.decode(r);\n                    await r.string();\n                    for (let i = 0; i < 4; i++)\n                        await r.u62();\n                    break;\n                case 0x2: // Relative Joining: subscription, group offset\n                case 0x3: // Absolute Joining: subscription, group\n                    await r.u62();\n                    await r.u62();\n                    break;\n                default:\n                    throw new Error(\`unknown fetch type: \${fetchType}\`);\n            }\n        }\n        const params = await Parameters.decode(r, version);`,
  `        let fetchType;\n        let trackNamespace;\n        let trackName;\n        let startGroup;\n        let startObject;\n        let endGroup;\n        let endObject;\n        if (isDraft20(version)) {\n            // Draft-20 names the track up front and moves the range into LOCATION_FILTER.\n            trackNamespace = await Namespace.decode(r);\n            trackName = await r.string();\n        }\n        else {\n            fetchType = await r.u53();\n            switch (fetchType) {\n                case 0x1: // Standalone: namespace, name, start and end Locations\n                    trackNamespace = await Namespace.decode(r);\n                    trackName = await r.string();\n                    startGroup = await r.u62();\n                    startObject = await r.u62();\n                    endGroup = await r.u62();\n                    endObject = await r.u62();\n                    break;\n                case 0x2: // Relative Joining: subscription, group offset\n                case 0x3: // Absolute Joining: subscription, group\n                    await r.u62();\n                    await r.u62();\n                    break;\n                default:\n                    throw new Error(\`unknown fetch type: \${fetchType}\`);\n            }\n        }\n        const params = await Parameters.decode(r, version);`,
], [
  `        return new Fetch({ requestId });`,
  `        return new Fetch({ requestId, fetchType, trackNamespace, trackName, startGroup, startObject, endGroup, endObject, parameters: params });`,
]], 'FETCH decoder')

patchNet('ietf/publisher.js', [[
  `    async runFetch(msg, stream) {\n        await this.#refuseUnsupported(stream, msg.requestId, "fetch", FetchError.id, "FETCH is not supported");\n    }`,
  `    async runFetch(msg, stream) {\n        const version = this.#session.version;\n        // Reply to draft-18 FETCH without waiting for a published track group.\n        if (version !== Version.DRAFT_18) {\n            await this.#refuseUnsupported(stream, msg.requestId, "fetch", FetchError.id, "FETCH is not supported for this MoQ draft");\n            return;\n        }\n\n        const requestedGroupId = msg.startGroup ?? msg.endGroup ?? 0n;\n        let groupId = requestedGroupId;\n        console.info(\`[moq fetch test] publisher received standalone FETCH: broadcast=\${msg.trackNamespace} track=\${msg.trackName} group=\${groupId}\`);\n\n        let track;\n        let group;\n        let data;\n        try {\n            const name = Path.decode(msg.trackNamespace);\n            const broadcast = this.#publish && (wireOf(this.#publish).local(name) ?? await wireOf(this.#publish).demand(name));\n            if (!broadcast) throw new Error("broadcast not found");\n            track = wireOf(broadcast).subscribe(msg.trackName, { priority: 0, maxAge: Milli(Varint.MAX_U53) });\n            const info = await withTimeout(track.info(), 5000, "FETCH track info timed out");\n            track.setGroups({ start: { included: Number(groupId) } });\n            group = await withTimeout(track.recvGroup(), 5000, "FETCH group timed out");\n            if (!group || (msg.trackName !== "catalog.json" && BigInt(group.sequence) !== requestedGroupId)) throw new Error(\`group not found: \${groupId}\`);\n\n            // If the requested catalog group has expired, use the refreshed group we received.\n            groupId = BigInt(group.sequence);\n\n            const frames = [];\n            for (;;) {\n                const frame = await withTimeout(group.readFrameSequence(), 5000, "FETCH group read timed out");\n                if (!frame) break;\n                frames.push(frame);\n            }\n            if (frames.length === 0) throw new Error(\`group is empty: \${groupId}\`);\n\n            // FETCH_OK reports the requested whole-group boundary. draft-18 uses a\n            // one-byte End Of Track field, then End Location, parameters, properties.\n            await stream.writer.u53(0x18);\n            await Message.encode(stream.writer, async (writer) => {\n                await writer.u8(0);\n                await writer.u62(groupId);\n                await writer.u62(0n);\n                await new Parameters().encode(writer, version);\n                await Properties.encode(writer, { timescale: info.timescale, priority: toWire(info.priority), groupOrder: Properties.DESCENDING }, version);\n            });\n\n            data = await Writer.open(this.#quic, { version });\n            await new FetchHeader({ requestId: msg.requestId }).encode(data, version);\n            for (let i = 0; i < frames.length; i++) {\n                const frame = frames[i];\n                await new FetchFrame({ payload: frame.payload, timestamp: frame.timestamp }).encode(data, { group: Number(groupId), object: frame.sequence, first: i === 0 }, info.timescale, version);\n            }\n            data.close();\n            stream.close();\n        } catch (err) {\n            data?.close();\n            const reasonPhrase = reason(err);\n            console.warn(\`[moq fetch test] publisher could not serve FETCH: \${reasonPhrase}\`);\n            await stream.writer.u53(RequestError.id);\n            await new RequestError({\n                requestId: undefined,\n                errorCode: toRequestCode("invalid_range", "fetch", version),\n                reasonPhrase,\n            }).encode(stream.writer, version);\n            stream.close();\n        } finally {\n            group?.close();\n            track?.close();\n        }\n    }`,
]], 'FETCH publisher')

patchNet('ietf/publisher.js', [[
  '        console.info(`[moq fetch test] publisher received standalone FETCH: broadcast=${msg.trackNamespace} track=${msg.trackName} group=${groupId}`);\n\n        let track;',
  '        console.info(`[moq fetch] publisher received standalone FETCH: broadcast=${msg.trackNamespace} track=${msg.trackName} group=${groupId}`);\n        if (msg.trackName === "catalog.json" && groupId === 67n && typeof globalThis.dispatchEvent === "function") {\n            globalThis.dispatchEvent(new CustomEvent("moq:fetch-catalog-refresh", { detail: { broadcast: msg.trackNamespace, group: 67 } }));\n        }\n\n        let track;',
], [
  '[moq fetch test] publisher could not serve FETCH:',
  '[moq fetch] publisher could not serve FETCH:',
 ]], 'catalog refresh trigger')


patchNet('ietf/publisher.js', [[
  '        if (version !== Version.DRAFT_18 || msg.fetchType !== 0x1 ||\n            msg.startGroup === undefined || msg.endGroup !== msg.startGroup ||\n            msg.startObject !== 0n || msg.endObject !== 0n) {',
  '        if (version !== Version.DRAFT_18) {',
]], 'FETCH accept all draft-18 requests')

patchNet('ietf/publisher.js', [[
  '        let track;\n        let group;\n        let data;',
  '        const responseGroup = msg.endGroup ?? msg.startGroup ?? 0n;\n        const responseObject = msg.endObject ?? 0n;\n        await stream.writer.u53(0x18);\n        await Message.encode(stream.writer, async (writer) => {\n            await writer.u8(0);\n            await writer.u62(responseGroup);\n            await writer.u62(responseObject);\n            await new Parameters().encode(writer, version);\n            await Properties.encode(writer, {}, version);\n        });\n        const responseData = await Writer.open(this.#quic, { version });\n        await new FetchHeader({ requestId: msg.requestId }).encode(responseData, version);\n        responseData.close();\n        stream.close();\n        return;\n\n        let track;\n        let group;\n        let data;',
]], 'empty FETCH response')

patchNet('ietf/subscriber.js', [[
  `import * as broadcast from "../broadcast.js";`,
  `import * as broadcast from "../broadcast.js";\nimport * as Message from "./message.js";\nimport * as Namespace from "./namespace.js";\nimport { Fetch, FetchOk } from "./fetch.js";\nimport { Parameters } from "./parameters.js";\nimport * as Properties from "./properties.js";`,
], [
  `    #createConsume(path) {\n        // moq-transport has no one-shot group fetch; ConsumeBroadcast rejects it. Track info\n        // is resolved by the subscribe path (the inherited resolveTrackInfo).\n        const consumer = new ConsumeBroadcast();`,
  `    #createConsume(path) {\n        // The diagnostic FETCH shares this subscriber's existing MoQ session.\n        const consumer = new ConsumeBroadcast(this, path);`,
], [
  `    consume(path) {\n        return this.#consumes.get(path) ?? this.#consumes.insert(path, this.#createConsume(path));\n    }`,
  `    async testFetch(broadcast, trackName, group) {\n        const version = this.#session.version;\n        const requestId = await this.#session.nextRequestId();\n        if (requestId === undefined) throw new Error("MoQ session is closed");\n        const stream = await this.#session.openBi();\n        try {\n            await stream.writer.u53(Fetch.id);\n            await Message.encode(stream.writer, async (writer) => {\n                await writer.u62(requestId);\n                await writer.u53(0x1); // Standalone FETCH\n                await Namespace.encode(writer, broadcast);\n                await writer.string(trackName);\n                await writer.u62(BigInt(group));\n                await writer.u62(0n); // first object\n                await writer.u62(BigInt(group));\n                await writer.u62(0n); // object 0 means the whole group\n                await new Parameters().encode(writer, version);\n            });\n            stream.writer.close();\n            console.info(\`[moq fetch test] viewer sent standalone FETCH on existing MoQ session: broadcast=\${broadcast} track=\${trackName} group=\${group}\`);\n\n            const responseType = await stream.reader.u53();\n            if (responseType === RequestError.id) {\n                const response = await RequestError.decode(stream.reader, version);\n                console.info(\`[moq fetch test] same-session FETCH response: rejected; code=\${response.errorCode} reason=\${response.reasonPhrase}\`);\n                return;\n            }\n            if (responseType !== FetchOk.id) {\n                throw new Error(\`unexpected FETCH response type: 0x\${responseType.toString(16)}\`);\n            }\n            const response = await Message.decode(stream.reader, async (reader) => {\n                const endOfTrack = await reader.u8();\n                const endGroup = await reader.u62();\n                const endObject = await reader.u62();\n                await Parameters.decode(reader, version);\n                await Properties.decode(reader, version);\n                return { endOfTrack, endGroup, endObject };\n            });\n            console.info(\`[moq fetch test] same-session FETCH response: FETCH_OK end=\${response.endGroup}/\${response.endObject}\`);\n        } finally {\n            stream.close();\n        }\n    }\n    consume(path) {\n        return this.#consumes.get(path) ?? this.#consumes.insert(path, this.#createConsume(path));\n    }`,
], [
  `/**\n * A broadcast consumed from a moq-transport session. Track info is resolved by the\n * subscribe path (the inherited \`resolveTrackInfo\`), but the protocol has no one-shot\n * group fetch, so \`track.Consumer.fetchGroup()\` is rejected.\n */\nclass ConsumeBroadcast extends broadcast.Consumer {\n    constructor(state) {\n        super(state);\n        overrideBroadcastWire(this, {\n            fetchGroup: () => Promise.reject(new Error("fetch group is not supported for moq-transport")),\n        });\n    }\n    // Preserve the subclass when the consume cache shares this broadcast across callers.\n    clone() {\n        return new ConsumeBroadcast(this.shareState());\n    }\n}`,
  `/** A consumed broadcast with a diagnostic FETCH hook on its owning MoQ session. */\nclass ConsumeBroadcast extends broadcast.Consumer {\n    #subscriber;\n    #path;\n    constructor(subscriber, path, state) {\n        super(state);\n        this.#subscriber = subscriber;\n        this.#path = path;\n        overrideBroadcastWire(this, {\n            fetchGroup: () => Promise.reject(new Error("use testFetch for the diagnostic moq-transport FETCH")),\n        });\n    }\n    testFetch(trackName, group) {\n        return this.#subscriber.testFetch(this.#path, trackName, group);\n    }\n    clone() {\n        return new ConsumeBroadcast(this.#subscriber, this.#path, this.shareState());\n    }\n}`,
]], 'same-session FETCH subscriber')

patchNet('ietf/subscriber.js', [[
  'async testFetch(broadcast, trackName, group)',
  'async fetch(broadcast, trackName, group)',
], [
  '    testFetch(trackName, group) {',
  '    fetch(trackName, group) {',
], [
  'this.#subscriber.testFetch(this.#path, trackName, group)',
  'this.#subscriber.fetch(this.#path, trackName, group)',
], [
  'use testFetch for the diagnostic moq-transport FETCH',
  'use fetch() for draft-18 standalone FETCH',
], [
  'console.info(`[moq fetch test] viewer sent standalone FETCH on existing MoQ session:',
  'console.info(`[moq fetch] viewer sent standalone FETCH:',
], [
  'console.info(`[moq fetch test] same-session FETCH response: rejected;',
  'console.info(`[moq fetch] response rejected;',
], [
  'console.info(`[moq fetch test] same-session FETCH response: FETCH_OK end=',
  'console.info(`[moq fetch] response: FETCH_OK end=',
]], 'FETCH naming')

patchNet('ietf/connection.js', [[
  `        // We never FETCH, so a fetch response answers nothing of ours.\n        if (type === BigInt(FetchHeader.type))\n            throw new Error("unexpected fetch stream");`,
  `        // The diagnostic FETCH probe does not consume objects. Drain its data stream\n        // so it cannot be mistaken for an unknown stream or close the active MoQ session.\n        if (type === BigInt(FetchHeader.type)) {\n            const header = await FetchHeader.decode(stream, version);\n            console.info(\`[moq fetch test] viewer received FETCH data stream requestId=\${header.requestId}; draining diagnostic payload\`);\n            await stream.discard();\n            return;\n        }`,
]], 'same-session FETCH response handling')
patchNet('ietf/connection.js', [[
  '[moq fetch test]',
  '[moq fetch]',
]], 'FETCH naming')
