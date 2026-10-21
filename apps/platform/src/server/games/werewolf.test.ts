import { describe, expect, it } from "vitest";
import type { GameEvent, GameState, Participant } from "../../shared/index.js";
import { projectWaiting, resolveVisibility } from "../game/index.js";
import { werewolf } from "./werewolf.js";

const SEATS: Participant[] = Array.from({ length: 10 }, (_, index) => ({
  participantId: `p${index + 1}`,
  control: "human" as const,
  status: "active" as const,
  seat: index + 1,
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

const byRole = (state: GameState, roleId: string): string[] =>
  state.participants.filter((seat) => seat.roleId === roleId).map((seat) => seat.participantId);
const alive = (state: GameState): string[] => state.variables["alive"] as string[];

/** A seat the pack may name: the old rules never let wolves kill one of their own. */
function goodSeat(state: GameState, index = 0): string {
  const good = state.participants
    .filter((seat) => seat.roleId !== "werewolf")
    .map((seat) => seat.participantId);
  return good[index] as string;
}

/** Night one up to the witch, with the pack naming `victim`. */
function toWitch(state: GameState, victim: string): GameState {
  const wolves = byRole(state, "werewolf");
  let current = state;
  // The pack speaks in seat order, one wolf at a time, then the decider names the victim.
  for (const wolf of wolves) {
    current = apply(current, [
      { type: "wolfOpinion", actor: wolf, payload: { target: victim, opinion: "我看他像神" } },
    ]);
  }
  current = apply(current, [
    { type: "wolfKill", actor: wolves[0] as string, payload: { target: victim } },
  ]);
  const prophet = byRole(current, "prophet")[0] as string;
  return apply(current, [
    { type: "prophetCheck", actor: prophet, payload: { target: wolves[0] as string } },
  ]);
}

describe("werewolf rules (old rules, unchanged)", () => {
  it("deals the ten-player table", () => {
    const state = start();
    expect(byRole(state, "werewolf")).toHaveLength(3);
    expect(byRole(state, "prophet")).toHaveLength(1);
    expect(byRole(state, "witch")).toHaveLength(1);
    expect(byRole(state, "hunter")).toHaveLength(1);
    expect(byRole(state, "villager")).toHaveLength(4);
    expect(state.participants.every((seat) => typeof seat.roleId === "string")).toBe(true);
  });

  it("takes the pack's opinions in seat order, one wolf at a time", () => {
    const state = start();
    const wolves = byRole(state, "werewolf");
    let current = state;
    for (const [index, wolf] of wolves.entries()) {
      // Only the next wolf in seat order is asked.
      expect(current.waiting?.participantIds).toEqual([wolf]);
      expect(current.waiting?.actions).toContain("wolfOpinion");
      current = apply(current, [
        {
          type: "wolfOpinion",
          actor: wolf,
          payload: { target: goodSeat(state), opinion: `第 ${index} 个` },
        },
      ]);
    }
    // With every opinion in, the decider (the first human wolf) names the victim alone.
    expect(current.stepId).toBe("nightWolfKill");
    expect(current.waiting?.participantIds).toEqual([wolves[0]]);
    expect(current.variables["opinions"]).toHaveLength(3);
  });

  it("keeps the pack's opinions and the prophet's result to the roles that own them", () => {
    const state = toWitch(start(), goodSeat(start()));
    const visibility = resolveVisibility(werewolf.visibility, state);
    const wolves = byRole(state, "werewolf");
    const villager = byRole(state, "villager")[0] as string;

    // At the witch step even the wolves see nothing of who is being asked.
    expect(projectWaiting(visibility, state, { kind: "spectator" })?.participantIds).toEqual([]);
    expect(
      projectWaiting(visibility, state, { kind: "participant", participantId: villager })
        ?.participantIds,
    ).toEqual([]);
    const witch = byRole(state, "witch")[0] as string;
    expect(
      projectWaiting(visibility, state, { kind: "participant", participantId: witch })
        ?.participantIds,
    ).toEqual([witch]);

    // `opinions` and `checks` are gated on the role, not the seat.
    const asWolf = projectWaiting(resolveVisibility(werewolf.visibility, start()), start(), {
      kind: "participant",
      participantId: wolves[0] as string,
    });
    expect(asWolf?.participantIds).toEqual([wolves[0]]);
    expect(state.variables["checks"]).toEqual([{ seat: wolves[0], role: "werewolf" }]);
  });

  it("lets the witch use both potions in one night", () => {
    const state = toWitch(start(), goodSeat(start()));
    const witch = byRole(state, "witch")[0] as string;
    // Save the victim, then poison someone else, then finish the night.
    let current = apply(state, [{ type: "witchHeal", actor: witch }]);
    expect(current.stepId).toBe("nightWitch");
    expect(current.variables["saved"]).toBe(goodSeat(start()));
    expect(current.variables["potions"]).toEqual({ antidote: false, poison: true });

    const other = goodSeat(start(), 1);
    current = apply(current, [{ type: "witchPoison", actor: witch, payload: { target: other } }]);
    expect(current.variables["poisoned"]).toBe(other);
    expect(current.variables["potions"]).toEqual({ antidote: false, poison: false });

    const dawn = apply(current, [{ type: "witchDone", actor: witch }]);
    expect(dawn.stepId).toBe("dayDiscuss");
    // The saved seat lives; the poisoned one does not.
    expect(alive(dawn)).toContain("p1");
    expect(alive(dawn)).not.toContain(other);
  });

  it("lets a human timeout-free day run in seat order, one line each", () => {
    const state = toWitch(start(), goodSeat(start()));
    const witch = byRole(state, "witch")[0] as string;
    const poisonTarget = goodSeat(start(), 1);
    const dawn = apply(state, [
      { type: "witchPoison", actor: witch, payload: { target: poisonTarget } },
      { type: "witchDone", actor: witch },
    ]);
    expect(dawn.stepId).toBe("dayDiscuss");
    // Day one starts at seat 1, and the seat being asked is only one at a time.
    expect(dawn.waiting?.participantIds).toEqual([alive(dawn)[0]]);

    let current = dawn;
    for (const seat of alive(dawn)) {
      expect(current.waiting?.participantIds).toEqual([seat]);
      current = apply(current, [
        { type: "seatMessage", actor: seat, payload: { text: `${seat} 说` } },
      ]);
    }
    expect(current.stepId).toBe("dayVote");
    expect(current.variables["votes"]).toEqual([]);
  });

  it("counts a tie as nobody out, and goes on to the night", () => {
    let state = toWitch(start(), goodSeat(start()));
    const witch = byRole(state, "witch")[0] as string;
    state = apply(state, [{ type: "witchDone", actor: witch }]);
    // The victim of the night is already out; the rest speak, then vote around the table.
    for (const seat of [...alive(state)]) {
      state = apply(state, [{ type: "seatMessage", actor: seat, payload: { text: "说一句" } }]);
    }
    const voters = alive(state);
    state = apply(
      state,
      voters.map((seat, index) => ({
        type: "vote",
        actor: seat,
        payload: { target: voters[(index + 1) % voters.length] as string },
      })),
    );
    expect(state.variables["summary"]).toMatchObject({ tie: true, eliminated: null });
    expect(alive(state)).toEqual(voters);
    // Nobody out means no last words: the night comes straight away.
    expect(state.stepId).toBe("nightWolfOpinion");
    expect(state.variables["day"]).toBe(2);
  });

  it("gives last words to the voted-out seat, and lets a voted-out hunter shoot", () => {
    let state = toWitch(start(), goodSeat(start()));
    const witch = byRole(state, "witch")[0] as string;
    state = apply(state, [{ type: "witchDone", actor: witch }]);
    for (const seat of [...alive(state)]) {
      state = apply(state, [{ type: "seatMessage", actor: seat, payload: { text: "说一句" } }]);
    }

    const hunter = byRole(state, "hunter")[0] as string;
    const voters = alive(state);
    const target = voters.find((seat) => seat !== hunter) as string;
    // Everyone but the hunter votes for the hunter, so the hunter leaves.
    state = apply(
      state,
      voters
        .filter((seat) => seat !== hunter)
        .map((seat) => ({ type: "vote", actor: seat, payload: { target: hunter } }))
        .concat([{ type: "vote", actor: hunter, payload: { target } }]),
    );

    expect(state.stepId).toBe("lastWords");
    expect(state.waiting?.participantIds).toEqual([hunter]);
    // The hunter says one line, then the gun comes out.
    state = apply(state, [{ type: "seatMessage", actor: hunter, payload: { text: "我是猎人" } }]);
    expect(state.stepId).toBe("hunterShoot");
    expect(state.waiting?.participantIds).toEqual([hunter]);

    const victim = alive(state)[0] as string;
    state = apply(state, [{ type: "hunterShoot", actor: hunter, payload: { target: victim } }]);
    expect(alive(state)).not.toContain(victim);
    expect(state.variables["deaths"]).toContainEqual({ seat: victim, cause: "shot" });
  });

  it("does not let a hunter who died at night shoot, and gives night deaths no last words", () => {
    // The pack kills the hunter on the first night; the day starts with them already gone.
    const state = start();
    const hunter = byRole(state, "hunter")[0] as string;
    let current = toWitch(state, hunter);
    const witch = byRole(current, "witch")[0] as string;
    current = apply(current, [{ type: "witchDone", actor: witch }]);
    expect(current.stepId).toBe("dayDiscuss");
    expect(alive(current)).not.toContain(hunter);
    expect(current.variables["lastWordsSeat"]).toBeNull();
  });

  it("ends the match when the wolves outnumber the good seats (屠城)", () => {
    const state = start();
    const wolves = byRole(state, "werewolf");
    const good = state.participants
      .filter((seat) => seat.roleId !== "werewolf")
      .map((seat) => seat.participantId);
    // Three wolves against three good seats: the vote is the moment the old engine checks.
    const staged: GameState = {
      ...state,
      participants: state.participants.map((seat) =>
        good.slice(3).includes(seat.participantId)
          ? { ...seat, status: "eliminated" as const }
          : seat,
      ),
      stepId: "dayVote",
      waiting: waitingForTest([wolves[0] as string]),
      variables: {
        ...state.variables,
        alive: [...wolves, ...good.slice(0, 3)],
        day: 3,
        phase: "dayVote",
        votes: [],
      },
    };

    let current = staged;
    const voters = alive(staged);
    for (const [index, seat] of voters.entries()) {
      current = apply(current, [
        {
          type: "vote",
          actor: seat,
          payload: { target: voters[(index + 1) % voters.length] as string },
        },
      ]);
    }

    expect(current.status).toBe("completed");
    expect(current.variables["winner"]).toBe("werewolf");
    const scores = current.variables["scores"] as Array<{ role: string; won: boolean }>;
    expect(scores.filter((row) => row.won).every((row) => row.role === "werewolf")).toBe(true);
  });
});

function waitingForTest(seats: string[]): GameState["waiting"] {
  return { kind: "collectInput", stepId: "dayVote", participantIds: seats, actions: ["vote"] };
}
