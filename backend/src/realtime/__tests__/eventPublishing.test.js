import { test } from "node:test";
import assert from "node:assert/strict";
import { createDeliveryPublisher } from "../deliveryPublisher.js";

test("publisher retries failed reads and preserves order across overlapping notifications", async () => {
  let attempts = 0;
  const published = [];
  const publisher = createDeliveryPublisher({
    retryMs: 5,
    logger: { error() {} },
    replayService: {
      async getPage(instanceId, { since, through }) {
        assert.equal(instanceId, "demo-gen-1");
        if (++attempts === 1) throw new Error("Temporary database failure");
        return { events: Array.from({ length: through - since }, (_, index) => ({
          instanceId, seq: since + index + 1,
        })) };
      },
    },
    publish: (event) => published.push(event.seq),
  });
  try {
    publisher.notify({ matchId: "demo-gen-1", lastSeq: 2 });
    publisher.notify({ matchId: "demo-gen-1", lastSeq: 3 });
    const deadline = Date.now() + 1000;
    while (published.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(published, [1, 2, 3]);
    publisher.notify({ matchId: "demo-gen-1", lastSeq: 2 });
    assert.deepEqual(published, [1, 2, 3]);
  } finally { publisher.close(); }
});
