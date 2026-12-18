// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { queueSourceContinuesIntoFeed } from "./shortsQueueSource";

describe("shortsQueueSource", () => {
  it("channel and subscriptions queues continue into the feed", () => {
    expect(queueSourceContinuesIntoFeed({ kind: "feed" })).toBe(false);
    expect(
      queueSourceContinuesIntoFeed({
        kind: "channel",
        channelId: "UCcreator0001",
        tabParams: null,
        pageToken: null,
      }),
    ).toBe(true);
    expect(queueSourceContinuesIntoFeed({ kind: "subscriptions" })).toBe(true);
  });
});
