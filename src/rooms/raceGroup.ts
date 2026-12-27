/**
 * raceGroup.ts: who a player gets to see in a race with more than a few racers.
 *
 * Nobody can follow everyone, and seeing only the leaders makes an average typist
 * feel slow. So the list shows racers the top 3 plus the people around them (just
 * the leaders if they're watching), and the text shows the live carets of a few
 * rivals who type at their speed.
 */
export const RIVAL_COUNT = 5;
export const TOP_COUNT = 3;        // leaders every racer sees
export const GROUP_SIZE = 8;       // a racer's group, themselves included
export const WATCHER_GROUP_SIZE = 10;
// Someone near you stays in your group while they're within this many places, so
// it doesn't change with every overtake.
const KEEP_WITHIN = 6;
const KEEP_PER_SIDE = 3;

/**
 * `order` is every racer's id from first to last, and `rankOf` their index in it.
 * `previous` is the group this player had last time. Returned in rank order.
 */
export function pickGroup(id: string, order: string[], rankOf: Map<string, number>, previous: string[] = []): string[] {
  const mine = rankOf.get(id);
  if (mine === undefined) return order.slice(0, WATCHER_GROUP_SIZE);

  const group = new Set([id, ...order.slice(0, TOP_COUNT)]);
  let ahead = 0, behind = 0;
  const add = (rank: number) => {
    if (group.size >= GROUP_SIZE || rank < 0 || rank >= order.length || group.has(order[rank])) return;
    group.add(order[rank]);
    if (rank < mine) ahead++; else behind++;
  };

  previous
    .map((other) => rankOf.get(other))
    .filter((rank): rank is number => rank !== undefined && Math.abs(rank - mine) <= KEEP_WITHIN)
    .sort((a, b) => Math.abs(a - mine) - Math.abs(b - mine))
    .forEach((rank) => { if ((rank < mine ? ahead : behind) < KEEP_PER_SIDE) add(rank); });

  // Fill up with the nearest, starting on the side with fewer people.
  for (let d = 1; d < order.length && group.size < GROUP_SIZE; d++) {
    const behindFirst = behind <= ahead;
    add(behindFirst ? mine + d : mine - d);
    add(behindFirst ? mine - d : mine + d);
  }
  return [...group].sort((a, b) => rankOf.get(a)! - rankOf.get(b)!);
}

/**
 * The racers closest to this player's speed, or the fastest if they're only
 * watching. Picked once per race: carets that come and go are distracting.
 * `charsOf` is how far each racer has typed.
 */
export function pickRivals(id: string, order: string[], charsOf: (id: string) => number): string[] {
  if (!order.includes(id)) return order.slice(0, RIVAL_COUNT);
  const gap = (other: string) => Math.abs(charsOf(other) - charsOf(id));
  return order.filter((other) => other !== id).sort((a, b) => gap(a) - gap(b)).slice(0, RIVAL_COUNT);
}
