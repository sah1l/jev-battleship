// Scoring, shared by the page that shows it and the endpoint that logs it.
export const CELLS = 64, FLEET_CELLS = 12;

// hits: cells of Jev's fleet the player hit. jevHits: cells of the player's fleet Jev hit.
export function scoreRows({ shots, hits, jevHits }) {
  if (hits < FLEET_CELLS) return [[`${hits} hits landed`, 25 * hits]];
  const spare = CELLS - shots, jevNeeded = FLEET_CELLS - jevHits;
  return [['Win', 500], [`${spare} shots to spare`, 10 * spare], [`Jev still needed ${jevNeeded} hits`, 25 * jevNeeded]];
}

export const scoreOf = game => scoreRows(game).reduce((sum, [, points]) => sum + points, 0);
