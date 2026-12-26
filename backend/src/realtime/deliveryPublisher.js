// Notifications are hints. Read committed rows in sequence before publishing.
export function createDeliveryPublisher({ replayService, publish, logger = console, retryMs = 1000 }) {
  const streams = new Map();
  const active = new Set();
  let closed = false;
  const metrics = { eventsPublished: 0, reconciliationRuns: 0, reconciliationMatches: 0,
    reconciliationFailures: 0, publishFailures: 0, lastPublishAt: null };

  function schedule(matchId, stream) {
    if (closed || stream.running || stream.timer) return;
    stream.running = true;
    const task = (async () => {
      try {
        while (!closed && stream.cursor < stream.target) {
          const page = await replayService.getPage(matchId, {
            since: stream.cursor, through: stream.target,
          });
          for (const event of page.events) {
            if (closed) return;
            publish(event);
            stream.cursor = event.seq;
            metrics.eventsPublished += 1;
            metrics.lastPublishAt = new Date().toISOString();
          }
        }
      } catch (error) {
        metrics.publishFailures += 1;
        logger.error("Unable to publish committed deliveries", error);
        if (!closed) {
          stream.timer = setTimeout(() => {
            stream.timer = null;
            schedule(matchId, stream);
          }, retryMs);
          stream.timer.unref?.();
        }
      } finally {
        stream.running = false;
      }
    })();
    active.add(task);
    task.finally(() => active.delete(task));
  }

  function notify({ matchId, lastSeq }) {
    if (closed) return;
    let stream = streams.get(matchId);
    if (!stream) {
      stream = { cursor: 0, target: 0, running: false, timer: null };
      streams.set(matchId, stream);
    }
    stream.target = Math.max(stream.target, lastSeq);
    schedule(matchId, stream);
  }

  // Recover notifications lost after a commit, including ambiguous DB replies.
  async function reconcile(matchIds) {
    const requestedIds = new Set(matchIds);
    metrics.reconciliationRuns += 1;
    // Drop completed generations from publisher memory once they no longer have
    // a local audience. Persisted history remains available through replay.
    for (const matchId of streams.keys()) {
      if (!requestedIds.has(matchId)) {
        const stream = streams.get(matchId);
        if (!stream.running) { clearTimeout(stream.timer); streams.delete(matchId); }
      }
    }
    for (const matchId of requestedIds) {
      if (closed) return;
      metrics.reconciliationMatches += 1;
      try {
        const record = await replayService.resolveMatch(matchId);
        if (!closed && record.snapshot.lastSeq > (streams.get(matchId)?.cursor ?? 0)) {
          notify({ matchId, lastSeq: record.snapshot.lastSeq });
        }
      } catch (error) {
        metrics.reconciliationFailures += 1;
        logger.error("Unable to reconcile committed deliveries", error);
      }
    }
  }

  function close() {
    closed = true;
    for (const stream of streams.values()) clearTimeout(stream.timer);
    streams.clear();
  }

  async function drain(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (active.size && Date.now() < deadline) {
      await Promise.race([Promise.allSettled([...active]), new Promise((resolve) => setTimeout(resolve, 25))]);
    }
    return active.size === 0;
  }

  return { notify, reconcile, close, drain, getMetrics: () => ({ ...metrics, activeStreams: streams.size, activeTasks: active.size }) };
}
