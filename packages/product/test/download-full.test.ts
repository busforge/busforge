import { test, expect, describe, setDefaultTimeout } from "bun:test";
import { LSM, STATE, crc16Ccitt, crc16CcittFalse, type KnxDevice } from "@busforge/knx";
import {
  parseAppConfig, parseLoadProcedures, classify, buildDeviceConfig, buildComObjectTable,
  buildAbsoluteSegmentTargets, buildRelativeSegmentTarget, buildGroupTables, decodeParameterImage,
  fullDownloadImageCoverage, fullDownloadParamImage, toAppModel, type ComObjectLink,
} from "@busforge/product";
import { catalogueXml } from "../../../tools/corpus.ts";
import { corpusDescribe } from "../../../tools/corpus-test.ts";
import { absentIfEmpty, refusedIfEmpty } from "./property-reads.ts";

// Timeouts measured with the corpus (docs/testing.md, "Timeouts of heavy tests"): tests here take up to 7.5 s with the
// file alone (load 5-27) and up to 7.5 s with every workspace's tests in parallel (load 5-8). A full check on a busy
// machine stretches a test up to twenty times (2.2 s -> 44.9 s at load 30-50), so every test gets twenty times its own
// time, at least 60 s.
setDefaultTimeout(160_000);

// downloadFull ORCHESTRATION on a mock device, using the real hardware-proven M-0162 System B
// application (the same fixture readstate/loadproc tests use). downloadFull is the riskiest write
// in the repo: it AUTHORS the com-object table a virgin device has none of, and the firmware
// validates nothing it is handed, so the ONLY proof is the read-back afterwards. The building
// blocks (planSystemBFullDownload, buildComObjectTable, fillAllocatedRuns, the CRC codec) are locked
// elsewhere; here the subject is the orchestration: the refusal gates, the backup-before-unload
// ordering, the implausible-count / segment-size refusals (Finding 5), and CRITICALLY that a CRC
// matching NEITHER convention forces the full segment read-back rather than passing on the CRC.
//
// Every expectation is derived INDEPENDENTLY in the test from the fixture (com-object table, group
// tables, both CRC conventions), so the orchestration cannot pass by comparing the code to itself.

// Object numbers on the bus. LSM 4 = parameter segment; 1/2/3 = addr/assoc/comObj tables.
const OBJ = { ADDR: 1, ASSOC: 2, COMOBJ: 3, LSM: 4 } as const;
const PID_LSM = 5, PID_MCB = 27, PID_DEVCTRL = 14;
// Distinct, non-overlapping memory regions the mock's tableAddr hands out.
const A = { [OBJ.LSM]: 0x4000, [OBJ.ADDR]: 0x5000, [OBJ.ASSOC]: 0x5100, [OBJ.COMOBJ]: 0x5200 } as Record<number, number>;

const mcbBuf = (size: number, crc: number) => { const b = Buffer.alloc(8); b.writeUInt32BE(size, 0); b.writeUInt16BE(crc, 6); return b; };

// A stateful byte-addressed mock exercising everything the full-download plan drives: LSM state via
// PID 5, the MCB (PID 27), verify mode (PID 14), memory read/write with a fill-aware alloc, plus the
// restart / reconnect lifecycle. `alloc` zeroes (or fills with `fillByte`) the allocated segment
// exactly as the real device does, so the sparse writes reconstruct the image byte-for-byte and the
// read-back is realistic.
interface MockOpts {
  segmentSize: number;
  addrs?: Record<number, number>;       // per-object table pointer (0 = never loaded)
  // PID_MCB_TABLE answer. "actual" (the default) reports the CRC of the bytes the device actually
  // holds, exactly as a real device does, so the verify's fast path engages iff the segment is
  // byte-correct. A fixed { size, crc } forces a specific convention (or a bogus value); null makes
  // the device decline to report (< 8 bytes).
  mcb?: "actual" | { size: number; crc: number } | null;
  // With mcb "actual": the region sizes the parameter segment's MCB splits it into, one element each
  // (Jung 400021SE: 7700 and 1). Default: one region over the whole segment.
  mcbRegions?: number[];
  // The group tables that report their MCB (one region over the allocated table, the CRC of what it
  // holds): true for all three.
  tableMcb?: boolean | number[];
  seedTableCount?: Partial<Record<number, number>>; // count header to seed a group table's region with
  onRestart?: (mem: Map<number, number>) => void;   // mutate memory on restart (simulate a lost write)
  confirmedWrites?: boolean;                        // true = A_MemoryExtended_Write (no verify mode / read-back)
  crc?: (b: Buffer) => number;                      // CRC convention for mcb "actual" (default crc16Ccitt)
}
class MockDevice {
  mem = new Map<number, number>();
  state = new Map<number, number>();
  reads: { addr: number; len: number }[] = [];
  writes: { addr: number; data: Buffer }[] = [];
  events: string[] = [];
  private addrs: Record<number, number>;
  private mcb: "actual" | { size: number; crc: number } | null;
  private mcbRegions: number[];
  private tableMcb: number[];
  private allocated = new Map<number, number>();
  private confirmed: boolean;
  private crcFn: (b: Buffer) => number;
  onRestart?: (mem: Map<number, number>) => void; // settable after construction too (a test can break the device only on a LATER restart)
  constructor(opts: MockOpts) {
    this.addrs = opts.addrs ?? A;
    this.mcb = opts.mcb === undefined ? "actual" : opts.mcb; // an explicit null means "device declines"
    this.mcbRegions = opts.mcbRegions ?? [opts.segmentSize];
    this.tableMcb = opts.tableMcb === true ? [OBJ.ADDR, OBJ.ASSOC, OBJ.COMOBJ] : opts.tableMcb || [];
    this.confirmed = opts.confirmedWrites ?? false;
    this.crcFn = opts.crc ?? crc16Ccitt;
    this.onRestart = opts.onRestart;
    // Seed the device's CURRENT (pre-download) state: an all-zero parameter segment and empty
    // group tables, i.e. an already-programmed device. Group-table count headers seed to 0 unless
    // a test overrides one (the implausible-count case).
    for (let i = 0; i < opts.segmentSize; i++) this.mem.set(this.addrs[OBJ.LSM] + i, 0);
    for (const obj of [OBJ.ADDR, OBJ.ASSOC, OBJ.COMOBJ]) {
      const count = opts.seedTableCount?.[obj] ?? 0;
      this.mem.set(this.addrs[obj], (count >> 8) & 0xff);
      this.mem.set(this.addrs[obj] + 1, count & 0xff);
    }
  }
  async connect() {}
  async disconnect() {}
  async deviceDescriptor() { return "MV-07B0"; }
  readsAtRestart = 0;
  async restart() { this.events.push("restart"); this.readsAtRestart = this.reads.length; this.onRestart?.(this.mem); }
  async setVerifyMode() {}
  async tableAddr(obj: number) { return this.addrs[obj] ?? 0; }
  async memRead(addr: number, len: number) {
    this.reads.push({ addr, len });
    const b = Buffer.alloc(len);
    for (let i = 0; i < len; i++) b[i] = this.mem.get(addr + i) ?? 0xff;
    return b;
  }
  async writesConfirmed() { return this.confirmed; }
  confirmedWrites() { return []; }
  clearConfirmedWrites() {}
  setExtendedMemoryServices() {}
  acceptUnprovenRestart() {}
  // The stamps the download's closing reads take (PID 27), on a standard-frame device.
  async propValueDataMax() { return this.confirmed ? 50 : 10; }
  async propReadCounted(obj: number, pid: number, start: number, count = 1) { return { objectIndex: obj, pid, count, start, value: Buffer.alloc(8 * count) }; }
  async memWrite(addr: number, data: Buffer, opts: { verify?: boolean; echo?: boolean } = {}) {
    this.events.push("write");
    this.writes.push({ addr, data: Buffer.from(data) });
    for (let i = 0; i < data.length; i++) this.mem.set(addr + i, data[i]);
    if (!this.confirmed && (opts.verify || opts.echo)) { const back = await this.memRead(addr, data.length); if (!back.equals(data)) throw new Error("verify mismatch"); }
  }
  // A segment's bytes as the device currently holds them (for the "actual" MCB CRC).
  segBytes(obj: number, from: number, size: number): Buffer {
    const b = Buffer.alloc(size);
    for (let i = 0; i < size; i++) b[i] = this.mem.get(this.addrs[obj] + from + i) ?? 0;
    return b;
  }
  // The association table described as the long form (PDT_GENERIC_04), as the tables this unit holds.
  async propertyDescription(obj: number, pid: number) { return { objectIndex: obj, pid, propertyIndex: 0, writable: true, pdt: 0x14, maxElements: 1, readLevel: 3, writeLevel: 3 }; }
  // PID 27 answers element by element; an element past the last region answers with nothing.
  async propRead(obj: number, pid: number, start = 1) { return refusedIfEmpty(await this.propertyAnswer(obj, pid, start), obj, pid, start); }
  async propReadIfPresent(obj: number, pid: number, start = 1) { return absentIfEmpty(await this.propertyAnswer(obj, pid, start)); }
  async propertyAnswer(obj: number, pid: number, element = 1) {
    if (pid === PID_LSM) return Buffer.from([this.state.get(obj) ?? STATE.LOADED]);
    if (pid === PID_MCB && obj === OBJ.LSM) {
      if (this.mcb === null) return Buffer.alloc(0); // device declines to report its segment size
      if (this.mcb === "actual") {
        const size = this.mcbRegions[element - 1];
        if (size === undefined) return Buffer.alloc(0);
        const from = this.mcbRegions.slice(0, element - 1).reduce((n, r) => n + r, 0);
        return mcbBuf(size, this.crcFn(this.segBytes(OBJ.LSM, from, size)));
      }
      return element === 1 ? mcbBuf(this.mcb.size, this.mcb.crc) : Buffer.alloc(0);
    }
    if (pid === PID_MCB && this.tableMcb.includes(obj) && element === 1 && this.allocated.has(obj)) {
      const size = this.allocated.get(obj)!;
      return mcbBuf(size, this.crcFn(this.segBytes(obj, 0, size)));
    }
    if (pid === PID_DEVCTRL) return Buffer.from([0]);
    return Buffer.alloc(0);
  }
  async propWrite(obj: number, pid: number, data: Buffer) {
    if (pid === PID_LSM) {
      const ev = data[0];
      if (ev === LSM.LOAD) this.state.set(obj, STATE.LOADING);
      else if (ev === LSM.LOAD_COMPLETED) this.state.set(obj, STATE.LOADED);
      else if (ev === LSM.UNLOAD) { this.state.set(obj, STATE.UNLOADED); this.events.push("unload"); }
      else if (data[0] === 0x03 && data[1] === 0x0b) {
        // AdditionalLoadControls: allocate relative segment. Byte 6 = fill flag, byte 7 = fill byte.
        // Zero (or fill) the allocated region so the following sparse writes reconstruct the image.
        const size = data.readUInt32BE(2), fill = data[6], fb = data[7];
        this.allocated.set(obj, size);
        if (fill) for (let i = 0; i < size; i++) this.mem.set(this.addrs[obj] + i, fb);
      }
    }
    return Buffer.alloc(0);
  }
}
const asDev = (m: MockDevice) => m as unknown as KnxDevice;

corpusDescribe("full download against the real M-0162 application", () => {
  const xml = catalogueXml("M-0162_A-0004-11-F245.xml.gz");
  const cfg = parseAppConfig(xml);

  // The images the download must place, built independently of downloadFull for both seeding and
  // assertions. Empty params = the application defaults (the corpus locks that these are the exact
  // bytes ETS computes).
  const params = new Map<string, string>();
  const view = buildDeviceConfig(cfg, params, undefined, []);
  // No group-address links in this download (buildGroupTables([]) below), so every object is unlinked
  // and ETS clears its Communication flag; pass the matching empty linked set.
  const comObjTable = buildComObjectTable(view.imageComObjects, view.maxComObjectNumber, new Set());
  const target = buildRelativeSegmentTarget(cfg, params, 4, { moduleInstances: [] })!; // 4 = OBJ.APP_PROGRAM (LSM 4)
  const { addr: addrTable, assoc: assocTable } = buildGroupTables([]);
  const CRC_AUG = crc16Ccitt(target.bytes);        // thelsing / OpenKNX (augmented)
  const CRC_PLAIN = crc16CcittFalse(target.bytes); // GVS and other CCITT-FALSE firmware
  const activeComObjNums = [...view.imageComObjects.keys()]; // [1..6]

  const mock = (opts: Omit<MockOpts, "segmentSize"> = {}) => new MockDevice({ segmentSize: target.size, ...opts });

  // The context the server hands the profile, with a recording backup hook. The hook logs
  // "backup-persisted" into the SAME event stream the mock records unloads/writes into, so the
  // backup-before-unload ordering is a positive assertion on one timeline (runFlashOp calls
  // persistBackups before any write reaches the device).
  // backupBeforeUnload mirrors the production default (OFF): the pre-unload backup is opt-in, so a test
  // that asserts the backup path must ask for it explicitly. persistBackups is still always called (with
  // an empty list when the backup is off), so the backup-before-unload ORDERING assertions keep a
  // "backup-persisted" marker to anchor on.
  function ctxFor(dev: MockDevice, over: { params?: Map<string, string>; links?: ComObjectLink[]; dryRun?: boolean; backupBeforeUnload?: boolean } = {}) {
    const backups: { file: string; bytes: Buffer }[] = [];
    return {
      backups,
      ctx: {
        deviceId: "d", ia: "1.1.1", appXml: xml,
        params: over.params ?? params,
        links: over.links ?? [],
        moduleInstances: [], dryRun: over.dryRun ?? false,
        backupBeforeUnload: over.backupBeforeUnload ?? false,
        persistBackups: (files: { file: string; bytes: Buffer }[]) => { backups.push(...files); dev.events.push("backup-persisted"); return "backup"; },
      },
    };
  }

  describe("SystemB downloadFull orchestration (real M-0162 app, mock device)", () => {
    test("fixture ground truth: System B, full-download-capable, with com-objects and a param image", () => {
      expect(cfg.mask).toBe("MV-07B0");
      expect(classify(cfg).capabilities().fullDownload).toBe(true);
      expect(activeComObjNums.length).toBeGreaterThan(0);
      expect(target.size).toBeGreaterThan(0);
      expect(comObjTable.length).toBeGreaterThan(0);
      expect(CRC_AUG).not.toBe(CRC_PLAIN); // the two conventions genuinely differ on this image
    });

    test("REFUSES a link targeting a com-object this configuration does not activate (LINK_COM_OBJECT_INACTIVE)", async () => {
      const dead = Math.max(...activeComObjNums) + 100; // a number no active object carries
      const dev = mock();
      const { ctx } = ctxFor(dev, { links: [{ comObjNum: dead, gaRaws: [1] }] });
      const err = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctx).catch((e) => e);
      expect(err?.code).toBe("LINK_COM_OBJECT_INACTIVE");
    });

    test("REFUSES a stored value it cannot place in the image (CHANNEL_MODULES_UNSUPPORTED)", async () => {
      const dev = mock();
      const { ctx } = ctxFor(dev, { params: new Map([["M-0162_A-0004-11-F245_P-not-a-real-ref", "1"]]) });
      const err = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctx).catch((e) => e);
      expect(err?.code).toBe("CHANNEL_MODULES_UNSUPPORTED");
    });

    test("Finding 5a: an already-loaded table with an implausible count REFUSES, never silently skips (GROUP_TABLE_UNREADABLE)", async () => {
      // The com-object table region seeds a 60000-entry count header: the reader's twin refuses this
      // exact condition, and so must the backup, instead of returning size 0 and unloading it anyway.
      const dev = mock({ seedTableCount: { [OBJ.COMOBJ]: 60000 } });
      const err = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctxFor(dev, { backupBeforeUnload: true }).ctx).catch((e) => e);
      expect(err?.code).toBe("GROUP_TABLE_UNREADABLE");
      // It refused during backup: nothing was unloaded, nothing written.
      expect(dev.events).not.toContain("unload");
      expect(dev.events).not.toContain("write");
    });

    test("Finding 5b: a device that will not report its loaded segment size REFUSES, not backs up a guess (SEGMENT_SIZE_UNKNOWN)", async () => {
      const dev = mock({ mcb: null }); // PID_MCB_TABLE answers < 8 bytes
      const err = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctxFor(dev, { backupBeforeUnload: true }).ctx).catch((e) => e);
      expect(err?.code).toBe("SEGMENT_SIZE_UNKNOWN");
      expect(dev.events).not.toContain("unload");
    });

    test("Finding 5b: the parameter backup is sized from the device's loaded segment (its MCB), NOT the new image", async () => {
      // The device was programmed with a LARGER parameter segment than our new image. Sizing the
      // backup by the image (target.size) would silently omit the tail the unload is about to destroy.
      // The backup must capture the device's full MCB-reported length. (dryRun still runs the whole
      // backup loop, so this asserts the sizing without the slow write/restart bracket.)
      const biggerSize = target.size + 64;
      const dev = mock({ mcb: { size: biggerSize, crc: 0 } });
      const { ctx, backups } = ctxFor(dev, { dryRun: true, backupBeforeUnload: true });
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctx);

      expect(res.kind).toBe("dryRun");
      expect(biggerSize).not.toBe(target.size); // the device's segment genuinely exceeds the image
      const paramBackup = backups.find((b) => b.file.includes("params"));
      expect(paramBackup?.bytes.length).toBe(biggerSize); // sized from the MCB, not target.size
    });

    test("happy path: backs up (sized from the device's MCB) BEFORE any unload, writes, and verifies via the CRC fast path", async () => {
      // The device reports the CRC of the bytes it actually holds ("actual"), which after a correct
      // download equals the augmented CRC the verify computes, so the verify accepts it without
      // reading the whole segment back.
      const dev = mock({ mcb: "actual" });
      const { ctx, backups } = ctxFor(dev, { backupBeforeUnload: true });
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctx);

      expect(res.kind).toBe("flashed");
      if (res.kind !== "flashed") throw new Error("unreachable");
      expect(res.verified).toBe(true);

      // CRC fast path: measured on the reads downloadFull ITSELF made (before the post-download
      // assertions below add their own reads). The parameter segment was read at full length exactly
      // ONCE, the pre-download backup; the verify accepted the MCB CRC and did NOT re-read the segment.
      const fullReadsByDownload = dev.reads.filter((r) => r.addr === A[OBJ.LSM] && r.len === target.size).length;
      expect(fullReadsByDownload).toBe(1);

      // Backup-before-unload: on one timeline, the backups were persisted before the first unload and
      // the first write reached the device.
      expect(dev.events[0]).toBe("backup-persisted");
      const firstUnload = dev.events.indexOf("unload");
      const firstWrite = dev.events.indexOf("write");
      expect(firstUnload).toBeGreaterThan(0);
      expect(firstWrite).toBeGreaterThan(0);
      // The parameter backup was sized from the DEVICE's MCB (target.size here), and all four segments
      // that were loaded got a copy.
      expect(backups.map((b) => b.bytes.length).sort((a, b) => a - b)).toEqual([2, 2, 2, target.size].sort((a, b) => a - b));

      // The device now holds the authored tables and the parameter image, byte for byte.
      expect((await dev.memRead(A[OBJ.ADDR], addrTable.length)).equals(addrTable)).toBe(true);
      expect((await dev.memRead(A[OBJ.ASSOC], assocTable.length)).equals(assocTable)).toBe(true);
      expect((await dev.memRead(A[OBJ.COMOBJ], comObjTable.length)).equals(comObjTable)).toBe(true);
      expect((await dev.memRead(A[OBJ.LSM], target.size)).equals(target.bytes)).toBe(true);
    }, 70_000); // the plan's settle (>=6 s) + reconnectAfterRestart (3 s) are not injectable here

    test("TEETH: an MCB CRC matching NEITHER convention forces the full read-back, which catches a lost write (verified:false)", async () => {
      // The device reports a CRC that is neither the augmented nor the CCITT-FALSE value, AND the
      // restart drops one owned parameter byte. The ONLY thing that can catch this is the full
      // segment read-back the verify must fall back to. If that fallback is removed or inverted to
      // treat a CRC mismatch as a pass, verified flips to true and this test goes red.
      const flip = target.verify.findIndex(Boolean); // an owned + verifiable byte
      const dev = mock({
        mcb: { size: target.size, crc: 0xdead }, // matches neither CRC_AUG nor CRC_PLAIN
        onRestart: (mem) => { mem.set(A[OBJ.LSM] + flip, target.bytes[flip] ^ 0xff); }, // the write did not stick
      });
      // Backup ON so the full-read count is backup(1) + verify-fallback(>=1); the subject is the verify
      // fallback, but the assertion below counts both, matching how this test was authored.
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctxFor(dev, { backupBeforeUnload: true }).ctx);

      expect(res.kind).toBe("flashed");
      if (res.kind !== "flashed") throw new Error("unreachable");
      expect(res.verified).toBe(false); // the corrupted byte was caught by the full read-back, not swallowed

      // Prove the fallback engaged: the full-length segment was read again during verify (backup read
      // plus at least one verify read), not skipped on the strength of the CRC.
      const fullReads = dev.reads.filter((r) => r.addr === A[OBJ.LSM] && r.len === target.size);
      expect(fullReads.length).toBeGreaterThanOrEqual(2);
    }, 100_000);

    // A segment past 0xFFFF on an application without the extended memory services is written with
    // A_UserMemory, which the device reads nothing back with (USER_MEMORY_UNSUPPORTED): no proof, no failure.
    test("a parameter segment its CRC does not prove and that cannot be read back leaves the download unverified", async () => {
      const dev = mock({ mcb: { size: target.size, crc: 0xdead } });
      const read = dev.memRead.bind(dev);
      dev.memRead = async (addr: number, len: number) => {
        if (addr === A[OBJ.LSM]) throw Object.assign(new Error("the read would take A_UserMemory_Read"), { code: "USER_MEMORY_UNSUPPORTED" });
        return read(addr, len);
      };
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctxFor(dev).ctx);
      expect(res.kind).toBe("flashed");
      if (res.kind !== "flashed") throw new Error("unreachable");
      expect(res.verified).toBe(false);
      expect(dev.events).toContain("write");
    }, 100_000);

    test("dryRun with backup ON: captures the backup but writes NOTHING to the device", async () => {
      const dev = mock();
      const before = new Map(dev.mem);
      const { ctx, backups } = ctxFor(dev, { dryRun: true, backupBeforeUnload: true });
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctx);

      expect(res.kind).toBe("dryRun");
      expect(backups.length).toBe(4);           // the device's four loaded segments were still copied
      expect(dev.events).not.toContain("write"); // ...but nothing was programmed
      expect(dev.events).not.toContain("unload");
      expect(dev.mem).toEqual(before);
    });

    test("DEFAULT (backupBeforeUnload OFF): no pre-unload backup read, yet the download still writes and verifies", async () => {
      // The production default: the full download does NOT read the device's memory back before the
      // unload/rewrite, because the image it writes is derived from the project and reproducible. The
      // ~1800-round-trip parameter read that dominated the wall-clock is gone; the download proceeds and
      // verifies exactly as before. persistBackups is still called (with an EMPTY list) so the ordering
      // hook stays intact.
      const dev = mock({ mcb: "actual" });
      const { ctx, backups } = ctxFor(dev); // backupBeforeUnload defaults to false
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctx);

      expect(res.kind).toBe("flashed");
      if (res.kind !== "flashed") throw new Error("unreachable");
      expect(res.verified).toBe(true);
      expect(backups.length).toBe(0); // nothing was backed up
      // The parameter segment was NOT read at full length before the write (the verify accepts the MCB
      // CRC, so it is not read at full length after either): zero full-segment reads by the download.
      const fullReads = dev.reads.filter((r) => r.addr === A[OBJ.LSM] && r.len === target.size).length;
      expect(fullReads).toBe(0);
      // The download still wrote every segment and did so AFTER the (empty) backup was persisted.
      expect(dev.events[0]).toBe("backup-persisted");
      expect(dev.events).toContain("unload");
      expect(dev.events).toContain("write");
      expect((await dev.memRead(A[OBJ.LSM], target.size)).equals(target.bytes)).toBe(true);
    }, 70_000);

    // The memory-control block of a segment may hold several regions, each with its own CRC (the Jung
    // 400021SE: 7700 bytes and 1; the Theben MIX 2: 1642 and 361). Every region has to be read and
    // match: the first alone covers less than the segment and proves nothing about the rest.
    const twoRegions = [target.size - 1, 1];

    test("a segment the device splits into two MCB regions is proven by both regions' CRCs, without a read-back", async () => {
      const dev = mock({ mcb: "actual", mcbRegions: twoRegions });
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctxFor(dev).ctx);
      expect(res.kind === "flashed" && res.verified).toBe(true);
      expect(dev.reads.filter((r) => r.addr === A[OBJ.LSM] && r.len === target.size).length).toBe(0);
    }, 70_000);

    test("TEETH: a lost write in the second MCB region fails that region's CRC, and reading that region back catches it", async () => {
      const last = target.size - 1; // the one byte of the second region
      const dev = mock({
        mcb: "actual", mcbRegions: twoRegions,
        onRestart: (mem) => { mem.set(A[OBJ.LSM] + last, target.bytes[last] ^ 0xff); },
      });
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctxFor(dev).ctx);
      expect(res.kind === "flashed" && res.verified).toBe(false);
      // Only the unproven region is read; the first stays proven by its CRC.
      expect(dev.reads.some((r) => r.addr === A[OBJ.LSM] + last && r.len === 1)).toBe(true);
      expect(dev.reads.filter((r) => r.addr === A[OBJ.LSM] && r.len === target.size).length).toBe(0);
    }, 100_000);

    // The reads of the group tables after the restart, i.e. by the verify (the mock reads each echoed
    // write back while the download writes).
    const tableReads = (dev: MockDevice) => dev.reads.slice(dev.readsAtRestart).filter((r) => [A[OBJ.ADDR], A[OBJ.ASSOC], A[OBJ.COMOBJ]].includes(r.addr)).length;

    test("group tables the device proves by their own CRCs are not read back", async () => {
      const dev = mock({ mcb: "actual", tableMcb: true });
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctxFor(dev).ctx);
      expect(res.kind === "flashed" && res.verified).toBe(true);
      expect(tableReads(dev)).toBe(0);
    }, 70_000);

    test("a table whose block proves nothing is read back, and a com-object table its CRC proves is not", async () => {
      const dev = mock({ mcb: "actual", tableMcb: [OBJ.ASSOC, OBJ.COMOBJ] }); // no block for the address table
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctxFor(dev).ctx);
      expect(res.kind === "flashed" && res.verified).toBe(true);
      const after = dev.reads.slice(dev.readsAtRestart);
      expect(after.some((r) => r.addr === A[OBJ.ADDR])).toBe(true);
      expect(after.some((r) => r.addr === A[OBJ.COMOBJ])).toBe(false);
    }, 70_000);

    test("TEETH: a com-object table that lost a byte fails its CRC, is read back, and fails the verify", async () => {
      const dev = mock({
        mcb: "actual", tableMcb: true,
        onRestart: (mem) => { mem.set(A[OBJ.COMOBJ] + 2, comObjTable[2] ^ 0xff); },
      });
      const res = await classify(cfg).downloadFull(asDev(dev), cfg.mask, ctxFor(dev).ctx);
      expect(res.kind === "flashed" && res.verified).toBe(false);
      expect(tableReads(dev)).toBeGreaterThan(0);
    }, 100_000);
  });

  // The GA flash must rewrite the com-object table (L3), not just the group tables. ETS (and
  // buildComObjectTable) clears the Communication flag on every object WITHOUT a link, so an object
  // unlinked at the last full download holds comm=0 in the device's L3. A GA flash that wrote only the
  // address/association tables and kept that L3 wired the group address to a deaf object: the read-back
  // verified green (the group tables matched) yet the link was functionally dead. Hardware-proven on
  // the GVS AMMA (a status object linked by a GA flash never answered a read nor transmitted; the same
  // object linked by a full download did). This locks the fix: the GA flash rebuilds L3 from the link
  // set and writes L3+L1+L2 in one bracket, WITHOUT touching the parameter image (L4).
  describe("SystemB flashGroupTables rewrites the com-object table for a newly-linked object", () => {
    const profile = classify(cfg);
    const COMM = 1 << 2; // bit 2 of the System B flags byte (comobjbuild.ts)
    const gaCtx = (links: ComObjectLink[]) => ({
      deviceId: "d", ia: "1.1.1", links, params: new Map<string, string>(), baseParams: new Map<string, string>(),
      moduleInstances: [], dryRun: false, persistBackups: () => "backup",
    });
    const commByteOf = (dev: MockDevice, n: number) => dev.mem.get(A[OBJ.COMOBJ] + 2 + (n - 1) * 2) ?? 0; // flags byte of object n

    test("linking a previously-unlinked object sets its Communication flag in the device's L3 (a kept-L3 flash left it a dead link)", async () => {
      const dev = mock();
      // Seed an already-programmed device via a full download with NO links: every object's L3 entry
      // carries comm=0 (unlinked), exactly the state that made the GVS status link dead.
      await profile.downloadFull(asDev(dev), cfg.mask, ctxFor(dev, { links: [] }).ctx);
      const obj = activeComObjNums[0]; // an object this configuration activates
      expect(commByteOf(dev, obj) & COMM).toBe(0); // sanity: unlinked -> comm cleared

      // GA-flash a link onto that object. The fix must lift its comm flag in L3, not keep the stale one.
      const res = await profile.flashGroupTables(asDev(dev), cfg.mask, gaCtx([{ comObjNum: obj, gaRaws: [2305] }]));
      expect(res.kind).toBe("flashed");
      expect((res as { verified: boolean }).verified).toBe(true);
      expect(commByteOf(dev, obj) & COMM).toBe(COMM); // the link now communicates

      // And the whole L3 equals the table independently built for this link set (not the kept one).
      const expected = buildComObjectTable(view.imageComObjects, view.maxComObjectNumber, new Set([obj]));
      const back = await dev.memRead(A[OBJ.COMOBJ], expected.length);
      expect(back.equals(expected)).toBe(true);
    }, 130_000);

    // Writing the tables is not the same as leaving the device working. On the Jung 400021SE (Insta,
    // System B) a table-only GA flash left all three tables LOADED and byte-perfect while the APPLICATION
    // PROGRAM object dropped to ERROR: the device still answered management, so every byte verified green,
    // but it ran no application and every link was dead. The flash now brackets the application object
    // across the rewrite (planSystemBGaFlash holdApplication) AND re-checks its state afterwards, so this
    // failure can never be reported as `verified` again.
    test("an application that stops being LOADED across the flash fails loudly instead of reporting verified", async () => {
      const dev = mock();
      await profile.downloadFull(asDev(dev), cfg.mask, ctxFor(dev, { links: [] }).ctx);
      // The closing restart leaves the application broken (what the unfixed path did on real hardware).
      dev.onRestart = () => { dev.state.set(OBJ.LSM, STATE.ERROR); };
      const flash = profile.flashGroupTables(asDev(dev), cfg.mask, gaCtx([{ comObjNum: activeComObjNums[0], gaRaws: [2305] }]));
      expect(flash).rejects.toThrow(/no longer running its application/);
    }, 160_000);

    test("a device whose application was ALREADY not LOADED gains no new refusal (only a degradation is an error)", async () => {
      const dev = mock();
      await profile.downloadFull(asDev(dev), cfg.mask, ctxFor(dev, { links: [] }).ctx);
      dev.state.set(OBJ.LSM, STATE.UNLOADED); // e.g. a device with no application loaded at all
      const res = await profile.flashGroupTables(asDev(dev), cfg.mask, gaCtx([{ comObjNum: activeComObjNums[0], gaRaws: [2305] }]));
      expect(res.kind).toBe("flashed"); // the tables are still written and checked; the guard stays silent
    }, 130_000);

    test("the parameter segment (L4) is left untouched: this is a surgical link flash, not a full download", async () => {
      const dev = mock();
      await profile.downloadFull(asDev(dev), cfg.mask, ctxFor(dev, { links: [] }).ctx);
      const paramSegBefore = await dev.memRead(A[OBJ.LSM], target.size);
      await profile.flashGroupTables(asDev(dev), cfg.mask, gaCtx([{ comObjNum: activeComObjNums[0], gaRaws: [2305] }]));
      const paramSegAfter = await dev.memRead(A[OBJ.LSM], target.size);
      expect(paramSegAfter.equals(paramSegBefore)).toBe(true); // L4 (the 21601-byte image) never rewritten
    }, 130_000);
  });
});

// Dataless System B RelativeSegment with LdCtrlRelSegment Mode="1" Fill="255" (runs with and without
// the private corpus): ETS pre-fills the segment to 0xFF via allocation and writes only parameter-covered
// octets, keeping 0 in the unowned bits of partially-owned bytes.
describe("System B full download on a dataless RelativeSegment with Fill=255", () => {
  const APP_ID = "M-00A6_A-0025-30-A50D";
  const SEG = `${APP_ID}_RS-04-00000`;
  const SIZE = 128;

  // Parameter layout exercising all cases:
  //   - offset 4, bit 0 (1 bit, value 1): partially-owned byte -> 0x80 (unowned bits stay 0, not 0x7F)
  //   - offset 8, bit 0 (8 bits, value 0): owned zero byte -> 0x00 (must be written over 0xFF fill)
  //   - offset 9, bit 0 (8 bits, value 255): owned 0xFF byte (equals fill; isolated from next non-fill)
  //   - offset 60, bit 0 (8 bits, value 0x12): distant owned byte -> separate write run
  //   - offsets 0..3, 5..7, 10..59, 61..127: unowned -> stay at allocation fill 0xFF and are never written
  // Notice offset 4 and offset 8 are only 3 bytes apart (< FILL_RUN_SKIPPED = 31): unowned offsets 5..7
  // MUST NOT be bridged or written over the bus.
  const synthXml = (opts: { data?: string; mask?: string; mode?: string; fill?: string; preferPartial?: boolean; hiddenVal?: number; option?: string } = {}) => `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00A6"><ApplicationPrograms>
<ApplicationProgram Id="${APP_ID}" ApplicationNumber="37" ApplicationVersion="48" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" LoadProcedureStyle="MergedProcedure" Name="DatalessFill">
<Static>
<Code><RelativeSegment Id="${SEG}" Name="Params" Size="${SIZE}" LoadStateMachine="4" Offset="0">${opts.data ? `<Data>${opts.data}</Data>` : ""}${opts.mask ? `<Mask>${opts.mask}</Mask>` : ""}</RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${APP_ID}_PT-1"><TypeNumber SizeInBit="1" Type="unsignedInt" minInclusive="0" maxInclusive="1"/></ParameterType>
  <ParameterType Id="${APP_ID}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${APP_ID}_P-1" Name="bit" ParameterType="${APP_ID}_PT-1" Text="bit" Value="1"><Memory CodeSegment="${SEG}" Offset="4" BitOffset="0"/></Parameter>
  <Parameter Id="${APP_ID}_P-2" Name="zero" ParameterType="${APP_ID}_PT-8" Text="zero" Value="0"><Memory CodeSegment="${SEG}" Offset="8" BitOffset="0"/></Parameter>
  <Parameter Id="${APP_ID}_P-3" Name="ff" ParameterType="${APP_ID}_PT-8" Text="ff" Value="255"><Memory CodeSegment="${SEG}" Offset="9" BitOffset="0"/></Parameter>
  <Parameter Id="${APP_ID}_P-4" Name="far" ParameterType="${APP_ID}_PT-8" Text="far" Value="18"><Memory CodeSegment="${SEG}" Offset="60" BitOffset="0"/></Parameter>
  ${opts.hiddenVal !== undefined ? `<Parameter Id="${APP_ID}_P-5" Name="hid" ParameterType="${APP_ID}_PT-8" Text="hid" Value="${opts.hiddenVal}"><Memory CodeSegment="${SEG}" Offset="20" BitOffset="0"/></Parameter>` : ""}
</Parameters>
<ParameterRefs>
  <ParameterRef Id="${APP_ID}_P-1_R-1" RefId="${APP_ID}_P-1"/>
  <ParameterRef Id="${APP_ID}_P-2_R-2" RefId="${APP_ID}_P-2"/>
  <ParameterRef Id="${APP_ID}_P-3_R-3" RefId="${APP_ID}_P-3"/>
  <ParameterRef Id="${APP_ID}_P-4_R-4" RefId="${APP_ID}_P-4"/>
  ${opts.hiddenVal !== undefined ? `<ParameterRef Id="${APP_ID}_P-5_R-5" RefId="${APP_ID}_P-5"/>` : ""}
</ParameterRefs>
<ComObjectTable><ComObject Id="${APP_ID}_O-1" Name="c1" Text="c1" Number="1" FunctionText="f" ObjectSize="1 Bit" ReadFlag="Disabled" WriteFlag="Enabled" CommunicationFlag="Enabled" TransmitFlag="Disabled" UpdateFlag="Disabled"/></ComObjectTable>
<ComObjectRefs><ComObjectRef Id="${APP_ID}_O-1_R-1" RefId="${APP_ID}_O-1"/></ComObjectRefs>
<AddressTable MaxEntries="16"/>
<AssociationTable MaxEntries="16"/>
<LoadProcedures>
  <LoadProcedure MergeId="2">
    <LdCtrlRelSegment AppliesTo="full" LsmIdx="4" Size="${SIZE}" Mode="${opts.mode ?? "1"}" Fill="${opts.fill ?? "255"}"/>
    <LdCtrlRelSegment AppliesTo="par" LsmIdx="4" Size="${SIZE}" Mode="0" Fill="${opts.fill ?? "255"}"/>
  </LoadProcedure>
  <LoadProcedure MergeId="4"><LdCtrlWriteRelMem AppliesTo="full,par" ObjIdx="4" Offset="0" Size="${SIZE}" Verify="true"/></LoadProcedure>
</LoadProcedures>
<Options DownloadInvisibleParameters="${opts.option ?? "None"}" SupportsExtendedMemoryServices="true"${opts.preferPartial ? ' PreferPartialDownloadIfApplicationLoaded="true"' : ""}/>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${APP_ID}_PB-1" Name="main" Text="Main">
  <ParameterRefRef RefId="${APP_ID}_P-1_R-1"/>
  <ParameterRefRef RefId="${APP_ID}_P-2_R-2"/>
  <ParameterRefRef RefId="${APP_ID}_P-3_R-3"/>
  <ParameterRefRef RefId="${APP_ID}_P-4_R-4"/>
  <ComObjectRefRef RefId="${APP_ID}_O-1_R-1"/>
</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;

  test("fullDownloadParamImage fills unowned bytes only on dataless segments and refuses length mismatch", () => {
    const dataless = parseAppConfig(synthXml());
    const bytes = Buffer.from([0x00, 0x80, 0x00, 0x00, 0x12]);
    const owned = [0, 0x80, 0, 0xff, 0xff];
    expect(fullDownloadParamImage(dataless, { lsm: 4, bytes, owned }, 0xff).toString("hex")).toBe("ff80ff0012");
    expect(fullDownloadParamImage(dataless, { lsm: 4, bytes, owned }, 0x00).toString("hex")).toBe("0080000012");
    expect(() => fullDownloadParamImage(dataless, { lsm: 4, bytes, owned: [0, 0] }, 0xff)).toThrow(/does not match ownership length/);
    // A segment declaring <Data> (with or without <Mask>) keeps target.bytes unchanged.
    const withData = parseAppConfig(synthXml({ data: Buffer.alloc(SIZE, 0x00).toString("base64"), mask: Buffer.alloc(SIZE, 0x00).toString("base64") }));
    expect(fullDownloadParamImage(withData, { lsm: 4, bytes, owned }, 0xff)).toBe(bytes);
  });

  test("planFullDownload allocates Mode=1 Fill=255 and writes only parameter-covered octets, leaving unowned gaps at 0xFF", () => {
    const xml = synthXml();
    const cfg = parseAppConfig(xml);
    const proc = parseLoadProcedures(xml);
    const build = classify(cfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc });

    const alloc = build.plan.find((s) => s.op === "alloc" && s.lsm === 4);
    expect(alloc).toEqual({ op: "alloc", lsm: 4, size: SIZE, fill: true, fillByte: 0xff });

    // Only the three non-fill parameter-covered octets are written (offsets 4, 8, 60); the 3-byte unowned
    // gap at 5..7 (< 31 bytes) is NOT bridged, offset 9 (owned 0xFF) is left to the allocation fill, and
    // offset 4 is 0x80 (unowned bits within the partially-owned byte stay 0).
    const l4Writes = build.plan
      .filter((s) => s.op === "writeSegment" && s.lsm === 4)
      .map((s) => (s.op === "writeSegment" ? [s.offset, s.bytes.toString("hex")] : []));
    expect(l4Writes).toEqual([[4, "80"], [8, "00"], [60, "12"]]);

    // The L4 segment image reflects the final device memory: 0xFF outside owned bytes, encoded values inside.
    const l4Seg = build.segments.find((s) => s.lsm === 4)!;
    expect(l4Seg.fillByte).toBe(0xff);
    expect(l4Seg.image.length).toBe(SIZE);
    for (let i = 0; i < SIZE; i++) {
      const want = i === 4 ? 0x80 : i === 8 ? 0x00 : i === 60 ? 0x12 : 0xff;
      expect(l4Seg.image[i]).toBe(want);
    }
  });

  test('"Background": the full download leaves a hidden parameter at the template, the writes of changes refuse before the first request', async () => {
    const data = Buffer.alloc(SIZE, 0x55).toString("base64");
    const xml = synthXml({ option: "Background", data, hiddenVal: 9, fill: "0" });
    const cfg = parseAppConfig(xml);
    const plan = classify(cfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: parseLoadProcedures(xml) });
    expect(plan.segments.find((s) => s.lsm === 4)!.image[20]).toBe(0x55);
    const untouched = new Proxy({}, { get: (_, k) => { throw new Error(`the device was asked (${String(k)})`); } }) as KnxDevice;
    const ctx = { ia: "1.1.1", deviceId: "d", dataDir: "/nonexistent", dryRun: false, params: new Map([[`${APP_ID}_P-4_R-4`, "19"]]), baseParams: new Map(), links: [], baseLinks: [] };
    const hidden = expect.objectContaining({ code: "PARAM_HIDDEN_UNSUPPORTED" });
    expect(await classify(cfg).flashParameters(untouched, "MV-07B0", ctx as never).catch((e: unknown) => e)).toEqual(hidden);
    expect(await classify(cfg).flashStructure(untouched, "MV-07B0", ctx as never).catch((e: unknown) => e)).toEqual(hidden);
    // Both forms of the full download refuse an application that prefers the partial one.
    const prefer = synthXml({ option: "Background", data, hiddenVal: 9, fill: "0", preferPartial: true });
    expect(() => classify(parseAppConfig(prefer)).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: parseLoadProcedures(prefer) })).toThrow(hidden);
  });

  test("partial download form does not apply the full-download fill to hidden-parameter checks", () => {
    const unitMemory = { params: Buffer.alloc(SIZE, 0x00), paramsAt: 0x4000, paramsMcb: null, comObj: Buffer.from([0, 1, 0x00, 0x00]), comObjAt: 0x5200, comObjMcb: null };
    // Full form with Fill=255 refuses hidden default 0 (differs from 0xFF) and accepts 255.
    const xmlZero = synthXml({ preferPartial: true, hiddenVal: 0 });
    const cfgZero = parseAppConfig(xmlZero);
    const procZero = parseLoadProcedures(xmlZero);
    expect(() => classify(cfgZero).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: procZero }))
      .toThrow(expect.objectContaining({ code: "PARAM_HIDDEN_UNSUPPORTED" }));
    // Partial form keeps the unit's 0x00 bytes, so hidden default 0 matches and builds cleanly.
    expect(() => classify(cfgZero).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: procZero, unitHoldsApplication: true, unitMemory }))
      .not.toThrow();

    // Conversely, hidden default 255 is accepted by the full form (matches Fill=255) and refused by the partial form.
    const xmlFF = synthXml({ preferPartial: true, hiddenVal: 255 });
    const cfgFF = parseAppConfig(xmlFF);
    const procFF = parseLoadProcedures(xmlFF);
    expect(() => classify(cfgFF).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: procFF }))
      .not.toThrow();
    expect(() => classify(cfgFF).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: procFF, unitHoldsApplication: true, unitMemory }))
      .toThrow(expect.objectContaining({ code: "PARAM_HIDDEN_UNSUPPORTED" }));
  });

  test("Mode=0 with <Data> and Fill=255 still writes every byte of the segment whole", () => {
    const data = Buffer.alloc(SIZE, 0xff).toString("base64");
    const xml = synthXml({ data, mode: "0", fill: "255" });
    const cfg = parseAppConfig(xml);
    const proc = parseLoadProcedures(xml);
    const build = classify(cfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc });

    const alloc = build.plan.find((s) => s.op === "alloc" && s.lsm === 4);
    expect(alloc).toEqual({ op: "alloc", lsm: 4, size: SIZE, fill: false, fillByte: 0xff });
    const l4Writes = build.plan.filter((s) => s.op === "writeSegment" && s.lsm === 4);
    expect(l4Writes).toHaveLength(1);
    expect(l4Writes[0].op === "writeSegment" ? [l4Writes[0].offset, l4Writes[0].bytes.length] : []).toEqual([0, SIZE]);
  });

  test("downloadFull verifies via the PID 27 MCB CRC fast path when the device pre-fills with 0xFF", async () => {
    const xml = synthXml();
    const cfg = parseAppConfig(xml);
    const dev = new MockDevice({ segmentSize: SIZE, mcb: "actual", tableMcb: true, confirmedWrites: true, crc: crc16CcittFalse });

    const res = await classify(cfg).downloadFull(asDev(dev), "MV-07B0", {
      deviceId: "d", ia: "1.1.1", appXml: xml, params: new Map(), links: [], moduleInstances: [], dryRun: false,
      persistBackups: () => "backup",
    });
    expect(res.kind).toBe("flashed");
    if (res.kind !== "flashed") throw new Error("unreachable");
    expect(res.verified).toBe(true);
    // MCB CRC matched the 0xFF-filled segment without falling back to a full segment read-back.
    expect(dev.reads.filter((r) => r.addr === A[OBJ.LSM] && r.len === SIZE)).toEqual([]);
    const l4Writes = dev.writes.filter((w) => w.addr >= A[OBJ.LSM] && w.addr < A[OBJ.LSM] + SIZE);
    expect(l4Writes.map((w) => [w.addr - A[OBJ.LSM], w.data.toString("hex")])).toEqual([[4, "80"], [8, "00"], [60, "12"]]);
    const finalL4 = dev.segBytes(OBJ.LSM, 0, SIZE);
    expect(finalL4[0]).toBe(0xff);
    expect(finalL4[4]).toBe(0x80);
    expect(finalL4[5]).toBe(0xff);
    expect(finalL4[8]).toBe(0x00);
    expect(finalL4[9]).toBe(0xff);
    expect(finalL4[60]).toBe(0x12);
    expect(finalL4[127]).toBe(0xff);
  }, 30_000);
});

describe("System B full download image coverage on dataless segments", () => {
  const APP_ID = "M-02D9_A-6000-11-8F67";
  const SEG = `${APP_ID}_RS-04-00000`;
  const SIZE = 96;

  // Layout mirroring M-02D9 / M-035D:
  //   - offset 4..6: active parameter P-1 (24-bit = 0x68001b -> non-fill at 4 and 6)
  //   - offset 7..17: <Union SizeInBit="88"> (11 bytes)
  //       * offset 7 bit 7: active UP-1 (value 0 -> owned zero)
  //       * offset 8: NO declared <Parameter> (gap inside active union, optional via `includeGapParam`)
  //       * offset 9..17: inactive UP-2..UP-4 (values 0)
  //   - offset 18: active P-2 (value 1 -> non-fill at 18, 11-byte zero gap from offset 6 < 31)
  //   - offset 20..22: inactive union UP-5 (TypeColor RGB when `extraType === "color"`, else 24-bit int)
  //   - offset 60: active P-3 (value 0x05, 41-byte gap from offset 18 >= 31)
  const makeXml = (opts: {
    dip?: string;
    minEts?: string | null;
    fill?: string;
    includeGapParam?: boolean;
    extraType?: "int" | "int48" | "int64" | "color" | "hsv" | "rgbw" | "raw" | "none" | "frac" | "other" | "text" | "textOdd" | "float" | "float64" | "ip" | "ip6" | "ip128" | "packedHms24" | "packedMsm24" | "packedSm16" | "packedHms16" | "packedSm24" | "packedUnknown";
    extraBitOffset?: number;
    extraOffset?: number;
    preferPartial?: boolean;
    withModule?: boolean;
    mask?: string;
    allActive?: boolean;
    extraXml?: string;
    extraRefXml?: string;
    extraBlockRefXml?: string;
  } = {}) => {
    const dipAttr = opts.dip !== undefined ? ` DownloadInvisibleParameters="${opts.dip}"` : "";
    const minEtsAttr = opts.minEts === null ? "" : ` MinEtsVersion="${opts.minEts ?? "5.0"}"`;
    const extraTypeXml = opts.extraType === "color"
      ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeColor Space="RGB"/></ParameterType>`
      : opts.extraType === "hsv"
        ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeColor Space="HSV"/></ParameterType>`
        : opts.extraType === "rgbw"
          ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeColor Space="RGBW" SizeInBit="32"/></ParameterType>`
          : opts.extraType === "raw"
            ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeRawData MaxSize="3"/></ParameterType>`
            : opts.extraType === "none"
              ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeNone/></ParameterType>`
              : opts.extraType === "frac"
                ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeNumber SizeInBit="8.5" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>`
                : opts.extraType === "other"
                  ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypePicture SizeInBit="8"/></ParameterType>`
                  : opts.extraType === "text"
                    ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeText SizeInBit="24"/></ParameterType>`
                    : opts.extraType === "textOdd"
                      ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeText SizeInBit="12"/></ParameterType>`
                      : opts.extraType === "float"
                        ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeFloat Encoding="DPT 9" minInclusive="0" maxInclusive="100"/></ParameterType>`
                        : opts.extraType === "float64"
                          ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeFloat Encoding="IEEE-754 Double"/></ParameterType>`
                          : opts.extraType === "ip"
                            ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeIPAddress AddressType="HostAddress"/></ParameterType>`
                            : opts.extraType === "ip6"
                              ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeIPAddress AddressType="HostAddress" Version="IPv6"/></ParameterType>`
                              : opts.extraType === "ip128"
                                ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeIPAddress AddressType="HostAddress" SizeInBit="128"/></ParameterType>`
                                : opts.extraType === "int48"
                          ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeNumber SizeInBit="48" Type="unsignedInt" minInclusive="0" maxInclusive="281474976710655"/></ParameterType>`
                          : opts.extraType === "int64"
                            ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeNumber SizeInBit="64" Type="unsignedInt" minInclusive="0" maxInclusive="18446744073709551615"/></ParameterType>`
                            : opts.extraType === "packedHms24"
                              ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeTime SizeInBit="24" Unit="PackedDaysHoursMinutesAndSeconds" minInclusive="0" maxInclusive="86399"/></ParameterType>`
                              : opts.extraType === "packedMsm24"
                                ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeTime SizeInBit="24" Unit="PackedMinutesSecondsAndMilliseconds" minInclusive="0" maxInclusive="65535"/></ParameterType>`
                                : opts.extraType === "packedSm16"
                                  ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeTime SizeInBit="16" Unit="PackedSecondsAndMilliseconds" minInclusive="0" maxInclusive="65535"/></ParameterType>`
                                  : opts.extraType === "packedHms16"
                                    ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeTime SizeInBit="16" Unit="PackedDaysHoursMinutesAndSeconds" minInclusive="0" maxInclusive="65535"/></ParameterType>`
                                    : opts.extraType === "packedSm24"
                                      ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeTime SizeInBit="24" Unit="PackedSecondsAndMilliseconds" minInclusive="0" maxInclusive="65535"/></ParameterType>`
                                      : opts.extraType === "packedUnknown"
                                        ? `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeTime SizeInBit="16" Unit="PackedCustomUnit" minInclusive="0" maxInclusive="65535"/></ParameterType>`
                                        : `<ParameterType Id="${APP_ID}_PT-EXTRA"><TypeNumber SizeInBit="24" Type="unsignedInt" minInclusive="0" maxInclusive="16777215"/></ParameterType>`;
    const extraVal = opts.extraType === "color" || opts.extraType === "hsv" || opts.extraType === "rgbw" ? "#000000" : opts.extraType === "raw" ? "" : "0";
    const moduleDefs = opts.withModule
      ? `<ModuleDefs><ModuleDef Id="${APP_ID}_MD-1" Name="M1"><Arguments><Argument Id="${APP_ID}_MD-1_A-1" Name="Off"/></Arguments><Static><Parameters><Parameter Id="${APP_ID}_MD-1_P-1" Name="mp" ParameterType="${APP_ID}_PT-8" Text="mp" Value="0"><Memory CodeSegment="${SEG}" Offset="0" BitOffset="0" BaseOffset="${APP_ID}_MD-1_A-1"/></Parameter></Parameters><ParameterRefs><ParameterRef Id="${APP_ID}_MD-1_P-1_R-1" RefId="${APP_ID}_MD-1_P-1"/></ParameterRefs></Static><Dynamic/></ModuleDef></ModuleDefs>`
      : "";
    const inactiveParams = opts.allActive ? "" : `
  <Union SizeInBit="88">
    <Memory CodeSegment="${SEG}" Offset="7" BitOffset="0"/>
    <Parameter Id="${APP_ID}_UP-1" Name="u1" ParameterType="${APP_ID}_PT-1" Text="u1" Value="0" Offset="0" BitOffset="7"/>
    ${opts.includeGapParam ? `<Parameter Id="${APP_ID}_UP-GAP" Name="ugap" ParameterType="${APP_ID}_PT-8" Text="ugap" Value="0" Offset="1" BitOffset="0"/>` : ""}
    <Parameter Id="${APP_ID}_UP-2" Name="u2" ParameterType="${APP_ID}_PT-24" Text="u2" Value="0" Offset="2" BitOffset="0"/>
    <Parameter Id="${APP_ID}_UP-3" Name="u3" ParameterType="${APP_ID}_PT-24" Text="u3" Value="0" Offset="5" BitOffset="0"/>
    <Parameter Id="${APP_ID}_UP-4" Name="u4" ParameterType="${APP_ID}_PT-24" Text="u4" Value="0" Offset="8" BitOffset="0"/>
  </Union>
  <Union SizeInBit="24">
    <Memory CodeSegment="${SEG}" Offset="${opts.extraOffset ?? 20}" BitOffset="0"/>
    <Parameter Id="${APP_ID}_UP-5" Name="u5" ParameterType="${APP_ID}_PT-EXTRA" Text="u5" Value="${extraVal}" Offset="0" BitOffset="${opts.extraBitOffset ?? 0}"/>
  </Union>`;
    const inactiveRefs = opts.allActive ? "" : `
  <ParameterRef Id="${APP_ID}_UP-1_R-1" RefId="${APP_ID}_UP-1"/>
  ${opts.includeGapParam ? `<ParameterRef Id="${APP_ID}_UP-GAP_R-1" RefId="${APP_ID}_UP-GAP"/>` : ""}
  <ParameterRef Id="${APP_ID}_UP-2_R-2" RefId="${APP_ID}_UP-2"/>
  <ParameterRef Id="${APP_ID}_UP-3_R-3" RefId="${APP_ID}_UP-3"/>
  <ParameterRef Id="${APP_ID}_UP-4_R-4" RefId="${APP_ID}_UP-4"/>
  <ParameterRef Id="${APP_ID}_UP-5_R-5" RefId="${APP_ID}_UP-5"/>`;
    return `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-02D9"><ApplicationPrograms>
<ApplicationProgram Id="${APP_ID}" ApplicationNumber="24576" ApplicationVersion="17" MaskVersion="MV-07B0"${minEtsAttr} DefaultLanguage="en-US" LoadProcedureStyle="MergedProcedure" Name="DatalessBg">
<Static>
<Code><RelativeSegment Id="${SEG}" Name="Params" Size="${SIZE}" LoadStateMachine="4" Offset="0">${opts.mask ? `<Mask>${opts.mask}</Mask>` : ""}</RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${APP_ID}_PT-1"><TypeNumber SizeInBit="1" Type="unsignedInt" minInclusive="0" maxInclusive="1"/></ParameterType>
  <ParameterType Id="${APP_ID}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
  <ParameterType Id="${APP_ID}_PT-24"><TypeNumber SizeInBit="24" Type="unsignedInt" minInclusive="0" maxInclusive="16777215"/></ParameterType>
  ${extraTypeXml}
</ParameterTypes>
<Parameters>
  <Parameter Id="${APP_ID}_P-1" Name="p1" ParameterType="${APP_ID}_PT-24" Text="p1" Value="6815771"><Memory CodeSegment="${SEG}" Offset="4" BitOffset="0"/></Parameter>
  <Parameter Id="${APP_ID}_P-2" Name="p2" ParameterType="${APP_ID}_PT-8" Text="p2" Value="1"><Memory CodeSegment="${SEG}" Offset="18" BitOffset="0"/></Parameter>
  <Parameter Id="${APP_ID}_P-3" Name="p3" ParameterType="${APP_ID}_PT-8" Text="p3" Value="5"><Memory CodeSegment="${SEG}" Offset="60" BitOffset="0"/></Parameter>
  ${inactiveParams}
  ${opts.extraXml ?? ""}
</Parameters>
<ParameterRefs>
  <ParameterRef Id="${APP_ID}_P-1_R-1" RefId="${APP_ID}_P-1"/>
  <ParameterRef Id="${APP_ID}_P-2_R-2" RefId="${APP_ID}_P-2"/>
  <ParameterRef Id="${APP_ID}_P-3_R-3" RefId="${APP_ID}_P-3"/>
  ${inactiveRefs}
  ${opts.extraRefXml ?? ""}
</ParameterRefs>
<ComObjectTable><ComObject Id="${APP_ID}_O-1" Name="c1" Text="c1" Number="1" FunctionText="f" ObjectSize="1 Bit" ReadFlag="Disabled" WriteFlag="Enabled" CommunicationFlag="Enabled" TransmitFlag="Disabled" UpdateFlag="Disabled"/></ComObjectTable>
<ComObjectRefs><ComObjectRef Id="${APP_ID}_O-1_R-1" RefId="${APP_ID}_O-1"/></ComObjectRefs>
<AddressTable MaxEntries="16"/>
<AssociationTable MaxEntries="16"/>
<LoadProcedures>
  <LoadProcedure MergeId="2">
    <LdCtrlRelSegment AppliesTo="full" LsmIdx="4" Size="${SIZE}" Mode="1" Fill="${opts.fill ?? "0"}"/>
    <LdCtrlRelSegment AppliesTo="par" LsmIdx="4" Size="${SIZE}" Mode="0" Fill="${opts.fill ?? "0"}"/>
  </LoadProcedure>
  <LoadProcedure MergeId="4"><LdCtrlWriteRelMem AppliesTo="full,par" ObjIdx="4" Offset="0" Size="${SIZE}" Verify="true"/></LoadProcedure>
</LoadProcedures>
<Options${dipAttr}${opts.preferPartial ? ' PreferPartialDownloadIfApplicationLoaded="true"' : ""}/>
</Static>
${moduleDefs}
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${APP_ID}_PB-1" Name="main" Text="Main">
  <ParameterRefRef RefId="${APP_ID}_P-1_R-1"/>
  ${opts.allActive ? "" : `<ParameterRefRef RefId="${APP_ID}_UP-1_R-1"/>`}
  <ParameterRefRef RefId="${APP_ID}_P-2_R-2"/>
  <ParameterRefRef RefId="${APP_ID}_P-3_R-3"/>
  ${opts.extraBlockRefXml ?? ""}
  <ComObjectRefRef RefId="${APP_ID}_O-1_R-1"/>
</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;
  };

  test("DownloadInvisibleParameters=Background covers every declared parameter byte (bridging <31-byte fill gaps) while leaving undeclared gaps inside a <Union> outside the image", () => {
    // Full parameter coverage across offsets 4..18 -> one contiguous 15-byte A_Memory_Write.
    const fullXml = makeXml({ dip: "Background", includeGapParam: true });
    const fullCfg = parseAppConfig(fullXml);
    const fullTarget = buildRelativeSegmentTarget(fullCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
    const fullCov = fullDownloadImageCoverage(fullCfg, fullTarget.owned, { fillByte: 0 });
    for (let i = 0; i < SIZE; i++) {
      const want = (i >= 4 && i <= 18) || (i >= 20 && i <= 22) || i === 60;
      expect(Boolean(fullCov[i])).toBe(want);
    }
    const fullBuild = classify(fullCfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: parseLoadProcedures(fullXml) });
    const fullWrites = fullBuild.plan
      .filter((s) => s.op === "writeSegment" && s.lsm === 4)
      .map((s) => (s.op === "writeSegment" ? [s.offset, s.bytes.toString("hex")] : []));
    expect(fullWrites).toEqual([[4, "68001b000000000000000000000001"], [60, "05"]]);

    // With no <Parameter> at offset 8 (inside active <Union SizeInBit="88">), offset 8 stays outside
    // the image and splits the write into 4..7 and 9..18 (matching ETS on M-035D_A-2002-10-DC1B).
    const gapXml = makeXml({ dip: "Background", includeGapParam: false });
    const gapCfg = parseAppConfig(gapXml);
    const gapTarget = buildRelativeSegmentTarget(gapCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
    const gapCov = fullDownloadImageCoverage(gapCfg, gapTarget.owned, { fillByte: 0 });
    expect(gapCov[7]).not.toBe(0);
    expect(gapCov[8]).toBe(0);
    expect(gapCov[9]).not.toBe(0);
    const gapBuild = classify(gapCfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: parseLoadProcedures(gapXml) });
    const gapWrites = gapBuild.plan
      .filter((s) => s.op === "writeSegment" && s.lsm === 4)
      .map((s) => (s.op === "writeSegment" ? [s.offset, s.bytes.toString("hex")] : []));
    expect(gapWrites).toEqual([[4, "68001b00"], [9, "00000000000000000001"], [60, "05"]]);
  });

  test("DownloadInvisibleParameters=Background counts RGB/HSV TypeColor as 3 bytes, handles summed union bitOffset >= 8, and unset MinEtsVersion<5 uses declared-parameter coverage", () => {
    for (const extraType of ["color", "hsv"] as const) {
      const colorCfg = parseAppConfig(makeXml({ dip: "Background", extraType }));
      const colorTarget = buildRelativeSegmentTarget(colorCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
      const colorCov = fullDownloadImageCoverage(colorCfg, colorTarget.owned, { fillByte: 0 });
      expect([colorCov[19], colorCov[20], colorCov[21], colorCov[22], colorCov[23]]).toEqual([0, 0xff, 0xff, 0xff, 0]);
    }

    // Summed union + member bitOffset >= 8 (7 + 1 = 8): touches ONLY byte 8, leaving byte 7 untouched
    // (neither bridged into writes nor counted as an unowned declared byte when active under Fill=255).
    const shiftedUnion = `<Union SizeInBit="16"><Memory CodeSegment="${SEG}" Offset="7" BitOffset="7"/><Parameter Id="${APP_ID}_UP-SH" Name="sh" ParameterType="${APP_ID}_PT-1" Text="sh" Value="1" Offset="0" BitOffset="1"/></Union>`;
    const shiftedRef = `<ParameterRef Id="${APP_ID}_UP-SH_R-1" RefId="${APP_ID}_UP-SH"/>`;
    const shiftedXml = makeXml({ dip: "Background", allActive: true, extraXml: shiftedUnion, extraRefXml: shiftedRef });
    const shiftedCfg = parseAppConfig(shiftedXml);
    const shiftedTarget = buildRelativeSegmentTarget(shiftedCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
    const shiftedCov = fullDownloadImageCoverage(shiftedCfg, shiftedTarget.owned, { fillByte: 0 });
    expect([shiftedCov[6], shiftedCov[7], shiftedCov[8], shiftedCov[9]]).toEqual([0xff, 0, 0xff, 0]);
    const shiftedFillXml = makeXml({
      dip: "Background", fill: "255", allActive: true,
      extraXml: shiftedUnion, extraRefXml: shiftedRef, extraBlockRefXml: `<ParameterRefRef RefId="${APP_ID}_UP-SH_R-1"/>`,
    });
    const shiftedFillCfg = parseAppConfig(shiftedFillXml);
    const shiftedFillTarget = buildRelativeSegmentTarget(shiftedFillCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 255 })!;
    expect(fullDownloadImageCoverage(shiftedFillCfg, shiftedFillTarget.owned)).toEqual(shiftedFillTarget.owned);

    for (const minEts of ["3.0f", "4.0"]) {
      const legacyCfg = parseAppConfig(makeXml({ minEts, includeGapParam: true }));
      const legacyTarget = buildRelativeSegmentTarget(legacyCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
      const legacyCov = fullDownloadImageCoverage(legacyCfg, legacyTarget.owned, { fillByte: 0 });
      expect(legacyCov.slice(8, 18).every((b) => b === 0xff)).toBe(true);
    }
  });

  test("DownloadInvisibleParameters=None (including MinEtsVersion<5) or unset with MinEtsVersion>=5 stays owned-only", () => {
    for (const opts of [{ dip: "None", minEts: "4.0" }, { dip: "None", minEts: "5.0" }, { minEts: "5.0" }, { minEts: "5.7.2" }, { minEts: "6.0" }]) {
      const xml = makeXml({ ...opts, includeGapParam: true });
      const cfg = parseAppConfig(xml);
      const target = buildRelativeSegmentTarget(cfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
      const cov = fullDownloadImageCoverage(cfg, target.owned, { fillByte: 0 });
      expect(cov).toEqual(target.owned);
      expect(cov.slice(8, 18).every((b) => b === 0)).toBe(true);
      const build = classify(cfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: parseLoadProcedures(xml) });
      const writes = build.plan
        .filter((s) => s.op === "writeSegment" && s.lsm === 4)
        .map((s) => (s.op === "writeSegment" ? [s.offset, s.bytes.toString("hex")] : []));
      expect(writes).toEqual([[4, "68001b00"], [18, "01"], [60, "05"]]);
    }
  });

  test("refuses unproven dataless background coverage cases with specific reasons", () => {
    const refuseMsg = (fn: () => unknown, pattern: RegExp) => {
      expect(fn).toThrow(expect.objectContaining({ code: "FULL_DOWNLOAD_SEGMENT_UNKNOWN", message: expect.stringMatching(pattern) }));
    };

    // Non-zero Fill on a filled allocation with unowned declared parameter bytes: refuse in both
    // planFullDownload and direct fullDownloadImageCoverage(cfg, owned) omitting opts.fillByte;
    // pass when every declared parameter byte is already owned.
    const fillXml = makeXml({ dip: "Background", fill: "255", includeGapParam: true });
    const fillCfg = parseAppConfig(fillXml);
    const fillTarget = buildRelativeSegmentTarget(fillCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 255 })!;
    refuseMsg(() => classify(fillCfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: parseLoadProcedures(fillXml) }), /Fill=0xff/);
    refuseMsg(() => fullDownloadImageCoverage(fillCfg, fillTarget.owned), /Fill=0xff/);
    const fillAllActCfg = parseAppConfig(makeXml({ dip: "Background", fill: "255", allActive: true }));
    const fillAllActTarget = buildRelativeSegmentTarget(fillAllActCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 255 })!;
    expect(fullDownloadImageCoverage(fillAllActCfg, fillAllActTarget.owned)).toEqual(fillAllActTarget.owned);

    // Module parameters on a dataless Background segment: refuse.
    const modCfg = parseAppConfig(makeXml({ dip: "Background", withModule: true }));
    refuseMsg(() => fullDownloadImageCoverage(modCfg, new Array(SIZE).fill(0), { fillByte: 0 }), /module parameter/);

    // TypeRawData, unsupported TypeColor space (RGBW), TypeNone/unmodeled TypePicture with memory, fractional SizeInBit: refuse.
    for (const extraType of ["raw", "rgbw", "none", "frac", "other"] as const) {
      const cfg = parseAppConfig(makeXml({ dip: "Background", extraType }));
      refuseMsg(() => fullDownloadImageCoverage(cfg, new Array(SIZE).fill(0), { fillByte: 0 }), /unknown width/);
    }
    // Unaligned byte-oriented parameters (TypeColor/TypeText/TypeFloat/TypeIPAddress at non-zero bit offset, or non-byte-multiple TypeText) and unsupported Float width: refuse.
    for (const extraType of ["color", "text", "float", "ip"] as const) {
      const cfg = parseAppConfig(makeXml({ dip: "Background", extraType, extraBitOffset: 1 }));
      refuseMsg(() => fullDownloadImageCoverage(cfg, new Array(SIZE).fill(0), { fillByte: 0 }), /unaligned byte-oriented/);
    }
    const oddTextCfg = parseAppConfig(makeXml({ dip: "Background", extraType: "textOdd" }));
    refuseMsg(() => fullDownloadImageCoverage(oddTextCfg, new Array(SIZE).fill(0), { fillByte: 0 }), /unaligned byte-oriented/);
    const float64Cfg = parseAppConfig(makeXml({ dip: "Background", extraType: "float64" }));
    refuseMsg(() => fullDownloadImageCoverage(float64Cfg, new Array(SIZE).fill(0), { fillByte: 0 }), /unsupported width 64 bits/);
    for (const extraType of ["ip6", "ip128"] as const) {
      const ipCfg = parseAppConfig(makeXml({ dip: "Background", extraType }));
      refuseMsg(() => fullDownloadImageCoverage(ipCfg, new Array(SIZE).fill(0), { fillByte: 0 }), /unsupported width 128 bits/);
    }

    // >6-byte integer (> MAX_INT_BYTES) refused; 6-byte (48-bit) integer accepted.
    const int64Cfg = parseAppConfig(makeXml({ dip: "Background", extraType: "int64" }));
    refuseMsg(() => fullDownloadImageCoverage(int64Cfg, new Array(SIZE).fill(0), { fillByte: 0 }), /> 6/);
    const int48Cfg = parseAppConfig(makeXml({ dip: "Background", extraType: "int48" }));
    const int48Cov = fullDownloadImageCoverage(int48Cfg, new Array(SIZE).fill(0), { fillByte: 0 });
    expect(int48Cov.slice(20, 26)).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    expect(int48Cov[26]).toBe(0);

    // Proven packed TypeTime (unit, sizeInBit) layouts accepted; unproven packed layouts or non-zero bitOffset refused.
    for (const [extraType, bytes] of [["packedHms24", 3], ["packedMsm24", 3], ["packedSm16", 2]] as const) {
      const cfg = parseAppConfig(makeXml({ dip: "Background", extraType }));
      const cov = fullDownloadImageCoverage(cfg, new Array(SIZE).fill(0), { fillByte: 0 });
      expect(cov.slice(20, 20 + bytes)).toEqual(new Array(bytes).fill(0xff));
      expect(cov[20 + bytes]).toBe(0);
    }
    for (const [extraType, extraBitOffset] of [["packedHms16", 0], ["packedSm24", 0], ["packedUnknown", 0], ["packedSm16", 1]] as const) {
      const cfg = parseAppConfig(makeXml({ dip: "Background", extraType, extraBitOffset }));
      refuseMsg(() => fullDownloadImageCoverage(cfg, new Array(SIZE).fill(0), { fillByte: 0 }), /packed time layout/);
    }

    // Active TypeRawData filling its full 4 + MaxSize reservation (all 7 bytes owned) passes under Background;
    // a shorter payload leaving trailing MaxSize bytes unowned still refuses.
    const rawActiveXml = (val: string) => makeXml({
      dip: "Background", allActive: true, extraType: "raw",
      extraXml: `<Parameter Id="${APP_ID}_P-RAW" Name="raw" ParameterType="${APP_ID}_PT-EXTRA" Text="raw" Value="${val}"><Memory CodeSegment="${SEG}" Offset="30" BitOffset="0"/></Parameter>`,
      extraRefXml: `<ParameterRef Id="${APP_ID}_P-RAW_R-1" RefId="${APP_ID}_P-RAW"/>`,
      extraBlockRefXml: `<ParameterRefRef RefId="${APP_ID}_P-RAW_R-1"/>`,
    });
    const rawFullCfg = parseAppConfig(rawActiveXml("AQID")); // 3 bytes == MaxSize="3" -> 7 bytes owned
    const rawFullTarget = buildRelativeSegmentTarget(rawFullCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
    expect(fullDownloadImageCoverage(rawFullCfg, rawFullTarget.owned, { fillByte: 0 })).toEqual(rawFullTarget.owned);
    const rawShortCfg = parseAppConfig(rawActiveXml("")); // 0 bytes < MaxSize="3" -> trailing 3 bytes unowned
    const rawShortTarget = buildRelativeSegmentTarget(rawShortCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
    refuseMsg(() => fullDownloadImageCoverage(rawShortCfg, rawShortTarget.owned, { fillByte: 0 }), /unknown width/);

    // Out-of-bounds parameter, missing CodeSegment, and unreferenced <Parameter> (no ParameterRef): refuse.
    const oobCfg = parseAppConfig(makeXml({ dip: "Background", extraOffset: SIZE - 2 }));
    refuseMsg(() => fullDownloadImageCoverage(oobCfg, new Array(SIZE).fill(0), { fillByte: 0 }), /reaching offset/);
    const noSegCfg = parseAppConfig(makeXml({
      dip: "Background", allActive: true,
      extraXml: `<Parameter Id="${APP_ID}_P-NOSEG" Name="ns" ParameterType="${APP_ID}_PT-8" Text="ns" Value="0"><Memory Offset="30" BitOffset="0"/></Parameter>`,
      extraRefXml: `<ParameterRef Id="${APP_ID}_P-NOSEG_R-1" RefId="${APP_ID}_P-NOSEG"/>`,
    }));
    refuseMsg(() => fullDownloadImageCoverage(noSegCfg, new Array(SIZE).fill(0), { fillByte: 0 }), /no CodeSegment/);
    const noSegUnionCfg = parseAppConfig(makeXml({
      dip: "Background", allActive: true,
      extraXml: `<Union SizeInBit="8"><Memory Offset="30" BitOffset="0"/><Parameter Id="${APP_ID}_UP-NOSEG" Name="uns" ParameterType="${APP_ID}_PT-8" Text="uns" Value="0" Offset="0" BitOffset="0"/></Union>`,
      extraRefXml: `<ParameterRef Id="${APP_ID}_UP-NOSEG_R-1" RefId="${APP_ID}_UP-NOSEG"/>`,
    }));
    refuseMsg(() => fullDownloadImageCoverage(noSegUnionCfg, new Array(SIZE).fill(0), { fillByte: 0 }), /no CodeSegment/);
    const unrefCfg = parseAppConfig(makeXml({
      dip: "Background", allActive: true,
      extraXml: `<Parameter Id="${APP_ID}_P-UNREF" Name="ur" ParameterType="${APP_ID}_PT-8" Text="ur" Value="0"><Memory CodeSegment="${SEG}" Offset="30" BitOffset="0"/></Parameter>`,
    }));
    refuseMsg(() => fullDownloadImageCoverage(unrefCfg, new Array(SIZE).fill(0), { fillByte: 0 }), /no ParameterRef/);

    // Unproven option (MinEtsVersion unset, zero/malformed MinEtsVersion, or unknown DownloadInvisibleParameters)
    // refuses with the option refusal when unowned params exist (even alongside a module or TypeRawData param),
    // and passes when every declared parameter byte is already owned.
    for (const opts of [{ minEts: null }, { minEts: "0.0" }, { minEts: "3bogus" }, { dip: "All", minEts: "5.0" }, { minEts: null, withModule: true }, { minEts: null, extraType: "raw" as const }]) {
      const cfg = parseAppConfig(makeXml(opts));
      const target = buildRelativeSegmentTarget(cfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
      refuseMsg(() => fullDownloadImageCoverage(cfg, target.owned, { fillByte: 0 }), /DownloadInvisibleParameters/);
    }
    const allActCfg = parseAppConfig(makeXml({ minEts: null, allActive: true }));
    const allActTarget = buildRelativeSegmentTarget(allActCfg, new Map(), 4, { ownIdleUnionDefaults: true, fullFill: 0 })!;
    expect(fullDownloadImageCoverage(allActCfg, allActTarget.owned, { fillByte: 0 })).toEqual(allActTarget.owned);

    // Dataless segment with <Mask> is refused across capabilities, fresh full download, partial full download,
    // and direct fullDownloadImageCoverage; mismatched ownership length also refuses.
    const maskXml = makeXml({ dip: "Background", preferPartial: true, mask: Buffer.alloc(SIZE, 0xff).toString("base64") });
    const maskCfg = parseAppConfig(maskXml);
    const maskProc = parseLoadProcedures(maskXml);
    expect(classify(maskCfg).capabilities().fullDownload).toBe(false);
    refuseMsg(() => fullDownloadImageCoverage(maskCfg, new Array(SIZE).fill(0), { fillByte: 0 }), /<Mask> without <Data>/);
    refuseMsg(() => classify(maskCfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: maskProc }), /<Mask> without <Data>/);
    const unitMemory = { params: Buffer.alloc(SIZE, 0x00), paramsAt: 0x4000, paramsMcb: null, comObj: Buffer.from([0, 1, 0x00, 0x00]), comObjAt: 0x5200, comObjMcb: null };
    refuseMsg(() => classify(maskCfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: maskProc, unitHoldsApplication: true, unitMemory }), /<Mask> without <Data>/);
    const bgCfg = parseAppConfig(makeXml({ dip: "Background" }));
    refuseMsg(() => fullDownloadImageCoverage(bgCfg, [0, 0], { fillByte: 0 }), /ownership has 2/);
  });

  test("refuses unaligned Float/IPAddress and unsupported Float widths in image builds and skips them cleanly on read-back", () => {
    const floatBit1Xml = makeXml({
      dip: "None", minEts: "5.0", allActive: true, extraType: "float",
      extraXml: `<Parameter Id="${APP_ID}_P-F1" Name="f1" ParameterType="${APP_ID}_PT-EXTRA" Text="f1" Value="42"><Memory CodeSegment="${SEG}" Offset="30" BitOffset="1"/></Parameter>`,
      extraRefXml: `<ParameterRef Id="${APP_ID}_P-F1_R-1" RefId="${APP_ID}_P-F1"/>`,
      extraBlockRefXml: `<ParameterRefRef RefId="${APP_ID}_P-F1_R-1"/>`,
    });
    const floatBit1Cfg = parseAppConfig(floatBit1Xml);
    expect(() => buildRelativeSegmentTarget(floatBit1Cfg, new Map(), 4, { ownIdleUnionDefaults: true }))
      .toThrow(expect.objectContaining({ code: "PARAM_FLOAT_UNSUPPORTED" }));
    expect(() => classify(floatBit1Cfg).planFullDownload("MV-07B0", { ia: "1.1.1", params: new Map(), links: [], proc: parseLoadProcedures(floatBit1Xml) }))
      .toThrow(expect.objectContaining({ code: "PARAM_FLOAT_UNSUPPORTED" }));
    const floatBit1Readback = buildRelativeSegmentTarget(floatBit1Cfg, new Map(), 4, { textRefusals: "skip" })!;
    expect(floatBit1Readback.refused.has(`${APP_ID}_P-F1_R-1`)).toBe(true);
    expect(floatBit1Readback.owned.slice(30, 33)).toEqual([0, 0, 0]);
    expect(floatBit1Readback.bytes.subarray(30, 33).toString("hex")).toBe("000000");

    const float64Xml = makeXml({
      dip: "None", minEts: "5.0", allActive: true, extraType: "float64",
      extraXml: `<Parameter Id="${APP_ID}_P-F64" Name="f64" ParameterType="${APP_ID}_PT-EXTRA" Text="f64" Value="1.5"><Memory CodeSegment="${SEG}" Offset="30" BitOffset="0"/></Parameter>`,
      extraRefXml: `<ParameterRef Id="${APP_ID}_P-F64_R-1" RefId="${APP_ID}_P-F64"/>`,
      extraBlockRefXml: `<ParameterRefRef RefId="${APP_ID}_P-F64_R-1"/>`,
    });
    const float64Cfg = parseAppConfig(float64Xml);
    expect(() => buildRelativeSegmentTarget(float64Cfg, new Map(), 4, { ownIdleUnionDefaults: true }))
      .toThrow(expect.objectContaining({ code: "PARAM_FLOAT_UNSUPPORTED" }));
    const float64Readback = buildRelativeSegmentTarget(float64Cfg, new Map(), 4, { textRefusals: "skip" })!;
    expect(float64Readback.refused.has(`${APP_ID}_P-F64_R-1`)).toBe(true);
    expect(float64Readback.owned.slice(30, 38)).toEqual(new Array(8).fill(0));

    const ipBit1Xml = makeXml({
      dip: "None", minEts: "5.0", allActive: true, extraType: "ip",
      extraXml: `<Parameter Id="${APP_ID}_P-IP1" Name="ip1" ParameterType="${APP_ID}_PT-EXTRA" Text="ip1" Value="203.0.113.1"><Memory CodeSegment="${SEG}" Offset="30" BitOffset="1"/></Parameter>`,
      extraRefXml: `<ParameterRef Id="${APP_ID}_P-IP1_R-1" RefId="${APP_ID}_P-IP1"/>`,
      extraBlockRefXml: `<ParameterRefRef RefId="${APP_ID}_P-IP1_R-1"/>`,
    });
    const ipBit1Cfg = parseAppConfig(ipBit1Xml);
    expect(() => buildRelativeSegmentTarget(ipBit1Cfg, new Map(), 4, { ownIdleUnionDefaults: true }))
      .toThrow(expect.objectContaining({ code: "PARAM_IP_ADDRESS_UNSUPPORTED" }));
    const ipBit1Readback = buildRelativeSegmentTarget(ipBit1Cfg, new Map(), 4, { textRefusals: "skip" })!;
    expect(ipBit1Readback.refused.has(`${APP_ID}_P-IP1_R-1`)).toBe(true);
    expect(ipBit1Readback.owned.slice(30, 35)).toEqual([0, 0, 0, 0, 0]);
    expect(ipBit1Readback.bytes.subarray(30, 35).toString("hex")).toBe("0000000000");

    // IPv6 (Version="IPv6") and explicit SizeInBit="128" TypeIPAddress also refuse loudly.
    for (const extraType of ["ip6", "ip128"] as const) {
      const cfg = parseAppConfig(makeXml({
        dip: "None", minEts: "5.0", allActive: true, extraType,
        extraXml: `<Parameter Id="${APP_ID}_P-IPW" Name="ipw" ParameterType="${APP_ID}_PT-EXTRA" Text="ipw" Value="203.0.113.1"><Memory CodeSegment="${SEG}" Offset="30" BitOffset="0"/></Parameter>`,
        extraRefXml: `<ParameterRef Id="${APP_ID}_P-IPW_R-1" RefId="${APP_ID}_P-IPW"/>`,
        extraBlockRefXml: `<ParameterRefRef RefId="${APP_ID}_P-IPW_R-1"/>`,
      }));
      expect(() => buildRelativeSegmentTarget(cfg, new Map(), 4, { ownIdleUnionDefaults: true }))
        .toThrow(expect.objectContaining({ code: "PARAM_IP_ADDRESS_UNSUPPORTED" }));
      expect(buildRelativeSegmentTarget(cfg, new Map(), 4, { textRefusals: "skip" })!.refused.has(`${APP_ID}_P-IPW_R-1`)).toBe(true);
    }

    // System B hidden rule === "default": unaligned Float refuses with PARAM_FLOAT_UNSUPPORTED even with partial active overlap,
    // and records in refused (not hiddenRefused) under read-back.
    for (const overlapOffset of [30, 17] as const) {
      // offset 17 bit 1 spans bytes 17..19, partially overlapping active P-2 at offset 18.
      const hiddenFloatCfg = parseAppConfig(makeXml({
        minEts: "5.0", allActive: true, extraType: "float",
        extraXml: `<Parameter Id="${APP_ID}_P-HF1" Name="hf1" ParameterType="${APP_ID}_PT-EXTRA" Text="hf1" Value="42"><Memory CodeSegment="${SEG}" Offset="${overlapOffset}" BitOffset="1"/></Parameter>`,
        extraRefXml: `<ParameterRef Id="${APP_ID}_P-HF1_R-1" RefId="${APP_ID}_P-HF1"/>`,
      }));
      expect(() => buildRelativeSegmentTarget(hiddenFloatCfg, new Map(), 4, { ownIdleUnionDefaults: true }))
        .toThrow(expect.objectContaining({ code: "PARAM_FLOAT_UNSUPPORTED" }));
      const rb = buildRelativeSegmentTarget(hiddenFloatCfg, new Map(), 4, { textRefusals: "skip" })!;
      expect(rb.refused.has(`${APP_ID}_P-HF1_R-1`)).toBe(true);
      expect(rb.hiddenRefused.has(`${APP_ID}_P-HF1_R-1`)).toBe(false);
    }

    // Hidden valid-layout IPAddress (Value="") under both Background (unshown) and MinEtsVersion 5.0 (rule === "default"),
    // and hidden Float with out-of-range DPT-9 default on System B go to hiddenRefused rather than refused on read-back
    // so a device that activates that branch keeps its valid value.
    for (const dip of ["Background", undefined] as const) {
      const hiddenValidIpCfg = parseAppConfig(makeXml({
        ...(dip ? { dip } : {}), minEts: "5.0", allActive: true, extraType: "ip",
        extraXml: `<Parameter Id="${APP_ID}_P-HIP" Name="hip" ParameterType="${APP_ID}_PT-EXTRA" Text="hip" Value=""><Memory CodeSegment="${SEG}" Offset="30" BitOffset="0"/></Parameter>`,
        extraRefXml: `<ParameterRef Id="${APP_ID}_P-HIP_R-1" RefId="${APP_ID}_P-HIP"/>`,
      }));
      const hiddenValidIpRb = buildRelativeSegmentTarget(hiddenValidIpCfg, new Map(), 4, { textRefusals: "skip" })!;
      expect(hiddenValidIpRb.refused.has(`${APP_ID}_P-HIP_R-1`)).toBe(false);
      expect(hiddenValidIpRb.hiddenRefused.has(`${APP_ID}_P-HIP_R-1`)).toBe(true);
    }

    const hiddenOorFloatCfg = parseAppConfig(makeXml({
      minEts: "5.0", allActive: true, extraType: "float",
      extraXml: `<Parameter Id="${APP_ID}_P-HOOR" Name="hoor" ParameterType="${APP_ID}_PT-EXTRA" Text="hoor" Value="1000000"><Memory CodeSegment="${SEG}" Offset="30" BitOffset="0"/></Parameter>`,
      extraRefXml: `<ParameterRef Id="${APP_ID}_P-HOOR_R-1" RefId="${APP_ID}_P-HOOR"/>`,
    }));
    const hiddenOorFloatRb = buildRelativeSegmentTarget(hiddenOorFloatCfg, new Map(), 4, { textRefusals: "skip" })!;
    expect(hiddenOorFloatRb.refused.has(`${APP_ID}_P-HOOR_R-1`)).toBe(false);
    expect(hiddenOorFloatRb.hiddenRefused.has(`${APP_ID}_P-HOOR_R-1`)).toBe(true);

    // System 7 absolute segment: both active and hidden default unaligned Float/IPAddress refuse on write and skip cleanly on read-back;
    // hidden unaligned Float under DownloadInvisibleParameters="Background" (template rule) is also cleared from `hidden` on read-back,
    // and valid-layout hidden Float/IPAddress with unencodable default goes to hiddenRefused (not refused).
    const absXml = (active: boolean, kind: "float" | "ip", opts: { bit?: number; val?: string; dip?: string } = {}) => {
      const A7 = "M-0006_A-0048-01-0001";
      const S7 = `${A7}_AS-4000`;
      const pt = kind === "float"
        ? `<ParameterType Id="${A7}_PT-1"><TypeFloat Encoding="DPT 9" minInclusive="0" maxInclusive="100"/></ParameterType>`
        : `<ParameterType Id="${A7}_PT-1"><TypeIPAddress AddressType="HostAddress"/></ParameterType>`;
      const val = opts.val ?? (kind === "float" ? "42" : "203.0.113.1");
      const valAttr = val === undefined ? "" : ` Value="${val}"`;
      const optEl = opts.dip ? `<Options DownloadInvisibleParameters="${opts.dip}"/>` : "";
      return `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0006"><ApplicationPrograms>
<ApplicationProgram Id="${A7}" ApplicationNumber="72" ApplicationVersion="1" MaskVersion="MV-0705" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="AbsLayout">
<Static>
<Code><AbsoluteSegment Id="${S7}" Address="16384" Size="8"><Data>${Buffer.alloc(8).toString("base64")}</Data></AbsoluteSegment></Code>
<ParameterTypes>${pt}</ParameterTypes>
<Parameters><Parameter Id="${A7}_P-1" Name="p1" ParameterType="${A7}_PT-1" Text="p1"${valAttr}><Memory CodeSegment="${S7}" Offset="0" BitOffset="${opts.bit ?? 1}"/></Parameter></Parameters>
<ParameterRefs><ParameterRef Id="${A7}_P-1_R-1" RefId="${A7}_P-1"/></ParameterRefs>
<ComObjectTable/><ComObjectRefs/><AddressTable MaxEntries="4"/><AssociationTable MaxEntries="4"/><LoadProcedures/>${optEl}
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A7}_PB-1" Name="b" Text="b">${active ? `<ParameterRefRef RefId="${A7}_P-1_R-1"/>` : ""}</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;
    };
    for (const [kind, code] of [["float", "PARAM_FLOAT_UNSUPPORTED"], ["ip", "PARAM_IP_ADDRESS_UNSUPPORTED"]] as const) {
      for (const active of [true, false]) {
        const cfg7 = parseAppConfig(absXml(active, kind));
        expect(() => buildAbsoluteSegmentTargets(cfg7, new Map())).toThrow(expect.objectContaining({ code }));
        const rb = buildAbsoluteSegmentTargets(cfg7, new Map(), { textRefusals: "skip" });
        expect(rb).toHaveLength(1);
        expect(rb[0].refused.has("M-0006_A-0048-01-0001_P-1_R-1")).toBe(true);
        expect(rb[0].owned).toEqual(new Array(8).fill(0));
        expect(rb[0].hidden).toEqual(new Array(8).fill(0));
        expect(rb[0].bytes.toString("hex")).toBe("0000000000000000");
      }
    }
    const s7BgUnaligned = buildAbsoluteSegmentTargets(parseAppConfig(absXml(false, "float", { bit: 1, dip: "Background" })), new Map(), { textRefusals: "skip" });
    expect(s7BgUnaligned[0].refused.has("M-0006_A-0048-01-0001_P-1_R-1")).toBe(true);
    expect(s7BgUnaligned[0].hidden).toEqual(new Array(8).fill(0));
    const s7HiddenValidIp = buildAbsoluteSegmentTargets(parseAppConfig(absXml(false, "ip", { bit: 0, val: "" })), new Map(), { textRefusals: "skip" });
    expect(s7HiddenValidIp[0].refused.has("M-0006_A-0048-01-0001_P-1_R-1")).toBe(false);
    expect(s7HiddenValidIp[0].hiddenRefused.has("M-0006_A-0048-01-0001_P-1_R-1")).toBe(true);
    const s7HiddenOorFloat = buildAbsoluteSegmentTargets(parseAppConfig(absXml(false, "float", { bit: 0, val: "1000000" })), new Map(), { textRefusals: "skip" });
    expect(s7HiddenOorFloat[0].refused.has("M-0006_A-0048-01-0001_P-1_R-1")).toBe(false);
    expect(s7HiddenOorFloat[0].hiddenRefused.has("M-0006_A-0048-01-0001_P-1_R-1")).toBe(true);
  });

  test("refuses <Memory> parameters lacking CodeSegment in relativeSegmentTarget instead of assuming LSM 4", () => {
    const plainNoSeg = parseAppConfig(makeXml({
      dip: "None", minEts: "5.0", allActive: true,
      extraXml: `<Parameter Id="${APP_ID}_P-NOSEG" Name="ns" ParameterType="${APP_ID}_PT-8" Text="ns" Value="7"><Memory Offset="30" BitOffset="0"/></Parameter>`,
      extraRefXml: `<ParameterRef Id="${APP_ID}_P-NOSEG_R-1" RefId="${APP_ID}_P-NOSEG"/>`,
      extraBlockRefXml: `<ParameterRefRef RefId="${APP_ID}_P-NOSEG_R-1"/>`,
    }));
    expect(() => buildRelativeSegmentTarget(plainNoSeg, new Map(), 4, { ownIdleUnionDefaults: true }))
      .toThrow(expect.objectContaining({ code: "PARAM_CODE_SEGMENT_MISSING" }));
    expect(() => buildRelativeSegmentTarget(plainNoSeg, new Map(), 4, { textRefusals: "skip" }))
      .toThrow(expect.objectContaining({ code: "PARAM_CODE_SEGMENT_MISSING" }));

    // Unreferenced <Memory> parameter lacking CodeSegment also refuses rather than being silently omitted from constantsAlone.
    const unrefNoSeg = parseAppConfig(makeXml({
      dip: "None", minEts: "5.0", allActive: true,
      extraXml: `<Parameter Id="${APP_ID}_P-UNREF-NOSEG" Name="uns" ParameterType="${APP_ID}_PT-8" Text="uns" Value="7"><Memory Offset="30" BitOffset="0"/></Parameter>`,
    }));
    expect(() => buildRelativeSegmentTarget(unrefNoSeg, new Map(), 4, { ownIdleUnionDefaults: true }))
      .toThrow(expect.objectContaining({ code: "PARAM_CODE_SEGMENT_MISSING" }));

    const unionNoSeg = parseAppConfig(makeXml({
      dip: "None", minEts: "5.0", allActive: true,
      extraXml: `<Union SizeInBit="8"><Memory Offset="30" BitOffset="0"/><Parameter Id="${APP_ID}_UP-NOSEG" Name="uns" ParameterType="${APP_ID}_PT-8" Text="uns" Value="7" Offset="0" BitOffset="0"/></Union>`,
      extraRefXml: `<ParameterRef Id="${APP_ID}_UP-NOSEG_R-1" RefId="${APP_ID}_UP-NOSEG"/>`,
      extraBlockRefXml: `<ParameterRefRef RefId="${APP_ID}_UP-NOSEG_R-1"/>`,
    }));
    expect(() => buildRelativeSegmentTarget(unionNoSeg, new Map(), 4, { ownIdleUnionDefaults: true }))
      .toThrow(expect.objectContaining({ code: "PARAM_CODE_SEGMENT_MISSING" }));

    // Reached module-instance parameter lacking CodeSegment refuses; an unreached imported instance does not block builds.
    const modDef = `<ModuleDefs><ModuleDef Id="${APP_ID}_MD-1" Name="M1"><Arguments><Argument Id="${APP_ID}_MD-1_A-1" Name="Off"/></Arguments><Static><Parameters><Parameter Id="${APP_ID}_MD-1_P-1" Name="mp" ParameterType="${APP_ID}_PT-8" Text="mp" Value="3"><Memory Offset="0" BitOffset="0" BaseOffset="${APP_ID}_MD-1_A-1"/></Parameter></Parameters><ParameterRefs><ParameterRef Id="${APP_ID}_MD-1_P-1_R-1" RefId="${APP_ID}_MD-1_P-1"/></ParameterRefs></Static><Dynamic><ChannelIndependentBlock><ParameterBlock Id="${APP_ID}_MD-1_PB-1" Name="mb" Text="mb"><ParameterRefRef RefId="${APP_ID}_MD-1_P-1_R-1"/></ParameterBlock></ChannelIndependentBlock></Dynamic></ModuleDef></ModuleDefs>`;
    const modNoSegXml = makeXml({ dip: "None", minEts: "5.0", allActive: true })
      .replace("</Dynamic>", `<Module Id="${APP_ID}_MD-1_M-1" RefId="${APP_ID}_MD-1"><NumericArg RefId="${APP_ID}_MD-1_A-1" Value="30"/></Module></Dynamic>`)
      .replace("</Static>", `</Static>${modDef}`);
    const modNoSeg = parseAppConfig(modNoSegXml);
    expect(() => buildRelativeSegmentTarget(modNoSeg, new Map(), 4, { ownIdleUnionDefaults: true }))
      .toThrow(expect.objectContaining({ code: "PARAM_CODE_SEGMENT_MISSING" }));

    const unreachedModXml = makeXml({ dip: "None", minEts: "5.0", allActive: true })
      .replace("</Dynamic>", `<choose ParamRefId="${APP_ID}_P-2_R-2"><when test="=99"><Module Id="${APP_ID}_MD-1_M-1" RefId="${APP_ID}_MD-1"><NumericArg RefId="${APP_ID}_MD-1_A-1" Value="30"/></Module></when></choose></Dynamic>`)
      .replace("</Static>", `</Static>${modDef}`);
    const unreachedMod = parseAppConfig(unreachedModXml);
    const unreachedInstances = [{ id: "MD-1_M-1_MI-1", refId: "MD-1_M-1", args: [{ refId: "MD-1_A-1", value: "30" }] }];
    expect(() => buildRelativeSegmentTarget(unreachedMod, new Map(), 4, { moduleInstances: unreachedInstances, ownIdleUnionDefaults: true })).not.toThrow();
    expect(() => buildRelativeSegmentTarget(unreachedMod, new Map(), 4, { moduleInstances: unreachedInstances, textRefusals: "skip" })).not.toThrow();
    const unreachedModel = toAppModel(unreachedMod, { includeUnions: true, instances: unreachedInstances });
    const fakeImg = Buffer.alloc(SIZE);
    fakeImg[30] = 0x6d;
    expect(decodeParameterImage(unreachedModel, 4, fakeImg, { requireCodeSegment: true }).has(`${APP_ID}_MD-1_M-1_MI-1_P-1_R-1`)).toBe(false);
  });
});
