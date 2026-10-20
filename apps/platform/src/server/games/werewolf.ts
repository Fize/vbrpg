import type { GameEvent, GameState, Participant } from "../../shared/index.js";
import { platformEventTypes } from "../../shared/index.js";
import { EngineError, type TransitionResult } from "../game/errors.js";
import { seededIndex } from "../game/seeded.js";
import {
  createBaseState,
  type ActionDefinition,
  type CreateInstanceInput,
  type GameModule,
} from "../game/module.js";
import type { Visibility } from "../game/projector.js";

/**
 * 狼人杀（10 人局，屠边）：3 狼、预言家、女巫、猎人、4 村民。夜里狼人共同选一个人杀、预言家验一个人、
 * 女巫用一瓶药；天亮公布死讯，死者留一句遗言，被狼刀死的猎人可以开枪带走一个人；白天讨论两轮、
 * 全体投票，票高者出局。狼全死好人胜；神职或平民被清空则狼胜。
 *
 * 隐藏信息全部走可见性：夜里被问的是谁（`waiting`）只有该角色看得到；狼人互认靠 `pack`，
 * 预言家的验人结果只有他自己看得到，女巫的药只有她自己看得到，投的票谁都不给看（结算才公开）。
 */

const SEATS = 10;
const DISCUSS_ROUNDS = 2;
const ROLES = {
  werewolf: "werewolf",
  prophet: "prophet",
  witch: "witch",
  hunter: "hunter",
  villager: "villager",
} as const;
type RoleId = (typeof ROLES)[keyof typeof ROLES];

const ROLE_PLAN: readonly RoleId[] = [
  ROLES.werewolf,
  ROLES.werewolf,
  ROLES.werewolf,
  ROLES.prophet,
  ROLES.witch,
  ROLES.hunter,
  ROLES.villager,
  ROLES.villager,
  ROLES.villager,
  ROLES.villager,
];

const STEP_NAMES: Readonly<Record<string, string>> = {
  start: "开局",
  nightWolf: "狼人行动",
  nightProphet: "预言家查验",
  nightWitch: "女巫用药",
  dawn: "天亮",
  discuss: "讨论",
  vote: "投票",
  lastWords: "遗言",
  hunterShoot: "猎人开枪",
  over: "对局结束",
};

const WORD_NAMES: Readonly<Record<string, string>> = {
  role: "身份",
  round: "第几天",
  alive: "在场",
  pack: "你的狼同伴",
  killed: "昨晚被刀的是",
  potions: "你的药",
  checks: "你验过的人",
  deaths: "天亮了",
  votes: "选票",
  tally: "票数",
  eliminated: "出局",
  tie: "平票",
  winner: "胜方",
  scores: "表现",
  seat: "席位",
  spoke: "发言次数",
  votesAgainst: "被投票",
  survivedRounds: "存活天数",
  won: "胜负",
  werewolf: "狼人",
  villager: "好人",
  prophet: "预言家",
  witch: "女巫",
  hunter: "猎人",
  commoner: "村民",
  night: "夜晚",
  day: "白天",
  skipped: "（这轮不说）",
  passed: "（不行动）",
  shot: "（开枪）",
};

/** What a seat was doing when it died. */
type Cause = "killed" | "poisoned" | "voted" | "shot";
type Death = { seat: string; cause: Cause };
type Phase =
  | "nightWolf"
  | "nightProphet"
  | "nightWitch"
  | "discuss"
  | "vote"
  | "lastWords"
  | "hunterShoot"
  | "over";

type WolfVote = { seat: string; target: string };
type Check = { seat: string; role: RoleId };

interface Variables {
  phase: Phase;
  round: number;
  /** Where the death queue goes back to once it is drained. */
  resumeTo: "day" | "night";
  alive: string[];
  pack: string[];
  wolfVotes: WolfVote[];
  killed: string | null;
  saved: string | null;
  poisoned: string | null;
  checks: Check[];
  potions: { heal: boolean; poison: boolean };
  deaths: Death[];
  votes: WolfVote[];
  discussRound: number;
  discussed: string[];
  /** Deaths still to be played out: hunter shots first, then one line each. */
  pending: Death[];
  hunters: string[];
  stats: Record<string, { spoke: number; votesAgainst: number; survived: number }>;
  summary: {
    round: number;
    tally: Record<string, number>;
    eliminated: string | null;
    tie: boolean;
  } | null;
  winner: "werewolf" | "villager" | null;
  scores: Array<{
    seat: string;
    role: RoleId;
    spoke: number;
    votesAgainst: number;
    survived: number;
    won: boolean;
  }> | null;
}

const ACTIONS: readonly ActionDefinition[] = [
  {
    name: "wolfVote",
    label: "选一个人杀",
    description: "和同伴各选一个，票多的人今晚被刀；平票取席位靠前的。",
    args: { target: { description: "要杀的人", kind: "seat" } },
    audience: "seat",
  },
  {
    name: "prophetCheck",
    label: "查验",
    description: "看一个人是好人还是狼人，结果只有你和你出局后留下的话能证明。",
    args: { target: { description: "要查验的人", kind: "seat" } },
    audience: "seat",
  },
  {
    name: "witchHeal",
    label: "用解药救人",
    description: "救下今晚被刀的人；解药只有一瓶。",
    audience: "seat",
  },
  {
    name: "witchPoison",
    label: "用毒药",
    description: "毒死一个人；毒药只有一瓶。",
    args: { target: { description: "要毒的人", kind: "seat" } },
    audience: "seat",
  },
  { name: "witchPass", label: "这晚不用药", description: "把药留到以后。", audience: "seat" },
  {
    name: platformEventTypes.seatMessage,
    label: "发言",
    description: "说给全桌听：讨论时陈述与质疑，轮到你留遗言时就是最后一句。",
    args: { text: { description: "你要说的话" } },
    audience: "room",
  },
  {
    name: "skipDiscussion",
    label: "这轮不说",
    description: "讨论时这一轮不发言。",
    audience: "room",
  },
  {
    name: "vote",
    label: "投票",
    description: "投出你认为最像狼的人；票高者出局，平票则这轮无人出局。",
    args: { target: { description: "要投的人", kind: "seat" } },
    audience: "seat",
  },
  {
    name: "hunterShoot",
    label: "开枪",
    description: "带走一个人；被女巫毒死时不能开枪。",
    args: { target: { description: "要带走的人", kind: "seat" } },
    audience: "room",
  },
  { name: "hunterPass", label: "不开枪", description: "放下枪。", audience: "room" },
];

function variablesOf(state: GameState): Variables {
  return state.variables as unknown as Variables;
}

/** Ties break by seat order, so the same record always resolves the same way. */
function firstBySeat(seats: readonly string[], candidates: readonly string[]): string | null {
  for (const seat of seats) if (candidates.includes(seat)) return seat;
  return null;
}

function seatOf(state: GameState, participantId: string): Participant {
  const seat = state.participants.find((candidate) => candidate.participantId === participantId);
  if (!seat) throw new EngineError("UNKNOWN_SEAT", "That seat is not in this match");
  return seat;
}

function requireAlive(variables: Variables, participantId: string | null): string {
  if (participantId === null)
    throw new EngineError("SEAT_REQUIRED", "This event must come from a seat");
  if (!variables.alive.includes(participantId)) {
    throw new EngineError("SEAT_NOT_ACTIVE", "That seat is no longer in the round");
  }
  return participantId;
}

function requireTarget(
  variables: Variables,
  payload: Record<string, unknown>,
  from: string,
): string {
  const target = String(payload["target"] ?? "");
  if (!variables.alive.includes(target)) {
    throw new EngineError("UNKNOWN_TARGET", "The target is not an active seat");
  }
  if (target === from) throw new EngineError("SELF_TARGET", "A seat cannot pick itself");
  return target;
}

function derived(state: GameState, type: string, payload: Record<string, unknown>): GameEvent {
  const sequence = state.sequence + 1;
  return {
    eventId: `${state.instanceId}:${sequence}:${type}`,
    instanceId: state.instanceId,
    sequence,
    type,
    participantId: null,
    actorUserId: null,
    stepId: state.stepId,
    occurredAtMs: 0,
    idempotencyKey: `${state.instanceId}:${sequence}:${type}`,
    payload,
    usage: null,
  };
}

function waitingFor(
  stepId: string,
  seats: readonly string[],
  actions: readonly string[],
): GameState["waiting"] {
  return { kind: "collectInput", stepId, participantIds: [...seats], actions: [...actions] };
}

function aliveWithRole(state: GameState, roleId: RoleId): string[] {
  const variables = variablesOf(state);
  return variables.alive.filter((seat) => seatOf(state, seat).roleId === roleId);
}

/** 屠边：狼全死好人胜；神职或平民被清空则狼胜。 */
function winnerOf(state: GameState): "werewolf" | "villager" | null {
  const variables = variablesOf(state);
  const wolves = aliveWithRole(state, ROLES.werewolf);
  if (wolves.length === 0) return "villager";
  const godRoles: readonly string[] = [ROLES.prophet, ROLES.witch, ROLES.hunter];
  const gods = variables.alive.filter((seat) =>
    godRoles.includes(seatOf(state, seat).roleId ?? ""),
  );
  const commoners = aliveWithRole(state, ROLES.villager);
  if (gods.length === 0 || commoners.length === 0) return "werewolf";
  return null;
}

function markDead(state: GameState, seat: string): Participant[] {
  return state.participants.map((candidate) =>
    candidate.participantId === seat ? { ...candidate, status: "eliminated" as const } : candidate,
  );
}

function withKill(state: GameState, death: Death): GameState {
  const variables = variablesOf(state);
  const stats = { ...variables.stats };
  const current = stats[death.seat] ?? { spoke: 0, votesAgainst: 0, survived: 0 };
  // "Survived" is the day a seat was still in the round when it ended: the round it died in.
  stats[death.seat] = { ...current, survived: variables.round };
  return {
    ...state,
    participants: markDead(state, death.seat),
    variables: {
      ...state.variables,
      alive: variables.alive.filter((seat) => seat !== death.seat),
      deaths: [...variables.deaths, death],
      stats,
    },
  };
}

function statsOf(variables: Variables) {
  const stats = { ...variables.stats };
  for (const seat of variables.alive) {
    stats[seat] = { ...(stats[seat] ?? { spoke: 0, votesAgainst: 0, survived: 0 }) };
  }
  return stats;
}

function bump(
  variables: Variables,
  seat: string,
  field: "spoke" | "votesAgainst",
): Variables["stats"] {
  const stats = statsOf(variables);
  const current = stats[seat] ?? { spoke: 0, votesAgainst: 0, survived: 0 };
  stats[seat] = { ...current, [field]: current[field] + 1 };
  return stats;
}

/**
 * The death queue: hunters who may shoot go first, then one line each, then the day or the night
 * resumes. Every branch that kills somebody funnels through here so the order never diverges.
 */
function afterDeaths(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  if (variables.hunters.length > 0) {
    const [hunter] = variables.hunters;
    return {
      state: {
        ...state,
        stepId: "hunterShoot",
        waiting: waitingFor("hunterShoot", [hunter as string], ["hunterShoot", "hunterPass"]),
        variables: { ...state.variables, phase: "hunterShoot" },
      },
      events: [],
    };
  }
  if (variables.pending.length > 0) {
    const [next] = variables.pending;
    return {
      state: {
        ...state,
        stepId: "lastWords",
        waiting: waitingFor("lastWords", [(next as Death).seat], [platformEventTypes.seatMessage]),
        // The phase is what the rules read; the step name is what the table reads. They agree.
        variables: { ...state.variables, phase: "lastWords" },
      },
      events: [],
    };
  }

  const winner = winnerOf(state);
  if (winner !== null) return finish(state, winner);

  if (variables.resumeTo === "day") {
    return {
      state: {
        ...state,
        stepId: "discuss",
        waiting: discussWaiting(variables.alive, []),
        variables: { ...state.variables, phase: "discuss", discussRound: 1, discussed: [] },
      },
      events: [],
    };
  }
  return startNight(state, variables.round + 1);
}

function finish(state: GameState, winner: "werewolf" | "villager"): TransitionResult {
  const variables = variablesOf(state);
  const stats = statsOf(variables);
  for (const seat of variables.alive) {
    stats[seat] = { ...(stats[seat] as Variables["stats"][string]), survived: variables.round };
  }
  const winners = new Set(
    state.participants
      .filter((seat) =>
        winner === "werewolf" ? seat.roleId === ROLES.werewolf : seat.roleId !== ROLES.werewolf,
      )
      .map((seat) => seat.participantId),
  );
  return {
    state: {
      ...state,
      status: "completed",
      stepId: "over",
      waiting: null,
      variables: {
        ...state.variables,
        phase: "over",
        winner,
        scores: state.participants
          .slice()
          .sort((left, right) => left.participantId.localeCompare(right.participantId))
          .map((seat) => ({
            seat: seat.participantId,
            role: (seat.roleId ?? ROLES.villager) as RoleId,
            spoke: stats[seat.participantId]?.spoke ?? 0,
            votesAgainst: stats[seat.participantId]?.votesAgainst ?? 0,
            survived: stats[seat.participantId]?.survived ?? 0,
            won: winners.has(seat.participantId),
          })),
      },
    },
    events: [],
  };
}

function startNight(state: GameState, round: number): TransitionResult {
  const variables = variablesOf(state);
  const pack = variables.alive.filter((seat) => seatOf(state, seat).roleId === ROLES.werewolf);
  if (pack.length === 0) return finish(state, "villager");
  return {
    state: {
      ...state,
      stepId: "nightWolf",
      waiting: waitingFor("nightWolf", pack, ["wolfVote"]),
      variables: {
        ...state.variables,
        phase: "nightWolf",
        round,
        alive: variables.alive,
        wolfVotes: [],
        killed: null,
        saved: null,
        poisoned: null,
        votes: [],
        summary: null,
        resumeTo: "day",
      },
    },
    events: [],
  };
}

/** After the wolves: the prophet if alive, otherwise straight to the witch or to the dawn. */
function afterWolfVote(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const prophets = variables.alive.filter((seat) => seatOf(state, seat).roleId === ROLES.prophet);
  if (prophets.length > 0) {
    return {
      state: {
        ...state,
        stepId: "nightProphet",
        waiting: waitingFor("nightProphet", prophets, ["prophetCheck"]),
        variables: { ...state.variables, phase: "nightProphet" },
      },
      events: [],
    };
  }
  return afterProphet(state);
}

function afterProphet(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const witches = variables.alive.filter((seat) => seatOf(state, seat).roleId === ROLES.witch);
  if (witches.length > 0) {
    return {
      state: {
        ...state,
        stepId: "nightWitch",
        waiting: waitingFor("nightWitch", witches, ["witchHeal", "witchPoison", "witchPass"]),
        variables: { ...state.variables, phase: "nightWitch" },
      },
      events: [],
    };
  }
  return breakDawn(state);
}

/** Dawn: what the night did becomes public, and the dead get played out before the day starts. */
function breakDawn(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const deaths: Death[] = [];
  if (variables.killed !== null && variables.killed !== variables.saved) {
    deaths.push({ seat: variables.killed, cause: "killed" });
  }
  if (variables.poisoned !== null) deaths.push({ seat: variables.poisoned, cause: "poisoned" });

  let next = state;
  for (const death of deaths) next = withKill(next, death);
  const hunters = deaths
    .filter((death) => death.cause === "killed")
    .map((death) => death.seat)
    .filter((seat) => seatOf(state, seat).roleId === ROLES.hunter);

  const announced: TransitionResult["state"] = {
    ...next,
    variables: { ...next.variables, pending: deaths, hunters },
  };
  const resolved = afterDeaths(announced);
  return {
    state: resolved.state,
    events: [derived(state, "dawnBroke", { deaths, round: variables.round }), ...resolved.events],
  };
}

function discussWaiting(
  alive: readonly string[],
  discussed: readonly string[],
): GameState["waiting"] {
  const next = alive.find((seat) => !discussed.includes(seat));
  return waitingFor("discuss", next === undefined ? alive : [next], [
    platformEventTypes.seatMessage,
    "skipDiscussion",
  ]);
}

function advanceDiscussion(state: GameState, discussed: string[]): TransitionResult {
  const variables = variablesOf(state);
  const pending = variables.alive.filter((seat) => !discussed.includes(seat));
  if (pending.length > 0) {
    return {
      state: {
        ...state,
        variables: { ...state.variables, discussed },
        waiting: discussWaiting(variables.alive, discussed),
      },
      events: [],
    };
  }
  if (variables.discussRound < DISCUSS_ROUNDS) {
    return {
      state: {
        ...state,
        waiting: discussWaiting(variables.alive, []),
        variables: {
          ...state.variables,
          discussed: [],
          discussRound: variables.discussRound + 1,
        },
      },
      events: [derived(state, "discussRoundEnded", { round: variables.discussRound })],
    };
  }
  return {
    state: {
      ...state,
      stepId: "vote",
      waiting: voteWaiting(variables.alive, []),
      variables: { ...state.variables, phase: "vote", discussed, votes: [] },
    },
    events: [derived(state, "discussionEnded", { rounds: DISCUSS_ROUNDS })],
  };
}

function voteWaiting(alive: readonly string[], votes: readonly WolfVote[]): GameState["waiting"] {
  const voted = votes.map((vote) => vote.seat);
  const next = alive.find((seat) => !voted.includes(seat));
  return waitingFor("vote", next === undefined ? alive : [next], ["vote"]);
}

/** The vote is public in its result and private in its contents: nobody sees the ballots as they land. */
function resolveVote(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const tally: Record<string, number> = {};
  for (const vote of variables.votes) tally[vote.target] = (tally[vote.target] ?? 0) + 1;
  const ranked = Object.entries(tally).sort((left, right) =>
    right[1] === left[1] ? left[0].localeCompare(right[0]) : right[1] - left[1],
  );
  const top = ranked[0];
  const tie = top !== undefined && ranked[1] !== undefined && ranked[1][1] === top[1];
  const eliminated = top === undefined || tie ? null : top[0];
  const summary = { round: variables.round, tally, eliminated, tie };

  const stats = { ...variables.stats };
  for (const seat of Object.keys(tally)) {
    const current = stats[seat] ?? { spoke: 0, votesAgainst: 0, survived: 0 };
    stats[seat] = { ...current, votesAgainst: current.votesAgainst + (tally[seat] ?? 0) };
  }

  if (eliminated === null) {
    // A tie lets nobody out: the table has said what it thinks, and the night comes anyway.
    return {
      state: {
        ...state,
        variables: { ...state.variables, summary, votes: [], stats },
        waiting: null,
      },
      events: [derived(state, "votesRevealed", { round: variables.round, tied: true })],
    };
  }

  const dead: Death = { seat: eliminated, cause: "voted" };
  const killed = withKill({ ...state, variables: { ...state.variables, stats } }, dead);
  const hunters = seatOf(state, eliminated).roleId === ROLES.hunter ? [eliminated] : [];
  const resolved = afterDeaths({
    ...killed,
    variables: {
      ...killed.variables,
      summary,
      votes: [],
      resumeTo: "night",
      pending: [dead],
      hunters,
    },
  });
  return {
    state: resolved.state,
    events: [
      derived(state, "votesRevealed", { round: variables.round, eliminated }),
      ...resolved.events,
    ],
  };
}

export const werewolf: GameModule = {
  id: "werewolf",
  title: "狼人杀",
  version: "1.0.0",
  engineVersion: "core-1",
  minSeats: SEATS,
  maxSeats: SEATS,
  actions: ACTIONS,
  steps: STEP_NAMES,
  words: WORD_NAMES,

  briefing(state: GameState, participantId: string): string {
    const seat = seatOf(state, participantId);
    const role = (seat.roleId ?? ROLES.villager) as RoleId;
    const lines = [
      "你在玩狼人杀，10 人局：3 个狼人，预言家、女巫、猎人各一名，其余是村民。",
      "夜里狼人一起选一个人杀；预言家验一个人；女巫有一瓶解药和一瓶毒药，每晚最多用一瓶。",
      "天亮了公布死讯，死者留一句遗言；被狼刀死的猎人可以开枪带走一个人。",
      "白天讨论两轮，然后每人投一票，票最多的人出局；平票则这轮无人出局。",
      "狼人全部出局则好人胜；神职或村民被清空则狼人胜。",
      role === ROLES.werewolf
        ? "你是狼人：夜里和同伴一起选人，白天把自己伪装成好人。"
        : role === ROLES.prophet
          ? "你是预言家：每夜验一个人，结果只有你知道，要靠发言把人说服。"
          : role === ROLES.witch
            ? "你是女巫：解药能救下今晚被刀的人，毒药能毒死一个人，各自只有一瓶。"
            : role === ROLES.hunter
              ? "你是猎人：被狼刀死或被投票出局时可以开枪带走一个人；被毒死不能开枪。"
              : "你是村民：白天靠发言和投票找出狼人。",
    ];
    return lines.join("\n");
  },

  /** Who may see what: the night belongs to the role being asked, and nothing else is public. */
  visibility(state: GameState): Visibility {
    const variables = variablesOf(state);
    // The night asks one role at a time, so the turn's audience follows whoever is being asked.
    const audience =
      variables.phase === "nightWolf"
        ? { role: ROLES.werewolf }
        : variables.phase === "nightProphet"
          ? { role: ROLES.prophet }
          : variables.phase === "nightWitch"
            ? { role: ROLES.witch }
            : "public";
    const rules: Visibility = {
      waiting: audience,
      round: "public",
      alive: "public",
      deaths: "public",
      summary: "public",
      winner: "public",
      scores: "public",
      pack: { role: "werewolf" },
      checks: { role: "prophet" },
      potions: { role: "witch" },
      killed: { role: "witch" },
    };
    return rules;
  },

  initialState(input: CreateInstanceInput): GameState {
    if (input.participants.length !== SEATS) {
      throw new EngineError("WRONG_SEAT_COUNT", `狼人杀需要正好 ${SEATS} 个席位`);
    }
    const ordered = input.participants
      .map((seat, index) => ({ seat, key: seededIndex(input.randomSeed, `role:${index}`, 10_000) }))
      .sort((left, right) => left.key - right.key)
      .map((entry) => entry.seat);
    const roles = new Map(
      ordered.map((seat, index) => [seat.participantId, ROLE_PLAN[index] as RoleId]),
    );
    const participants = input.participants.map((seat) => ({
      ...seat,
      roleId: roles.get(seat.participantId) as string,
    }));
    const alive = participants.map((seat) => seat.participantId);
    const pack = alive.filter((seat) => roles.get(seat) === ROLES.werewolf);
    const stats: Variables["stats"] = {};
    for (const seat of alive) stats[seat] = { spoke: 0, votesAgainst: 0, survived: 0 };

    const state = createBaseState({ ...input, participants }, {
      phase: "nightWolf",
      round: 1,
      resumeTo: "day",
      alive,
      pack,
      wolfVotes: [],
      killed: null,
      saved: null,
      poisoned: null,
      checks: [],
      potions: { heal: true, poison: true },
      deaths: [],
      votes: [],
      discussRound: 1,
      discussed: [],
      pending: [],
      hunters: [],
      stats,
      summary: null,
      winner: null,
      scores: null,
    } satisfies Variables);
    return {
      ...state,
      status: "waiting",
      stepId: "nightWolf",
      waiting: waitingFor("nightWolf", pack, ["wolfVote"]),
    };
  },

  transition(state: GameState, event): TransitionResult {
    const variables = variablesOf(state);

    switch (event.type) {
      case platformEventTypes.instanceCreated:
        return { state: { ...state, status: "waiting" }, events: [] };

      case "wolfVote": {
        const voter = requireAlive(variables, event.participantId);
        if (!variables.pack.includes(voter)) {
          throw new EngineError("NOT_YOUR_TURN", "Only the wolves pick a victim");
        }
        const target = requireTarget(variables, event.payload, voter);
        const votes = [
          ...variables.wolfVotes.filter((vote) => vote.seat !== voter),
          { seat: voter, target },
        ];
        if (votes.length < variables.pack.filter((seat) => variables.alive.includes(seat)).length) {
          return {
            state: { ...state, variables: { ...state.variables, wolfVotes: votes } },
            events: [],
          };
        }
        // Majority decides; a split night breaks by seat order so the record stays deterministic.
        const tally: Record<string, number> = {};
        for (const vote of votes) tally[vote.target] = (tally[vote.target] ?? 0) + 1;
        const best = Object.entries(tally).sort((left, right) =>
          right[1] === left[1] ? left[0].localeCompare(right[0]) : right[1] - left[1],
        )[0];
        const candidates =
          best === undefined
            ? []
            : Object.entries(tally)
                .filter(([, count]) => count === best[1])
                .map(([seat]) => seat);
        const killed = firstBySeat(variables.alive, candidates);
        const bitten = {
          ...state,
          variables: { ...state.variables, wolfVotes: votes, killed },
        };
        return afterWolfVote(bitten);
      }

      case "prophetCheck": {
        const prophet = requireAlive(variables, event.participantId);
        if (seatOf(state, prophet).roleId !== ROLES.prophet) {
          throw new EngineError("NOT_YOUR_TURN", "Only the prophet checks a seat");
        }
        const target = requireTarget(variables, event.payload, prophet);
        const role = (seatOf(state, target).roleId ?? ROLES.villager) as RoleId;
        return afterProphet({
          ...state,
          variables: {
            ...state.variables,
            checks: [...variables.checks, { seat: target, role }],
          },
        });
      }

      case "witchHeal": {
        const witch = requireAlive(variables, event.participantId);
        if (seatOf(state, witch).roleId !== ROLES.witch) {
          throw new EngineError("NOT_YOUR_TURN", "Only the witch uses the potions");
        }
        if (!variables.potions.heal)
          throw new EngineError("NO_POTION", "The healing potion is gone");
        if (variables.killed === null)
          throw new EngineError("NOBODY_KILLED", "Nobody was killed tonight");
        return breakDawn({
          ...state,
          variables: {
            ...state.variables,
            saved: variables.killed,
            potions: { ...variables.potions, heal: false },
          },
        });
      }

      case "witchPoison": {
        const witch = requireAlive(variables, event.participantId);
        if (seatOf(state, witch).roleId !== ROLES.witch) {
          throw new EngineError("NOT_YOUR_TURN", "Only the witch uses the potions");
        }
        if (!variables.potions.poison) throw new EngineError("NO_POTION", "The poison is gone");
        const target = requireTarget(variables, event.payload, witch);
        return breakDawn({
          ...state,
          variables: {
            ...state.variables,
            poisoned: target,
            potions: { ...variables.potions, poison: false },
          },
        });
      }

      case "witchPass":
        return breakDawn(state);

      case platformEventTypes.seatMessage: {
        const text = String(event.payload["text"] ?? "");
        if (text.trim() === "") throw new EngineError("EMPTY_MESSAGE", "Say something");
        // Last words come from a seat that is already out of the round, so the alive check that
        // guards the discussion cannot apply to the speaker here.
        if (variables.phase === "lastWords") {
          const [waiting] = variables.pending;
          if (event.participantId === null || waiting?.seat !== event.participantId) {
            throw new EngineError("NOT_YOUR_TURN", "Only the seat that died says its last words");
          }
          return afterDeaths({
            ...state,
            variables: {
              ...state.variables,
              stats: bump(variables, event.participantId, "spoke"),
              pending: variables.pending.slice(1),
            },
          });
        }

        const seat = requireAlive(variables, event.participantId);
        const stats = bump(variables, seat, "spoke");
        if (variables.phase === "discuss") {
          if (variables.discussed.includes(seat)) {
            throw new EngineError("ALREADY_DISCUSSED", "That seat already spoke this round");
          }
          return advanceDiscussion({ ...state, variables: { ...state.variables, stats } }, [
            ...variables.discussed,
            seat,
          ]);
        }
        throw new EngineError("NOT_SPEAKING", "There is nothing to say at this point");
      }

      case "skipDiscussion": {
        const seat = requireAlive(variables, event.participantId);
        if (variables.phase !== "discuss")
          throw new EngineError("NOT_DISCUSSING", "Not a discussion round");
        if (variables.discussed.includes(seat)) {
          throw new EngineError("ALREADY_DISCUSSED", "That seat already spoke this round");
        }
        return advanceDiscussion(state, [...variables.discussed, seat]);
      }

      case "vote": {
        const voter = requireAlive(variables, event.participantId);
        if (variables.phase !== "vote") throw new EngineError("NOT_VOTING", "Not the vote yet");
        const target = requireTarget(variables, event.payload, voter);
        if (variables.votes.some((vote) => vote.seat === voter)) {
          throw new EngineError("ALREADY_VOTED", "That seat already voted");
        }
        const votes = [...variables.votes, { seat: voter, target }];
        const pending = variables.alive.filter((seat) => !votes.some((vote) => vote.seat === seat));
        if (pending.length > 0) {
          return {
            state: {
              ...state,
              variables: { ...state.variables, votes },
              waiting: voteWaiting(variables.alive, votes),
            },
            events: [],
          };
        }
        return resolveVote({ ...state, variables: { ...state.variables, votes } });
      }

      case "hunterShoot": {
        const hunter = requireHunter(variables, event.participantId);
        const target = requireTarget(variables, event.payload, hunter);
        const shot = withKill(state, { seat: target, cause: "shot" });
        return afterDeaths({
          ...shot,
          variables: {
            ...shot.variables,
            hunters: variables.hunters.slice(1),
            pending: [...variablesOf(shot).pending, { seat: target, cause: "shot" }],
          },
        });
      }

      case "hunterPass": {
        requireHunter(variables, event.participantId);
        return afterDeaths({
          ...state,
          variables: { ...state.variables, hunters: variables.hunters.slice(1) },
        });
      }

      default:
        // Platform rows that no rule needs to understand are recorded and ignored.
        return { state, events: [] };
    }
  },
} satisfies GameModule;

/**
 * The hunter being asked is already out of the round, so the usual alive check cannot apply to the
 * acting seat: only the head of the queue may shoot, and only once.
 */
function requireHunter(variables: Variables, participantId: string | null): string {
  const hunter = variables.hunters[0];
  if (participantId === null || hunter === undefined || participantId !== hunter) {
    throw new EngineError("NOT_YOUR_TURN", "Only a hunter who may shoot is asked");
  }
  return hunter;
}
