import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import {
  WS_PROTOCOL_VERSION,
  liveErrorCodes,
  parseLiveClientMessage,
  type LiveServerMessage,
} from "../../shared/index.js";
import { assertTrustedOrigin } from "../csrf.js";
import { resolvePrincipal, type PlatformRequestContext } from "../platform-auth.js";
import type { LiveConnection, LiveHub } from "../ws/hub.js";

/** Close codes are ours, not the browser's: 4xxx is application-defined. */
const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_ORIGIN_NOT_ALLOWED = 4403;

/**
 * Protocol-level keepalive. A proxy drops an idle socket (nginx defaults to 60s), and a socket that
 * is dead but not closed leaves the page waiting; a ping every 25s keeps it open and notices the
 * ones that are gone. Browsers answer ping frames on their own, so the page needs no code for this.
 */
const HEARTBEAT_MS = 25_000;

/**
 * The live channel: one socket per tab, subscriptions per page.
 *
 * The upgrade carries the same session cookie HTTP uses, so identity is not re-invented here. What
 * is re-invented is the origin check — a socket is not covered by CSRF, so a page from another origin
 * must not be able to open one with the reader's cookie; the `Origin` header is the only signal.
 */
export function registerLiveRoutes(
  app: FastifyInstance,
  context: PlatformRequestContext,
  hub: LiveHub,
): void {
  // Encapsulated so the socket plugin is loaded before the route that needs its decorator.
  // Registering is queued, never awaited: awaiting it here would wait for the app to be ready,
  // and the app cannot be ready until this returns.
  void app.register(async (instance) => {
    await instance.register(websocket, { options: { maxPayload: 64 * 1024 } });
    instance.get("/v1/ws", { websocket: true }, (socket, request) => {
      let connection: LiveConnection | null = null;

      const send = (message: LiveServerMessage): void => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      };

      const refuse = (code: number, reason: string): void => {
        socket.close(code, reason);
      };

      let alive = true;
      const heartbeat = setInterval(() => {
        if (!alive) {
          // No pong since the last ping: the peer is gone, whatever the socket thinks.
          socket.terminate();
          return;
        }
        alive = false;
        try {
          socket.ping();
        } catch {
          socket.terminate();
        }
      }, HEARTBEAT_MS);
      socket.on("pong", () => {
        alive = true;
      });

      void (async () => {
        try {
          assertTrustedOrigin(request.headers.origin, context.config.trustedOrigins);
        } catch {
          refuse(CLOSE_ORIGIN_NOT_ALLOWED, "origin not allowed");
          return;
        }
        try {
          const principal = await resolvePrincipal(request, context);
          connection = { id: randomUUID(), principal, send };
        } catch {
          refuse(CLOSE_UNAUTHORIZED, "sign in first");
          return;
        }

        hub.register(connection);
        send({
          type: "ready",
          v: WS_PROTOCOL_VERSION,
          connectionId: connection.id,
          user: {
            id: connection.principal.userId,
            username: connection.principal.username,
            role: connection.principal.role,
          },
          serverTime: new Date().toISOString(),
        });
      })();

      socket.on("message", (raw: Buffer) => {
        void (async () => {
          if (connection === null) return;
          let message: ReturnType<typeof parseLiveClientMessage>;
          try {
            message = parseLiveClientMessage(JSON.parse(raw.toString()));
          } catch {
            send({
              type: "error",
              id: null,
              code: liveErrorCodes.malformed,
              message: "This frame is not a message this version knows",
            });
            return;
          }
          if (message.type === "ping") {
            send({ type: "pong", id: message.id ?? null });
            return;
          }
          if (message.type === "subscribe") {
            await hub.subscribe({ connection, requestId: message.id, topic: message.topic });
            return;
          }
          hub.unsubscribe({
            connection,
            requestId: message.id,
            subscriptionId: message.subscriptionId,
          });
        })();
      });

      const release = (): void => {
        if (connection !== null) hub.drop(connection.id);
        connection = null;
      };
      const stop = (): void => {
        clearInterval(heartbeat);
        release();
      };
      socket.on("close", stop);
      socket.on("error", stop);
    });
  });
}
