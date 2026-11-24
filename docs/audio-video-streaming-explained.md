**Your app captures audio and video in the publisher’s browser, sends the encoded media through Cloudflare, and plays it in the viewer’s browser. The viewer now uses audio playback as the timing reference for video.**

The Rust server supplies the web app and relay credentials. It does not process the audio or video.

The explanation below describes the current code, including the fixes we made. I will use short sentences and explain the technical terms as they appear.

**There are four main parts in the system.**

| Part | Main responsibility |
|---|---|
| Publisher browser | Capture the selected source, encode audio and video, and publish the tracks. |
| Axum Rust server | Serve the frontend and return relay connection credentials. |
| Cloudflare MoQ relay | Receive published tracks and deliver them to subscribers. |
| Viewer browser | Receive, decode, buffer, synchronize, and present the media. |

```mermaid
flowchart TD
    R["Axum Rust server<br/>Web app + credential APIs"]

    P["Publisher browser"]
    C["Screen capture<br/>Video track + audio track"]
    E["Video encoder + Opus audio encoder"]
    Q["Cloudflare MoQ relay<br/>draft-18"]
    D["Viewer decoders<br/>Video frames + audio samples"]
    A["Audio buffer → audio device"]
    V["Video scheduler → canvas"]

    R -->|"HTML, JavaScript, credentials"| P
    R -->|"HTML, JavaScript, credentials"| D

    P --> C
    C --> E
    E -->|"Separate media tracks"| Q
    Q -->|"Subscribed media tracks"| D
    D --> A
    D --> V
    A -.->|"Audio playhead controls video timing"| V
```

The main files divide these responsibilities as follows.

| File | What it contains |
|---|---|
| [main.ts](../webapp/src/main.ts) | The interface, credential requests, stream discovery, publisher controls, and viewer creation. |
| [screen-broadcast.ts](../webapp/src/screen-broadcast.ts) | Capture, encoders, broadcast creation, audio preparation, and publisher cleanup. |
| [audio-video-sync.ts](../webapp/src/audio-video-sync.ts) | The audio playback clock calculation and video scheduling adjustment. |
| [backend/src/main.rs](../backend/src/main.rs) | The Axum server, configuration loading, API responses, and response headers. |
| [patch-moq-publish.mjs](../webapp/scripts/patch-moq-publish.mjs) | The targeted fix for the duplicate audio disconnect. |

**The first operation is loading the application.**

When a browser opens the app, Axum serves the files from `webapp/dist`.

These files contain the built HTML, CSS, and JavaScript. The browser executes the JavaScript and creates the interface.

The frontend then makes two HTTP requests:

```text
GET /api/relay/publish
GET /api/relay/subscribe
```

Each response contains this type of data:

```json
{
  "relay_url": "https://draft-18.cloudflare.mediaoverquic.com",
  "token": "<relay-connection-token>"
}
```

The frontend combines the two values:

```text
relay URL + "/" + token
```

It uses the resulting URL when it creates a MOQ connection.

The publish token permits the publisher’s relay operations. The subscribe token permits viewer operations. Both tokens must belong to the same relay, and both clients must use the same draft endpoint. These are Cloudflare’s draft-18 connection requirements. [Cloudflare connection documentation](https://developers.cloudflare.com/moq/)

The tokens are no longer embedded in the TypeScript source. The server reads them from configuration.

However, the browser still receives a relay token at runtime because the browser connects to Cloudflare directly. Moving the token to an API removes it from the source bundle; it does not make that runtime token invisible to the browser.

The current frontend requests both credential types during startup. The current Rust endpoints return configured tokens. They do not generate a separate token for each viewer.

**The Rust server has a small, specific role.**

At startup, the server reads these settings:

```text
CLOUDFLARE_MOQ_RELAY_URL
CLOUDFLARE_MOQ_PUBLISH_TOKEN
CLOUDFLARE_MOQ_SUBSCRIBE_TOKEN
```

It checks environment variables first. If a value is absent, it checks the supported `.env` file locations.

It stores the values in `AppState`.

The server shares this state with request handlers through `Arc`. In Rust, `Arc` lets several tasks safely share ownership of the same data. Each request can access the configuration without loading the file again.

Axum provides these routes:

| Route | Result |
|---|---|
| `/health` | Returns `ok`. |
| `/api/relay/publish` | Returns the relay URL and publish token. |
| `/api/relay/subscribe` | Returns the relay URL and subscribe token. |
| Other paths | Serve the built frontend files. |

The credential responses include:

```http
Cache-Control: no-store
```

This tells HTTP caches not to store those responses.

The server also sends:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

These headers help create a cross-origin-isolated browser environment. The audio player can then use `SharedArrayBuffer` when the browser supports it.

That matters because the main JavaScript thread and the audio processing thread can share a memory buffer.

Once the browsers have loaded the app and obtained credentials, the media path is:

```text
Publisher browser → Cloudflare relay → Viewer browser
```

Audio and video do not pass through Axum. The Rust server does not encode, decode, synchronize, or record them.

**Publishing starts with a user action.**

When the user clicks **Start broadcast**, `main.ts` checks several conditions.

It checks that another capture request is not already starting. It checks that a publisher is not already active. It also checks that credentials are ready and that the stream has a title.

The app then creates a broadcast name. For example:

```text
live/my-screen-7a42bc91.hang
```

The title becomes a URL-safe name. The random suffix reduces the chance that two broadcasts receive the same name.

The `.hang` suffix identifies the expected media catalog format. It is not a file being uploaded to the server.

The app then calls:

```ts
shareScreen(publishUrl, path, video, stopBroadcast)
```

This function starts the capture and returns a handle with a `close()` method.

**The browser owns the screen-sharing permission dialog.**

Inside `shareScreen()`, the app calls:

```ts
navigator.mediaDevices.getDisplayMedia(...)
```

This API requests a display capture. The browser asks the user to select a tab, window, or screen.

The current request includes:

```ts
{
  video: {
    frameRate: { ideal: 30, max: 30 }
  },
  audio: {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false
  },
  systemAudio: 'include',
  windowAudio: 'system',
  selfBrowserSurface: 'exclude'
}
```

These settings have different purposes.

| Setting | Purpose |
|---|---|
| `frameRate` | Request up to 30 captured video frames per second. |
| `audio` | Request audio with the display capture. |
| `echoCancellation: false` | Avoid applying a microphone-oriented echo filter to the captured sound. |
| `noiseSuppression: false` | Avoid treating music or application sounds as unwanted noise. |
| `autoGainControl: false` | Avoid automatic changes to the captured sound level. |
| `systemAudio: 'include'` | Ask the browser to offer system audio where supported. |
| `windowAudio: 'system'` | Request system audio when the user selects a window, where supported. |
| `selfBrowserSurface: 'exclude'` | Ask the browser to exclude the app’s own tab from the choices. |

These are capture requests and browser hints. The browser and operating system determine which options they can supply.

The app does not call `getUserMedia()` to obtain a microphone. It uses the audio track returned by the display capture.

For a browser tab, that is normally the selected tab’s audio. For a window or screen, the app requests system audio. The user must enable the appropriate audio-sharing option.

After selection, the API returns a `MediaStream`.

**A `MediaStream` contains separate tracks.**

In this app, the expected result is:

```text
MediaStream
├── Video MediaStreamTrack
└── Audio MediaStreamTrack
```

The video track supplies captured images. The audio track supplies captured sound.

The app checks that both tracks exist:

```ts
stream.getVideoTracks()[0]
stream.getAudioTracks()[0]
```

If either required track is absent, the app stops the acquired tracks and reports the problem.

This check prevents a broadcast from appearing to have audio when the browser actually returned video only.

There are two meanings of “track” in this system:

| Track type | Meaning |
|---|---|
| Browser `MediaStreamTrack` | A live capture source supplied by the browser. |
| MOQ media track | A named sequence of encoded media objects sent through the relay. |

The capture tracks are inputs. The MOQ tracks are outputs of the publishing pipeline.

**The publisher preview uses the original capture.**

The app assigns the captured stream directly to the preview:

```ts
preview.srcObject = stream
```

The preview is muted.

This prevents the publisher’s preview from playing captured audio back through the speakers. Such playback could create an echo or feed sound back into system-audio capture.

The preview does not travel through Cloudflare. It shows the local source.

Therefore, a smooth publisher preview confirms that capture is working. It does not prove that relay delivery or viewer decoding is working.

**The video capture component turns the source into frames.**

The app creates:

```ts
new Publish.Video.Capture({
  source: videoTrack
})
```

The library reads images from the browser’s video track and exposes them to the encoder.

A raw video frame contains image data and timing information. A frame can be represented by a browser `VideoFrame` object.

The capture layer also supplies display dimensions. The broadcast uses these dimensions as metadata so the viewer knows the intended display shape.

The video encoder receives the frames:

```ts
new Publish.Video.Encoder('video', {
  broadcast,
  capture: videoCapture,
  bandwidth: connection.bandwidth,
  config: {
    frameRate: 30,
    maxPixels: 1920 * 1080,
    maxBitrate: 4_000_000
  }
})
```

The name of the published video track is `video`.

The settings mean:

| Setting | Meaning |
|---|---|
| `frameRate: 30` | Target a maximum encoding rate of 30 frames per second. |
| `maxPixels: 1920 * 1080` | Limit the encoded image to about 2.07 million pixels. |
| `maxBitrate: 4_000_000` | Set a maximum video bitrate of 4 million bits per second. |
| `bandwidth` | Let the encoder use the connection’s bandwidth information. |

The pixel limit does not force every source to become exactly 1920 × 1080. The source aspect ratio and the library’s sizing rules also affect the result.

The application does not force one video codec. The library selects an available encoding configuration. The catalog reports the actual selected codec and dimensions.

The bitrate is also a limit, not a promise of constant traffic. A mostly static desktop can require less data than a fast-moving video.

**Video compression reduces the amount of data that must cross the network.**

A raw 1920 × 1080 image with three bytes per pixel contains approximately:

```text
1920 × 1080 × 3 = 6,220,800 bytes
```

At 30 frames per second, that illustrative raw format would require about:

```text
6,220,800 × 30 × 8 ≈ 1.49 billion bits per second
```

Actual browser image formats can differ, but the calculation shows why compression is necessary.

A video encoder reduces this data by using spatial and temporal similarity.

Spatial similarity means nearby pixels are often related. Temporal similarity means consecutive frames often contain much of the same image.

Two useful frame types are:

| Frame type | Purpose |
|---|---|
| Keyframe | Provides an independent decoding starting point. |
| Delta frame | Describes changes that depend on earlier decoded information. |

This distinction affects how the publisher groups video data and how a viewer joins an active stream.

A viewer usually needs a suitable keyframe before it can decode the following dependent frames correctly.

**The audio capture component produces timed audio samples.**

The app creates:

```ts
new Publish.Audio.Capture({
  source: {
    track: audioTrack,
    kind: 'music'
  },
  sampleRate: 48000
})
```

The requested sample rate is 48,000 samples per second, per channel.

An audio sample is one numerical measurement of the waveform at a particular time.

At this sample rate:

```text
48 samples = 1 ms
480 samples = 10 ms
960 samples = 20 ms
```

The channel count comes from the capture and configuration. The application does not explicitly force every source to stereo.

The capture library creates an audio-processing path that includes an `AudioContext`, a media-stream audio source, and an `AudioWorklet`.

An `AudioContext` owns an audio-processing graph and its clock.

An `AudioWorklet` processes audio on the browser’s audio rendering thread. This thread is designed for regular audio processing. It does not depend on a normal page timer running at exactly the right time.

The capture worklet supplies blocks of samples to the publishing pipeline.

These blocks are raw PCM data. PCM means the sound is represented as a sequence of sample values.

**The Opus encoder compresses those audio samples.**

The app creates:

```ts
new Publish.Audio.Encoder('audio', {
  broadcast,
  capture: audioCapture,
  bandwidth: connection.bandwidth,
  codec: {
    mime: 'opus',
    bitrate: 96000
  },
  groupDuration: Moq.Time.Milli(100)
})
```

The published audio track is named `audio`.

The requested codec is Opus. The requested bitrate is 96,000 bits per second.

For comparison, stereo PCM with 48,000 samples per second and 32-bit floating-point samples would require:

```text
48,000 × 2 × 32 = 3,072,000 bits per second
```

That is approximately 3.07 Mbps before transport overhead.

The configured Opus bitrate is approximately 0.096 Mbps before transport overhead. This comparison is illustrative; the actual capture channel count can differ.

The encoder converts blocks of samples into encoded audio frames. Each encoded frame represents a short interval of sound.

The duration of an encoded audio frame and the duration of a MOQ group are separate concepts.

For example, if an encoder produces 20 ms audio frames, a 100 ms group can contain approximately five such frames. The application sets the group duration; this example does not mean it explicitly sets a 20 ms codec frame duration.

**Capture timestamps preserve the relationship between the media.**

A timestamp says where a frame belongs on the media timeline.

It does not say when a network packet arrived.

The publisher’s video capture maps video timing onto the publisher’s `performance.now()` time base. The audio capture establishes a starting point on that time base and advances from the number of captured samples.

The audio calculation is conceptually:

```text
audio timestamp =
    capture start time
    + captured sample count / sample rate
```

Suppose capture starts at media time 10,000 ms. After 4,800 samples at 48 kHz, the audio position is:

```text
10,000 ms + 100 ms = 10,100 ms
```

Video frames receive corresponding positions on the publisher’s timeline.

The publisher and viewer do not need matching wall clocks. Their operating-system clocks do not have to show the same time.

The player works with media timestamps and maps them onto its local playback clock.

The libraries use different time units at different boundaries. Encoded media timestamps commonly use microseconds. The viewer’s scheduling interface uses milliseconds.

For example:

```text
1,000,000 microseconds = 1,000 milliseconds = 1 second
```

Correct conversion matters. A unit error would cause a large timing error.

**MOQ transport, HANG metadata, and codecs solve different problems.**

These layers work together:

| Layer | Question it answers |
|---|---|
| Codec, such as Opus | How is the media compressed? |
| HANG catalog and media framing | What do the tracks contain, and how should a player interpret them? |
| MOQ transport | How are named objects published, subscribed to, and delivered? |
| WebTransport and QUIC | How does the browser carry the transport data across the network? |

Draft-18 specifies a version of MOQ transport. It does not select the audio codec or define the app’s entire playback policy.

MOQ is a publish/subscribe protocol that can operate through relays. Its transport can carry different kinds of application data. The media interpretation sits above that transport. [MOQ draft-18 specification](https://www.ietf.org/archive/id/draft-ietf-moq-transport-18.html)

The browser connection normally uses WebTransport over HTTP/3 and QUIC. The MOQ library handles the transport connection and protocol messages.

The application is not implementing a WebRTC peer connection or exchanging SDP offers and answers.

**The broadcast organizes metadata and media under one name.**

Conceptually, the current broadcast looks like this:

```text
live/my-screen-7a42bc91.hang
├── Catalog
├── video
└── audio
```

The catalog describes the media tracks.

It provides information such as:

| Metadata | Why the viewer needs it |
|---|---|
| Track name | Identifies which track to subscribe to. |
| Codec | Selects the correct decoder. |
| Video dimensions | Helps configure decoding and display. |
| Audio sample rate | Describes the audio time scale and format. |
| Audio channel count | Describes the channel layout. |
| Codec description data | Supplies additional initialization information. |
| Container information | Describes how to interpret encoded frame data. |

The catalog is metadata. It does not contain all the video frames or all the sound samples.

The library serves HANG catalog tracks, including a JSON catalog representation. The viewer reads the catalog before it can fully configure the media pipelines.

The current media encoder uses HANG’s legacy frame representation. At that application layer, an encoded frame contains:

```text
timestamp encoded as a variable-length integer
+
compressed codec payload
```

A variable-length integer uses a different number of bytes depending on the size of the value.

MOQ adds its own transport information around the application payload. That information identifies the relevant track, group, and object.

**Groups organize the delivery of related frames.**

A MOQ media track contains groups. A group contains objects.

For this application, the objects carry framed encoded media.

A simplified audio track can look like this:

```text
audio track
├── Group 100
│   ├── Audio frame
│   ├── Audio frame
│   └── More audio frames
├── Group 101
│   ├── Audio frame
│   └── More audio frames
└── Group 102
```

Video groups normally begin at keyframes. This lets a receiver move to a more recent independently decodable section when necessary.

Audio uses the configured 100 ms grouping interval. The library can also close a group when its frame or byte limits require it.

The group number is not a playback timestamp. Audio group 100 and video group 100 do not necessarily represent the same moment.

**Audio and video are aligned by media timestamps, not by equal group numbers.**

Grouping also does not mean the publisher must wait for a complete group before sending any of its contents. Frames can be written into an open group as they become available.

The 100 ms audio setting reduces the number of groups compared with placing each audio frame in its own group. This reduces transport stream churn. It does not, by itself, fix A/V synchronization.

**The publisher prepares Opus metadata before announcing the stream.**

This was one of the important fixes.

The audio encoder supplies its Opus description after it produces encoded output. If the broadcast is announced too early, a viewer can receive an initial catalog and then receive a changed audio configuration almost immediately.

That change can cause the viewer to replace its first audio subscription.

During testing, we observed a duplicate-subscription failure during this startup sequence.

The current publisher prevents that sequence as follows:

1. Create the video and audio encoders.
2. Wait until both have initial catalog information.
3. Create a local subscription to the audio track.
4. Let that local demand make the audio encoder produce output.
5. Wait until the audio catalog contains the Opus description.
6. Announce the broadcast.

The readiness condition is:

```ts
!!videoCatalog && !!audioCatalog?.description
```

The local audio subscription stays active until the broadcast stops.

This subscription is inside the publishing process. It is not a remote viewer connection.

It keeps audio production active and gives the publisher a stable audio track lifecycle.

MOQ’s general model supports encoding and delivery on demand. Our application deliberately keeps local audio demand active to avoid the startup and teardown races we observed. [MoQ project overview](https://moq.dev/)

Video encoding remains demand-driven. The local video preview can work even when no remote viewer is requesting encoded video.

**Signals connect the pipeline components.**

The MOQ libraries use signals and effects.

A signal holds a value that can change. Examples include:

```text
Current catalog
Current audio format
Current track demand
Current playback timestamp
Current connection
```

An effect reads signals and performs work that depends on them.

For example:

```ts
effects.run(effect => {
  ready.set(
    !!effect.get(video.out.catalog) &&
    !!effect.get(audio.out.catalog)?.description
  )
})
```

When a relevant catalog value changes, the effect runs again.

This avoids manually checking the encoder state in a continuous polling loop.

Effects also own cleanup actions. When an effect stops or its dependencies change, its cleanup actions release the resources that it created.

This behavior is useful, but it also explains why resource ownership must be precise. Two cleanup actions must not both assume that they still own the same audio connection.

**The relay delivers tracks to interested viewers.**

The publisher opens its relay connection and makes the broadcast available.

A viewer opens a separate relay connection and subscribes to the broadcast’s tracks.

Cloudflare handles the distribution between those connections. Each viewer does not require a separate screen capture or separate video encoder in the publisher’s page.

The relay forwards encoded objects. It does not need to turn each object into pixels or sound samples to route it.

It also does not decide when a decoded video frame should appear on the viewer’s screen. That is a player responsibility.

QUIC supports multiple transport streams within a connection. Separate media delivery streams can progress independently, although they still share connection and network capacity. A congested network can therefore affect both audio and video. The transport structure does not remove bandwidth limits. [MOQ transport model](https://www.ietf.org/archive/id/draft-ietf-moq-transport-18.html)

The publisher passes the connection’s bandwidth information to both encoders. The library can use that information when allocating available capacity.

**The browse page discovers broadcasts without playing all of them.**

`main.ts` creates a discovery connection:

```ts
new Moq.Connection({
  url: new URL(subscriberUrl),
  discovery: true
})
```

It reads announcement updates.

When a matching `live/` broadcast appears, the app adds it to the stream list. When the broadcast is retracted, the app removes it.

The browse page displays the video name. It does not create a player for every listed stream.

This avoids downloading and decoding every available broadcast.

When the user clicks a name, the app changes the URL fragment:

```text
#watch/<encoded-broadcast-name>
```

This is a separate viewer view within the same frontend application. It does not require Axum to generate a separate HTML document for that broadcast.

**The viewer creates separate audio and video playback pipelines.**

The app creates a `<moq-watch>` element and configures it with:

```text
Relay URL
Broadcast name
Muted state
Playback delay
Buffer allowance
```

It also inserts a `<canvas>` for video display.

The library then performs the main playback operations:

```text
Connect
→ locate the broadcast
→ obtain the catalog
→ select tracks
→ subscribe
→ receive encoded media
→ decode
→ schedule output
```

The video decoder converts encoded video into `VideoFrame` objects.

The audio decoder converts Opus data into PCM samples.

These outputs are different:

```text
Decoded video → image frames
Decoded audio → sample arrays
```

They must be scheduled before presentation.

A decoder producing a frame does not mean that the frame should be shown immediately. Likewise, an audio packet arriving does not mean its sound should play immediately.

**The audio buffer separates network delivery from sound-device timing.**

Network data arrives unevenly.

For example, several audio packets can arrive close together after a short network delay. The sound device still needs a regular stream of samples.

The player places decoded samples into an audio ring buffer.

A ring buffer is a fixed-size memory region with read and write positions. When a position reaches the end, it wraps to the beginning.

Conceptually:

```text
Decoder writes samples → [ audio ring buffer ] → AudioWorklet reads samples
```

The writer follows media arrival and decoding.

The reader follows the audio device’s processing schedule.

When cross-origin isolation permits it, the library uses shared memory for this buffer. The main thread writes samples, and the worklet reads them without requiring every sample block to make another main-thread message round trip.

The buffer also exposes a playback timestamp. That timestamp describes the reader’s position on the media timeline.

In the shared-buffer implementation we inspected, the main thread obtains updated playhead information at approximately 50 ms intervals.

The player has a message-based fallback when shared memory is unavailable.

**Buffering absorbs arrival variation, but buffering alone does not guarantee sync.**

The viewer currently sets:

```ts
player.setAttribute('delay', '750ms')
player.setAttribute('buffer', '750ms')
```

These settings have distinct meanings.

| Setting | Effect |
|---|---|
| `delay="750ms"` | Sets the library’s playback-delay target and affects the audio buffer target. |
| `buffer="750ms"` | Permits additional future media before the playback reference moves forward. |

They are not two unconditional timers that always add exactly 1.5 seconds to playback.

Total latency also includes capture, encoding, network delivery, decoding, audio buffering, and output-device delay.

The custom sync code now makes the actual audio playhead the reference for video when audio is active. Therefore, the library’s original video clock no longer independently decides presentation time in that state.

**The previous A/V error came from separate playback timing.**

Before the adjustment, the library scheduled video against its arrival-based sync clock.

Audio played through its buffer and audio device.

Those paths could produce different presentation delays:

```text
Video: receive → decode → schedule → display

Audio: receive → decode → buffer → audio graph → output device
```

If audio accumulated more delay, the viewer saw an action before hearing its matching sound.

Increasing a general buffer can sometimes hide network variation. It does not directly measure whether video is ahead of the sound that is currently playing.

The fix uses the audio playhead to answer that question.

**The current video scheduler follows estimated audible audio time.**

`audio-video-sync.ts` replaces the `wait()` method on this player’s sync instance. It preserves the original method for states that need normal video-only timing.

The helper observes two values together:

```text
The media timestamp reported by the audio buffer
The AudioContext time when that timestamp was observed
```

The buffer reports periodically. Video may need to present between reports.

The helper therefore estimates how far audio has advanced since the last report.

It also subtracts the browser’s reported audio latency:

```ts
context.baseLatency + (context.outputLatency || 0)
```

The calculation is:

```text
Estimated audible media time =
    last reported audio media timestamp
    + elapsed AudioContext time
    - estimated audio output delay
```

The implementation converts seconds to milliseconds:

```ts
timestamp
  + (
      contextTime
      - observedContextTime
      - latencySeconds
    ) * 1000
```

`baseLatency` accounts for part of the audio-processing path. `outputLatency` estimates additional output-device latency.

Accounting for audio output latency is necessary when coordinating Web Audio output with video presentation. The browser’s reported value can vary with the device, including external audio interfaces and wireless headphones. [Browser A/V synchronization guidance](https://web.dev/articles/audio-output-latency)

The current helper does not use `getOutputTimestamp()`. It uses the audio buffer’s media timestamp, `AudioContext.currentTime`, and the latency properties shown above.

**A numerical example shows why this delays video correctly.**

Assume the following values:

| Value | Example |
|---|---:|
| Last reported audio media timestamp | 10,000 ms |
| AudioContext time at that observation | 2.000 s |
| Current AudioContext time | 2.020 s |
| Estimated audio latency | 0.050 s |

The estimated audible position is:

```text
10,000 + (2.020 − 2.000 − 0.050) × 1000

= 10,000 + (−0.030 × 1000)

= 9,970 ms
```

The sound currently reaching the output is therefore estimated to correspond to media time 9,970 ms.

A video frame stamped 10,000 ms is still early.

The scheduler waits until the audible audio position approaches that frame’s timestamp.

This prevents video from advancing simply because its decoder finished sooner.

**The scheduler has explicit behavior for startup, stalls, and muted playback.**

When audio is active and running, the helper checks that:

```text
An audio timestamp exists
The timestamp is greater than zero
The audio buffer is not stalled
```

If these conditions are not met, video waits while audio starts or refills.

When audio is progressing, the frame becomes eligible when:

```ts
target <= audible + 5
```

The extra 5 ms is a scheduling tolerance.

The helper checks again after approximately 10 ms when the frame is still early.

Neither value guarantees exact physical presentation within that interval. Browser scheduling, display refresh, and device latency estimates still affect the final result.

When the player is muted or paused, when the audio context is absent, or when the audio context is not running, the helper calls the original library scheduler.

Thus, silent playback can continue without waiting for an audible audio playhead.

The adjustment changes video presentation timing. It does not rewrite the encoded media timestamps or continuously alter the audio playback speed.

**Mute now preserves the network subscription.**

The MOQ player’s normal muted state can disable audio decoding and its associated demand.

Previously, a quick transition between mute and unmute could close and reopen the audio subscription. We observed failures around that lifecycle.

The app now maintains an additional audio subscription while the viewer page is open.

This subscription keeps network demand active. It is separate from the player’s decision to emit sound.

Consequently:

```text
Mute:
    Sound stops.
    The audio network subscription remains active.

Unmute:
    Sound playback resumes.
    The relay subscription does not need a complete teardown and recreation.
```

This is an intentional tradeoff. A muted viewer can continue receiving audio data.

When the viewer page closes or its player is removed, the subscription is released.

The publisher’s local audio subscription and the viewer’s retained audio subscription solve different lifecycle problems:

| Subscription | Purpose |
|---|---|
| Publisher’s local subscription | Prepare Opus metadata and keep the publisher’s audio track active. |
| Viewer’s retained subscription | Avoid a relay unsubscribe/resubscribe race during mute changes. |

**Stopping a broadcast releases resources in reverse order.**

The publisher stores cleanup functions as it creates resources.

The `close()` method calls those cleanup functions in reverse order. This releases dependent objects before the objects on which they depend.

Cleanup includes the signal effects, local subscription, encoders, broadcast, capture components, connection, and captured browser tracks.

The preview’s `srcObject` is then cleared.

The `closed` flag makes this operation idempotent. In this context, idempotent means that calling `close()` again does not repeat the shutdown work.

The app also listens for the browser capture tracks’ `ended` events.

Therefore, using the browser’s own **Stop sharing** control triggers the application’s shutdown path.

On the viewer, removing the player closes its effects and media resources. The sync helper restores the original `wait()` method, cancels its timers, and releases any pending waits.

This prevents a removed player from leaving video-scheduling tasks alive.

**The audio cleanup patch fixes ownership of one audio connection.**

The dependency had two relevant cleanup operations:

```text
Parent cleanup:
    Disconnect every output from the audio source.

Child cleanup:
    Disconnect the source from one specific worklet.
```

If the parent ran first, the child tried to remove a connection that no longer existed.

The browser then reported:

```text
InvalidAccessError:
the given destination is not connected
```

The patch records whether the parent has already disconnected the source.

If it has, the child does not repeat the destination-specific disconnect.

If only the child is restarting, its destination-specific cleanup still runs.

The patch does not suppress every audio error. It prevents this specific duplicate operation.

The project pins the affected publish package version, checks the expected source before applying the patch, and runs the patch during installation, development startup, and builds.

**The earlier console messages describe different failure classes.**

| Message | Meaning in this system |
|---|---|
| `skipping slow groups: track=audio` | The receiver is moving past older groups to keep up with usable live media. |
| `publish done: ... reason=closed` | A published track or subscription has ended. Whether that is expected depends on what the app was doing. |
| `duplicate subscription` | A new subscription conflicted with an existing subscription that the relay still considered active. |
| `cleanup error InvalidAccessError` | An audio cleanup operation attempted to disconnect an absent connection. |

A clean closure can be expected when a user stops a stream. The same closure is a problem when continuous playback was expected.

These messages do not, by themselves, prove that Opus is unsuitable.

In this session, we found concrete problems in endpoint configuration, subscription lifecycle, audio cleanup, and playback timing.

**The tests now check more than basic playback.**

The relay test creates synthetic media inside an isolated browser:

```text
Generated canvas frames
+
Generated audio tone
```

It sends those tracks through the configured relay.

The test checks that video frame counts advance, audio bytes continue arriving, the audio context runs, and decoded audio remains non-silent.

It also tests mute/unmute, stopping capture, missing-audio rejection, and cleanup errors.

The timing checks compare the rendered video timestamp with the estimated audible audio position.

Across the two synchronization runs, the sampled error stayed within 36 ms.

That result measures browser-side timing with generated media. It does not directly measure light from a physical display or sound from a physical speaker.

Your confirmation that the actual stream is now in sync supplies an additional real-use check.

**The startup script rebuilds the frontend before running the backend.**

When you run `startserver.ps1`, it performs these operations:

```text
Enter webapp
→ run npm run build
→ apply the publish cleanup patch through prebuild
→ type-check TypeScript
→ build the frontend
→ enter backend
→ run cargo run
```

If the frontend build fails, the script stops instead of starting the server with that failed build.

During operation, the main runtime measurements have distinct purposes:

| Measurement | What it tells you |
|---|---|
| Encoded frame count | Whether the publisher encoder is producing output. |
| Received audio bytes | Whether audio data continues to arrive. |
| Decoded video frame count | Whether video decoding continues. |
| Audio playhead timestamp | Which media position the audio buffer is playing. |
| Rendered video timestamp | Which media position is displayed. |
| Audio output latency | The browser’s estimate of delay after audio processing. |
| A/V timestamp difference | Whether the displayed frame is ahead of or behind estimated audible audio. |
| Stalled state | Whether playback is waiting for enough usable media. |

Continuous delivery keeps the stream alive. Correct timestamps preserve its timeline. The audio-based scheduler makes the viewer present the two media tracks together.
