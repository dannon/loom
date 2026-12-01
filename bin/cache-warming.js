// pi 1.5.1 made idle prompt-cache warming its default: after a run settles, pi may re-send the last
// request on the user's key every few minutes for up to half an hour, and Orbit's cost readout
// never sees those requests. Orbit stays on "streaming" (warm only while a run is going), the mode
// it shipped with through pi 1.4. pi reads `cacheWarming` from the global settings file only, so
// bin/orbit.js reconciles it there for every launch mode. A mode the user already set is kept.

export const ORBIT_CACHE_WARMING = "streaming";

/**
 * Fill in Orbit's cache-warming mode when the settings don't name one.
 * @param {Record<string, unknown>} piSettings parsed ~/.pi/agent/settings.json, mutated in place
 * @returns {boolean} whether it changed
 */
export function applyCacheWarmingDefault(piSettings) {
  if (piSettings.cacheWarming !== undefined) return false;
  piSettings.cacheWarming = ORBIT_CACHE_WARMING;
  return true;
}
