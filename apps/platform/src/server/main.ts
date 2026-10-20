import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { closeDb, createDb } from "./db/index.js";
import { createPlatformStore } from "./store.js";
import { createBuiltInRegistry } from "./games/index.js";
import { createMatchService } from "./match/service.js";
import { createRoomService } from "./room/service.js";
import { createWordPairGenerator } from "./llm/word-pair.js";
import { createAiSeatRunner } from "./match/ai-seat.js";
import { createLiveHub } from "./ws/hub.js";

/** How long a human seat may sit on its turn, how long the table has to answer, and what counts as
 * somebody watching. All three are the same clock read from different ends. */
function turnClock() {
  return {
    turnTimeoutMs: Number(process.env.MATCH_TURN_TIMEOUT_MS ?? 600_000),
    responseMs: Number(process.env.MATCH_TAKEOVER_RESPONSE_MS ?? 30_000),
    viewerFreshnessMs: Number(process.env.MATCH_VIEWER_FRESHNESS_MS ?? 600_000),
  };
}

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** The browser bundle ships inside the same image, so the console is served same-origin. */
function registerStaticFiles(app: FastifyInstance, webRoot: string): void {
  app.get<{ Params: { "*": string } }>("/*", async (request, reply) => {
    const requested = decodeURIComponent(request.params["*"] ?? "");
    // API paths never fall back to the SPA entry point; they answer with the platform error shape.
    if (requested.startsWith("v1/")) {
      return reply.callNotFound();
    }

    const candidate = resolve(join(webRoot, normalize(requested)));
    if (!candidate.startsWith(webRoot)) {
      return reply.callNotFound();
    }

    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        const type = CONTENT_TYPES[extname(candidate)] ?? "application/octet-stream";
        return reply
          .type(type)
          .header("cache-control", "no-cache")
          .send(await readFile(candidate));
      }
    } catch {
      // Not a file: fall through to the SPA entry point.
    }

    return reply
      .type(CONTENT_TYPES[".html"] ?? "text/html")
      .send(await readFile(join(webRoot, "index.html")));
  });
}

/**
 * The background loop: AI seats, the turn clock, and idle matches. It runs in the same process as
 * HTTP on purpose — whatever advances a match, the subscribers to that match are in reach.
 */
function startBackgroundLoop(input: {
  db: ReturnType<typeof createDb>;
  registry: ReturnType<typeof createBuiltInRegistry>;
  matchService: ReturnType<typeof createMatchService>;
  credentialKey: ReturnType<typeof loadConfig>["credentialKey"];
}): { stop(): void } {
  const clock = turnClock();
  const pollIntervalMs = Number(process.env.WORKER_POLL_INTERVAL_MS ?? 1_000);
  let stopped = false;
  let wake: (() => void) | null = null;

  const runner =
    input.credentialKey === undefined
      ? null
      : createAiSeatRunner({
          db: input.db,
          registry: input.registry,
          service: input.matchService,
          credentialKey: input.credentialKey,
          workerId: process.env.WORKER_ID ?? `worker-${process.pid}`,
        });
  if (runner === null) {
    console.warn("PLATFORM_CREDENTIAL_KEY is not set: AI seats will not move");
  }

  void (async () => {
    while (!stopped) {
      if (runner !== null) {
        try {
          await runner.runOnce();
        } catch (error) {
          console.error({ err: error }, "worker poll failed");
        }
      }
      try {
        // The rules never see a clock: the platform asks about late seats, and closes what nobody wants.
        const sweep = await input.matchService.sweepTurns(clock);
        if (sweep.asked.length > 0)
          console.warn({ asked: sweep.asked }, "takeover questions opened");
        if (sweep.takenOver.length > 0)
          console.warn({ takenOver: sweep.takenOver }, "seat handed to an ai");
        if (sweep.ended.length > 0)
          console.warn({ ended: sweep.ended }, "matches closed by the turn clock");
      } catch (error) {
        console.error({ err: error }, "turn sweep failed");
      }
      await pause(pollIntervalMs);
    }
  })();

  function pause(ms: number): Promise<void> {
    return new Promise((done) => {
      const timer = setTimeout(() => {
        wake = null;
        done();
      }, ms);
      // A shutdown must not wait out the poll interval.
      wake = () => {
        clearTimeout(timer);
        done();
      };
    });
  }

  return {
    stop() {
      stopped = true;
      wake?.();
    },
  };
}

/** The game registry and the services built on it, shared by the routes and the background loop. */
function mountedServices(
  db: ReturnType<typeof createDb>,
  config: ReturnType<typeof loadConfig>,
  on: { matchAdvanced: (instanceId: string) => void; roomChanged: (roomId: string) => void },
): {
  registry: ReturnType<typeof createBuiltInRegistry>;
  matchService: ReturnType<typeof createMatchService>;
  roomService: ReturnType<typeof createRoomService>;
} {
  const registry = createBuiltInRegistry();
  const matchService = createMatchService({
    db,
    registry,
    // The platform's own model, used when a game asks for a category instead of words.
    wordPairs: createWordPairGenerator({ db, credentialKey: config.credentialKey }),
    onAdvanced: on.matchAdvanced,
  });
  return {
    registry,
    matchService,
    roomService: createRoomService({
      db,
      registry,
      matchService,
      onChanged: on.roomChanged,
    }),
  };
}

async function main(): Promise<void> {
  // The role split is gone; a deploy script still passing it must fail loudly, not silently run more.
  const stale = process.argv.find((argument) => argument.startsWith("--role"));
  if (stale !== undefined) {
    throw new Error(
      `${stale} is no longer supported: one process serves HTTP, the console and the match loop`,
    );
  }
  const config = loadConfig();
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined) {
    throw new Error("DATABASE_URL is required");
  }
  const db = createDb({ databaseUrl, maxConnections: config.databasePoolMax });
  // Subscribers live in this process, so the hub needs the services and the services need the hub:
  // the loaders close over the reference, which is assigned before anything can be subscribed.
  let services: ReturnType<typeof mountedServices> | null = null;
  const hub = createLiveHub({
    loadMatch: ({ actor, instanceId, afterSequence }) => {
      if (services === null) throw new Error("services are not ready");
      return services.matchService
        .read({ actor, instanceId, afterSequence })
        .then((detail) => ({ sequence: detail.summary.sequence, state: detail }));
    },
    loadRoom: ({ actor, roomId }) => {
      if (services === null) throw new Error("services are not ready");
      return services.roomService.read({ actor, roomId });
    },
  });
  services = mountedServices(db, config, {
    matchAdvanced: hub.matchAdvanced,
    roomChanged: hub.roomChanged,
  });
  const { registry, matchService, roomService } = services;

  const app = buildApp({
    config,
    platformStore: createPlatformStore(db),
    matchService,
    roomService,
    liveHub: hub,
  });

  // The console is built next to the server code and served by this process: one origin, no proxy,
  // no second deployable. `pnpm build:web` puts it in `dist/browser` whether the server runs from
  // source or from `dist`.
  const webRoot = fileURLToPath(new URL("../../dist/browser", import.meta.url));
  if (existsSync(join(webRoot, "index.html"))) {
    registerStaticFiles(app, webRoot);
  } else {
    console.warn({ webRoot }, "no built console found: run `pnpm build:web`");
  }
  app.addHook("onClose", async () => closeDb(db));

  await app.listen({ host: "0.0.0.0", port: config.port });

  const loop = startBackgroundLoop({
    db,
    registry,
    matchService,
    credentialKey: config.credentialKey,
  });

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    loop.stop();
    void app.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

try {
  await main();
} catch (error) {
  console.error({ err: error }, "platform failed to start");
  process.exitCode = 1;
}
