import { aiCallPayloadSchema } from "../../shared/index.js";
import type { GameModule } from "../game/module.js";

const MODEL_ROWS = new Set(["aiCall"]);

/** The least a row must carry to be projected: every reader of the record reads it this way. */
export interface RecordLine {
  type: string;
  participantId: string | null;
  payload: Record<string, unknown>;
}

/**
 * The record is one transcript for the whole room except for its secrets: a `seat` action, and the
 * model call that asked for one, belong to the seat that made them. A hidden row is dropped rather
 * than blanked, so a reader cannot even tell that something happened.
 */
export function projectRecord<T extends RecordLine>(
  game: GameModule,
  rows: readonly T[],
  viewerSeatId: string | null,
): T[] {
  const privateActions = new Set(
    (game.actions ?? [])
      .filter((action) => (action.audience ?? "room") === "seat")
      .map((action) => action.name),
  );
  if (privateActions.size === 0) return [...rows];
  return rows.filter((row) => {
    if (row.participantId !== null && row.participantId === viewerSeatId) return true;
    if (privateActions.has(row.type)) return false;
    if (!MODEL_ROWS.has(row.type)) return true;
    return !asksForPrivateAction(row, privateActions);
  });
}

function asksForPrivateAction(row: RecordLine, privateActions: ReadonlySet<string>): boolean {
  const parsed = aiCallPayloadSchema.safeParse(row.payload);
  if (!parsed.success) return false;
  return parsed.data.toolCalls.some((call) => privateActions.has(call.name));
}
