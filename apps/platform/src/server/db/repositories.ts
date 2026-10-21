import { sql, type Insertable, type Kysely, type Selectable, type Transaction } from "kysely";
import type { GameState } from "../../shared/index.js";
import type {
  Database,
  GameEventsTable,
  GameInstancesTable,
  GameParticipantsTable,
  JsonObject,
  SeatTakeoverRequestsTable,
} from "./types.js";

export type DbExecutor = Kysely<Database> | Transaction<Database>;

export async function getGameInstance(
  db: DbExecutor,
  instanceId: string,
): Promise<Selectable<GameInstancesTable> | undefined> {
  return db
    .selectFrom("game_instances")
    .selectAll()
    .where("id", "=", instanceId)
    .executeTakeFirst();
}

/** Newest first. Every match is public: the lobby is where people find one to watch or join. */
export async function listGameInstances(
  db: DbExecutor,
  input: { limit?: number } = {},
): Promise<Array<Selectable<GameInstancesTable>>> {
  return db
    .selectFrom("game_instances")
    .selectAll()
    .orderBy("created_at", "desc")
    .limit(input.limit ?? 50)
    .execute();
}

/** Which of these matches the account holds a seat in, and under which key. */
export async function listSeatsForUser(
  db: DbExecutor,
  input: { userId: string; instanceIds: readonly string[] },
): Promise<Array<{ instance_id: string; participant_key: string }>> {
  if (input.instanceIds.length === 0) return [];
  return db
    .selectFrom("game_participants")
    .select(["instance_id", "participant_key"])
    .where("actor_user_id", "=", input.userId)
    .where("instance_id", "in", [...input.instanceIds])
    .orderBy("seat", "asc")
    .execute();
}

export async function createGameInstance(
  db: DbExecutor,
  input: {
    id: string;
    gameId: string;
    gameVersion: string;
    status: "created" | "running" | "waiting" | "paused" | "completed" | "cancelled";
    currentSequence: number;
    stateJson: JsonObject;
    /** The room this match is played at, when there is one. */
    roomId?: string;
  },
): Promise<void> {
  await db
    .insertInto("game_instances")
    .values({
      id: input.id,
      game_id: input.gameId,
      game_version: input.gameVersion,
      status: input.status,
      current_sequence: input.currentSequence,
      state_json: input.stateJson,
      ...(input.roomId === undefined ? {} : { room_id: input.roomId }),
    })
    .execute();
}

/** Platform-level lifecycle change: pause, resume, cancel. Never a game event. */
export async function setInstanceStatus(
  db: DbExecutor,
  instanceId: string,
  status: "created" | "running" | "waiting" | "paused" | "completed" | "cancelled",
): Promise<boolean> {
  const result = await db
    .updateTable("game_instances")
    .set({ status, updated_at: new Date() })
    .where("id", "=", instanceId)
    .executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) > 0;
}

/** Locks the match for the rest of the transaction: one writer at a time, per instance. */
export async function lockGameInstance(
  db: DbExecutor,
  instanceId: string,
): Promise<Selectable<GameInstancesTable> | undefined> {
  return db
    .selectFrom("game_instances")
    .selectAll()
    .where("id", "=", instanceId)
    .forUpdate()
    .executeTakeFirst();
}

/** Optimistic guard on top of the row lock: zero rows updated means somebody advanced first. */
export async function advanceGameInstance(
  db: DbExecutor,
  input: {
    instanceId: string;
    expectedSequence: number;
    state: GameState;
    /** Set only when the waiting point moved; absent keeps the clock where it was. */
    turnStartedAt?: Date;
  },
): Promise<boolean> {
  const result = await db
    .updateTable("game_instances")
    .set({
      state_json: input.state as unknown as JsonObject,
      current_sequence: input.state.sequence,
      status: input.state.status,
      updated_at: new Date(),
      ...(input.turnStartedAt === undefined ? {} : { turn_started_at: input.turnStartedAt }),
      ...(input.state.status === "completed" ? { completed_at: new Date() } : {}),
    })
    .where("id", "=", input.instanceId)
    .where("current_sequence", "=", input.expectedSequence)
    .executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) > 0;
}

export async function insertGameParticipants(
  db: DbExecutor,
  rows: ReadonlyArray<Insertable<GameParticipantsTable>>,
): Promise<void> {
  if (rows.length === 0) return;
  await db
    .insertInto("game_participants")
    .values([...rows])
    .execute();
}

export async function listGameParticipants(
  db: DbExecutor,
  instanceId: string,
): Promise<Array<Selectable<GameParticipantsTable>>> {
  return db
    .selectFrom("game_participants")
    .selectAll()
    .where("instance_id", "=", instanceId)
    .orderBy("seat", "asc")
    .execute();
}

/** Seat status is denormalized from the state for queries and the pre-write check, so it follows it. */
export async function updateGameParticipantStatus(
  db: DbExecutor,
  instanceId: string,
  participantId: string,
  status: GameParticipantsTable["status"],
): Promise<void> {
  await db
    .updateTable("game_participants")
    .set({ status })
    .where("instance_id", "=", instanceId)
    .where("id", "=", participantId)
    .execute();
}

export async function insertGameEvent(
  db: DbExecutor,
  row: Insertable<GameEventsTable>,
): Promise<void> {
  await db.insertInto("game_events").values(row).execute();
}

export async function findEventByIdempotencyKey(
  db: DbExecutor,
  instanceId: string,
  idempotencyKey: string,
): Promise<Selectable<GameEventsTable> | undefined> {
  return db
    .selectFrom("game_events")
    .selectAll()
    .where("instance_id", "=", instanceId)
    .where("idempotency_key", "=", idempotencyKey)
    .executeTakeFirst();
}

/** The whole record, in order. No viewer filtering: whoever may read a match reads all of it. */
export async function listGameEvents(
  db: DbExecutor,
  instanceId: string,
  /** Only rows after this sequence: a reader that already has the transcript asks for the rest. */
  afterSequence = 0,
): Promise<Array<Selectable<GameEventsTable>>> {
  return db
    .selectFrom("game_events")
    .selectAll()
    .where("instance_id", "=", instanceId)
    .where("sequence", ">", afterSequence)
    .orderBy("sequence", "asc")
    .execute();
}

/**
 * Takes the match's current AI turn for one worker. A lease that has not expired belongs to another
 * worker, and the caller must leave the turn alone — that is the whole point of the claim.
 */
export async function claimAiTurn(
  db: DbExecutor,
  input: { instanceId: string; workerId: string; leaseMs: number },
): Promise<boolean> {
  const now = new Date();
  const result = await db
    .updateTable("game_instances")
    .set({
      ai_claim_until: new Date(now.getTime() + input.leaseMs),
      ai_claim_worker: input.workerId,
    })
    .where("id", "=", input.instanceId)
    .where("status", "in", ["running", "waiting"])
    .where(({ eb, or }) => or([eb("ai_claim_until", "is", null), eb("ai_claim_until", "<", now)]))
    .executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) > 0;
}

/** Hands the turn back. Only the worker that claimed it may release it. */
export async function releaseAiTurn(
  db: DbExecutor,
  input: { instanceId: string; workerId: string },
): Promise<void> {
  await db
    .updateTable("game_instances")
    .set({ ai_claim_until: null, ai_claim_worker: null })
    .where("id", "=", input.instanceId)
    .where("ai_claim_worker", "=", input.workerId)
    .execute();
}

/**
 * Matches that have not moved for a while. `updated_at` is bumped on every advance, so an old
 * stamp on an active match means nobody — human or worker — has pushed it forward.
 */
/**
 * Matches where a waiting point still expects an AI seat. The pending list lives in the state, so
 * the filter is a jsonb containment check rather than a scan followed by a filter in JavaScript.
 * A seat that has left the round is still offered: the game may be waiting on it for last words.
 */
export async function findReadyAiSeats(
  db: DbExecutor,
  limit: number,
): Promise<Array<{ instanceId: string; participantId: string }>> {
  const result = await sql<{ instance_id: string; participant_id: string }>`
    select i.id as instance_id, p.id as participant_id
    from game_instances i
    join game_participants p
      on p.instance_id = i.id and p.control = 'ai'
    where i.status in ('running', 'waiting')
      and i.state_json -> 'waiting' -> 'participantIds' ? p.id
    order by i.updated_at asc, p.seat asc
    limit ${limit}
  `.execute(db);
  return result.rows.map((row) => ({
    instanceId: row.instance_id,
    participantId: row.participant_id,
  }));
}

/**
 * A read is the only presence signal the platform keeps. It is written on every read of a match and
 * therefore carries no per-viewer detail: the question it answers is "is anybody watching at all".
 */
export async function markInstanceViewed(db: DbExecutor, instanceId: string): Promise<void> {
  await db
    .updateTable("game_instances")
    .set({ last_viewed_at: new Date() })
    .where("id", "=", instanceId)
    .execute();
}

/**
 * Matches where a human seat is being waited on and the waiting point has not moved for `cutoff`.
 * A match already being asked about is left out: one question per table.
 */
export async function findTurnTimeouts(
  db: DbExecutor,
  input: { cutoff: Date; limit: number },
): Promise<string[]> {
  const result = await sql<{ id: string }>`
    select i.id
    from game_instances i
    join game_participants p
      on p.instance_id = i.id
     and p.control = 'human'
     and p.status = 'active'
     and p.actor_user_id is not null
    where i.status in ('running', 'waiting')
      and i.state_json -> 'waiting' -> 'participantIds' ? p.id
      and i.turn_started_at < ${input.cutoff}
      and not exists (
        select 1 from seat_takeover_requests r
        where r.instance_id = i.id and r.status in ('pending', 'accepted')
      )
    group by i.id
    order by min(i.turn_started_at) asc
    limit ${input.limit}
  `.execute(db);
  return result.rows.map((row) => row.id);
}

/**
 * Matches with no human seat left that have not moved: there is nobody at the table to play for.
 * Whether anybody is watching decides between asking the audience and closing the match, so the
 * read time is returned rather than filtered.
 */
export async function findHumanlessMatches(
  db: DbExecutor,
  input: { staleCutoff: Date; limit: number },
): Promise<Array<{ id: string; lastViewedAt: Date | null }>> {
  const result = await sql<{ id: string; last_viewed_at: Date | null }>`
    select i.id, i.last_viewed_at
    from game_instances i
    where i.status in ('running', 'waiting')
      and i.updated_at < ${input.staleCutoff}
      and not exists (
        select 1 from game_participants p
        where p.instance_id = i.id and p.control = 'human'
      )
    order by i.updated_at asc
    limit ${input.limit}
  `.execute(db);
  return result.rows.map((row) => ({ id: row.id, lastViewedAt: row.last_viewed_at }));
}

/** The humans who still hold a seat, eliminated or not: they are still playing this match. */
export async function findHumanSeatHolderIds(
  db: DbExecutor,
  instanceId: string,
): Promise<string[]> {
  const rows = await db
    .selectFrom("game_participants")
    .select("actor_user_id")
    .where("instance_id", "=", instanceId)
    .where("control", "=", "human")
    .where("actor_user_id", "is not", null)
    .execute();
  return rows.map((row) => row.actor_user_id).filter((userId): userId is string => userId !== null);
}

/** `false` means an open question already exists for this match; the index enforces it. */
export async function createTakeoverRequest(
  db: DbExecutor,
  row: Insertable<SeatTakeoverRequestsTable>,
): Promise<boolean> {
  const result = await db
    .insertInto("seat_takeover_requests")
    .values(row)
    .onConflict((conflict) => conflict.doNothing())
    .executeTakeFirst();
  return Number(result.numInsertedOrUpdatedRows ?? 0) > 0;
}

export async function findTakeoverRequest(
  db: DbExecutor,
  requestId: string,
): Promise<Selectable<SeatTakeoverRequestsTable> | undefined> {
  return db
    .selectFrom("seat_takeover_requests")
    .selectAll()
    .where("id", "=", requestId)
    .executeTakeFirst();
}

export async function findOpenTakeoverRequest(
  db: DbExecutor,
  instanceId: string,
): Promise<Selectable<SeatTakeoverRequestsTable> | undefined> {
  return db
    .selectFrom("seat_takeover_requests")
    .selectAll()
    .where("instance_id", "=", instanceId)
    .where("status", "in", ["pending", "accepted"])
    .executeTakeFirst();
}

export async function findDueTakeoverRequests(
  db: DbExecutor,
  input: { now: Date; limit: number },
): Promise<Array<Selectable<SeatTakeoverRequestsTable>>> {
  return db
    .selectFrom("seat_takeover_requests")
    .selectAll()
    .where("status", "in", ["pending", "accepted"])
    .where("deadline_at", "<=", input.now)
    .orderBy("deadline_at", "asc")
    .limit(input.limit)
    .execute();
}

/** First write wins: a second answer to the same question changes nothing. */
export async function recordTakeoverAnswer(
  db: DbExecutor,
  input: {
    requestId: string;
    accepted: boolean;
    userId: string;
    decidedAt: Date;
  },
): Promise<boolean> {
  const result = await db
    .updateTable("seat_takeover_requests")
    .set(
      input.accepted
        ? { status: "accepted", accepted_by_user_id: input.userId, decided_at: input.decidedAt }
        : { status: "rejected", rejected_by_user_id: input.userId, decided_at: input.decidedAt },
    )
    .where("id", "=", input.requestId)
    .where("status", "=", "pending")
    .executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) > 0;
}

export async function closeTakeoverRequest(
  db: DbExecutor,
  input: { requestId: string; status: "applied" | "expired"; decidedAt: Date },
): Promise<void> {
  await db
    .updateTable("seat_takeover_requests")
    .set({ status: input.status, decided_at: input.decidedAt })
    .where("id", "=", input.requestId)
    // A question somebody already answered keeps its answer; only an open one is closed here.
    .where("status", "in", ["pending", "accepted"])
    .execute();
}

/** The seat changes hands: a fresh AI holds it, and the account that had it steps back to watching. */
export async function handSeatToAi(
  db: DbExecutor,
  input: { instanceId: string; participantId: string; persona: JsonObject },
): Promise<void> {
  await db
    .updateTable("game_participants")
    .set({ control: "ai", actor_user_id: null, persona: input.persona })
    .where("instance_id", "=", input.instanceId)
    .where("id", "=", input.participantId)
    .execute();
}
