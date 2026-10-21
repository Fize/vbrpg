import type { Kysely } from "kysely";
import type { GameState } from "../../shared/index.js";
import { allowedActions, type GameRegistry } from "../game/index.js";
import {
  createModelClient,
  MODEL_CALL_TIMEOUT_MS,
  type ChatMessage,
  type ModelClient,
  type ModelUsage,
} from "../llm/client.js";
import { chooseModelBinding, type ModelBinding } from "../llm/binding.js";
import { buildSeatPrompt, retryInstruction } from "../llm/prompt.js";
import { projectRecord } from "./record-projection.js";
import { AppError, type CredentialKey } from "../runtime/index.js";
import {
  claimAiTurn,
  findReadyAiSeats,
  getGameInstance,
  listGameEvents,
  listGameParticipants,
  releaseAiTurn,
  type Database,
} from "../db/index.js";
import type { MatchService } from "./service.js";
import { readPersona } from "./persona.js";

/** A reasoning model spends a few hundred tokens thinking before it acts; leave room for both. */
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_MAX_CALLS_PER_TURN = 3;
/**
 * A provider that is briefly unreachable is worth waiting for; one that never comes back is not.
 * Five attempts, backing off exponentially, and then the match is paused rather than spoiled.
 */
const MODEL_ATTEMPTS = 5;
const MODEL_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000];
/** Worst case for one turn: every attempt timing out, with the pauses in between. */
const DEFAULT_TURN_LEASE_MS =
  MODEL_CALL_TIMEOUT_MS * MODEL_ATTEMPTS +
  MODEL_BACKOFF_MS.reduce((sum, ms) => sum + ms, 0) +
  30_000;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** A seat plays with the platform's shared model binding. */
export type SeatBinding = ModelBinding;

export interface AiSeatRunner {
  runOnce(input?: { limit?: number }): Promise<{ turns: number; failures: number }>;
}

export function createAiSeatRunner(deps: {
  db: Kysely<Database>;
  registry: GameRegistry;
  service: MatchService;
  credentialKey: CredentialKey;
  client?: ModelClient;
  logger?: { info(fields: Record<string, unknown>, message: string): void };
  maxTokens?: number;
  maxCallsPerTurn?: number;
  /** Names this process in the turn lease; two workers with the same name would share a claim. */
  workerId?: string;
  leaseMs?: number;
  /** Pauses between provider attempts; tests shorten it so a failure path is not a sleep. */
  backoffMs?: readonly number[];
}): AiSeatRunner {
  const { db, registry, service, credentialKey } = deps;
  const workerId = deps.workerId ?? `worker-${process.pid}`;
  const leaseMs = deps.leaseMs ?? DEFAULT_TURN_LEASE_MS;
  const client = deps.client ?? createModelClient();
  const logger = deps.logger ?? console;
  const maxTokens = deps.maxTokens ?? DEFAULT_MAX_TOKENS;
  const maxCallsPerTurn = deps.maxCallsPerTurn ?? DEFAULT_MAX_CALLS_PER_TURN;
  const backoffMs = deps.backoffMs ?? MODEL_BACKOFF_MS;

  /** Which model an AI seat plays with: the platform's shared binding. */
  async function chooseBinding(): Promise<SeatBinding | null> {
    return chooseModelBinding({ db, credentialKey, maxTokens });
  }

  function usageOf(binding: SeatBinding, usage: ModelUsage | null) {
    if (usage === null) return null;
    return { providerId: binding.providerId, modelId: binding.modelId, ...usage };
  }

  /**
   * Two workers seeing the same waiting seat is normal; both paying for a model call is not. The
   * lease makes the turn exclusive, and a crashed worker's lease simply expires.
   */
  async function runTurn(target: {
    instanceId: string;
    participantId: string;
  }): Promise<"acted" | "failed" | "skipped"> {
    const mine = await claimAiTurn(db, { instanceId: target.instanceId, workerId, leaseMs });
    if (!mine) return "skipped";
    try {
      return await playTurn(target);
    } finally {
      await releaseAiTurn(db, { instanceId: target.instanceId, workerId });
    }
  }

  async function playTurn(target: {
    instanceId: string;
    participantId: string;
  }): Promise<"acted" | "failed" | "skipped"> {
    const seats = await listGameParticipants(db, target.instanceId);
    const seat = seats.find((candidate) => candidate.id === target.participantId);
    if (!seat || seat.control !== "ai") return "skipped";

    const instance = await getGameInstance(db, target.instanceId);
    if (!instance) return "skipped";
    const state = instance.state_json as GameState;
    // Somebody may have advanced the match since the scan; the waiting point is the truth. It is
    // also the only check needed: a seat the game asks for may answer even after leaving the round.
    if (!(state.waiting?.participantIds ?? []).includes(seat.id)) return "skipped";

    const game = registry.get(instance.game_id);
    if (!game) {
      logger.info(
        { instanceId: target.instanceId, gameId: instance.game_id },
        "unknown game, skipping",
      );
      return "skipped";
    }
    const binding = await chooseBinding();
    if (!binding) {
      logger.info({ instanceId: target.instanceId }, "no enabled provider, nothing to play with");
      return "skipped";
    }

    const rows = await listGameEvents(db, target.instanceId);
    const seatKeys = Object.fromEntries(seats.map((row) => [row.id, row.participant_key]));
    // Only its own persona: a seat that could see the others' would learn who here is not an AI.
    const persona = readPersona(seat.persona);
    const promptInput = {
      game,
      state,
      participantId: seat.id,
      seatKeys,
      persona,
      record: projectRecord(
        game,
        rows.map((row) => ({
          sequence: row.sequence,
          type: row.type,
          participantId: row.participant_id,
          payload: row.payload,
        })),
        seat.id,
      ),
      attempt: { index: 1, limit: maxCallsPerTurn },
    };
    const prompt = buildSeatPrompt(promptInput);

    // Deterministic per turn: a retry, or a second worker racing on the same turn, replays.
    const turnKey = `ai:${seat.id}:${instance.current_sequence}:${state.stepId}`;
    const allowed = allowedActions(game, state).map((action) => action.name);
    let messages: ChatMessage[] = [{ role: "system", content: prompt.system }, ...prompt.messages];

    /**
     * What the platform told this seat after the previous try. Kept so the next `aiCall` row says why
     * it exists, and a failed turn can be read back without reconstructing the timeline.
     */
    let lastFeedback: string | undefined;

    /** Exponential backoff around one model call; the budget is the turn's, not the call's. */
    const callWithRetry = async (): Promise<Awaited<ReturnType<ModelClient["call"]>>> => {
      for (;;) {
        modelAttempts += 1;
        try {
          return await client.call({
            endpoint: binding.endpoint,
            apiKey: binding.apiKey,
            model: binding.modelId,
            messages,
            tools: prompt.tools,
            maxTokens: binding.maxTokens,
            timeoutMs: MODEL_CALL_TIMEOUT_MS,
          });
        } catch (error) {
          if (modelAttempts >= MODEL_ATTEMPTS) throw error;
          await sleep(backoffMs[modelAttempts - 1] ?? backoffMs.at(-1) ?? 1_000);
        }
      }
    };

    /** Advances the counter the prompt reads, so every retry states its own remaining budget. */
    function nextAttempt(reason: string): string {
      promptInput.attempt.index += 1;
      lastFeedback = reason;
      return retryInstruction(promptInput, reason);
    }

    /** Never worth another call: the next one would be the (limit + 1)th. */
    const exhausted = (callIndex: number) => callIndex + 1 >= maxCallsPerTurn;

    /** Attempts spent on the provider in this turn, across every call the turn is allowed. */
    let modelAttempts = 0;

    for (let callIndex = 0; callIndex < maxCallsPerTurn; callIndex += 1) {
      let result: Awaited<ReturnType<ModelClient["call"]>>;
      try {
        result = await callWithRetry();
      } catch (error) {
        // Five attempts and the provider still would not answer: the match stops where it is.
        await service.pauseForModelFailure({
          instanceId: target.instanceId,
          participantId: seat.id,
          turnKey,
          message: error instanceof Error ? error.message : String(error),
          attempts: modelAttempts,
        });
        return "failed";
      }
      const call = {
        payload: {
          content: result.content,
          reasoning: result.reasoning,
          reasoningSignature: null,
          finishReason: result.finishReason,
          toolCalls: result.toolCalls,
          retryReason: lastFeedback ?? null,
        },
        usage: usageOf(binding, result.usage),
      };

      const toolCall = result.toolCalls[0];
      if (toolCall === undefined) {
        await service.recordTurn({
          instanceId: target.instanceId,
          participantId: seat.id,
          turnKey,
          callIndex,
          call,
        });
        if (result.finishReason === "length") {
          // The model spent its whole budget thinking and never acted. Asking again would spend
          // the same budget for the same answer, so the match stops where it is.
          await service.pauseForModelFailure({
            instanceId: target.instanceId,
            participantId: seat.id,
            turnKey,
            code: "TOKEN_BUDGET_EXHAUSTED",
            message: "The model ran out of tokens while thinking and never acted",
            attempts: modelAttempts,
          });
          return "failed";
        }
        // It answered in prose: record the call and ask for an action once more.
        if (exhausted(callIndex)) break;
        messages = [
          ...messages,
          { role: "assistant", content: result.content, reasoningContent: result.reasoning },
          { role: "user", content: nextAttempt("你用普通文字回答，没有调用任何工具。") },
        ];
        continue;
      }

      if (!allowed.includes(toolCall.name)) {
        await service.recordTurn({
          instanceId: target.instanceId,
          participantId: seat.id,
          turnKey,
          callIndex,
          call,
        });
        if (exhausted(callIndex)) break;
        messages = [
          ...messages,
          {
            role: "assistant",
            content: result.content,
            toolCalls: [toolCall],
            reasoningContent: result.reasoning,
          },
          {
            role: "tool",
            toolCallId: toolCall.id,
            content: nextAttempt(`「${toolCall.name}」不在本步允许的动作里。`),
          },
        ];
        continue;
      }

      const outcome = await service.recordTurn({
        instanceId: target.instanceId,
        participantId: seat.id,
        turnKey,
        callIndex,
        call,
        action: { type: toolCall.name, payload: parseArguments(toolCall.arguments) },
      });
      if (outcome.accepted) return "acted";

      // The rule refused the action: the call is kept, and the model gets the reason to try again.
      if (exhausted(callIndex)) break;
      messages = [
        ...messages,
        {
          role: "assistant",
          content: result.content,
          toolCalls: [toolCall],
          reasoningContent: result.reasoning,
        },
        {
          role: "tool",
          toolCallId: toolCall.id,
          content: nextAttempt(`动作被拒绝：${outcome.message}`),
        },
      ];
    }

    // Every allowed call was spent without an accepted action: asking again would repeat it.
    await service.pauseForModelFailure({
      instanceId: target.instanceId,
      participantId: seat.id,
      turnKey,
      code: "ITERATION_LIMIT",
      message: `The seat did not produce an accepted action in ${maxCallsPerTurn} calls`,
      attempts: modelAttempts,
    });
    return "failed";
  }

  return {
    async runOnce(input = {}) {
      const limit = input.limit ?? 5;
      const ready = await findReadyAiSeats(db, limit);
      let turns = 0;
      let failures = 0;
      for (const target of ready) {
        try {
          const outcome = await runTurn(target);
          if (outcome === "acted") turns += 1;
          if (outcome === "failed") failures += 1;
        } catch (error) {
          failures += 1;
          // A provider outage must not take the worker down: the seat stays pending and retries.
          logger.info(
            {
              instanceId: target.instanceId,
              participantId: target.participantId,
              code: error instanceof AppError ? error.code : "UNEXPECTED",
              message: error instanceof Error ? error.message : String(error),
            },
            "ai seat turn failed",
          );
        }
      }
      return { turns, failures };
    },
  };
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through: a model may send junk, and the rule will refuse the empty payload.
  }
  return {};
}
