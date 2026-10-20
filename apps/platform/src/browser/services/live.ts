import type {
  LiveClientMessage,
  LiveServerMessage,
  LiveTopic,
  MatchDetail,
  MatchFrame,
  RoomDetail,
} from "../services/api";

/**
 * One socket per tab, shared by every page that wants updates.
 *
 * The server is the source of truth: a subscription is acknowledged with its server-side id, then a
 * snapshot arrives, then only the record rows the reader has not seen. There is no polling to fall
 * back on — if the socket drops, the page says so, and re-subscribing after the reconnect starts
 * with a fresh snapshot, so nothing is missed and nothing is guessed.
 */
export type LiveStatus = "connecting" | "open" | "closed";

export interface LiveSession {
  subscribeMatch(instanceId: string, listener: (detail: MatchDetail) => void): () => void;
  subscribeRoom(roomId: string, listener: (detail: RoomDetail) => void): () => void;
  onStatus(listener: (status: LiveStatus) => void): () => void;
  close(): void;
}

/** A frame's `record` only holds rows after `from`; the reader already has everything before it. */
export function applyMatchFrame(previous: MatchDetail | null, frame: MatchFrame): MatchDetail {
  if (previous === null || frame.from === 0) return frame.state;
  return { ...frame.state, record: [...previous.record, ...frame.state.record] };
}

interface Subscription {
  localId: string;
  topic: LiveTopic;
  /** Assigned by the server; frames and pushes are addressed with it. */
  serverId: string | null;
  onMatch: ((detail: MatchDetail) => void) | null;
  onRoom: ((detail: RoomDetail) => void) | null;
}

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 8_000;

export function createLiveSession(): LiveSession {
  const subscriptions = new Map<string, Subscription>();
  const statusListeners = new Set<(status: LiveStatus) => void>();
  const matchState = new Map<string, MatchDetail>();

  let socket: WebSocket | null = null;
  let status: LiveStatus = "closed";
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let closedByUs = false;

  function setStatus(next: LiveStatus): void {
    status = next;
    for (const listener of statusListeners) listener(next);
  }

  function send(message: LiveClientMessage): void {
    if (socket !== null && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  function subscribed(subscription: Subscription): void {
    if (status !== "open") return;
    send({ type: "subscribe", id: subscription.localId, topic: subscription.topic });
  }

  function byServerId(serverId: string): Subscription | undefined {
    for (const subscription of subscriptions.values()) {
      if (subscription.serverId === serverId) return subscription;
    }
    return undefined;
  }

  function handle(message: LiveServerMessage): void {
    switch (message.type) {
      case "ready": {
        attempt = 0;
        setStatus("open");
        // Everything that was live before the drop subscribes again; each starts with a snapshot.
        for (const subscription of subscriptions.values()) {
          subscription.serverId = null;
          subscribed(subscription);
        }
        return;
      }
      case "subscribed": {
        const subscription = subscriptions.get(message.id);
        if (subscription !== undefined) subscription.serverId = message.subscriptionId;
        return;
      }
      case "match": {
        const subscription = byServerId(message.subscriptionId);
        if (subscription === undefined) return;
        const merged = applyMatchFrame(
          message.from === 0 ? null : (matchState.get(message.instanceId) ?? null),
          message,
        );
        matchState.set(message.instanceId, merged);
        subscription.onMatch?.(merged);
        return;
      }
      case "room": {
        byServerId(message.subscriptionId)?.onRoom?.(message.state);
        return;
      }
      default:
        // `unsubscribed`, `error` and `pong` need nothing from the page.
        return;
    }
  }

  function connect(): void {
    if (socket !== null || closedByUs) return;
    setStatus("connecting");
    const { protocol, host } = window.location;
    const ws = new WebSocket(`${protocol === "https:" ? "wss:" : "ws:"}//${host}/v1/ws`);
    socket = ws;

    ws.addEventListener("message", (event: MessageEvent<string>) => {
      try {
        handle(JSON.parse(event.data) as LiveServerMessage);
      } catch {
        // A frame this build cannot read is dropped; the next snapshot replaces the state anyway.
      }
    });

    ws.addEventListener("close", () => {
      socket = null;
      matchState.clear();
      if (closedByUs) {
        setStatus("closed");
        return;
      }
      attempt += 1;
      setStatus("connecting");
      const delay = Math.min(RECONNECT_MIN_MS * 2 ** (attempt - 1), RECONNECT_MAX_MS);
      reconnectTimer = setTimeout(connect, delay);
    });

    ws.addEventListener("error", () => ws.close());
  }

  function drop(subscription: Subscription): void {
    subscriptions.delete(subscription.localId);
    if (subscription.topic.kind === "match") matchState.delete(subscription.topic.instanceId);
    if (subscription.serverId !== null) {
      send({
        type: "unsubscribe",
        id: `u-${subscription.localId}`,
        subscriptionId: subscription.serverId,
      });
    }
  }

  return {
    subscribeMatch(instanceId, listener) {
      const localId = `match:${instanceId}`;
      const existing = subscriptions.get(localId);
      if (existing !== undefined) {
        existing.onMatch = listener;
        const known = matchState.get(instanceId);
        if (known !== undefined) listener(known);
        return () => drop(existing);
      }
      const subscription: Subscription = {
        localId,
        topic: { kind: "match", instanceId },
        serverId: null,
        onMatch: listener,
        onRoom: null,
      };
      subscriptions.set(localId, subscription);
      connect();
      subscribed(subscription);
      return () => drop(subscription);
    },

    subscribeRoom(roomId, listener) {
      const localId = `room:${roomId}`;
      const existing = subscriptions.get(localId);
      if (existing !== undefined) {
        existing.onRoom = listener;
        return () => drop(existing);
      }
      const subscription: Subscription = {
        localId,
        topic: { kind: "room", roomId },
        serverId: null,
        onMatch: null,
        onRoom: listener,
      };
      subscriptions.set(localId, subscription);
      connect();
      subscribed(subscription);
      return () => drop(subscription);
    },

    onStatus(listener) {
      statusListeners.add(listener);
      listener(status);
      return () => {
        statusListeners.delete(listener);
      };
    },

    close() {
      closedByUs = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      socket?.close();
      socket = null;
      setStatus("closed");
    },
  };
}

/** The console keeps one session for the whole tab; pages subscribe and unsubscribe. */
export const live = createLiveSession();
