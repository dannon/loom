import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { applyCacheWarmingDefault, ORBIT_CACHE_WARMING } from "../bin/cache-warming.js";

// What pi itself makes of the settings file Orbit leaves behind. An unknown value falls back to
// pi's own default ("idle") without complaint, so checking the object alone would prove nothing.
function piModeFor(settings: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "orbit-cache-warming-"));
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
  return SettingsManager.create(dir, dir).getCacheWarmingMode();
}

describe("applyCacheWarmingDefault", () => {
  it("leaves pi on its idle default when Orbit writes nothing", () => {
    expect(piModeFor({ quietStartup: true })).toBe("idle");
  });

  it("fills in streaming-only warming, which pi accepts", () => {
    const settings: Record<string, unknown> = { quietStartup: true };
    expect(applyCacheWarmingDefault(settings)).toBe(true);
    expect(settings.cacheWarming).toBe(ORBIT_CACHE_WARMING);
    expect(piModeFor(settings)).toBe("streaming");
  });

  it("keeps a mode the user already chose", () => {
    for (const mode of ["idle", "off", "streaming"]) {
      const settings: Record<string, unknown> = { cacheWarming: mode };
      expect(applyCacheWarmingDefault(settings)).toBe(false);
      expect(piModeFor(settings)).toBe(mode);
    }
  });
});
