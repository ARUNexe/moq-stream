import * as Moq from '@moq/net'
import * as HangCatalog from '@moq/hang/catalog'
import * as Json from '@moq/json'
import type MoqWatch from '@moq/watch/element'

/**
 * Fetch the requested catalog group as soon as the viewer joins, then follow
 * the live catalog subscription.
 */
export function joinCatalog(player: MoqWatch, mark: (stage: string) => void) {
  player.catalogFormat = 'manual'
  player.signals.run(effect => {
    const broadcast = effect.get(player.broadcast.out.active)
    if (!broadcast) return

    const track = broadcast.track('catalog.json')
    let hasCatalog = false
    let lastAppliedSequence = -1
    mark('broadcast resolved; catalog SUBSCRIBE sent')
    const subscription = track.subscribe({ priority: 255 })
    const abort = new AbortController()
    effect.cleanup(() => {
      abort.abort()
      subscription.close()
    })

    const fetchCatalogGroup = (broadcast as Moq.Broadcast.Consumer & {
      fetch?: (trackName: string, group: number) => Promise<void>
    }).fetch
    if (fetchCatalogGroup) {
      void fetchCatalogGroup.call(broadcast, 'catalog.json', 67).catch(error => {
        console.warn('[moq fetch] catalog group 67 request failed', error)
      })
    }

    const applyGroup = async (group: Moq.Group.Consumer) => {
      const decoder = new Json.Snapshot.Decoder<HangCatalog.Root>({ schema: HangCatalog.RootSchema })
      try {
        for (;;) {
          const frame = await group.readFrameSequence()
          if (!frame) break
          if (frame.sequence === 0) decoder.snapshot(frame.payload)
          else decoder.delta(frame.payload)
          const catalog = decoder.decode()
          if (catalog && !abort.signal.aborted && group.sequence >= lastAppliedSequence) {
            player.catalog = catalog
            lastAppliedSequence = group.sequence
            if (!hasCatalog) {
              hasCatalog = true
              mark('catalog applied to player')
            }
          }
        }
      } finally {
        group.close()
      }
    }

    void (async () => {
      try {
        const first = await subscription.recvGroup()
        if (!first) return
        mark('catalog SUBSCRIBE returned group ' + first.sequence)

        // Apply live catalog groups as they arrive.
        void (async () => {
          let group: Moq.Group.Consumer | undefined = first
          while (group && !abort.signal.aborted) {
            try {
              await applyGroup(group)
            } catch (error) {
              if (!abort.signal.aborted) console.warn('Could not apply a live catalog group', error)
            }
            group = await subscription.recvGroup()
          }
        })().catch(error => {
          if (!abort.signal.aborted) console.warn('Catalog subscription ended', error)
        })
      } catch (error) {
        if (!abort.signal.aborted) console.warn('Catalog subscription ended', error)
      }
    })()
  })
}
