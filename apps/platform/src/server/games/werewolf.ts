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
 * 狼人杀（10 人局）。规则照搬旧版实现（`backend/src/games/werewolf/`），不做改良：
 *
 * 夜：狼人按席位顺序各说一句意见（同伴看得到已说的），再由**决定者**终裁（有真人狼则第一个真人狼，
 * 否则席位最靠前的狼）；预言家验一个人；女巫**一晚可以同时用解药和毒药**（各一瓶，解药能救自己，
 * 毒药不能毒自己）。天亮公布死讯。
 * 昼：按席位顺序每人说一次（第一天从 1 号开始，之后从上一个死者的下一席开始），然后全体投票，
 * 票最多者出局，平票无人出局。出局者留遗言；**只有被投票出局的猎人**能开枪（被毒死不能）。
 * 胜负：狼全死好人胜；**狼数 ≥ 存活好人数**狼胜（屠城）。
 *
 * 与旧版唯一的不同是平台强加的：人类的「没动作」由平台的 10 分钟时限与托管征询处理，
 * 不是旧版那种 30 秒后 AI 兜底。
 */

const SEATS = 10;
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
  nightWolfOpinion: "狼人商量",
  nightWolfKill: "狼人下刀",
  nightSeer: "预言家查验",
  nightWitch: "女巫用药",
  dayDiscuss: "白天的发言",
  dayVote: "投票",
  lastWords: "遗言",
  hunterShoot: "猎人开枪",
  over: "对局结束",
};

const WORD_NAMES: Readonly<Record<string, string>> = {
  role: "身份",
  day: "第几天",
  alive: "在场",
  pack: "你的狼同伴",
  opinions: "狼队的意见",
  knifeTarget: "今晚的刀口",
  killed: "被狼刀",
  poisoned: "被毒杀",
  voted: "被票出",
  shot: "被开枪带走",
  summary: "这一天",
  target: "目标",
  opinion: "理由",
  potions: "你的药",
  antidote: "解药",
  poison: "毒药",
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
  survived: "存活天数",
  won: "胜负",
  werewolf: "狼人",
  villager: "好人",
  prophet: "预言家",
  witch: "女巫",
  hunter: "猎人",
  commoner: "村民",
  phase: "阶段",
};

type Cause = "killed" | "poisoned" | "voted" | "shot";
type Death = { seat: string; cause: Cause };
type Phase =
  | "nightWolfOpinion"
  | "nightWolfKill"
  | "nightSeer"
  | "nightWitch"
  | "dayDiscuss"
  | "dayVote"
  | "lastWords"
  | "hunterShoot"
  | "over";

type Opinion = { seat: string; target: string; opinion: string };
type Ballot = { seat: string; target: string };
type Check = { seat: string; role: RoleId };

interface Variables {
  phase: Phase;
  day: number;
  alive: string[];
  pack: string[];
  opinions: Opinion[];
  knifeTarget: string | null;
  saved: string | null;
  poisoned: string | null;
  checks: Check[];
  potions: { antidote: boolean; poison: boolean };
  deaths: Death[];
  votes: Ballot[];
  spoke: string[];
  lastWordsSeat: string | null;
  hunter: string | null;
  stats: Record<string, { spoke: number; votesAgainst: number; survived: number }>;
  summary: {
    day: number;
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
    name: "wolfOpinion",
    label: "说一句意见",
    description: "和同伴商量今晚杀谁：说一个人，再补一句理由，后面的狼看得到你已经说的。",
    args: {
      target: { description: "你建议杀谁", kind: "seat" },
      opinion: { description: "你的理由" },
    },
    audience: "seat",
  },
  {
    name: "wolfKill",
    label: "定下今晚杀谁",
    description: "你是这只狼队的决定者：按同伴的意见定一个人。",
    args: { target: { description: "今晚杀谁", kind: "seat" } },
    audience: "seat",
  },
  {
    name: "wolfChat",
    label: "和同伴说句话",
    description: "夜里的狼队频道，只有狼看得到，不会记进白天的发言。",
    args: { text: { description: "你要说的话" } },
    audience: "seat",
  },
  {
    name: "prophetCheck",
    label: "查验",
    description: "看一个人是好人还是狼人；结果只有你知道。",
    args: { target: { description: "要查验的人", kind: "seat" } },
    audience: "seat",
  },
  {
    name: "witchHeal",
    label: "用解药救人",
    description: "救下今晚被刀的人（也可以是自己）；解药只有一瓶，一晚可以和毒药一起用。",
    audience: "seat",
  },
  {
    name: "witchPoison",
    label: "用毒药",
    description: "毒死一个人；毒药只有一瓶。",
    args: { target: { description: "要毒的人", kind: "seat" } },
    audience: "seat",
  },
  { name: "witchDone", label: "这晚就这样", description: "不再用药，进入天亮。", audience: "seat" },
  {
    name: platformEventTypes.seatMessage,
    label: "发言",
    description: "按顺序说一句；轮到你留遗言时，这就是最后一句。",
    args: { text: { description: "你要说的话" } },
    audience: "room",
  },
  {
    name: "vote",
    label: "投票",
    description: "投出你认为最像狼的人；票最多者出局，平票则无人出局。",
    args: { target: { description: "要投的人", kind: "seat" } },
    audience: "seat",
  },
  {
    name: "hunterShoot",
    label: "开枪",
    description: "带走一个人。",
    args: { target: { description: "要带走的人", kind: "seat" } },
    audience: "room",
  },
  { name: "hunterPass", label: "不开枪", description: "放下枪。", audience: "room" },
];

function variablesOf(state: GameState): Variables {
  return state.variables as unknown as Variables;
}

function seatOf(state: GameState, participantId: string): Participant {
  const seat = state.participants.find((candidate) => candidate.participantId === participantId);
  if (!seat) throw new EngineError("UNKNOWN_SEAT", "That seat is not in this match");
  return seat;
}

function roleOf(state: GameState, participantId: string): RoleId {
  return (seatOf(state, participantId).roleId ?? ROLES.villager) as RoleId;
}

function requireAlive(variables: Variables, participantId: string | null): string {
  if (participantId === null) {
    throw new EngineError("SEAT_REQUIRED", "This event must come from a seat");
  }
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

/** The pack may only name a good seat: the old rules never let wolves kill their own. */
function requireGoodTarget(
  state: GameState,
  variables: Variables,
  payload: Record<string, unknown>,
): string {
  const target = String(payload["target"] ?? "");
  if (!variables.alive.includes(target)) {
    throw new EngineError("UNKNOWN_TARGET", "The target is not an active seat");
  }
  if (roleOf(state, target) === ROLES.werewolf) {
    throw new EngineError("TEAMMATE_TARGET", "The pack cannot kill one of its own");
  }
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

function seating(state: GameState): Array<{ seat: number; participantId: string }> {
  return state.participants
    .map((participant) => ({
      seat: participant.seat ?? 0,
      participantId: participant.participantId,
    }))
    .sort((left, right) => left.seat - right.seat);
}

/** Seat order starting after `afterSeat`, as the old engine walks the table. */
function clockwise(state: GameState, afterSeat: number, alive: readonly string[]): string[] {
  const order: string[] = [];
  for (let step = 1; step <= SEATS; step += 1) {
    const seat = ((afterSeat - 1 + step) % SEATS) + 1;
    const found = seating(state).find((row) => row.seat === seat);
    if (found !== undefined && alive.includes(found.participantId)) order.push(found.participantId);
  }
  return order;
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
  stats[death.seat] = { ...current, survived: variables.day };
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

function bumpSpoke(variables: Variables, seat: string): Variables["stats"] {
  const stats = { ...variables.stats };
  const current = stats[seat] ?? { spoke: 0, votesAgainst: 0, survived: 0 };
  stats[seat] = { ...current, spoke: current.spoke + 1 };
  return stats;
}

/** 屠城：狼全死好人胜；狼数 ≥ 存活好人数，狼胜。 */
function winnerOf(state: GameState): "werewolf" | "villager" | null {
  const variables = variablesOf(state);
  const wolves = variables.alive.filter((seat) => roleOf(state, seat) === ROLES.werewolf);
  const good = variables.alive.filter((seat) => roleOf(state, seat) !== ROLES.werewolf);
  if (wolves.length === 0) return "villager";
  if (wolves.length >= good.length) return "werewolf";
  return null;
}

function finish(state: GameState, winner: "werewolf" | "villager"): TransitionResult {
  const variables = variablesOf(state);
  const stats = { ...variables.stats };
  for (const seat of variables.alive) {
    const current = stats[seat] ?? { spoke: 0, votesAgainst: 0, survived: 0 };
    stats[seat] = { ...current, survived: variables.day };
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
        scores: seating(state).map(({ participantId }) => ({
          seat: participantId,
          role: roleOf(state, participantId),
          spoke: stats[participantId]?.spoke ?? 0,
          votesAgainst: stats[participantId]?.votesAgainst ?? 0,
          survived: stats[participantId]?.survived ?? 0,
          won: winners.has(participantId),
        })),
      },
    },
    events: [],
  };
}

function startNight(state: GameState, day: number): TransitionResult {
  const variables = variablesOf(state);
  const pack = variables.alive.filter((seat) => roleOf(state, seat) === ROLES.werewolf);
  if (pack.length === 0) return finish(state, "villager");
  return {
    state: {
      ...state,
      stepId: "nightWolfOpinion",
      waiting: waitingFor(
        "nightWolfOpinion",
        [firstSilentWolf(state, [], pack)],
        ["wolfOpinion", "wolfChat"],
      ),
      variables: {
        ...state.variables,
        phase: "nightWolfOpinion",
        day,
        opinions: [],
        knifeTarget: null,
        saved: null,
        poisoned: null,
        votes: [],
        spoke: [],
        lastWordsSeat: null,
        hunter: null,
      },
    },
    events: [],
  };
}

function firstSilentWolf(state: GameState, opinions: Opinion[], pack: readonly string[]): string {
  const spoken = opinions.map((opinion) => opinion.seat);
  const inSeatOrder = seating(state)
    .map((row) => row.participantId)
    .filter((seat) => pack.includes(seat));
  return inSeatOrder.find((seat) => !spoken.includes(seat)) ?? (pack[0] as string);
}

/** The decider: the first human wolf if the pack has one, otherwise the seat closest to seat 1. */
function deciderOf(state: GameState, pack: readonly string[]): string {
  const inSeatOrder = seating(state)
    .map((row) => row.participantId)
    .filter((seat) => pack.includes(seat));
  return (
    inSeatOrder.find((seat) => seatOf(state, seat).control === "human") ??
    (inSeatOrder[0] as string)
  );
}

function toWolfKill(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const decider = deciderOf(
    state,
    variables.pack.filter((seat) => variables.alive.includes(seat)),
  );
  return {
    state: {
      ...state,
      stepId: "nightWolfKill",
      waiting: waitingFor("nightWolfKill", [decider], ["wolfKill", "wolfChat"]),
      variables: { ...state.variables, phase: "nightWolfKill" },
    },
    events: [],
  };
}

function afterKill(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const prophets = variables.alive.filter((seat) => roleOf(state, seat) === ROLES.prophet);
  if (prophets.length === 0) return afterSeer(state);
  return {
    state: {
      ...state,
      stepId: "nightSeer",
      waiting: waitingFor("nightSeer", prophets, ["prophetCheck"]),
      variables: { ...state.variables, phase: "nightSeer" },
    },
    events: [],
  };
}

function afterSeer(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const witches = variables.alive.filter((seat) => roleOf(state, seat) === ROLES.witch);
  if (witches.length === 0) return breakDawn(state);
  const witch = witches[0] as string;
  const actions: string[] = [];
  if (variables.potions.antidote && variables.knifeTarget !== null) actions.push("witchHeal");
  if (variables.potions.poison) actions.push("witchPoison");
  actions.push("witchDone");
  return {
    state: {
      ...state,
      stepId: "nightWitch",
      waiting: waitingFor("nightWitch", [witch], actions),
      variables: { ...state.variables, phase: "nightWitch" },
    },
    events: [],
  };
}

/** Dawn only announces: the old engine checks the winner after the day's vote, not here. */
function breakDawn(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const deaths: Death[] = [];
  if (variables.knifeTarget !== null && variables.knifeTarget !== variables.saved) {
    deaths.push({ seat: variables.knifeTarget, cause: "killed" });
  }
  if (variables.poisoned !== null) deaths.push({ seat: variables.poisoned, cause: "poisoned" });

  let next = state;
  for (const death of deaths) next = withKill(next, death);

  return {
    state: {
      ...next,
      stepId: "dayDiscuss",
      waiting: discussionWaiting(next),
      variables: { ...next.variables, phase: "dayDiscuss", spoke: [] },
    },
    events: [derived(state, "dawnBroke", { deaths, day: variables.day })],
  };
}

/** Day one starts at seat 1; later days start at the seat after the last player who died. */
function discussionOrder(state: GameState): string[] {
  const variables = variablesOf(state);
  const last = variables.deaths.at(-1);
  const startSeat =
    variables.day === 1 || last === undefined ? 0 : (seatOf(state, last.seat).seat ?? 0) % SEATS;
  return clockwise(state, startSeat, variables.alive);
}

function discussionWaiting(state: GameState): GameState["waiting"] {
  const variables = variablesOf(state);
  const order = discussionOrder(state).filter((seat) => !variables.spoke.includes(seat));
  const next = order[0] ?? variables.alive[0];
  return waitingFor("dayDiscuss", next === undefined ? [] : [next], [
    platformEventTypes.seatMessage,
  ]);
}

function toVote(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const order = seating(state)
    .map((row) => row.participantId)
    .filter((seat) => variables.alive.includes(seat));
  const next = order.find((seat) => !variables.votes.some((vote) => vote.seat === seat));
  return {
    state: {
      ...state,
      stepId: "dayVote",
      waiting: waitingFor("dayVote", next === undefined ? order : [next], ["vote"]),
      variables: { ...state.variables, phase: "dayVote", votes: [] },
    },
    events: [derived(state, "discussionEnded", { day: variables.day })],
  };
}

function voteWaiting(state: GameState): GameState["waiting"] {
  const variables = variablesOf(state);
  const order = seating(state)
    .map((row) => row.participantId)
    .filter((seat) => variables.alive.includes(seat));
  const next = order.find((seat) => !variables.votes.some((vote) => vote.seat === seat));
  return waitingFor("dayVote", next === undefined ? order : [next], ["vote"]);
}

function resolveVote(state: GameState): TransitionResult {
  const variables = variablesOf(state);
  const tally: Record<string, number> = {};
  for (const vote of variables.votes) tally[vote.target] = (tally[vote.target] ?? 0) + 1;
  const ranked = Object.entries(tally).sort((left, right) =>
    right[1] === left[1] ? left[0].localeCompare(right[0]) : right[1] - left[1],
  );
  const top = ranked[0];
  const tie = top === undefined || (ranked[1] !== undefined && ranked[1][1] === top[1]);
  const eliminated = tie ? null : (top?.[0] ?? null);

  const stats = { ...variables.stats };
  for (const [seat, count] of Object.entries(tally)) {
    const current = stats[seat] ?? { spoke: 0, votesAgainst: 0, survived: 0 };
    stats[seat] = { ...current, votesAgainst: current.votesAgainst + count };
  }
  const summary = { day: variables.day, tally, eliminated, tie };

  if (eliminated === null) {
    // A tie lets nobody out, and the old engine goes straight to the winner check.
    const checked = afterDay(state, { ...variables, summary, votes: [], stats });
    return {
      state: checked.state,
      events: [
        derived(state, "votesRevealed", { day: variables.day, tied: true }),
        ...checked.events,
      ],
    };
  }

  const dead: Death = { seat: eliminated, cause: "voted" };
  const killed = withKill({ ...state, variables: { ...state.variables, stats } }, dead);
  return {
    state: {
      ...killed,
      stepId: "lastWords",
      waiting: waitingFor("lastWords", [eliminated], [platformEventTypes.seatMessage]),
      variables: {
        ...killed.variables,
        phase: "lastWords",
        summary,
        votes: [],
        lastWordsSeat: eliminated,
        // Only a hunter who was voted out — and not poisoned, which cannot happen here — may shoot.
        hunter: roleOf(state, eliminated) === ROLES.hunter ? eliminated : null,
      },
    },
    events: [derived(state, "votesRevealed", { day: variables.day, eliminated })],
  };
}

/** After the vote chain: check the winner, otherwise the night comes again. */
function afterDay(state: GameState, variables: Variables): TransitionResult {
  const next: GameState = { ...state, variables: variables as unknown as Record<string, unknown> };
  const winner = winnerOf(next);
  if (winner !== null) return finish(next, winner);
  return startNight(next, variables.day + 1);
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
    const role = roleOf(state, participantId);
    return [
      "你在玩狼人杀，10 人局：3 个狼人，预言家、女巫、猎人各一名，其余是村民。",
      "夜里狼人先说意见再定人杀；预言家验一个人；女巫有一瓶解药一瓶毒药，一晚可以一起用。",
      "天亮公布死讯。白天按席位顺序每人说一次，然后全体投票，票最多的人出局，平票则无人出局。",
      "被投票出局的人留一句遗言；如果他是猎人，还可以开枪带走一个人（被毒死不能开枪）。",
      "狼人全部出局则好人胜；狼人数量不少于存活的好人时狼人胜。",
      role === ROLES.werewolf
        ? "你是狼人：夜里和同伴商量，白天把自己伪装成好人。"
        : role === ROLES.prophet
          ? "你是预言家：每夜验一个人，结果只有你知道。"
          : role === ROLES.witch
            ? "你是女巫：解药能救下今晚被刀的人（也可以是自己），毒药能毒死一个人，各一瓶。"
            : role === ROLES.hunter
              ? "你是猎人：被投票出局时可以开枪带走一个人。"
              : "你是村民：靠发言和投票找出狼人。",
    ].join("\n");
  },

  /** The night belongs to the role being asked; the day belongs to the table. */
  visibility(state: GameState): Visibility {
    const variables = variablesOf(state);
    const audience =
      variables.phase === "nightWolfOpinion" || variables.phase === "nightWolfKill"
        ? { role: ROLES.werewolf }
        : variables.phase === "nightSeer"
          ? { role: ROLES.prophet }
          : variables.phase === "nightWitch"
            ? { role: ROLES.witch }
            : "public";
    return {
      waiting: audience,
      day: "public",
      alive: "public",
      deaths: "public",
      summary: "public",
      winner: "public",
      scores: "public",
      pack: { role: ROLES.werewolf },
      opinions: { role: ROLES.werewolf },
      checks: { role: ROLES.prophet },
      potions: { role: ROLES.witch },
      knifeTarget: { role: ROLES.witch },
    };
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
      phase: "nightWolfOpinion",
      day: 1,
      alive,
      pack,
      opinions: [],
      knifeTarget: null,
      saved: null,
      poisoned: null,
      checks: [],
      potions: { antidote: true, poison: true },
      deaths: [],
      votes: [],
      spoke: [],
      lastWordsSeat: null,
      hunter: null,
      stats,
      summary: null,
      winner: null,
      scores: null,
    } satisfies Variables);

    return {
      ...state,
      status: "waiting",
      stepId: "nightWolfOpinion",
      waiting: waitingFor("nightWolfOpinion", [pack[0] as string], ["wolfOpinion", "wolfChat"]),
    };
  },

  transition(state: GameState, event): TransitionResult {
    const variables = variablesOf(state);

    switch (event.type) {
      case platformEventTypes.instanceCreated:
        return { state: { ...state, status: "waiting" }, events: [] };

      case "wolfChat": {
        // A night channel: it is recorded, it changes nothing, and only the pack can see it.
        requireAlive(variables, event.participantId);
        const text = String(event.payload["text"] ?? "").trim();
        if (text === "") throw new EngineError("EMPTY_MESSAGE", "Say something");
        return { state, events: [] };
      }

      case "wolfOpinion": {
        const wolf = requireAlive(variables, event.participantId);
        if (roleOf(state, wolf) !== ROLES.werewolf) {
          throw new EngineError("NOT_YOUR_TURN", "Only the wolves plan the night");
        }
        const target = requireGoodTarget(state, variables, event.payload);
        const opinion = String(event.payload["opinion"] ?? "").trim();
        const opinions = [
          ...variables.opinions.filter((entry) => entry.seat !== wolf),
          { seat: wolf, target, opinion },
        ];
        const pack = variables.alive.filter((seat) => roleOf(state, seat) === ROLES.werewolf);
        if (opinions.length < pack.length) {
          return {
            state: {
              ...state,
              waiting: waitingFor(
                "nightWolfOpinion",
                [firstSilentWolf(state, opinions, pack)],
                ["wolfOpinion", "wolfChat"],
              ),
              variables: { ...state.variables, opinions },
            },
            events: [],
          };
        }
        return toWolfKill({ ...state, variables: { ...state.variables, opinions } });
      }

      case "wolfKill": {
        const wolf = requireAlive(variables, event.participantId);
        if (roleOf(state, wolf) !== ROLES.werewolf) {
          throw new EngineError("NOT_YOUR_TURN", "Only the wolves decide the kill");
        }
        const pack = variables.alive.filter((seat) => roleOf(state, seat) === ROLES.werewolf);
        if (deciderOf(state, pack) !== wolf) {
          throw new EngineError("NOT_DECIDER", "Only the wolf who decides may name the victim");
        }
        const target = requireGoodTarget(state, variables, event.payload);
        return afterKill({ ...state, variables: { ...state.variables, knifeTarget: target } });
      }

      case "prophetCheck": {
        const prophet = requireAlive(variables, event.participantId);
        if (roleOf(state, prophet) !== ROLES.prophet) {
          throw new EngineError("NOT_YOUR_TURN", "Only the prophet checks a seat");
        }
        const target = requireTarget(variables, event.payload, prophet);
        return afterSeer({
          ...state,
          variables: {
            ...state.variables,
            checks: [...variables.checks, { seat: target, role: roleOf(state, target) }],
          },
        });
      }

      case "witchHeal": {
        const witch = requireAlive(variables, event.participantId);
        if (roleOf(state, witch) !== ROLES.witch) {
          throw new EngineError("NOT_YOUR_TURN", "Only the witch uses the potions");
        }
        if (!variables.potions.antidote) throw new EngineError("NO_POTION", "The antidote is gone");
        if (variables.knifeTarget === null)
          throw new EngineError("NOBODY_KILLED", "Nobody was killed tonight");
        // The antidote may save the witch herself: the old rules allow it.
        return afterSeer({
          ...state,
          variables: {
            ...state.variables,
            saved: variables.knifeTarget,
            potions: { ...variables.potions, antidote: false },
          },
        });
      }

      case "witchPoison": {
        const witch = requireAlive(variables, event.participantId);
        if (roleOf(state, witch) !== ROLES.witch) {
          throw new EngineError("NOT_YOUR_TURN", "Only the witch uses the potions");
        }
        if (!variables.potions.poison) throw new EngineError("NO_POTION", "The poison is gone");
        const target = requireTarget(variables, event.payload, witch);
        return afterSeer({
          ...state,
          variables: {
            ...state.variables,
            poisoned: target,
            potions: { ...variables.potions, poison: false },
          },
        });
      }

      case "witchDone":
        requireAlive(variables, event.participantId);
        return breakDawn(state);

      case platformEventTypes.seatMessage: {
        const text = String(event.payload["text"] ?? "");
        if (text.trim() === "") throw new EngineError("EMPTY_MESSAGE", "Say something");
        if (variables.phase === "lastWords") {
          if (event.participantId === null || variables.lastWordsSeat !== event.participantId) {
            throw new EngineError("NOT_YOUR_TURN", "Only the seat that was voted out speaks now");
          }
          const stats = bumpSpoke(variables, event.participantId);
          if (variables.hunter !== null) {
            return {
              state: {
                ...state,
                stepId: "hunterShoot",
                waiting: waitingFor(
                  "hunterShoot",
                  [variables.hunter],
                  ["hunterShoot", "hunterPass"],
                ),
                variables: { ...state.variables, phase: "hunterShoot", stats },
              },
              events: [],
            };
          }
          return afterDay(state, { ...variables, stats });
        }

        const seat = requireAlive(variables, event.participantId);
        if (variables.phase !== "dayDiscuss") {
          throw new EngineError("NOT_SPEAKING", "There is nothing to say at this point");
        }
        if (variables.spoke.includes(seat)) {
          throw new EngineError("ALREADY_SPOKE", "That seat already spoke today");
        }
        const stats = bumpSpoke(variables, seat);
        const spoke = [...variables.spoke, seat];
        const next = { ...state, variables: { ...state.variables, spoke, stats } };
        if (discussionOrder(next).length <= spoke.length) {
          return toVote(next);
        }
        return {
          state: { ...next, waiting: discussionWaiting(next) },
          events: [],
        };
      }

      case "vote": {
        const voter = requireAlive(variables, event.participantId);
        if (variables.phase !== "dayVote") throw new EngineError("NOT_VOTING", "Not the vote yet");
        const target = requireTarget(variables, event.payload, voter);
        if (variables.votes.some((vote) => vote.seat === voter)) {
          throw new EngineError("ALREADY_VOTED", "That seat already voted");
        }
        const votes = [...variables.votes, { seat: voter, target }];
        const voted = { ...state, variables: { ...state.variables, votes } };
        if (votes.length < variables.alive.length) {
          return { state: { ...voted, waiting: voteWaiting(voted) }, events: [] };
        }
        return resolveVote(voted);
      }

      case "hunterShoot": {
        const hunter = variables.hunter;
        if (hunter === null || event.participantId !== hunter) {
          throw new EngineError("NOT_YOUR_TURN", "Only the hunter may shoot");
        }
        const target = requireTarget(variables, event.payload, hunter);
        // The shot is the last thing that happens today; the night comes after the winner check.
        const shot = withKill(state, { seat: target, cause: "shot" });
        return afterDay(shot, { ...variablesOf(shot), hunter: null });
      }

      case "hunterPass": {
        const hunter = variables.hunter;
        if (hunter === null || event.participantId !== hunter) {
          throw new EngineError("NOT_YOUR_TURN", "Only the hunter may shoot");
        }
        return afterDay(state, { ...variables, hunter: null });
      }

      default:
        // Platform rows that no rule needs to understand are recorded and ignored.
        return { state, events: [] };
    }
  },
} satisfies GameModule;
