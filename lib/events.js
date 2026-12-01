/**
 * A bounded, monotonically numbered event stream shared by every transport.
 *
 * The board, tasks, progress updates, and files all publish here. HTTP peers
 * consume it as SSE, MCP peers poll the long-poll routes, and both see the same
 * sequence numbers, so a peer can resume from any position it last saw.
 */

/**
 * Create the event bus.
 * @param {{ capacity?: number }} [options] - replay ring size.
 * @returns {object} the bus.
 */
export function createEvents({ capacity = 500 } = {}) {
  let last = 0
  const ring = []
  const sinks = new Set()

  /**
   * Publish one event to the ring and every live subscriber.
   * @param {string} type - board, task, progress, or file.
   * @param {unknown} data - event payload.
   * @returns {object} the stored event.
   */
  function publish(type, data) {
    last += 1
    const event = { seq: last, type, at: Date.now(), data }
    ring.push(event)
    if (ring.length > capacity) ring.splice(0, ring.length - capacity)
    for (const sink of [...sinks]) {
      try {
        sink(event)
      } catch {
        // A failing subscriber is dropped rather than breaking the publisher.
        sinks.delete(sink)
      }
    }
    return event
  }

  /**
   * Subscribe to live events.
   * @param {(event: object) => void} sink - receiver.
   * @returns {() => void} unsubscribe.
   */
  function subscribe(sink) {
    sinks.add(sink)
    return () => {
      sinks.delete(sink)
    }
  }

  /**
   * Replay events after a sequence number.
   * @param {number} since - last sequence number the caller saw.
   * @returns {{ events: object[], reset: boolean, lastSeq: number }} the page; `reset`
   * means the caller fell behind the ring and should re-read state in full.
   */
  function replay(since = 0) {
    const from = Number.isFinite(since) ? Math.max(0, Math.trunc(since)) : 0
    const first = ring.length > 0 ? ring[0].seq : last + 1
    return {
      events: ring.filter(event => event.seq > from),
      reset: from + 1 < first,
      lastSeq: last,
    }
  }

  /** @returns {{ subscribers: number, buffered: number, lastSeq: number }} counters. */
  function snapshot() {
    return { subscribers: sinks.size, buffered: ring.length, lastSeq: last }
  }

  /** Drop every subscriber and buffered event. */
  function dispose() {
    sinks.clear()
    ring.length = 0
  }

  return { publish, subscribe, replay, snapshot, dispose }
}
