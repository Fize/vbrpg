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
import { createWorker } from "./worker.js";

type Role = "api" | "worker" | "both";

/** How long a human seat may sit on its turn, how long the table has to answer, and what counts as
 * somebody watching. All three are the same clock read from different ends. */
function turnClock() {
  return {
    turnTimeoutMs: Number(process.env.MATCH_TURN_TIMEOUT_MS ?? 600_000),
    responseMs: Number(process.env.MATCH_TAKEOVER_RESPONSE_MS ?? 30_000),
    viewerFreshnessMs: Number(process.env.MATCH_VIEWER_FRESHNESS_MS ?? 600_000),
  };
}

/** One package, one image, two roles: `--role=api|worker|both`, default api. */
function parseRole(argv: readonly string[]): Role {
  const flag = argv.find((argument) => argument.startsWith("--role="));
  const value = flag?.slice("--role=".length) ?? "api";
  if (value !== "api" && value !== "worker" && value !== "both") {
    throw new Error(`Unknown role: ${value}`);
  }
  return value;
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

async function startHttp(databaseUrl: string | undefined): Promise<void> {
  const config = loadConfig();
  const db =
    databaseUrl === undefined
      ? undefined
      : createDb({ databaseUrl, maxConnections: config.databasePoolMax });
  const app = buildApp({
    config,
    ...(db
      ? {
          platformStore: createPlatformStore(db),
          ...mountedServices(db, config),
        }
      : {}),
  });

  const webRoot = fileURLToPath(new URL("../browser", import.meta.url));
  if (existsSync(webRoot)) {
    registerStaticFiles(app, webRoot);
  }

  if (db) {
    app.addHook("onClose", async () => closeDb(db));
  }

  await app.listen({ host: "0.0.0.0", port: config.port });
}

/**
 * The game registry and the services built on it. The API needs the room service, the worker only
 * the seat runner, so both paths mount the same pieces and pick what they use.
 */
function mountedServices(
  db: ReturnType<typeof createDb>,
  config: ReturnType<typeof loadConfig>,
): {
  matchService: ReturnType<typeof createMatchService>;
  roomService: ReturnType<typeof createRoomService>;
} {
  const registry = createBuiltInRegistry();
  const matchService = createMatchService({
    db,
    registry,
    // The platform's own model, used when a game asks for a category instead of words.
    wordPairs: createWordPairGenerator({ db, credentialKey: config.credentialKey }),
  });
  return { matchService, roomService: createRoomService({ db, registry, matchService }) };
}

async function startWorker(databaseUrl: string | undefined): Promise<void> {
  if (databaseUrl === undefined) {
    throw new Error("DATABASE_URL is required for the worker role");
  }
  const config = loadConfig();
  const db = createDb({ databaseUrl, maxConnections: config.databasePoolMax });
  const registry = createBuiltInRegistry();
  const credentialKey = config.credentialKey;
  if (!credentialKey) {
    throw new Error("PLATFORM_CREDENTIAL_KEY is required to run AI seats");
  }
  const matchService = createMatchService({ db, registry });
  const workerId = process.env.WORKER_ID ?? `worker-${process.pid}`;
  const clock = turnClock();
  const runner = createAiSeatRunner({
    db,
    registry,
    service: matchService,
    credentialKey,
    workerId,
  });
  const worker = createWorker(
    {
      workerId,
      pollIntervalMs: Number(process.env.WORKER_POLL_INTERVAL_MS ?? 1_000),
    },
    console,
    () => runner.runOnce(),
  );

  let running = true;
  const stop = (): void => {
    running = false;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (running) {
    try {
      await worker.runOnce();
    } catch (error) {
      console.error({ err: error }, "worker poll failed");
    }
    try {
      // The rules never see a clock: the platform asks about late seats, and closes what nobody wants.
      const sweep = await matchService.sweepTurns(clock);
      if (sweep.asked.length > 0) console.warn({ asked: sweep.asked }, "takeover questions opened");
      if (sweep.takenOver.length > 0)
        console.warn({ takenOver: sweep.takenOver }, "seat handed to an ai");
      if (sweep.ended.length > 0)
        console.warn({ ended: sweep.ended }, "matches closed by the turn clock");
    } catch (error) {
      console.error({ err: error }, "turn sweep failed");
    }
    if (!running) break;
    await new Promise((done) => setTimeout(done, worker.config.pollIntervalMs));
  }
  await closeDb(db);
}

const role = parseRole(process.argv.slice(2));
const databaseUrl = process.env.DATABASE_URL;

try {
  if (role === "api" || role === "both") {
    await startHttp(databaseUrl);
  }
  if (role === "worker" || role === "both") {
    await startWorker(databaseUrl);
  }
} catch (error) {
  console.error({ err: error }, "platform failed to start");
  process.exitCode = 1;
}
