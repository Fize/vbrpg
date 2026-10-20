import { randomUUID } from "node:crypto";
import {
  MAX_SUBSCRIPTIONS_PER_CONNECTION,
  liveErrorCodes,
  type LiveServerMessage,
  type LiveTopic,
  type MatchDetail,
  type RoomDetail,
} from "../../shared/index.js";
import type { MatchActor } from "../match/service.js";
import type { PlatformPrincipal } from "../platform-auth.js";
import { AppError } from "../runtime/index.js";

/** One open socket: who is on it, and how to talk to it. */
export interface LiveConnection {
  id: string;
  principal: PlatformPrincipal;
  send(message: LiveServerMessage): void;
}

interface Subscription {
  subscriptionId: string;
  connectionId: string;
  topic: LiveTopic;
  /** The last sequence this reader has; the next frame starts right after it. */
  lastSequence: number;
}

export interface LiveHub {
  register(connection: LiveConnection): void;
  drop(connectionId: string): void;
  subscribe(input: {
    connection: LiveConnection;
    requestId: string;
    topic: LiveTopic;
  }): Promise<void>;
  unsubscribe(input: {
    connection: LiveConnection;
    requestId: string;
    subscriptionId: string;
  }): void;
  /** A match moved: push what changed to everyone watching it. */
  matchAdvanced(instanceId: string): void;
  roomChanged(roomId: string): void;
}

/**
 * The fan-out itself. Writes happen in this process, so a push is a function call: no queue, no
 * cross-process broadcast. Each subscription is projected for the reader it belongs to, so a seat's
 * private state only ever travels on that seat's own socket.
 */
export function createLiveHub(deps: {
  loadMatch(input: {
    actor: MatchActor;
    instanceId: string;
    afterSequence: number;
  }): Promise<{ sequence: number; state: MatchDetail }>;
  loadRoom(input: { actor: MatchActor; roomId: string }): Promise<RoomDetail>;
}): LiveHub {
  const connections = new Map<
    string,
    { connection: LiveConnection; subscriptions: Map<string, Subscription> }
  >();
  const byMatch = new Map<string, Set<string>>();
  const byRoom = new Map<string, Set<string>>();

  const keyOf = (connectionId: string, subscriptionId: string): string =>
    `${connectionId}:${subscriptionId}`;

  const actorOf = (connection: LiveConnection): MatchActor => ({
    userId: connection.principal.userId,
    isAdmin: connection.principal.role === "admin",
  });

  const topicIdOf = (topic: LiveTopic): string =>
    topic.kind === "match" ? topic.instanceId : topic.roomId;

  function index(target: Map<string, Set<string>>, topicId: string, key: string): void {
    const set = target.get(topicId) ?? new Set<string>();
    set.add(key);
    target.set(topicId, set);
  }

  function unindex(target: Map<string, Set<string>>, topicId: string, key: string): void {
    const set = target.get(topicId);
    if (set === undefined) return;
    set.delete(key);
    if (set.size === 0) target.delete(topicId);
  }

  function send(connection: LiveConnection, message: LiveServerMessage): void {
    try {
      connection.send(message);
    } catch {
      // A socket that cannot take a frame is gone; its close handler cleans up.
      drop(connection.id);
    }
  }

  function forget(subscription: Subscription): void {
    connections.get(subscription.connectionId)?.subscriptions.delete(subscription.subscriptionId);
    unindex(
      subscription.topic.kind === "match" ? byMatch : byRoom,
      topicIdOf(subscription.topic),
      keyOf(subscription.connectionId, subscription.subscriptionId),
    );
  }

  function drop(connectionId: string): void {
    const entry = connections.get(connectionId);
    if (entry === undefined) return;
    for (const subscription of [...entry.subscriptions.values()]) forget(subscription);
    connections.delete(connectionId);
  }

  function fail(connection: LiveConnection, requestId: string | null, error: unknown): void {
    send(connection, {
      type: "error",
      id: requestId,
      code: error instanceof AppError ? error.code : "SUBSCRIPTION_FAILED",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  async function pushMatch(subscription: Subscription): Promise<void> {
    const entry = connections.get(subscription.connectionId);
    if (entry === undefined) return;
    const instanceId = topicIdOf(subscription.topic);
    const from = subscription.lastSequence;
    try {
      const loaded = await deps.loadMatch({
        actor: actorOf(entry.connection),
        instanceId,
        afterSequence: from,
      });
      subscription.lastSequence = loaded.sequence;
      send(entry.connection, {
        type: "match",
        subscriptionId: subscription.subscriptionId,
        instanceId,
        from,
        sequence: loaded.sequence,
        state: loaded.state,
      });
    } catch (error) {
      // The match is gone or no longer readable: tell the reader once, then stop watching it.
      forget(subscription);
      fail(entry.connection, null, error);
    }
  }

  async function pushRoom(subscription: Subscription): Promise<void> {
    const entry = connections.get(subscription.connectionId);
    if (entry === undefined) return;
    const roomId = topicIdOf(subscription.topic);
    try {
      const state = await deps.loadRoom({ actor: actorOf(entry.connection), roomId });
      send(entry.connection, {
        type: "room",
        subscriptionId: subscription.subscriptionId,
        roomId,
        state,
      });
    } catch (error) {
      forget(subscription);
      fail(entry.connection, null, error);
    }
  }

  function subscribers(target: Map<string, Set<string>>, topicId: string): Subscription[] {
    const keys = target.get(topicId);
    if (keys === undefined) return [];
    const found: Subscription[] = [];
    for (const [connectionId, subscriptionId] of [...keys].map(
      (key) => key.split(":") as [string, string],
    )) {
      const subscription = connections.get(connectionId)?.subscriptions.get(subscriptionId);
      if (subscription !== undefined) found.push(subscription);
    }
    return found;
  }

  return {
    register(connection) {
      connections.set(connection.id, { connection, subscriptions: new Map() });
    },

    drop,

    async subscribe({ connection, requestId, topic }) {
      const entry = connections.get(connection.id);
      if (entry === undefined) return;
      if (entry.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
        send(connection, {
          type: "error",
          id: requestId,
          code: liveErrorCodes.tooManySubscriptions,
          message: `At most ${MAX_SUBSCRIPTIONS_PER_CONNECTION} subscriptions per connection`,
        });
        return;
      }

      const subscriptionId = randomUUID();
      const subscription: Subscription = {
        subscriptionId,
        connectionId: connection.id,
        topic,
        lastSequence: 0,
      };
      // A subscription starts with a snapshot; if it cannot be read, it is not registered at all.
      try {
        if (topic.kind === "match") {
          const loaded = await deps.loadMatch({
            actor: actorOf(connection),
            instanceId: topic.instanceId,
            afterSequence: 0,
          });
          subscription.lastSequence = loaded.sequence;
          entry.subscriptions.set(subscriptionId, subscription);
          index(byMatch, topic.instanceId, keyOf(connection.id, subscriptionId));
          // The acknowledgement comes first so the client knows this subscription's server-side id
          // before the snapshot that uses it.
          send(connection, { type: "subscribed", id: requestId, subscriptionId, topic });
          send(connection, {
            type: "match",
            subscriptionId,
            instanceId: topic.instanceId,
            from: 0,
            sequence: loaded.sequence,
            state: loaded.state,
          });
          return;
        } else {
          const state = await deps.loadRoom({ actor: actorOf(connection), roomId: topic.roomId });
          entry.subscriptions.set(subscriptionId, subscription);
          index(byRoom, topic.roomId, keyOf(connection.id, subscriptionId));
          send(connection, { type: "subscribed", id: requestId, subscriptionId, topic });
          send(connection, { type: "room", subscriptionId, roomId: topic.roomId, state });
          return;
        }
      } catch (error) {
        fail(connection, requestId, error);
      }
    },

    unsubscribe({ connection, requestId, subscriptionId }) {
      const subscription = connections.get(connection.id)?.subscriptions.get(subscriptionId);
      if (subscription === undefined) {
        send(connection, {
          type: "error",
          id: requestId,
          code: liveErrorCodes.unknownSubscription,
          message: "No such subscription on this connection",
        });
        return;
      }
      forget(subscription);
      send(connection, { type: "unsubscribed", subscriptionId });
    },

    matchAdvanced(instanceId) {
      for (const subscription of subscribers(byMatch, instanceId)) {
        void pushMatch(subscription);
      }
    },

    roomChanged(roomId) {
      for (const subscription of subscribers(byRoom, roomId)) {
        void pushRoom(subscription);
      }
    },
  };
}
