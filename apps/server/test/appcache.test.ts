import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseAppConfig, type AppConfig } from "@busforge/product";
import { AppCache } from "../src/appcache.ts";
import { readStateOn } from "../src/deviceprofile.ts";

const fakeApp = (id: string): AppConfig => ({ id } as AppConfig);

describe("AppCache (bounded LRU)", () => {
  test("evicts the least-recently-used entry when maxEntries is exceeded", () => {
    const cache = new AppCache(2, 1024);
    cache.set("a", fakeApp("a"), 100);
    cache.set("b", fakeApp("b"), 100);
    // Touch "a" so "b" becomes least-recently-used.
    expect(cache.get("a")?.id).toBe("a");
    cache.set("c", fakeApp("c"), 100);
    expect(cache.has("a")).toBe(true);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("c")).toBe(true);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(200);
  });

  test("evicts oldest entries when maxXmlBytes is exceeded, keeping at least the newest entry", () => {
    const cache = new AppCache(8, 500);
    cache.set("a", fakeApp("a"), 200);
    cache.set("b", fakeApp("b"), 250);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(450);

    // An oversized application evicts all older entries but stays cached itself while active.
    cache.set("huge", fakeApp("huge"), 1000);
    expect(cache.size).toBe(1);
    expect(cache.has("huge")).toBe(true);
    expect(cache.bytes).toBe(1000);

    // Moving on to another application evicts the oversized one.
    cache.set("next", fakeApp("next"), 100);
    expect(cache.size).toBe(1);
    expect(cache.has("huge")).toBe(false);
    expect(cache.has("next")).toBe(true);
    expect(cache.bytes).toBe(100);
  });

  test("replacing an existing key updates total byte accounting accurately", () => {
    const cache = new AppCache(4, 1000);
    cache.set("a", fakeApp("a"), 300);
    cache.set("a", fakeApp("a"), 450);
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(450);
    expect(cache.delete("a")).toBe(true);
    expect(cache.bytes).toBe(0);
    expect(cache.size).toBe(0);
  });

  test("ignores non-finite weights instead of poisoning byte-cap eviction", () => {
    const cache = new AppCache(8, 200);
    cache.set("a", fakeApp("a"), Number.NaN);
    cache.set("b", fakeApp("b"), Number.POSITIVE_INFINITY);
    expect(cache.bytes).toBe(0);
    cache.set("c", fakeApp("c"), 150);
    cache.set("d", fakeApp("d"), 100);
    expect(cache.has("a")).toBe(false);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("c")).toBe(false);
    expect(cache.has("d")).toBe(true);
    expect(cache.bytes).toBe(100);
  });
});

describe("deviceprofile reuses a pre-parsed AppConfig", () => {
  test("readStateOn does not re-parse appXml when app is supplied", async () => {
    const xml = readFileSync(join(import.meta.dir, "..", "..", "..", "packages", "product", "test", "fixtures", "sample-grid-app.xml"), "utf8");
    const app = parseAppConfig(xml);
    // If readStateOn re-parsed appXml it would fail on the malformed XML instead of reaching the mock device.
    const dev = {
      tableAddr: async () => { throw new Error("reached-device"); },
      propReadIfPresent: async () => { throw new Error("reached-device"); },
    } as never;
    const caught = await readStateOn(dev, app.mask, {
      app,
      appXml: "<<<not-xml>>>",
      deviceId: "d",
      ia: "1.1.10",
      liveParams: new Map(),
      baseParams: new Map(),
    }).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("reached-device");
  });
});
