import { createGameRegistry, type GameModule } from "../game/index.js";
import { undercover } from "./undercover.js";
import { werewolf } from "./werewolf.js";

/** Every game the platform ships. The registry refuses duplicate ids at startup. */
export const builtInGames: readonly GameModule[] = [undercover, werewolf];

export function createBuiltInRegistry() {
  return createGameRegistry(builtInGames);
}

export { undercover, werewolf };
