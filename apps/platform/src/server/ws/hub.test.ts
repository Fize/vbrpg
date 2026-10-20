import { describe, expect, it } from "vitest";
import type { LiveServerMessage, MatchDetail, RoomDetail } from "../../shared/index.js";
import type { PlatformPrincipal } from "../platform-auth.js";
import { createLiveHub, type LiveConnection } from "../ws/hub.js";

const INSTANCE_ID = "11111111-1111-1111-1111-111111111111";
const ROOM_ID = "22222222-2222-2222-2222-222222222222";

const principal: PlatformPrincipal = {
  userId: "user-1",
  username: "alice",
  role: "user",
  sessionId: "session-1",
  csrfTokenHash: null,
  expiresAt: new Date(),
};

function matchDetail(
  sequence: number,
  rows: Array<{ sequence: number; type: string }>,
): MatchDetail {
  return {
    summary: {
      instanceId: INSTANCE_ID,
      gameId: "undercover",
      gameVersion: "1.0.0",
      status: "waiting",
      sequence,
      stepId: "describe",
      createdAt: "2026-10-20T00:00:00.000Z",
      mySeatKeys: [],
    },
    game: { title: "谁是卧底", steps: {}, words: {} },
    seats: [],
    waiting: null,
    view: {
      instanceId: INSTANCE_ID,
      gameVersionId: "undercover@1.0.0",
      sequence,
      status: "waiting",
      publicState: {},
      privateState: {},
      availableActions: [],
    },
    briefing: null,
    record: rows.map((row) => ({
      eventId: `e${row.sequence}`,
      sequence: row.sequence,
      type: row.type,
      participantId: null,
      actorUserId: null,
      stepId: "describe",
      occurredAtMs: 0,
      idempotencyKey: `k${row.sequence}`,
      payload: {},
      usage: null,
    })),
    actions: [],
    takeover: null,
  };
}

const roomDetail = { roomId: ROOM_ID, status: "open" } as unknown as RoomDetail;

/** A connection that keeps what the server sent, so a test can read the conversation back. */
function connection(frames: LiveServerMessage[], id = "connection-1"): LiveConnection {
  return {
    id,
    principal,
    send: (message) => {
      frames.push(message);
    },
  };
}

describe("live hub", () => {
  it("answers a subscription with its id, then a snapshot, then only the new rows", async () => {
    const frames: LiveServerMessage[] = [];
    const loaded: Array<{ afterSequence: number }> = [];
    let sequence = 3;
    const hub = createLiveHub({
      loadMatch: async ({ afterSequence }) => {
        loaded.push({ afterSequence });
        const rows = Array.from({ length: sequence - afterSequence }, (_, index) => ({
          sequence: afterSequence + index + 1,
          type: index === 0 && afterSequence === 0 ? "instanceCreated" : "seatMessage",
        }));
        return { sequence, state: matchDetail(sequence, rows) };
      },
      loadRoom: async () => roomDetail,
    });

    const client = connection(frames);
    hub.register(client);
    await hub.subscribe({
      connection: client,
      requestId: "sub-1",
      topic: { kind: "match", instanceId: INSTANCE_ID },
    });

    expect(frames.map((frame) => frame.type)).toEqual(["subscribed", "match"]);
    const snapshot = frames[1];
    expect(snapshot?.type === "match" && snapshot.from).toBe(0);
    expect(snapshot?.type === "match" && snapshot.state.record).toHaveLength(3);

    sequence = 5;
    hub.matchAdvanced(INSTANCE_ID);
    await Promise.resolve();
    await Promise.resolve();

    expect(loaded.at(-1)).toEqual({ afterSequence: 3 });
    const update = frames.at(-1);
    expect(update?.type === "match" && update.from).toBe(3);
    // Only the rows this reader has not seen travel; the transcript is not re-sent.
    expect(update?.type === "match" && update.state.record.map((row) => row.sequence)).toEqual([
      4, 5,
    ]);
  });

  it("pushes room changes to everyone watching that room, and stops after unsubscribe", async () => {
    const frames: LiveServerMessage[] = [];
    const hub = createLiveHub({
      loadMatch: async () => ({ sequence: 0, state: matchDetail(0, []) }),
      loadRoom: async () => roomDetail,
    });
    const client = connection(frames);
    hub.register(client);
    await hub.subscribe({
      connection: client,
      requestId: "sub-1",
      topic: { kind: "room", roomId: ROOM_ID },
    });

    const subscriptionId = frames.find((frame) => frame.type === "subscribed");
    expect(subscriptionId?.type).toBe("subscribed");

    frames.length = 0;
    hub.roomChanged(ROOM_ID);
    await Promise.resolve();
    await Promise.resolve();
    expect(frames.filter((frame) => frame.type === "room")).toHaveLength(1);

    hub.unsubscribe({
      connection: client,
      requestId: "unsub-1",
      subscriptionId: subscriptionId?.type === "subscribed" ? subscriptionId.subscriptionId : "",
    });
    frames.length = 0;
    hub.roomChanged(ROOM_ID);
    await Promise.resolve();
    await Promise.resolve();
    expect(frames).toHaveLength(0);
  });

  it("refuses a subscription it cannot read, and keeps none of it", async () => {
    const frames: LiveServerMessage[] = [];
    const hub = createLiveHub({
      loadMatch: async () => {
        throw new Error("gone");
      },
      loadRoom: async () => roomDetail,
    });
    const client = connection(frames);
    hub.register(client);
    await hub.subscribe({
      connection: client,
      requestId: "sub-1",
      topic: { kind: "match", instanceId: INSTANCE_ID },
    });

    expect(frames.map((frame) => frame.type)).toEqual(["error"]);
    // Nothing is indexed, so a later advance is not answered.
    hub.matchAdvanced(INSTANCE_ID);
    await Promise.resolve();
    expect(frames).toHaveLength(1);
  });

  it("caps how many topics one connection may watch", async () => {
    const frames: LiveServerMessage[] = [];
    const hub = createLiveHub({
      loadMatch: async () => ({ sequence: 0, state: matchDetail(0, []) }),
      loadRoom: async () => roomDetail,
    });
    const client = connection(frames);
    hub.register(client);
    for (let index = 0; index < 8; index += 1) {
      await hub.subscribe({
        connection: client,
        requestId: `s${index}`,
        topic: { kind: "match", instanceId: `instance-${index}` },
      });
    }
    frames.length = 0;
    await hub.subscribe({
      connection: client,
      requestId: "s9",
      topic: { kind: "match", instanceId: "instance-9" },
    });

    expect(frames).toHaveLength(1);
    expect(frames[0]?.type === "error" && frames[0].code).toBe("TOO_MANY_SUBSCRIPTIONS");
  });
});
