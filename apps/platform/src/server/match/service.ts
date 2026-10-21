import { randomUUID } from "node:crypto";
import type { Kysely, Transaction } from "kysely";
import type {
  CreateMatchRequest,
  GameAction,
  GameCatalogueEntry,
  GameEvent,
  GameState,
  GameVocabulary,
  MatchRecordRow,
  MatchSeat,
  MatchSummary,
  PlayerView,
  SubmitEventRequest,
  WordPair,
  UpdateMatchStatusRequest,
} from "../../shared/index.js";
import { platformEventTypes } from "../../shared/index.js";
import {
  EngineError,
  projectPlayerView,
  projectWaiting,
  resolveVisibility,
  type GameModule,
  type GameRegistry,
  type SetupField,
} from "../game/index.js";
import { AppError } from "../runtime/index.js";
import { dealPersonas, publicPersona, randomPersona, readPersona } from "./persona.js";
import { projectRecord } from "./record-projection.js";
import { resolveSeatReferences } from "./seat-reference.js";
import { seededIndex } from "../game/seeded.js";
import {
  advanceGameInstance,
  closeTakeoverRequest,
  createGameInstance,
  createTakeoverRequest,
  findDueTakeoverRequests,
  findEventByIdempotencyKey,
  findHumanSeatHolderIds,
  findHumanlessMatches,
  findOpenTakeoverRequest,
  findPlatformUserByUsername,
  findTakeoverRequest,
  findTurnTimeouts,
  getGameInstance,
  handSeatToAi,
  insertGameEvent,
  insertGameParticipants,
  listGameEvents,
  listGameInstances,
  listGameParticipants,
  listSeatsForUser,
  lockGameInstance,
  markInstanceViewed,
  recordAuditLog,
  recordTakeoverAnswer,
  setInstanceStatus,
  updateGameParticipantStatus,
  type Database,
} from "../db/index.js";
import type { JsonObject } from "../db/types.js";

/** A game never produces more than this many derived events out of one submission. */
const MAX_DERIVED_EVENTS = 32;

/**
 * Identity of the current waiting point. The clock rests while this is unchanged: a platform write
 * (a takeover, a model call, an administrator's status change) must not hand the seats a fresh ten
 * minutes, and only a different step, a different set of seats or no waiting point at all does.
 */
function waitingKey(state: GameState): string {
  const waiting = state.waiting;
  if (waiting === null) return "none";
  return `${waiting.stepId}|${[...waiting.participantIds].sort().join(",")}`;
}

/** Statuses a match accepts input in. Anything else is a lifecycle an administrator chose. */
const ACTIVE_STATUSES: ReadonlyArray<GameState["status"]> = ["created", "running", "waiting"];

/**
 * Presence is written at most once a minute per match: a page polls every three seconds, and one row
 * of "somebody looked" per reader would be a write for every read. The map is per process, so a
 * restart only costs one extra write.
 */
const VIEWED_THROTTLE_MS = 60_000;
const viewedAt = new Map<string, number>();

function shouldMarkViewed(instanceId: string): boolean {
  const now = Date.now();
  const last = viewedAt.get(instanceId) ?? 0;
  if (now - last < VIEWED_THROTTLE_MS) return false;
  if (viewedAt.size > 5_000) viewedAt.clear();
  viewedAt.set(instanceId, now);
  return true;
}

export interface MatchActor {
  userId: string;
  isAdmin: boolean;
}

export interface SweepTurnsInput {
  /** How long a human seat may sit on its turn before the table is asked about it. */
  turnTimeoutMs: number;
  /** How long the table has to answer. Silence is not consent: nobody answering ends the match. */
  responseMs: number;
  /** How recently somebody must have read a match to count as its audience. */
  viewerFreshnessMs: number;
  limit?: number;
}

export interface SweepTurnsResult {
  /** Matches where the table (or the audience) is now being asked something. */
  asked: string[];
  /** Matches closed by the sweep: refused, unanswered, or with nobody left to play for. */
  ended: string[];
  /** Seats that changed hands. */
  takenOver: string[];
}

/** The open question on a match, as the reader needs it: what is asked, and whether they may answer. */
export interface TakeoverView {
  requestId: string;
  /** Null when the question is about the match itself rather than one seat. */
  seatKey: string | null;
  audience: "players" | "spectators";
  status: "pending" | "accepted";
  deadlineAt: string;
  canDecide: boolean;
}

/** One model turn as the executor sees it: the call that came back, and the action it asked for. */
export interface RecordTurnInput {
  instanceId: string;
  participantId: string;
  /** Deterministic per turn, so a retry or a racing worker replays instead of duplicating. */
  turnKey: string;
  callIndex: number;
  call: {
    payload: Record<string, unknown>;
    usage: {
      providerId: string;
      modelId: string;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    } | null;
  };
  action?: { type: string; payload: Record<string, unknown> };
}

/** A model turn that ended without an action; the row explains why, the game decides what follows. */
export interface RecordFailureInput {
  instanceId: string;
  participantId: string;
  turnKey: string;
  code: string;
  message: string;
  /** The last thing the platform told the seat before giving up — the reason diagnosis needs. */
  lastFeedback?: string;
}

export type RecordTurnResult =
  | { accepted: true; summary: MatchSummary }
  | { accepted: false; code: string; message: string; summary: MatchSummary };

export interface MatchService {
  create(input: {
    actor: MatchActor;
    request: CreateMatchRequest;
    /** Set when a room deals this match: the room's history is read back through it. */
    roomId?: string;
  }): Promise<MatchSummary>;
  /** Every match, newest first, each tagged with the seats this actor holds in it. */
  list(input: { actor: MatchActor }): Promise<MatchSummary[]>;
  /** The games this deployment ships, so a client can offer them without hardcoding ids. */
  listGames(): GameCatalogueEntry[];
  /** Administrator lifecycle. Writes `status` and an audit row; the game never sees it. */
  setStatus(input: {
    actor: MatchActor;
    instanceId: string;
    status: UpdateMatchStatusRequest["status"];
  }): Promise<MatchSummary>;
  /**
   * Records one model turn atomically: the `aiCall` row always lands, and the action it requested
   * lands with it unless the rules refuse it. A refusal keeps the call and returns the reason, so
   * the executor can tell the model without losing the evidence.
   */
  recordTurn(input: RecordTurnInput): Promise<RecordTurnResult>;
  /** Records a turn that produced no action: one `aiFailed` row for the game to react to. */
  recordFailure(input: RecordFailureInput): Promise<MatchSummary>;
  /**
   * The clock behind every turn: asks the table whether an AI may take over a seat that stopped
   * acting, closes matches whose question went unanswered or was refused, and closes matches that
   * have nobody at the table and nobody watching. The row lock keeps each step off a live
   * submission; a match that moved since the scan is left alone.
   */
  sweepTurns(input: SweepTurnsInput): Promise<SweepTurnsResult>;
  /** One answer to the question on this match. First write wins; a refusal ends the match. */
  decideTakeover(input: {
    actor: MatchActor;
    instanceId: string;
    requestId: string;
    decision: "accept" | "reject";
  }): Promise<{ outcome: "accepted" | "rejected" }>;
  /** A model that would not answer after every retry: the match stops where it is, keeping progress. */
  pauseForModelFailure(input: {
    instanceId: string;
    participantId: string;
    turnKey: string;
    message: string;
    attempts: number;
  }): Promise<MatchSummary>;
  submit(input: {
    actor: MatchActor;
    instanceId: string;
    idempotencyKey: string;
    request: SubmitEventRequest;
  }): Promise<{ replayed: boolean; summary: MatchSummary; view: PlayerView }>;
  read(input: { actor: MatchActor; instanceId: string; afterSequence?: number }): Promise<{
    summary: MatchSummary;
    game: GameVocabulary;
    seats: MatchSeat[];
    waiting: GameState["waiting"];
    view: PlayerView;
    briefing: string | null;
    record: MatchRecordRow[];
    actions: GameAction[];
    takeover: TakeoverView | null;
  }>;
}

/** The platform's own model as the create path sees it: one category in, one word pair out. */
export type WordPairGenerator = (category: string) => Promise<WordPair>;

export function createMatchService(options: {
  db: Kysely<Database>;
  registry: GameRegistry;
  /** Present when this deployment has a model to configure; absent in tests that supply words. */
  wordPairs?: WordPairGenerator;
  /**
   * Called after a write has committed. Live subscribers are in this process, so telling them is a
   * call, not a broadcast — and it has to happen after the commit, or they would read old state.
   */
  onAdvanced?: (instanceId: string) => void;
}): MatchService {
  const { db, registry } = options;

  /** Notify subscribers once the transaction is durable. */
  function advanced(instanceId: string): void {
    options.onAdvanced?.(instanceId);
  }

  /**
   * Every write goes through here: run it in one transaction, then tell the live subscribers. The
   * order matters — telling them inside the transaction would hand them a state that is not yet
   * committed, and nobody would correct it afterwards.
   */
  async function writeTransaction<T>(
    instanceId: string,
    run: (transaction: Transaction<Database>) => Promise<T>,
  ): Promise<T> {
    const result = await db.transaction().execute(run);
    advanced(instanceId);
    return result;
  }

  /** What a game's setup says about where its word pair comes from, if it asks for one at all. */
  interface PairSetup {
    category: SetupField | undefined;
    words: SetupField[];
    derived: SetupField[];
  }

  function pairSetupOf(game: GameModule): PairSetup {
    const setup = game.setup ?? [];
    return {
      category: setup.find((field) => field.kind === "category"),
      words: setup.filter((field) => field.kind === "word"),
      derived: setup.filter((field) => field.from !== undefined),
    };
  }

  /**
   * Two ways to get the words, and the creator's part differs between them: a category is a prompt
   * (the model's pair is unseen, so they may play), while words they typed themselves are known to
   * them — so they may only watch, and which of the two the undercover gets is left to the seed.
   */
  async function resolvePair(
    game: GameModule,
    input: {
      variables: Record<string, unknown> | undefined;
      randomSeed: string;
    },
  ): Promise<Record<string, unknown> | undefined> {
    const { category, words, derived } = pairSetupOf(game);
    const variables = input.variables ?? {};
    if (derived.length === 0 || (category === undefined && words.length === 0)) {
      return input.variables;
    }
    if (derived.every((field) => typeof variables[field.name] === "string")) {
      return input.variables;
    }

    const typed = words
      .map((field) => variables[field.name])
      .filter((value): value is string => typeof value === "string" && value.trim() !== "");
    const categoryText =
      typeof variables[category?.name ?? ""] === "string"
        ? String(variables[category?.name ?? ""]).trim()
        : "";

    let pair: WordPair | null = null;
    if (typed.length === words.length && words.length > 0) {
      const [first, second] = typed as [string, string];
      // The creator does not choose roles: the seed decides which word the undercover gets.
      pair =
        seededIndex(input.randomSeed, "pair", 2) === 0
          ? { civilian: first, undercover: second }
          : { civilian: second, undercover: first };
    } else if (categoryText !== "" && options.wordPairs !== undefined) {
      pair = await options.wordPairs(categoryText);
    }

    if (pair === null) return input.variables;

    const filled: Record<string, unknown> = { ...variables };
    for (const field of derived) {
      filled[field.name] = field.from === "pair.civilian" ? pair.civilian : pair.undercover;
    }
    return filled;
  }

  function requireGame(gameId: string): GameModule {
    const game = registry.get(gameId);
    if (!game) throw new AppError(404, "UNKNOWN_GAME", `No game is registered under ${gameId}`);
    return game;
  }

  function summarize(
    row: {
      id: string;
      game_id: string;
      game_version: string;
      status: GameState["status"];
      current_sequence: number;
      state_json: unknown;
      created_at: Date;
    },
    mySeats: ReadonlyArray<{ participant_key: string }> = [],
  ): MatchSummary {
    const state = row.state_json as GameState;
    return {
      instanceId: row.id,
      gameId: row.game_id,
      gameVersion: row.game_version,
      status: row.status,
      sequence: row.current_sequence,
      stepId: state.stepId,
      createdAt: row.created_at.toISOString(),
      mySeatKeys: mySeats.map((seat) => seat.participant_key),
    };
  }

  function viewFor(game: GameModule, state: GameState, participantId: string): PlayerView {
    return projectPlayerView(resolveVisibility(game.visibility, state), state, {
      kind: "participant",
      participantId,
    });
  }

  /** What a watcher sees: the same public state, no private state, no actions. */
  function spectatorViewFor(game: GameModule, state: GameState): PlayerView {
    return projectPlayerView(resolveVisibility(game.visibility, state), state, {
      kind: "spectator",
    });
  }

  /** A rule that refuses is a client error carrying the game's own code; anything else is a bug. */
  function settle<T>(run: () => T): T {
    try {
      return run();
    } catch (error) {
      if (error instanceof EngineError) {
        throw new AppError(409, error.code, error.message);
      }
      throw error;
    }
  }

  function runTransition(game: GameModule, state: GameState, event: GameEvent) {
    return settle(() => game.transition(state, event));
  }

  /**
   * The one write path: run the rule for this event, append the row, then advance the instance.
   * `sequence` belongs to the platform, everything else to the game. Runs in the caller's
   * transaction, so the row and the state can never disagree.
   */
  async function applyEvent(
    transaction: Transaction<Database>,
    input: { game: GameModule; instanceId: string; state: GameState; event: GameEvent },
  ): Promise<{ state: GameState; lastSequence: number }> {
    let state = input.state;
    let lastSequence = input.state.sequence;
    let derived = 0;
    const queue: Array<{ event: GameEvent; key: string }> = [
      { event: input.event, key: input.event.idempotencyKey },
    ];

    while (queue.length > 0) {
      const item = queue.shift();
      if (!item) break;
      lastSequence += 1;
      const row: GameEvent = { ...item.event, sequence: lastSequence, idempotencyKey: item.key };
      const result = runTransition(input.game, state, row);
      await insertGameEvent(transaction, {
        id: row.eventId,
        instance_id: input.instanceId,
        sequence: row.sequence,
        type: row.type,
        participant_id: row.participantId,
        actor_user_id: row.actorUserId,
        step_id: row.stepId,
        idempotency_key: row.idempotencyKey,
        payload: row.payload,
        provider_id: row.usage?.providerId ?? null,
        model_id: row.usage?.modelId ?? null,
        prompt_tokens: row.usage?.promptTokens ?? null,
        completion_tokens: row.usage?.completionTokens ?? null,
        total_tokens: row.usage?.totalTokens ?? null,
      });
      state = { ...result.state, sequence: lastSequence };

      for (const extra of result.events) {
        derived += 1;
        if (derived > MAX_DERIVED_EVENTS) {
          throw new AppError(500, "TOO_MANY_DERIVED_EVENTS", "The game produced too many events");
        }
        // Derived events are a consequence of the submitted one, so their keys inherit it.
        queue.push({ event: extra, key: `${input.event.idempotencyKey}:${derived}` });
      }
    }

    // Seats carry a denormalized status for queries and for the pre-write check; keep it honest.
    for (const seat of state.participants) {
      const before = input.state.participants.find(
        (candidate) => candidate.participantId === seat.participantId,
      );
      if (before !== undefined && before.status !== seat.status) {
        await updateGameParticipantStatus(
          transaction,
          input.instanceId,
          seat.participantId,
          seat.status,
        );
      }
    }

    const advanced = await advanceGameInstance(transaction, {
      instanceId: input.instanceId,
      expectedSequence: input.state.sequence,
      state,
      ...(waitingKey(input.state) === waitingKey(state) ? {} : { turnStartedAt: new Date() }),
    });
    if (!advanced) {
      throw new AppError(409, "SEQUENCE_CONFLICT", "Another write advanced this match first");
    }
    return { state, lastSequence };
  }

  /**
   * Closes a match the platform decided to end. The rules never see a clock or a vote of confidence,
   * so the reason is recorded as a platform event and the status is set afterwards.
   */
  async function endMatch(
    transaction: Transaction<Database>,
    input: {
      instanceId: string;
      outcome: "rejected" | "expired" | "noAudience";
      actorUserId: string | null;
      request?: { id: string; participantId: string | null };
    },
  ): Promise<boolean> {
    const instance = await lockGameInstance(transaction, input.instanceId);
    if (!instance || !ACTIVE_STATUSES.includes(instance.status)) return false;
    const state = stateOf(instance);
    const applied = await applyEvent(transaction, {
      game: requireGame(instance.game_id),
      instanceId: input.instanceId,
      state: { ...state, sequence: instance.current_sequence },
      event: {
        eventId: randomUUID(),
        instanceId: input.instanceId,
        sequence: instance.current_sequence + 1,
        type: platformEventTypes.takeoverDecided,
        participantId: input.request?.participantId ?? null,
        actorUserId: input.actorUserId,
        stepId: state.stepId,
        occurredAtMs: Date.now(),
        idempotencyKey: `${input.instanceId}:takeover:${input.request?.id ?? "audience"}:${input.outcome}`,
        payload: {
          outcome: input.outcome,
          ...(input.request === undefined ? {} : { requestId: input.request.id }),
          waiting: state.waiting?.participantIds ?? [],
        },
        usage: null,
      },
    });
    await advanceGameInstance(transaction, {
      instanceId: input.instanceId,
      expectedSequence: applied.lastSequence,
      state: { ...applied.state, status: "cancelled", waiting: null },
    });
    if (input.request !== undefined) {
      // The question dies with the match: leaving it open would keep asking about a closed table.
      await closeTakeoverRequest(transaction, {
        requestId: input.request.id,
        status: "expired",
        decidedAt: new Date(),
      });
    }
    await recordAuditLog(transaction, {
      id: randomUUID(),
      actorUserId: input.actorUserId,
      action: "match.takeover",
      resourceType: "game_instance",
      resourceId: input.instanceId,
      metadata: { outcome: input.outcome, requestId: input.request?.id ?? null },
      succeeded: true,
    });
    return true;
  }

  /**
   * The seat changes hands. The new holder is an AI with a persona of its own; everything the seat
   * said while a human held it stays in the record, so it reads as this seat's own history.
   */
  async function applyTakeover(
    transaction: Transaction<Database>,
    request: { id: string; instance_id: string; participant_id: string | null },
  ): Promise<boolean> {
    const instance = await lockGameInstance(transaction, request.instance_id);
    if (!instance || !ACTIVE_STATUSES.includes(instance.status)) return false;
    if (request.participant_id === null) {
      // Nobody objected to an AI-only match carrying on; there is nothing to hand over.
      await closeTakeoverRequest(transaction, {
        requestId: request.id,
        status: "applied",
        decidedAt: new Date(),
      });
      return false;
    }
    const seats = await listGameParticipants(transaction, request.instance_id);
    const seat = seats.find((candidate) => candidate.id === request.participant_id);
    if (!seat || seat.control !== "human") {
      await closeTakeoverRequest(transaction, {
        requestId: request.id,
        status: "expired",
        decidedAt: new Date(),
      });
      return false;
    }

    const state = stateOf(instance);
    const handedOver = {
      ...state,
      participants: state.participants.map((participant) =>
        participant.participantId === seat.id
          ? { ...participant, control: "ai" as const }
          : participant,
      ),
    };
    await applyEvent(transaction, {
      game: requireGame(instance.game_id),
      instanceId: request.instance_id,
      state: { ...handedOver, sequence: instance.current_sequence },
      event: {
        eventId: randomUUID(),
        instanceId: request.instance_id,
        sequence: instance.current_sequence + 1,
        type: platformEventTypes.takeoverDecided,
        participantId: seat.id,
        actorUserId: null,
        stepId: state.stepId,
        occurredAtMs: Date.now(),
        idempotencyKey: `${request.instance_id}:takeover:${request.id}:applied`,
        payload: { outcome: "applied", requestId: request.id, seatKey: seat.participant_key },
        usage: null,
      },
    });
    await handSeatToAi(transaction, {
      instanceId: request.instance_id,
      participantId: seat.id,
      persona: randomPersona() as unknown as JsonObject,
    });
    await closeTakeoverRequest(transaction, {
      requestId: request.id,
      status: "applied",
      decidedAt: new Date(),
    });
    await recordAuditLog(transaction, {
      id: randomUUID(),
      actorUserId: null,
      action: "match.takeover",
      resourceType: "game_instance",
      resourceId: request.instance_id,
      metadata: { outcome: "applied", requestId: request.id, seatKey: seat.participant_key },
      succeeded: true,
    });
    return true;
  }

  /** A human seat ran out of time: ask the table, or close the match if there is nobody to ask. */
  async function openSeatQuestion(
    transaction: Transaction<Database>,
    input: { instanceId: string; now: Date; responseMs: number; viewerFreshnessMs: number },
  ): Promise<"asked" | "ended" | "none"> {
    const instance = await lockGameInstance(transaction, input.instanceId);
    if (!instance || !ACTIVE_STATUSES.includes(instance.status)) return "none";
    const state = stateOf(instance);
    const asked = state.waiting?.participantIds ?? [];
    const seats = await listGameParticipants(transaction, input.instanceId);
    const seat = seats.find(
      (candidate) =>
        asked.includes(candidate.id) &&
        candidate.control === "human" &&
        candidate.status === "active",
    );
    if (!seat) return "none";

    const holders = await findHumanSeatHolderIds(transaction, input.instanceId);
    if (holders.length === 0) return openAudienceQuestion(transaction, { ...input, instance });

    const created = await createTakeoverRequest(transaction, {
      id: randomUUID(),
      instance_id: input.instanceId,
      participant_id: seat.id,
      audience: "players",
      deadline_at: new Date(input.now.getTime() + input.responseMs),
    });
    return created ? "asked" : "none";
  }

  /** Nobody at the table any more: the audience decides whether this match is still worth playing. */
  async function openAudienceQuestion(
    transaction: Transaction<Database>,
    input: {
      instanceId: string;
      now: Date;
      responseMs: number;
      viewerFreshnessMs: number;
      instance: { last_viewed_at: Date | null };
    },
  ): Promise<"asked" | "ended" | "none"> {
    const watchedAt = input.instance.last_viewed_at?.getTime() ?? 0;
    if (watchedAt < input.now.getTime() - input.viewerFreshnessMs) {
      const ended = await endMatch(transaction, {
        instanceId: input.instanceId,
        outcome: "noAudience",
        actorUserId: null,
      });
      return ended ? "ended" : "none";
    }
    const created = await createTakeoverRequest(transaction, {
      id: randomUUID(),
      instance_id: input.instanceId,
      participant_id: null,
      audience: "spectators",
      deadline_at: new Date(input.now.getTime() + input.responseMs),
    });
    return created ? "asked" : "none";
  }

  return {
    async create({ actor, request, roomId }) {
      const game = requireGame(request.gameId);
      const instanceId = randomUUID();
      const randomSeed = request.randomSeed ?? randomUUID();
      // Only AI seats get a persona — a way of speaking, not a character to play. Dealing stays a
      // pure function of (seed, seat index), so skipping humans never shifts an AI seat's persona.
      const personas = dealPersonas(randomSeed, request.seats.length);
      const variables = await resolvePair(game, {
        variables: request.variables,
        randomSeed,
      });

      return writeTransaction(instanceId, async (transaction) => {
        const planned = await Promise.all(
          request.seats.map(async (seat, index) => {
            let actorUserId: string | null = null;
            if (seat.control === "human") {
              // No seat name means the caller takes it; otherwise the account must exist.
              actorUserId = actor.userId;
              if (seat.username !== undefined) {
                const account = await findPlatformUserByUsername(
                  transaction,
                  seat.username.trim().toLowerCase(),
                );
                if (!account || !account.active) {
                  throw new AppError(
                    404,
                    "ACCOUNT_NOT_FOUND",
                    `No active account named ${seat.username}`,
                  );
                }
                actorUserId = account.id;
              }
            }
            return { ...seat, id: randomUUID(), actorUserId, seat: index + 1 };
          }),
        );

        const state = settle(() =>
          game.initialState({
            instanceId,
            gameVersionId: `${game.id}@${game.version}`,
            engineVersion: game.engineVersion,
            randomSeed,
            participants: planned.map((seat) => ({
              participantId: seat.id,
              ...(seat.actorUserId === null ? {} : { actorId: seat.actorUserId }),
              ...(seat.roleId === undefined ? {} : { roleId: seat.roleId }),
              control: seat.control,
              status: "active" as const,
              seat: seat.seat,
            })),
            ...(variables === undefined ? {} : { variables }),
          }),
        );

        await createGameInstance(transaction, {
          id: instanceId,
          gameId: game.id,
          gameVersion: game.version,
          status: state.status,
          currentSequence: 0,
          stateJson: state as unknown as Record<string, unknown>,
          ...(roomId === undefined ? {} : { roomId }),
        });

        await insertGameParticipants(
          transaction,
          planned.map((seat, index) => {
            const dealt = state.participants.find(
              (candidate) => candidate.participantId === seat.id,
            );
            return {
              id: seat.id,
              instance_id: instanceId,
              actor_user_id: seat.actorUserId,
              participant_key: seat.key,
              role_id: dealt?.roleId ?? null,
              control: seat.control,
              status: dealt?.status ?? "active",
              seat: seat.seat,
              persona:
                seat.control === "ai"
                  ? ((personas[index] ?? null) as unknown as Record<string, unknown> | null)
                  : null,
              created_at: new Date(),
            };
          }),
        );

        // Creation is a write like any other: the game sees `instanceCreated` and moves to its
        // first waiting point, so the instance never stays in `created` while seats wait.
        await applyEvent(transaction, {
          game,
          instanceId,
          state: { ...state, sequence: 0 },
          event: {
            eventId: randomUUID(),
            instanceId,
            sequence: 1,
            type: platformEventTypes.instanceCreated,
            participantId: null,
            actorUserId: null,
            stepId: "start",
            occurredAtMs: Date.now(),
            idempotencyKey: `${instanceId}:created`,
            payload: {},
            usage: null,
          },
        });

        const stored = await getGameInstance(transaction, instanceId);
        if (!stored)
          throw new AppError(500, "INSTANCE_MISSING", "The match vanished during creation");
        return summarize(stored);
      });
    },

    async list({ actor }) {
      const rows = await listGameInstances(db, { limit: 50 });
      const seats = await listSeatsForUser(db, {
        userId: actor.userId,
        instanceIds: rows.map((row) => row.id),
      });
      const byInstance = new Map<string, Array<{ participant_key: string }>>();
      for (const seat of seats) {
        const list = byInstance.get(seat.instance_id) ?? [];
        list.push({ participant_key: seat.participant_key });
        byInstance.set(seat.instance_id, list);
      }
      return rows.map((row) => summarize(row, byInstance.get(row.id) ?? []));
    },

    listGames() {
      return registry.list().map((game) => ({
        gameId: game.id,
        title: game.title,
        version: game.version,
        engineVersion: game.engineVersion,
        steps: { ...(game.steps ?? {}) },
        setup: (game.setup ?? []).map((field) => ({ ...field })),
        seats: { min: game.minSeats, max: game.maxSeats },
      }));
    },

    /**
     * The platform suspends a match without touching its state: the row lock is what serializes
     * this against a submission, and `state_json` keeps the status the game itself last chose, so
     * a resume hands the match back exactly as it was.
     */
    async setStatus({ actor, instanceId, status }) {
      if (!actor.isAdmin) {
        throw new AppError(
          403,
          "ADMIN_REQUIRED",
          "Only administrators may change a match lifecycle",
        );
      }
      return writeTransaction(instanceId, async (transaction) => {
        const instance = await lockGameInstance(transaction, instanceId);
        if (!instance) throw new AppError(404, "MATCH_NOT_FOUND", "No such match");
        const isActive = ACTIVE_STATUSES.includes(instance.status);
        if (status === "running") {
          if (instance.status !== "paused") {
            throw new AppError(409, "MATCH_NOT_PAUSED", "Only a paused match can be resumed");
          }
        } else if (!isActive && instance.status !== "paused") {
          throw new AppError(
            409,
            "MATCH_ENDED",
            `A match in status ${instance.status} cannot change`,
          );
        } else if (instance.status === status) {
          throw new AppError(409, "MATCH_STATUS_UNCHANGED", `This match is already ${status}`);
        }

        // Resuming hands the match back the status the game itself last chose.
        const previous = stateOf(instance).status;
        const resuming = instance.status === "paused" && status === "running";
        const next = resuming && ACTIVE_STATUSES.includes(previous) ? previous : status;
        await setInstanceStatus(transaction, instanceId, next);
        await recordAuditLog(transaction, {
          id: randomUUID(),
          actorUserId: actor.userId,
          action: `match.${next}`,
          resourceType: "game_instance",
          resourceId: instanceId,
          metadata: { from: instance.status, to: next },
          succeeded: true,
        });
        return summarize({ ...instance, status: next });
      });
    },

    async recordTurn(input) {
      return writeTransaction(input.instanceId, async (transaction) => {
        const instance = await lockGameInstance(transaction, input.instanceId);
        if (!instance) throw new AppError(404, "MATCH_NOT_FOUND", "No such match");
        const game = requireGame(instance.game_id);
        const seats = await listGameParticipants(transaction, input.instanceId);
        const seat = seats.find((candidate) => candidate.id === input.participantId);
        if (!seat) throw new AppError(404, "SEAT_NOT_FOUND", "That seat is not in this match");

        let state = stateOf(instance);
        const callKey = `${input.turnKey}:call:${input.callIndex}`;
        const already = await findEventByIdempotencyKey(transaction, input.instanceId, callKey);
        if (!already) {
          const callRow: GameEvent = {
            eventId: randomUUID(),
            instanceId: input.instanceId,
            sequence: instance.current_sequence + 1,
            type: platformEventTypes.aiCall,
            participantId: seat.id,
            actorUserId: null,
            stepId: state.stepId,
            occurredAtMs: Date.now(),
            idempotencyKey: callKey,
            payload: input.call.payload,
            usage: input.call.usage,
          };
          const applied = await applyEvent(transaction, {
            game,
            instanceId: input.instanceId,
            state: { ...state, sequence: instance.current_sequence },
            event: callRow,
          });
          state = applied.state;
        }

        const action = input.action;
        if (action === undefined) {
          const stored = await getGameInstance(transaction, input.instanceId);
          if (!stored)
            throw new AppError(500, "INSTANCE_MISSING", "The match vanished during the write");
          return { accepted: true, summary: summarize(stored) };
        }

        const actionKey = `${input.turnKey}:act:${input.callIndex}`;
        const replayed = await findEventByIdempotencyKey(transaction, input.instanceId, actionKey);
        if (replayed) {
          const stored = await getGameInstance(transaction, input.instanceId);
          if (!stored)
            throw new AppError(500, "INSTANCE_MISSING", "The match vanished during the write");
          return { accepted: true, summary: summarize(stored) };
        }

        const current = stateOf(instance);
        try {
          const applied = await applyEvent(transaction, {
            game,
            instanceId: input.instanceId,
            state: { ...current, sequence: state.sequence },
            event: {
              eventId: randomUUID(),
              instanceId: input.instanceId,
              sequence: state.sequence + 1,
              type: action.type,
              participantId: seat.id,
              actorUserId: null,
              stepId: state.stepId,
              occurredAtMs: Date.now(),
              idempotencyKey: actionKey,
              // The model names seats the way the table does; the platform owns the mapping.
              payload: resolveSeatReferences({
                game,
                actionType: action.type,
                payload: action.payload,
                seats: seatIdByKey(seats),
              }),
              usage: null,
            },
          });
          return {
            accepted: true,
            summary: {
              ...summarize(instance),
              status: applied.state.status,
              sequence: applied.lastSequence,
              stepId: applied.state.stepId,
            },
          };
        } catch (error) {
          // The rule refused the action: the call stays in the log and the reason goes back.
          if (error instanceof AppError) {
            return {
              accepted: false,
              code: error.code,
              message: error.message,
              summary: { ...summarize(instance), sequence: state.sequence },
            };
          }
          throw error;
        }
      });
    },

    async recordFailure(input) {
      return writeTransaction(input.instanceId, async (transaction) => {
        const instance = await lockGameInstance(transaction, input.instanceId);
        if (!instance) throw new AppError(404, "MATCH_NOT_FOUND", "No such match");
        const game = requireGame(instance.game_id);
        const key = `${input.turnKey}:failed`;
        const already = await findEventByIdempotencyKey(transaction, input.instanceId, key);
        if (already) return summarize(instance);

        // The game may react (skip the seat, replace it, end the match); the platform does not.
        const applied = await applyEvent(transaction, {
          game,
          instanceId: input.instanceId,
          state: { ...stateOf(instance), sequence: instance.current_sequence },
          event: {
            eventId: randomUUID(),
            instanceId: input.instanceId,
            sequence: instance.current_sequence + 1,
            type: platformEventTypes.aiFailed,
            participantId: input.participantId,
            actorUserId: null,
            stepId: stateOf(instance).stepId,
            occurredAtMs: Date.now(),
            idempotencyKey: key,
            payload: {
              code: input.code,
              message: input.message,
              ...(input.lastFeedback === undefined ? {} : { lastFeedback: input.lastFeedback }),
            },
            usage: null,
          },
        });
        return {
          ...summarize(instance),
          status: applied.state.status,
          sequence: applied.lastSequence,
        };
      });
    },

    async sweepTurns({ turnTimeoutMs, responseMs, viewerFreshnessMs, limit }) {
      const now = new Date();
      const batch = limit ?? 20;
      const asked: string[] = [];
      const ended: string[] = [];
      const takenOver: string[] = [];

      // Questions whose window has closed: applied if somebody said yes and nobody objected, closed
      // otherwise. Silence counts as no answer, not as consent.
      for (const request of await findDueTakeoverRequests(db, { now, limit: batch })) {
        const resolved = await writeTransaction(request.instance_id, async (transaction) => {
          if (request.accepted_by_user_id === null) {
            const closed = await endMatch(transaction, {
              instanceId: request.instance_id,
              outcome: "expired",
              actorUserId: null,
              request: { id: request.id, participantId: request.participant_id },
            });
            return closed ? "ended" : "none";
          }
          return (await applyTakeover(transaction, request)) ? "takenOver" : "none";
        });
        if (resolved === "ended") ended.push(request.instance_id);
        if (resolved === "takenOver") takenOver.push(request.instance_id);
      }

      // Human seats that have sat on their turn for too long.
      const turnCutoff = new Date(now.getTime() - turnTimeoutMs);
      for (const instanceId of await findTurnTimeouts(db, { cutoff: turnCutoff, limit: batch })) {
        const outcome = await writeTransaction(instanceId, async (transaction) => {
          const instance = await lockGameInstance(transaction, instanceId);
          // Somebody may have moved it since the scan; a match that moved is not late.
          if (!instance || !ACTIVE_STATUSES.includes(instance.status)) return "none";
          if (instance.turn_started_at.getTime() > turnCutoff.getTime()) return "none";
          return openSeatQuestion(transaction, { instanceId, now, responseMs, viewerFreshnessMs });
        });
        if (outcome === "asked") asked.push(instanceId);
        if (outcome === "ended") ended.push(instanceId);
      }

      // Matches with no human seat left and no movement: play for the audience, or not at all.
      const staleCutoff = new Date(now.getTime() - viewerFreshnessMs);
      for (const match of await findHumanlessMatches(db, { staleCutoff, limit: batch })) {
        const outcome = await writeTransaction(match.id, async (transaction) => {
          const instance = await lockGameInstance(transaction, match.id);
          if (!instance || !ACTIVE_STATUSES.includes(instance.status)) return "none";
          return openAudienceQuestion(transaction, {
            instanceId: match.id,
            now,
            responseMs,
            viewerFreshnessMs,
            instance,
          });
        });
        if (outcome === "asked") asked.push(match.id);
        if (outcome === "ended") ended.push(match.id);
      }

      return { asked, ended, takenOver };
    },

    async decideTakeover({ actor, instanceId, requestId, decision }) {
      return writeTransaction(instanceId, async (transaction) => {
        const request = await findTakeoverRequest(transaction, requestId);
        if (!request || request.instance_id !== instanceId) {
          throw new AppError(404, "TAKEOVER_NOT_FOUND", "No such takeover question");
        }
        if (request.status !== "pending") {
          throw new AppError(409, "TAKEOVER_CLOSED", "That question has already been answered");
        }
        // A public turn is answered by the whole table; a hidden one only by the seats it names —
        // otherwise the question would tell the table who has a night role.
        if (request.audience === "players") {
          const instance = await getGameInstance(transaction, instanceId);
          if (!instance) throw new AppError(404, "MATCH_NOT_FOUND", "No such match");
          const game = requireGame(instance.game_id);
          const state = stateOf(instance);
          const seats = await listGameParticipants(transaction, instanceId);
          const mySeat = seats.find(
            (seat) => seat.actor_user_id === actor.userId && seat.control === "human",
          );
          if (mySeat === undefined) {
            throw new AppError(403, "NOT_ASKED", "Only the players at this table may answer");
          }
          const waiting = projectWaiting(resolveVisibility(game.visibility, state), state, {
            kind: "participant",
            participantId: mySeat.id,
          });
          const askedAll = waiting?.participantIds.length === state.waiting?.participantIds.length;
          if (!askedAll && !(waiting?.participantIds ?? []).includes(mySeat.id)) {
            throw new AppError(403, "NOT_ASKED", "This turn is not one you were asked about");
          }
        }
        const recorded = await recordTakeoverAnswer(transaction, {
          requestId,
          accepted: decision === "accept",
          userId: actor.userId,
          decidedAt: new Date(),
        });
        if (!recorded) {
          throw new AppError(409, "TAKEOVER_CLOSED", "Another answer got there first");
        }
        if (decision === "accept") return { outcome: "accepted" as const };

        await endMatch(transaction, {
          instanceId,
          outcome: "rejected",
          actorUserId: actor.userId,
          request: { id: request.id, participantId: request.participant_id },
        });
        return { outcome: "rejected" as const };
      });
    },

    async pauseForModelFailure(input) {
      return writeTransaction(input.instanceId, async (transaction) => {
        const instance = await lockGameInstance(transaction, input.instanceId);
        if (!instance) throw new AppError(404, "MATCH_NOT_FOUND", "No such match");
        if (!ACTIVE_STATUSES.includes(instance.status)) return summarize(instance);
        const state = stateOf(instance);
        const applied = await applyEvent(transaction, {
          game: requireGame(instance.game_id),
          instanceId: input.instanceId,
          state: { ...state, sequence: instance.current_sequence },
          event: {
            eventId: randomUUID(),
            instanceId: input.instanceId,
            sequence: instance.current_sequence + 1,
            type: platformEventTypes.aiFailed,
            participantId: input.participantId,
            actorUserId: null,
            stepId: state.stepId,
            occurredAtMs: Date.now(),
            idempotencyKey: `${input.turnKey}:unavailable:${randomUUID()}`,
            payload: {
              code: "MODEL_UNAVAILABLE",
              message: input.message,
              attempts: input.attempts,
            },
            usage: null,
          },
        });
        // Nothing is lost: the match keeps its progress and resumes from this waiting point.
        await advanceGameInstance(transaction, {
          instanceId: input.instanceId,
          expectedSequence: applied.lastSequence,
          state: { ...applied.state, status: "paused" },
        });
        await recordAuditLog(transaction, {
          id: randomUUID(),
          actorUserId: null,
          action: "match.paused",
          resourceType: "game_instance",
          resourceId: input.instanceId,
          metadata: { reason: "model_unavailable", attempts: input.attempts },
          succeeded: true,
        });
        return {
          ...summarize(instance),
          status: "paused" as const,
          sequence: applied.lastSequence,
        };
      });
    },

    async submit({ actor, instanceId, idempotencyKey, request }) {
      if (idempotencyKey.trim().length === 0) {
        throw new AppError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key must not be empty");
      }

      return writeTransaction(instanceId, async (transaction) => {
        const instance = await lockGameInstance(transaction, instanceId);
        if (!instance) throw new AppError(404, "MATCH_NOT_FOUND", "No such match");
        const game = requireGame(instance.game_id);
        const seats = await listGameParticipants(transaction, instanceId);
        const seat = seats.find(
          (candidate) => candidate.participant_key === request.participantKey,
        );
        if (!seat)
          throw new AppError(404, "SEAT_NOT_FOUND", `No seat named ${request.participantKey}`);
        if (seat.actor_user_id !== actor.userId) {
          throw new AppError(403, "NOT_YOUR_SEAT", "That seat belongs to another account");
        }
        if (seat.status !== "active") {
          throw new AppError(409, "SEAT_INACTIVE", "That seat is no longer active");
        }

        const current = stateOf(instance);
        // A repeated key returns the state as it is now, not as it was: the caller asked again.
        const replay = await findEventByIdempotencyKey(transaction, instanceId, idempotencyKey);
        if (replay) {
          return {
            replayed: true,
            summary: summarize(instance),
            view: viewFor(game, current, seat.id),
          };
        }

        if (!["created", "running", "waiting"].includes(instance.status)) {
          throw new AppError(
            409,
            "MATCH_NOT_RUNNING",
            `A match in status ${instance.status} takes no input`,
          );
        }

        const applied = await applyEvent(transaction, {
          game,
          instanceId,
          state: { ...current, sequence: instance.current_sequence },
          event: {
            eventId: randomUUID(),
            instanceId,
            sequence: instance.current_sequence + 1,
            type: request.type,
            participantId: seat.id,
            actorUserId: actor.userId,
            stepId: current.stepId,
            occurredAtMs: Date.now(),
            idempotencyKey,
            // A seat may be named the way people name it; the rules only ever see ids.
            payload: resolveSeatReferences({
              game,
              actionType: request.type,
              payload: request.payload,
              seats: seatIdByKey(seats),
            }),
            usage: null,
          },
        });

        return {
          replayed: false,
          summary: {
            ...summarize(instance),
            status: applied.state.status,
            sequence: applied.lastSequence,
            stepId: applied.state.stepId,
          },
          view: viewFor(game, applied.state, seat.id),
        };
      });
    },

    async read({ actor, instanceId, afterSequence = 0 }) {
      // The reads stand alone, so they go out together: a page that everyone polls is four round
      // trips either way, and one round trip of latency is what a poller feels.
      const [instance, seats, rows, openQuestion] = await Promise.all([
        getGameInstance(db, instanceId),
        listGameParticipants(db, instanceId),
        listGameEvents(db, instanceId, afterSequence),
        findOpenTakeoverRequest(db, instanceId),
      ]);
      // Reading is how the platform knows anybody is there; the write is throttled per match below.
      if (instance !== undefined && shouldMarkViewed(instanceId)) {
        void markInstanceViewed(db, instanceId).catch(() => undefined);
      }
      if (!instance) throw new AppError(404, "MATCH_NOT_FOUND", "No such match");
      const game = requireGame(instance.game_id);
      // Any signed-in account may watch any match; holding a seat is what changes the view.
      const mine = seats.find((seat) => seat.actor_user_id === actor.userId);

      const state = stateOf(instance);
      const visibility = resolveVisibility(game.visibility, state);
      const waiting = projectWaiting(
        visibility,
        state,
        mine === undefined
          ? { kind: "spectator" }
          : { kind: "participant", participantId: mine.id },
      );
      // A hidden turn may only be answered by the seats it names; a public one by the whole table.
      const askedAll = waiting?.participantIds.length === state.waiting?.participantIds.length;
      const mySeat = seats.find(
        (seat) => seat.actor_user_id === actor.userId && seat.control === "human",
      );
      const mayAnswer =
        mySeat !== undefined &&
        (askedAll || ((waiting?.participantIds ?? []) as string[]).includes(mySeat.id));
      return {
        summary: summarize(
          instance,
          seats.filter((seat) => seat.actor_user_id === actor.userId),
        ),
        game: {
          title: game.title,
          steps: { ...(game.steps ?? {}) },
          words: { ...(game.words ?? {}) },
        },
        seats: seats.map((seat) => ({
          participantId: seat.id,
          key: seat.participant_key,
          control: seat.control,
          status: seat.status,
          actorUserId: seat.actor_user_id,
          // A human seat is dealt none, and matches created before that rule still carry one in the
          // row: the read hides it, so an old match looks like a new one.
          persona: seat.control === "ai" ? publicPersona(readPersona(seat.persona)) : null,
        })),
        view: mine ? viewFor(game, state, mine.id) : spectatorViewFor(game, state),
        waiting,
        // The same words an AI seat is given: a human seat deserves the rules it is playing by.
        briefing: mine ? (game.briefing?.(state, mine.id) ?? null) : null,
        record: projectRecord(game, rows.map(toRecordRow), mine?.id ?? null),
        actions: (game.actions ?? []).map((action) => ({
          name: action.name,
          label: action.label,
          description: action.description,
          ...(action.args ? { args: { ...action.args } } : {}),
          ...(action.audience ? { audience: action.audience } : {}),
        })),
        takeover:
          openQuestion === undefined
            ? null
            : {
                requestId: openQuestion.id,
                seatKey:
                  seats.find((seat) => seat.id === openQuestion.participant_id)?.participant_key ??
                  null,
                audience: openQuestion.audience,
                status: openQuestion.status as "pending" | "accepted",
                deadlineAt: openQuestion.deadline_at.toISOString(),
                canDecide:
                  openQuestion.status === "pending" &&
                  (openQuestion.audience === "spectators" || mayAnswer),
              },
      };
    },
  };
}

/** Seat name to participant id, for resolving whatever a caller wrote for a seat argument. */
function seatIdByKey(
  seats: ReadonlyArray<{ id: string; participant_key: string }>,
): Record<string, string> {
  return Object.fromEntries(seats.map((seat) => [seat.participant_key, seat.id]));
}

function stateOf(row: { state_json: unknown }): GameState {
  return row.state_json as GameState;
}

function toRecordRow(row: {
  id: string;
  sequence: number;
  type: string;
  participant_id: string | null;
  actor_user_id: string | null;
  step_id: string | null;
  occurred_at: Date;
  idempotency_key: string;
  payload: Record<string, unknown>;
  provider_id: string | null;
  model_id: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
}): MatchRecordRow {
  return {
    eventId: row.id,
    sequence: row.sequence,
    type: row.type,
    participantId: row.participant_id,
    actorUserId: row.actor_user_id,
    stepId: row.step_id,
    occurredAtMs: row.occurred_at.getTime(),
    idempotencyKey: row.idempotency_key,
    payload: row.payload,
    usage:
      row.provider_id === null || row.model_id === null
        ? null
        : {
            providerId: row.provider_id,
            modelId: row.model_id,
            promptTokens: row.prompt_tokens ?? 0,
            completionTokens: row.completion_tokens ?? 0,
            totalTokens: row.total_tokens ?? 0,
          },
  };
}
