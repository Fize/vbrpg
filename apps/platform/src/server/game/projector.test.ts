import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import type { GameState } from "../../shared/index.js";
import {
  parseVisibilityRule,
  projectPlayerView,
  projectWaiting,
  type Viewer,
} from "./projector.js";

const HIDDEN_VALUE = "do-not-leak";

const defaultVisibility = {
  dayNumber: "public",
  wolfTeam: { role: "werewolf" },
  seerResult: { participant: "p3" },
};

function visibility(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...defaultVisibility, ...overrides };
}

function state(overrides: Partial<GameState> = {}): GameState {
  return {
    instanceId: "instance-1",
    gameVersionId: "version-1",
    engineVersion: "native-test",
    sequence: 3,
    status: "waiting",
    stepId: "ask",
    variables: {
      dayNumber: 2,
      wolfTeam: ["p1"],
      seerResult: "p1 is a werewolf",
      hiddenSeed: HIDDEN_VALUE,
    },
    participants: [
      { participantId: "p1", actorId: "u1", roleId: "werewolf", control: "ai", status: "active" },
      {
        participantId: "p2",
        actorId: "u2",
        roleId: "villager",
        control: "human",
        status: "active",
      },
      { participantId: "p3", actorId: "u3", roleId: "seer", control: "human", status: "active" },
    ],
    waiting: {
      kind: "playerInput",
      stepId: "ask",
      participantIds: ["p2"],
      actions: ["answer"],
      deadlineMs: undefined,
    },
    randomSeed: "seed-1",
    ...overrides,
  };
}

const werewolf: Viewer = { kind: "participant", participantId: "p1" };
const villager: Viewer = { kind: "participant", participantId: "p2" };
const seer: Viewer = { kind: "participant", participantId: "p3" };
const spectator: Viewer = { kind: "spectator" };
const allViewers = [werewolf, villager, seer, spectator];

describe("player view projection", () => {
  it("shows the same public state to every viewer", () => {
    const views = allViewers.map((viewer) => projectPlayerView(visibility(), state(), viewer));

    for (const view of views) {
      assert.deepEqual(view.publicState, { dayNumber: 2 });
    }
  });

  it("keeps role secrets in the private bucket of the matching role only", () => {
    const wolfView = projectPlayerView(visibility(), state(), werewolf);
    const seerView = projectPlayerView(visibility(), state(), seer);
    const villagerView = projectPlayerView(visibility(), state(), villager);

    assert.deepEqual(wolfView.privateState, { wolfTeam: ["p1"] });
    assert.deepEqual(seerView.privateState, { seerResult: "p1 is a werewolf" });
    assert.deepEqual(villagerView.privateState, {});
  });

  it("never projects a variable the definition does not declare", () => {
    for (const viewer of allViewers) {
      const view = projectPlayerView(visibility(), state(), viewer);
      assert.ok(!("hiddenSeed" in view.publicState));
      assert.ok(!("hiddenSeed" in view.privateState));
      assert.ok(!JSON.stringify(view).includes(HIDDEN_VALUE));
    }
  });

  it("gives a spectator public state only", () => {
    const view = projectPlayerView(visibility(), state(), spectator);

    assert.deepEqual(view.privateState, {});
    assert.deepEqual(view.availableActions, []);
    assert.equal(view.instanceId, "instance-1");
    assert.equal(view.sequence, 3);
    assert.equal(view.roleId, undefined, "a watcher was dealt no role");
  });

  it("deals a seat its own role, whatever the visibility map says", () => {
    const view = projectPlayerView(visibility(), state(), {
      kind: "participant",
      participantId: "p2",
    });

    assert.equal(view.roleId, "villager");
  });

  it("rejects a viewer that is not part of the instance", () => {
    expect(() =>
      projectPlayerView(visibility(), state(), { kind: "participant", participantId: "p9" }),
    ).toThrowError(/not part of the instance/);
  });

  it("only offers an action to the participant whose turn it is", () => {
    const waitingOnVillager = state();
    assert.deepEqual(
      projectPlayerView(visibility(), waitingOnVillager, villager).availableActions,
      [{ actionId: "answer", input: { participantId: "p2" } }],
    );
    assert.deepEqual(
      projectPlayerView(visibility(), waitingOnVillager, werewolf).availableActions,
      [],
    );

    const waitingOnEveryone = state({
      waiting: {
        kind: "collectInput",
        stepId: "ask",
        participantIds: [],
        actions: ["answer"],
        deadlineMs: undefined,
      },
    });
    assert.equal(
      projectPlayerView(visibility(), waitingOnEveryone, werewolf).availableActions.length,
      1,
    );
    assert.deepEqual(
      projectPlayerView(visibility(), waitingOnEveryone, spectator).availableActions,
      [],
    );
  });

  it("does not offer actions while nobody is being waited on", () => {
    const running = state({ status: "running", waiting: null });

    assert.deepEqual(projectPlayerView(visibility(), running, villager).availableActions, []);
  });

  it("refuses to guess at an unparseable rule", () => {
    const bad = [
      {},
      { role: "" },
      { roleId: "werewolf" },
      { role: "werewolf", extra: 1 },
      "private",
      42,
      [],
    ];

    for (const rule of bad) {
      expect(() => parseVisibilityRule("secret", rule)).toThrowError(
        /Visibility rule for "secret"/,
      );
      expect(() => projectPlayerView(visibility({ secret: rule }), state(), werewolf)).toThrow();
    }
  });
});

describe("the waiting point", () => {
  const base = {
    instanceId: "instance-1",
    gameVersionId: "werewolf@1.0.0",
    engineVersion: "core-1",
    status: "waiting" as const,
    sequence: 3,
    stepId: "night",
    variables: {},
    randomSeed: "seed-1",
    participants: [
      {
        participantId: "p1",
        control: "human" as const,
        status: "active" as const,
        roleId: "werewolf",
      },
      {
        participantId: "p2",
        control: "human" as const,
        status: "active" as const,
        roleId: "villager",
      },
    ],
  };

  it("is public by default, and says so without the game asking", () => {
    const state = {
      ...base,
      waiting: {
        kind: "collectInput" as const,
        stepId: "night",
        participantIds: ["p1"],
        actions: ["nightKill"],
      },
    };
    // No rule for `waiting`: everybody sees who is being asked, which is what undercover relies on.
    expect(projectWaiting({}, state, { kind: "spectator" })?.participantIds).toEqual(["p1"]);
    expect(
      projectWaiting({}, state, { kind: "participant", participantId: "p2" })?.participantIds,
    ).toEqual(["p1"]);
  });

  it("hides who is asked when the game says the turn belongs to a role", () => {
    const state = {
      ...base,
      waiting: {
        kind: "collectInput" as const,
        stepId: "night",
        participantIds: ["p1"],
        actions: ["nightKill"],
      },
    };
    const visibility = { waiting: { role: "werewolf" } };

    // The wolf sees the turn it owes; the villager and the audience see only that it is night.
    expect(
      projectWaiting(visibility, state, { kind: "participant", participantId: "p1" }),
    ).toMatchObject({ participantIds: ["p1"], actions: ["nightKill"] });
    for (const viewer of [
      { kind: "participant" as const, participantId: "p2" },
      { kind: "spectator" as const },
    ]) {
      const waiting = projectWaiting(visibility, state, viewer);
      expect(waiting).toMatchObject({ stepId: "night", participantIds: [], actions: [] });
    }
  });
});
