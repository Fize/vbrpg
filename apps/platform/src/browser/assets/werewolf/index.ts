import backdrop from "./werewolf-backgroud.jpg";
import hunter from "./roles/hunter.jpg";
import prophet from "./roles/prophet.jpg";
import villager1 from "./roles/villager1.jpg";
import villager2 from "./roles/villager2.jpg";
import villager3 from "./roles/villager3.jpg";
import villager4 from "./roles/villager4.jpg";
import witch from "./roles/witch.jpg";
import wolf1 from "./roles/wolf1.jpg";
import wolf2 from "./roles/wolf2.jpg";
import wolf3 from "./roles/wolf3.jpg";

/**
 * The table's art, reused from the previous build of this game (`frontend/src/assets/images/werewolf/`)
 * and re-encoded here: the 1.6 MB backdrop is down to ~225 KB, each portrait to ~50 KB.
 *
 * A portrait is another way of drawing "what role this seat holds", so it follows the same rule as
 * the role itself: it only reaches the seat that holds it.
 */
export const rolePortraits: Readonly<Record<string, readonly string[]>> = {
  werewolf: [wolf1, wolf2, wolf3],
  villager: [villager1, villager2, villager3, villager4],
  prophet: [prophet],
  witch: [witch],
  hunter: [hunter],
};

/** The table itself. Public art, like the room everyone is sitting in. */
export const werewolfBackdrop: string = backdrop;

/** Three wolf seats and four villager seats share a role but not a face: pick by seat number. */
export function portraitFor(roleId: string, seat: number): string | null {
  const faces = rolePortraits[roleId];
  if (faces === undefined || faces.length === 0) return null;
  return faces[(Math.max(1, seat) - 1) % faces.length] ?? null;
}
