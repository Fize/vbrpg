import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { werewolf } from "../games/werewolf.js";
import { undercover } from "../games/undercover.js";
import { projectRecord, type RecordLine } from "./record-projection.js";

function row(type: string, participantId: string | null, payload = {}): RecordLine {
  return { type, participantId, payload };
}

const rows: RecordLine[] = [
  row("instanceCreated", null, { seatCount: 10 }),
  row("seatMessage", "wolf-seat", { text: "我是好人" }),
  row("wolfOpinion", "wolf-seat", { target: "villager-seat", opinion: "刀他" }),
  row("vote", "wolf-seat", { target: "seer-seat" }),
  row("vote", "villager-seat", { target: "wolf-seat" }),
];

describe("record projection", () => {
  it("drops other seats' secrets and keeps the shared transcript", () => {
    const mine = projectRecord(werewolf, rows, "seer-seat").map((line) => line.type);
    assert.deepEqual(mine, ["instanceCreated", "seatMessage"]);

    const own = projectRecord(werewolf, rows, "wolf-seat").map((line) => line.type);
    assert.deepEqual(own, ["instanceCreated", "seatMessage", "wolfOpinion", "vote"]);
  });

  it("shows nothing secret to the audience", () => {
    const seen = projectRecord(werewolf, rows, null).map((line) => line.type);
    assert.deepEqual(seen, ["instanceCreated", "seatMessage"]);
  });

  it("hides a model call that asked for a secret action, and keeps the rest", () => {
    const withCalls: RecordLine[] = [
      row("aiCall", "wolf-seat", { toolCalls: [{ id: "1", name: "wolfKill", arguments: "{}" }] }),
      row("aiCall", "wolf-seat", {
        toolCalls: [{ id: "2", name: "seatMessage", arguments: "{}" }],
      }),
      row("aiCall", "wolf-seat", { content: "没有工具调用" }),
    ];
    assert.deepEqual(
      projectRecord(werewolf, withCalls, "villager-seat").map((line) => line.payload["content"]),
      [undefined, "没有工具调用"],
      "only the reasoning that stays at the table survives",
    );
    assert.equal(projectRecord(werewolf, withCalls, "wolf-seat").length, 3);
  });

  it("keeps a ballot unread until the tally is public, in either game", () => {
    // 谁是卧底 has no secret role, but it has secret votes: the table must not read a ballot early.
    const ballots: RecordLine[] = [
      row("instanceCreated", null, { seatCount: 4 }),
      row("vote", "p1", { target: "p2" }),
    ];
    assert.deepEqual(
      projectRecord(undercover, ballots, "p1").map((line) => line.type),
      ["instanceCreated", "vote"],
      "the seat that voted reads its own ballot",
    );
    assert.deepEqual(
      projectRecord(undercover, ballots, "p2").map((line) => line.type),
      ["instanceCreated"],
      "everyone else waits for the tally",
    );
    assert.deepEqual(
      projectRecord(undercover, ballots, null).map((line) => line.type),
      ["instanceCreated"],
      "the audience waits too",
    );
  });

  it("leaves a game with no secret actions untouched", () => {
    const publicOnly = { ...undercover, actions: (undercover.actions ?? []).slice(0, 2) };
    assert.deepEqual(projectRecord(publicOnly, rows, null), rows);
  });
});
