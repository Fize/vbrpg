import { z } from "zod";
import { platformRoleSchema } from "./auth.js";
import { matchDetailSchema, roomDetailSchema } from "./domain.js";

/**
 * The live protocol: one WebSocket, many subscriptions, JSON text frames.
 *
 * It is read-only on purpose. Everything a page sends that changes state — a line, a vote, a
 * takeover answer — stays on HTTP, where the idempotency key, the CSRF token and the error codes
 * already live. The socket carries what the server knows: who is connected, what they subscribed
 * to, and every advance of those things.
 *
 * `v` is the protocol version. A client that does not see the version it expects closes the socket
 * rather than guessing at a shape it was not written for.
 */
export const WS_PROTOCOL_VERSION = 1;

/** Same rule as the HTTP contract: an opaque identifier, never empty. */
const idSchema = z.string().min(1);

/** What a connection can watch. Both are readable by any signed-in account, as over HTTP. */
export const liveTopicSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("match"), instanceId: idSchema }).strict(),
  z.object({ kind: z.literal("room"), roomId: idSchema }).strict(),
]);

export type LiveTopic = z.infer<typeof liveTopicSchema>;

/** Client to server. `id` is the client's correlation id, echoed on the reply. */
export const liveClientMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("subscribe"),
      id: idSchema,
      topic: liveTopicSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("unsubscribe"),
      id: idSchema,
      subscriptionId: idSchema,
    })
    .strict(),
  z.object({ type: z.literal("ping"), id: idSchema.optional() }).strict(),
]);

export type LiveClientMessage = z.infer<typeof liveClientMessageSchema>;

/**
 * A match frame. `state` is the same shape an HTTP read returns, with one difference: `record`
 * carries only the rows after `from`, so a page that stays subscribed never re-reads the transcript.
 * The frame is complete for everything else (summary, seats, waiting, view, takeover), which keeps
 * the client a plain "replace what changed" reducer.
 */
export const matchFrameSchema = z.object({
  type: z.literal("match"),
  subscriptionId: idSchema,
  instanceId: idSchema,
  /** The last sequence the reader already had; `record` starts right after it. */
  from: z.number().int().nonnegative(),
  sequence: z.number().int().nonnegative(),
  state: matchDetailSchema,
});

/** Rooms are small and change rarely, so the whole detail goes every time. */
export const roomFrameSchema = z.object({
  type: z.literal("room"),
  subscriptionId: idSchema,
  roomId: idSchema,
  state: roomDetailSchema,
});

/** Server to client. */
export const liveServerMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("ready"),
      v: z.literal(WS_PROTOCOL_VERSION),
      connectionId: idSchema,
      user: z.object({
        id: idSchema,
        username: z.string(),
        role: platformRoleSchema,
      }),
      serverTime: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("subscribed"),
      id: idSchema,
      subscriptionId: idSchema,
      topic: liveTopicSchema,
    })
    .strict(),
  z.object({ type: z.literal("unsubscribed"), subscriptionId: idSchema }).strict(),
  matchFrameSchema,
  roomFrameSchema,
  z
    .object({
      type: z.literal("error"),
      id: z.string().nullable(),
      code: z.string(),
      message: z.string(),
    })
    .strict(),
  z.object({ type: z.literal("pong"), id: z.string().nullable() }).strict(),
]);

export type LiveServerMessage = z.infer<typeof liveServerMessageSchema>;
export type MatchFrame = z.infer<typeof matchFrameSchema>;
export type RoomFrame = z.infer<typeof roomFrameSchema>;

/** Error codes the socket may answer with; the HTTP layer's codes do not apply here. */
export const liveErrorCodes = {
  /** The frame is not a message this version knows. */
  malformed: "MALFORMED_MESSAGE",
  /** Subscriptions are capped per connection so one client cannot make the server hold it all. */
  tooManySubscriptions: "TOO_MANY_SUBSCRIPTIONS",
  /** The topic names something this connection is not allowed to read. */
  forbidden: "SUBSCRIPTION_FORBIDDEN",
  unknownSubscription: "UNKNOWN_SUBSCRIPTION",
} as const;

export const MAX_SUBSCRIPTIONS_PER_CONNECTION = 8;

export function parseLiveClientMessage(input: unknown): LiveClientMessage {
  return liveClientMessageSchema.parse(input);
}
