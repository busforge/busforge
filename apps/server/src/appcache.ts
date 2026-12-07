import type { AppConfig } from "@busforge/product";

// Bounded LRU cache for parsed application programs.
//
// A parsed AppConfig expands to several times its source XML in memory (an OpenKNX
// application XML of ~75 MB takes hundreds of MB once parsed), so holding every
// program ever touched in a large project exhausts a memory-limited container.
// Evicting least-recently-used entries once either the entry count or the source-XML
// byte budget is exceeded keeps working-set accesses fast while bounding retained
// memory. At least the single most recently used program is always kept, so even an
// oversized application stays cached while the user works on that device.
export const DEFAULT_APP_CACHE_MAX_ENTRIES = 8;
export const DEFAULT_APP_CACHE_MAX_XML_BYTES = 32 * 1024 * 1024;

export class AppCache {
  private entries = new Map<string, { app: AppConfig; xmlBytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = DEFAULT_APP_CACHE_MAX_ENTRIES,
    private readonly maxXmlBytes = DEFAULT_APP_CACHE_MAX_XML_BYTES,
  ) {}

  get(id: string): AppConfig | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    // Promote to most-recently-used.
    this.entries.delete(id);
    this.entries.set(id, entry);
    return entry.app;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  set(id: string, app: AppConfig, xmlBytes = 0): void {
    const prev = this.entries.get(id);
    if (prev) {
      this.totalBytes -= prev.xmlBytes;
      this.entries.delete(id);
    }
    const weight = Number.isFinite(xmlBytes) ? Math.max(0, xmlBytes) : 0;
    this.entries.set(id, { app, xmlBytes: weight });
    this.totalBytes += weight;
    while (this.entries.size > 1 && (this.entries.size > this.maxEntries || this.totalBytes > this.maxXmlBytes)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest.xmlBytes;
    }
  }

  delete(id: string): boolean {
    const prev = this.entries.get(id);
    if (!prev) return false;
    this.totalBytes -= prev.xmlBytes;
    return this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }
}
