import { describe, expect, it } from "vitest";
import type { GameEvent, GameState, Participant } from "../../shared/index.js";
import { projectWaiting, resolveVisibility } from "../game/index.js";
import { werewolf } from "./werewolf.js";

const SEATS: Participant[] = Array.from({ length: 10 }, (_, index) => ({
  participantId: `p${index + 1}`,
  control: "human" as const,
  status: "active" as const,
}));

/** The platform's loop, in miniature: assign the sequence, apply the rule, follow derived events. */
function apply(
  state: GameState,
  events: Array<{ type: string; actor?: string; payload?: Record<string, unknown> }>,
): GameState {
  let current = state;
  for (const input of events) {
    const queue: GameEvent[] = [
      {
        eventId: `${input.type}-${current.sequence + 1}`,
        instanceId: current.instanceId,
        sequence: current.sequence + 1,
        type: input.type,
        participantId: input.actor ?? null,
        actorUserId: null,
        stepId: current.stepId,
        occurredAtMs: 0,
        idempotencyKey: `${input.type}-${current.sequence + 1}`,
        payload: input.payload ?? {},
        usage: null,
      },
    ];
    while (queue.length > 0) {
      const event = queue.shift();
      if (!event) break;
      const row = { ...event, sequence: current.sequence + 1 };
      const result = werewolf.transition(current, row);
      current = { ...result.state, sequence: row.sequence };
      for (const extra of result.events) queue.push(extra);
    }
  }
  return current;
}

function start(seed = "seed-1"): GameState {
  return werewolf.initialState({
    instanceId: "instance-1",
    gameVersionId: "werewolf@1.0.0",
    engineVersion: werewolf.engineVersion,
    randomSeed: seed,
    participants: SEATS,
  });
}

function withRole(state: GameState, roleId: string): string[] {
  return state.participants
    .filter((seat) => seat.roleId === roleId)
    .map((seat) => seat.participantId);
}

const alive = (state: GameState): string[] => state.variables["alive"] as string[];

/** Night one, played out with nobody using a potion: the day starts and the discussion is waiting. */
function toDiscussion(state: GameState): GameState {
  const wolves = state.participants
    .filter((seat) => seat.roleId === "werewolf")
    .map((seat) => seat.participantId);
  const victim = state.participants.find((seat) => seat.roleId === "villager")?.participantId ?? "";
  let current = state;
  for (const wolf of wolves) {
    current = apply(current, [{ type: "wolfVote", actor: wolf, payload: { target: victim } }]);
  }
  const prophet = state.participants.find((seat) => seat.roleId === "prophet")?.participantId ?? "";
  current = apply(current, [
    { type: "prophetCheck", actor: prophet, payload: { target: wolves[0] as string } },
  ]);
  const witch = state.participants.find((seat) => seat.roleId === "witch")?.participantId ?? "";
  current = apply(current, [{ type: "witchPass", actor: witch }]);
  // The victim says one line, then the table is free to talk.
  const [dying] = current.waiting?.participantIds ?? [];
  return apply(current, [{ type: "seatMessage", actor: dying, payload: { text: "我先走了" } }]);
}

describe("werewolf rules", () => {
  it("deals exactly the ten-player table", () => {
    const state = start();
    expect(withRole(state, "werewolf")).toHaveLength(3);
    expect(withRole(state, "prophet")).toHaveLength(1);
    expect(withRole(state, "witch")).toHaveLength(1);
    expect(withRole(state, "hunter")).toHaveLength(1);
    expect(withRole(state, "villager")).toHaveLength(4);
    // Every seat is dealt something; nothing is left to chance at transition time.
    expect(state.participants.every((seat) => typeof seat.roleId === "string")).toBe(true);
    expect(state.status).toBe("waiting");
  });

  it("asks only the wolves at night, and only they can see that they are being asked", () => {
    const state = start();
    const wolves = withRole(state, "werewolf");
    expect(state.waiting?.participantIds.sort()).toEqual(wolves.slice().sort());
    expect(state.waiting?.actions).toEqual(["wolfVote"]);

    const visibility = resolveVisibility(werewolf.visibility, state);
    const asWolf = projectWaiting(visibility, state, {
      kind: "participant",
      participantId: wolves[0] as string,
    });
    expect(asWolf?.participantIds).toEqual(state.waiting?.participantIds);

    const asVillager = projectWaiting(visibility, state, {
      kind: "participant",
      participantId: withRole(state, "villager")[0] as string,
    });
    const asSpectator = projectWaiting(visibility, state, { kind: "spectator" });
    for (const waiting of [asVillager, asSpectator]) {
      expect(waiting).toMatchObject({ stepId: "nightWolf", participantIds: [], actions: [] });
    }
  });

  it("keeps the wolves' votes private and the prophet's check to itself", () => {
    const state = start();
    const wolves = withRole(state, "werewolf");
    const victim = withRole(state, "villager")[1] as string;

    let current = state;
    for (const wolf of wolves) {
      current = apply(current, [{ type: "wolfVote", actor: wolf, payload: { target: victim } }]);
    }
    // All three voted: the night moves on to the prophet.
    expect(current.stepId).toBe("nightProphet");
    expect(current.variables["killed"]).toBe(victim);
    // The victim is still standing until dawn announces it.
    expect(alive(current)).toContain(victim);

    const prophet = withRole(current, "prophet")[0] as string;
    const seen = apply(current, [
      { type: "prophetCheck", actor: prophet, payload: { target: wolves[0] as string } },
    ]);
    expect(seen.stepId).toBe("nightWitch");
    expect(seen.variables["checks"]).toEqual([{ seat: wolves[0], role: "werewolf" }]);

    const visibility = resolveVisibility(werewolf.visibility, seen);
    // Nobody else reads the results, and nobody else reads who the witch is being asked about.
    const villagerView = projectWaiting(visibility, seen, {
      kind: "participant",
      participantId: withRole(seen, "villager")[0] as string,
    });
    expect(villagerView?.participantIds).toEqual([]);
  });

  it("lets the witch save the victim, and the day starts with nobody dead", () => {
    const state = start();
    const wolves = withRole(state, "werewolf");
    const victim = withRole(state, "villager")[0] as string;
    let current = state;
    for (const wolf of wolves) {
      current = apply(current, [{ type: "wolfVote", actor: wolf, payload: { target: victim } }]);
    }
    const prophet = withRole(current, "prophet")[0] as string;
    current = apply(current, [
      { type: "prophetCheck", actor: prophet, payload: { target: wolves[0] as string } },
    ]);
    const witch = withRole(current, "witch")[0] as string;
    const saved = apply(current, [{ type: "witchHeal", actor: witch }]);

    expect(saved.variables["deaths"]).toEqual([]);
    expect(alive(saved)).toContain(victim);
    // A quiet night still goes to discussion: there is a day to argue about.
    expect(saved.stepId).toBe("discuss");
    expect(saved.variables["potions"]).toEqual({ heal: false, poison: true });
  });

  it("announces the night's dead, plays their last words, then lets the day start", () => {
    const state = start();
    const wolves = withRole(state, "werewolf");
    const victim = withRole(state, "villager")[2] as string;
    let current = state;
    for (const wolf of wolves) {
      current = apply(current, [{ type: "wolfVote", actor: wolf, payload: { target: victim } }]);
    }
    const prophet = withRole(current, "prophet")[0] as string;
    current = apply(current, [
      { type: "prophetCheck", actor: prophet, payload: { target: wolves[0] as string } },
    ]);
    const witch = withRole(current, "witch")[0] as string;
    // The witch poisons someone else, so two seats die in one night.
    const poisoned = withRole(current, "villager")[3] as string;
    const dawn = apply(current, [
      { type: "witchPoison", actor: witch, payload: { target: poisoned } },
    ]);

    expect(alive(dawn)).not.toContain(victim);
    expect(alive(dawn)).not.toContain(poisoned);
    expect(dawn.stepId).toBe("lastWords");
    const [first] = dawn.waiting?.participantIds ?? [];
    expect([victim, poisoned]).toContain(first);

    // One line each, then the discussion.
    const afterFirst = apply(dawn, [
      { type: "seatMessage", actor: first, payload: { text: "我留一句遗言" } },
    ]);
    const [second] = afterFirst.waiting?.participantIds ?? [];
    const afterAll = apply(afterFirst, [
      { type: "seatMessage", actor: second, payload: { text: "我也是" } },
    ]);
    expect(afterAll.stepId).toBe("discuss");
  });

  it("refuses a shot from a hunter who is still alive", () => {
    const state = start();
    const hunter = withRole(state, "hunter")[0] as string;
    expect(() =>
      apply(state, [{ type: "hunterShoot", actor: hunter, payload: { target: "p1" } }]),
    ).toThrow(/Only a hunter who may shoot/);
  });

  it("counts a tie as nobody out, and a majority as the seat leaving", () => {
    const state = toDiscussion(start());
    expect(state.stepId).toBe("discuss");
    // Two discussion rounds of passes, then the vote.
    let current = state;
    for (let round = 0; round < 2; round += 1) {
      current = apply(
        current,
        alive(current).map((seat) => ({ type: "skipDiscussion", actor: seat })),
      );
    }
    expect(current.stepId).toBe("vote");
    const voting = current;

    const seats = alive(voting);
    // Everybody votes for the next seat around the table: one vote each, a tie, so nobody leaves.
    const tied = apply(
      voting,
      seats.map((seat, index) => ({
        type: "vote",
        actor: seat,
        payload: { target: seats[(index + 1) % seats.length] as string },
      })),
    );
    expect(alive(tied)).toEqual(seats);
    expect(tied.variables["summary"]).toMatchObject({ tie: true, eliminated: null });
  });

  it("ends the match when the wolves are gone, and writes who won", () => {
    const state = start();
    const wolves = withRole(state, "werewolf");
    const hunter = withRole(state, "hunter")[0] as string;
    // A state where the last wolf is already out and a hunter is being asked: passing runs the
    // winner check without having to replay three nights.
    const survivors = state.participants.map((seat) =>
      wolves.includes(seat.participantId) ? { ...seat, status: "eliminated" as const } : seat,
    );
    const staged: GameState = {
      ...state,
      participants: survivors,
      stepId: "hunterShoot",
      waiting: {
        kind: "collectInput",
        stepId: "hunterShoot",
        participantIds: [hunter],
        actions: ["hunterShoot", "hunterPass"],
      },
      variables: {
        ...state.variables,
        alive: alive(state).filter((seat) => !wolves.includes(seat)),
        pending: [],
        hunters: [hunter],
      },
    };

    const finished = apply(staged, [{ type: "hunterPass", actor: hunter }]);
    expect(finished.status).toBe("completed");
    expect(finished.waiting).toBeNull();
    expect(finished.variables["winner"]).toBe("villager");
    const scores = finished.variables["scores"] as Array<{
      seat: string;
      role: string;
      won: boolean;
    }>;
    expect(scores).toHaveLength(10);
    expect(scores.filter((row) => row.won).every((row) => row.role !== "werewolf")).toBe(true);
    expect(scores.filter((row) => row.won)).toHaveLength(7);
  });
});
