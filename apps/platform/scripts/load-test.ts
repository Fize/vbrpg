/**
 * M5-01 capacity run: 100 active matches, 1000 signed-in viewers and 20 actions per second, all at
 * once. Nothing here calls a model — every seat is a human account driven over HTTP. Accounts and
 * sessions are written straight into the database, because logging in 1000 times would measure the
 * login rate limit instead of the platform.
 *
 * Point DATABASE_URL at a throwaway database: the run leaves its accounts and matches behind.
 */
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { closeDb, createAuthSession, createDb, createPlatformUser } from "../src/server/db/index.js";
import { hashToken } from "../src/server/session.js";

const BASE = process.env.LOAD_BASE_URL ?? "http://127.0.0.1:8280";
const MATCHES = envInt("LOAD_MATCHES", 100);
const VIEWERS = envInt("LOAD_VIEWERS", 1000);
const ACTION_RATE = envInt("LOAD_ACTIONS_PER_SEC", 20);
const DURATION_MS = envInt("LOAD_DURATION_MS", 100_000);
const VIEWER_INTERVAL_MS = envInt("LOAD_VIEWER_INTERVAL_MS", 3_000);
/**
 * Sockets are shared by identity-carrying cookies, not one per viewer: a thousand sockets in one
 * generator process measures the generator. A real deployment has one browser per viewer; here the
 * requests and their latency are what matter.
 */
const SOCKETS = envInt("LOAD_SOCKETS", 64);
const SEATS_PER_MATCH = 4;
/** A turn that keeps being refused is a bug, not load: give up on that match instead of spinning. */
const REFUSAL_LIMIT = 3;
const ACTION_P99_MS = 250;
const READ_P99_MS = 500;

const WORD_PAIRS = [
  ["咖啡", "茶"],
  ["西瓜", "南瓜"],
  ["小提琴", "大提琴"],
  ["高铁", "地铁"],
  ["雨伞", "帐篷"],
];

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return Math.floor(value);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required: the run provisions its own accounts");
  process.exit(2);
}

interface Account {
  username: string;
  token: string;
  csrf: string;
}

interface Series {
  count: number;
  samples: number[];
  statuses: Map<number, number>;
  failures: Map<string, number>;
}

function series(): Series {
  return { count: 0, samples: [], statuses: new Map(), failures: new Map() };
}

function record(target: Series, durationMs: number, status: number, failure?: string): void {
  target.count += 1;
  target.samples.push(durationMs);
  target.statuses.set(status, (target.statuses.get(status) ?? 0) + 1);
  if (failure !== undefined) target.failures.set(failure, (target.failures.get(failure) ?? 0) + 1);
}

function percentile(sorted: readonly number[], quantile: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1);
  return Math.round(sorted[index] ?? 0);
}

function summarize(target: Series): {
  count: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
  statuses: Record<string, number>;
  failures: Record<string, number>;
} {
  const sorted = [...target.samples].sort((left, right) => left - right);
  return {
    count: target.count,
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    p99: percentile(sorted, 0.99),
    max: Math.round(sorted.at(-1) ?? 0),
    statuses: Object.fromEntries(target.statuses),
    failures: Object.fromEntries(target.failures),
  };
}

const actions = series();
const viewerReads = series();
const driverReads = series();
const setup = series();

interface MatchRead {
  waiting?: { kind: string; participantIds: string[]; actions: string[] } | null;
  seats?: Array<{ participantId: string; key: string }>;
  view?: { publicState?: { alive?: string[]; discussed?: string[]; spoken?: string[] } };
}

interface MetricsRead {
  http?: { responses?: number; serverErrors?: number; errorRate?: number };
  actions?: { latencyMs?: unknown };
  matches?: { stuck?: number } | null;
}

interface CallInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
}

const origin = new URL(BASE);
const agent = new http.Agent({ keepAlive: true, maxSockets: SOCKETS });

function send(url: string, init: CallInit): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: origin.hostname,
        port: origin.port,
        path: new URL(url).pathname,
        method: init.method,
        headers: init.headers,
        agent,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    request.setTimeout(30_000, () => request.destroy(new Error("timeout")));
    request.on("error", reject);
    if (init.body !== undefined) request.write(init.body);
    request.end();
  });
}

/** One timed HTTP call; a connection error lands as status 0 so a socket problem shows up. */
async function call(
  seriesToRecord: Series,
  url: string,
  init: CallInit,
): Promise<{ status: number; body: unknown }> {
  const started = performance.now();
  const body =
    init.body === undefined
      ? init
      : { ...init, headers: { ...init.headers, "content-length": String(Buffer.byteLength(init.body)) } };
  try {
    const response = await send(url, body);
    record(seriesToRecord, performance.now() - started, response.status);
    return {
      status: response.status,
      body: response.text === "" ? null : JSON.parse(response.text),
    };
  } catch (error) {
    record(seriesToRecord, performance.now() - started, 0, (error as Error).message);
    return { status: 0, body: null };
  }
}

function headersFor(account: Account, csrf: boolean): Record<string, string> {
  return {
    cookie: `vbrpg_session=${account.token}`,
    ...(csrf ? { origin: BASE, "x-csrf-token": account.csrf } : {}),
  };
}

async function read(
  target: Series,
  account: Account,
  instanceId: string,
): Promise<{ status: number; body: MatchRead | null }> {
  const response = await call(target, `${BASE}/v1/instances/${instanceId}`, {
    method: "GET",
    headers: headersFor(account, false),
  });
  return { status: response.status, body: response.body as MatchRead | null };
}

async function submit(account: Account, instanceId: string, idempotencyKey: string, body: unknown) {
  return call(actions, `${BASE}/v1/instances/${instanceId}/events`, {
    method: "POST",
    headers: {
      ...headersFor(account, true),
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify(body),
  });
}

async function provision(
  db: ReturnType<typeof createDb>,
  username: string,
  role: "user" | "admin",
): Promise<Account> {
  const userId = randomUUID();
  await createPlatformUser(db, { id: userId, username, passwordHash: "load-test", role });
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(32).toString("base64url");
  const now = Date.now();
  await createAuthSession(db, {
    id: randomUUID(),
    userId,
    tokenHash: hashToken(token),
    csrfTokenHash: hashToken(csrf),
    idleExpiresAt: new Date(now + 30 * 60_000),
    absoluteExpiresAt: new Date(now + 12 * 60 * 60_000),
  });
  return { username, token, csrf };
}

async function provisionAll(db: ReturnType<typeof createDb>, names: string[]): Promise<Account[]> {
  const accounts: Account[] = [];
  for (let index = 0; index < names.length; index += 50) {
    const batch = names.slice(index, index + 50);
    accounts.push(...(await Promise.all(batch.map((name) => provision(db, name, "user")))));
  }
  return accounts;
}

/** Seat keys are `s1..s4` in the order the match was created, so a key names its account. */
function seatFor(match: { seats: Account[] }, key: string): Account | undefined {
  return match.seats[Number(key.slice(1)) - 1];
}

const db = createDb({ databaseUrl, maxConnections: 4 });
const run = randomUUID().slice(0, 8);
const startedAt = performance.now();
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

try {
  const seatAccounts = await provisionAll(
    db,
    Array.from({ length: MATCHES * SEATS_PER_MATCH }, (_, index) => `lt-${run}-seat-${index}`),
  );
  const viewers = await provisionAll(
    db,
    Array.from({ length: VIEWERS }, (_, index) => `lt-${run}-view-${index}`),
  );
  const admin = await provision(db, `lt-${run}-admin`, "admin");
  console.log(`provisioned ${seatAccounts.length + viewers.length + 1} accounts`);

  const instances: Array<{ instanceId: string; seats: Account[] }> = [];
  const tables = Array.from({ length: MATCHES }, (_, index) =>
    seatAccounts.slice(index * SEATS_PER_MATCH, (index + 1) * SEATS_PER_MATCH),
  );
  for (let index = 0; index < tables.length; index += 8) {
    await Promise.all(
      tables.slice(index, index + 8).map(async (table, offset) => {
        const owner = table[0] as Account;
        const [civilianWord, undercoverWord] = WORD_PAIRS[(index + offset) % WORD_PAIRS.length] ?? [
          "咖啡",
          "茶",
        ];
        const created = await call(setup, `${BASE}/v1/instances`, {
          method: "POST",
          headers: { ...headersFor(owner, true), "content-type": "application/json" },
          body: JSON.stringify({
            gameId: "undercover",
            seats: table.map((seat, seatIndex) => ({
              key: `s${seatIndex + 1}`,
              control: "human",
              username: seat.username,
            })),
            variables: { civilianWord, undercoverWord },
          }),
        });
        const summary = created.body as { instanceId?: string } | null;
        if (created.status !== 201 || summary?.instanceId === undefined) {
          throw new Error(`match ${index + offset} was refused: ${created.status} ${JSON.stringify(created.body)}`);
        }
        instances.push({ instanceId: summary.instanceId, seats: table });
      }),
    );
  }
  console.log(`created ${instances.length} matches in ${Math.round(performance.now() - startedAt)}ms`);

  const before = (await call(setup, `${BASE}/v1/admin/metrics`, {
    method: "GET",
    headers: headersFor(admin, false),
  })).body as MetricsRead | null;

  /** A fixed-interval token: the run offers exactly the target rate and never bursts. */
  const parked: Array<() => void> = [];
  const ticker = setInterval(() => parked.shift()?.(), Math.floor(1_000 / ACTION_RATE));
  const takeTurn = (): Promise<void> =>
    new Promise((resolve) => {
      parked.push(resolve);
    });

  let running = true;
  const loadStartedAt = Date.now();
  const deadline = loadStartedAt + DURATION_MS;
  // The generator's own event loop is part of the measurement: if it stalls, every latency it
  // reports is inflated, so its delay is printed next to the results.
  const generatorLag = monitorEventLoopDelay({ resolution: 10 });
  generatorLag.enable();

  /**
   * A match drives itself: read the table, act for whoever the waiting point names, repeat. The
   * pair of requests per action is what a browser does too (submit, then re-read).
   */
  async function drive(match: { instanceId: string; seats: Account[] }): Promise<void> {
    let idempotency = 0;
    let refusals = 0;
    /** A refused vote means a ballot we cannot see (a revote), so the next pick is the next seat. */
    let voteCursor = 0;
    while (running && Date.now() < deadline && refusals < REFUSAL_LIMIT) {
      const view = await read(driverReads, match.seats[0] as Account, match.instanceId);
      if (view.status !== 200) return;
      const waiting = view.body?.waiting;
      if (waiting === undefined || waiting === null || waiting.kind !== "collectInput") return;

      const seatRows = view.body.seats ?? [];
      const keyOfId = new Map(seatRows.map((seat) => [seat.participantId, seat.key]));
      const idOfKey = new Map(seatRows.map((seat) => [seat.key, seat.participantId]));
      const publicState = view.body.view?.publicState ?? {};
      // `spoken` is not published; `discussed` and `alive` are, so a vote target comes from `alive`.
      const discussed = publicState.discussed ?? [];
      const aliveKeys = (publicState.alive ?? [])
        .map((participantId) => keyOfId.get(participantId))
        .filter((key): key is string => key !== undefined);
      const waitingKeys = waiting.participantIds
        .map((participantId) => keyOfId.get(participantId))
        .filter((key): key is string => key !== undefined);
      // Describe runs in seat order and discussion allows one line per seat per round: only act for
      // a seat the state says still owes a turn.
      const candidates = waitingKeys.filter((key) => {
        const participantId = idOfKey.get(key);
        if (participantId === undefined) return false;
        return !discussed.includes(participantId);
      });
      const turnKey = candidates[0] ?? waitingKeys[0];
      const seat = turnKey === undefined ? undefined : seatFor(match, turnKey);
      if (seat === undefined) return;

      const voting = waiting.actions.includes("vote");
      const ballot = aliveKeys.filter((key) => key !== turnKey);
      const target = ballot.length === 0 ? turnKey : (ballot[voteCursor % ballot.length] as string);
      await takeTurn();
      idempotency += 1;
      const submitted = await submit(seat, match.instanceId, `lt-${run}-${match.instanceId}-${idempotency}`, {
        type: voting ? "vote" : "seatMessage",
        participantKey: turnKey,
        payload: voting ? { target } : { text: "负载里的一句话" },
      });
      if (submitted.status === 200) {
        refusals = 0;
      } else {
        refusals += 1;
        if (voting) voteCursor += 1;
      }
    }
  }

  const drivers = instances.map((match) => drive(match));
  const viewerLoops = viewers.map(async (viewer, index) => {
    const match = instances[index % instances.length] as { instanceId: string };
    await sleep(Math.random() * VIEWER_INTERVAL_MS);
    while (running) {
      await read(viewerReads, viewer, match.instanceId);
      await sleep(VIEWER_INTERVAL_MS);
    }
  });

  const progress = setInterval(() => {
    console.log(
      `t+${Math.round((performance.now() - startedAt) / 1_000)}s actions=${actions.count} ` +
        `viewerReads=${viewerReads.count} driverReads=${driverReads.count}`,
    );
  }, 10_000);

  await sleep(DURATION_MS);
  running = false;
  clearInterval(ticker);
  clearInterval(progress);
  // Anyone still parked on a token has to wake up: the run is over, not paused.
  for (let release = parked.shift(); release !== undefined; release = parked.shift()) release();
  await Promise.allSettled([...drivers, ...viewerLoops]);

  const after = (await call(setup, `${BASE}/v1/admin/metrics`, {
    method: "GET",
    headers: headersFor(admin, false),
  })).body as MetricsRead | null;
  generatorLag.disable();
  const elapsedSeconds = (performance.now() - startedAt) / 1_000;
  // The rate is judged over the window the load was offered, not over account provisioning.
  const loadSeconds = (Date.now() - loadStartedAt) / 1_000;
  const actionSummary = summarize(actions);
  const viewerSummary = summarize(viewerReads);
  const perSecond = Math.round((actions.count / loadSeconds) * 10) / 10;
  const serverError = Number(after?.http?.serverErrors ?? 0) - Number(before?.http?.serverErrors ?? 0);
  const connectionErrors =
    [...actions.failures.values()].reduce((sum, value) => sum + value, 0) +
    [...viewerReads.failures.values()].reduce((sum, value) => sum + value, 0);
  // Rate, 5xx and connection errors are what the platform controls. Tail latency is reported next
  // to the database baseline instead of being a pass/fail line: see docs/m5-01-capacity-plan.md.
  const latencyWithinThreshold =
    actionSummary.p99 <= ACTION_P99_MS && viewerSummary.p99 <= READ_P99_MS;
  const met = perSecond >= ACTION_RATE * 0.95 && serverError === 0 && connectionErrors === 0;

  console.log(
    JSON.stringify(
      {
        config: {
          base: BASE,
          matches: MATCHES,
          viewers: VIEWERS,
          actionRate: ACTION_RATE,
          durationMs: DURATION_MS,
          elapsedSeconds: Math.round(elapsedSeconds),
          loadSeconds: Math.round(loadSeconds),
          seatsPerMatch: SEATS_PER_MATCH,
        },
        actions: { ...actionSummary, perSecond },
        viewerReads: viewerSummary,
        driverReads: summarize(driverReads),
        setup: summarize(setup),
        server: {
          responses: Number(after?.http?.responses ?? 0) - Number(before?.http?.responses ?? 0),
          serverErrors: serverError,
          errorRate: after?.http?.errorRate ?? null,
          actionLatency: after?.actions?.latencyMs ?? null,
          stuckMatches: after?.matches?.stuck ?? null,
        },
        generator: {
          loopDelayMs: {
            p50: Math.round(generatorLag.percentile(50) / 1e5) / 10,
            p99: Math.round(generatorLag.percentile(99) / 1e5) / 10,
            max: Math.round(generatorLag.max / 1e5) / 10,
          },
        },
        latencyWithinThreshold,
        verdict: met ? "met" : "missed",
      },
      null,
      2,
    ),
  );
  if (!met) process.exitCode = 1;
} finally {
  await closeDb(db);
}
