import { KnxDevice, KnxError, OBJECT_TYPE_KNXNETIP, type LoadPlan, type SecurityObjectTables, SENDER_ENTRY, planSystemBGaFlash, planSystemBFullDownload, appId, runLoadPlan, withVerifyMode, withVerifyModeEchoed, iaToNum, compareDeclaredProp, readGroupTables, readGroupTablesMv0705, assocFormOf, ASSOC_TABLE_DESCRIPTION, type AssocForm, loadedTableAddr, readMcbTable, mcbProves, mcbProvenRegions, MCB_ELEMENT_BYTES, type McbEntry, GroupTableUnreadable, OBJ, PID, lsmState, STATE } from "@busforge/knx";
import { toAppModel, unmappedParamRefs } from "./application.ts";
import { buildRelativeSegmentTarget, colorBits, declaredHiddenOptions, fullDownloadParamImage, minEtsMajor, type RelativeSegmentTarget, mergeRelativeTarget, differingFF, leaveUnreadUnchanged, verifyMaskedBytes, confirmedMatch, type ConfirmedOnlyRange, buildAbsoluteSegmentTargets, wholeBytes, refuseColorWrites, refuseCalculationWrites, differingConstants, type ConstantDifference } from "./deviceimage.ts";
import { refuseRawDataWrites } from "./rawdata.ts";
import { resolveModuleInstances } from "./modules.ts";
import { assertComObjectTableStable } from "./comobjtable.ts";
import { buildComObjectTable, comObjectTableRefusal, refuseObjectZeroOverride, programIdStamp, withLinkedCommFlags, linkedBitObjects, refuseAppCommOffLinks, downloadPluginRefusal, withInstanceOverrides, refuseUnwritableOverrides, decodeComObjectTable, decodeComObjectTableMv0705, comObjFlagsDiffering, refuseUnknownDeviceFlags, changedEntryBits, type ComObjInstanceOverride, type ObservedComObjFlags, type OverridableBit } from "./comobjbuild.ts";
import { buildDeviceConfig, refuseUnreachedInstances, type DeviceCapabilities, type CfgComObjImage, type DeviceConfigBuild } from "./config.ts";
import { byteWidth, checkParamLayout, MAX_INT_BYTES, validRawMaxSize, decodeParameterImage, decodeAbsoluteImage, imageValueForm } from "./image.ts";
import { buildGroupTables, buildGroupTablesMv0705, decodeGroupTables, decodeGroupTablesMv0705, type ComObjectLink } from "./grouptables.ts";
import { assessParCoverage, malformedStepRefusal, fullDownloadParCoverage, systemBMasterResets, declaredPropChecks, relParamFillByte, relParamFullMode, declaredMcbWrites, unrunGrpSteps, lsmIdx, stepAddress, type ParCoverage, type LoadProcedures, type McbWrite } from "./loadproc.ts";
import { planAbsoluteParFlash, buildAbsoluteParFlash, absoluteStructuralBuild, planRelativeParFlash, planRelativeStructuralFlash, planRelativePartialFullDownload, changedOwned, differentialMask, declaredMcbRegions, type McbRegion, planAbsoluteStructuralFlash, refuseHiddenTemplate, absoluteStructuralImages, differingBytes, planAbsoluteFullDownload, absoluteFullStepRefusal, fullDownloadSegmentRefusal, absoluteFullForm, withClosing, withConfirmedRestart, planSystem7GaFlash, planSystem7TableBrackets, fullDownloadImageDigest, procedureSizeRefusal, relativeFullDownloadRefusal, type AbsFullSegment } from "./deviceflash.ts";
import { maskInfo, isMemoryMappedLsm, verifyModeDeclared, type MemoryModel, type SystemFamily } from "./masks.ts";
import { type AppConfig, type ModuleInstance } from "./appconfig.ts";
import type { AppModel, ParamBase } from "./application.ts";
import { ProductError } from "./errors.ts";
import { buildSecurityObject, readSecurityObject, type OtherDevice } from "./securityobject.ts";
import { bcu1Segment, bcu1ApplicationRefusal, decodeEmptyBcu1Tables, system1LoadRefusal, planSystem1Download, system1PreconditionRefusal, BCU1_EEPROM, BCU1_RUN_ERROR, SYSTEM1_GROUP_TABLES_REFUSAL, KNXIP_PID, type KnxIpDevice, type System1Download } from "./system1.ts";

// Progress reporting for long-running device operations: a phase label plus optional
// done/total counters (unit-agnostic; memory reads report bytes). Structurally identical
// to the server task queue's ProgressFn, defined here so the device domain has no
// dependency on the server.
export type ProgressFn = (phase: string, done?: number, total?: number) => void;

// ─────────────────────────────────────────────────────────────────────────────
// Device profiles: one strategy per KNX memory model.
//
// A KNX device's mask version (see masks.ts) fixes its MEMORY MODEL, and the memory
// model decides how we read its parameters/links off the bus and how we program them.
// Rather than re-detecting "is this MV-0705?" inline in every flash/read function (the
// old code did this five times, twice with DIFFERENT criteria), classify() resolves the
// device to exactly one DeviceProfile and every operation dispatches through it.
//
// The cardinal rule: a model we have NOT implemented does not fall through to a path that
// guesses. It resolves to UnsupportedProfile, whose every operation throws. That is the
// difference between "we don't support this device" (honest, explicit) and silently
// fabricating a wrong baseline or corrupting a table (the bug class this replaces).
//
// The profiles are PURE DEVICE DOMAIN: they receive an already-connected KnxDevice and
// context hooks (progress, backup persistence) and never touch transports, HTTP, the DB
// or the filesystem. The connect / mask-check / disconnect envelope lives in the server
// (withDeviceSession, apps/server deviceprofile.ts), which is the only glue left there.
// ─────────────────────────────────────────────────────────────────────────────

const LSM = OBJ.APP_PROGRAM; // System B parameter segment (LSM 4)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// After a LoadProcedure restart the device can be briefly unreachable while it reboots. Some
// devices are notably slow (M-008E answers only several seconds after the restart), so a single
// fixed pause then one connect would throw "device not answering" on the post-restart read and
// report a SUCCESSFUL flash as a failure. Re-establish the connection and wait for the device to
// answer a lightweight liveness probe, retrying with backoff. Throws only if the device never
// answers within the budget: `tries` probes it did not answer, and no earlier than `answerWithinMs`
// after the restart, however fast the probes fail (a negative L_Data.con returns at once). Timing is
// injectable for tests. A failed link to the interface reopens it and is retried for up to
// `linkDeadlineMs` (see LINK_ERRORS).
// RESTART_ANSWER_MS: the slowest return measured after A_Restart is about 14 s (the Auro presence
// detector's persistence records in the shipped evidence, apps/server/src/evidence-bundle.json: "answering
// again after 13679 ms"); the budget is twice that.
export const RESTART_ANSWER_MS = 30_000;
export async function reconnectAfterRestart(
  dev: Pick<KnxDevice, "connect" | "disconnect" | "deviceDescriptor" | "reopenTransport">,
  opts: { initialMs?: number; tries?: number; delayMs?: number; answerWithinMs?: number; linkDeadlineMs?: number; linkDown?: boolean } = {},
): Promise<void> {
  const { initialMs = 3000, tries = 6, delayMs = 2000, answerWithinMs = RESTART_ANSWER_MS, linkDeadlineMs = 120_000 } = opts;
  const start = Date.now();
  await sleep(initialMs);
  // `tries` counts the device's answers only; failures of the link to the interface are retried,
  // the link opened again each time, until `linkDeadlineMs` has passed since the restart.
  let linkDown = opts.linkDown ?? false;
  let deviceTries = 0;
  let lastErr: unknown;
  for (;;) {
    try {
      if (linkDown) {
        // Any failure to open the link again (no answer, no free channel yet, the interface without
        // its bus) is still the link, not the device.
        try { await dev.reopenTransport(); }
        catch (e) { throw Object.assign(e as Error, { linkFailure: true }); }
      }
      linkDown = false;
      await dev.connect();
      await dev.deviceDescriptor(); // probe: confirms the rebooted device answers before verifying
      return;
    } catch (e) {
      lastErr = e;
      try { await dev.disconnect(); } catch { /* connection may already be gone */ }
      if (isLinkError(e) || (e as { linkFailure?: boolean }).linkFailure) {
        linkDown = true;
        if (Date.now() - start >= linkDeadlineMs) {
          throw new KnxError("FLASH_UNVERIFIED_LINK_DOWN", `the link to the interface did not come back within ${Math.round(linkDeadlineMs / 1000)} s of the restart (${(e as Error).message}), so the write is not verified; it may well have landed: read the device back`);
        }
      } else if (++deviceTries >= tries && Date.now() - start >= answerWithinMs) break;
      await sleep(delayMs);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("device did not answer after restart");
}
// The link to the interface failed, not the device: an MDT IP interface stops serving its tunnels
// for 40-64 s and then drops them whenever the MDT IP router beside it restarts, so the tunnel is
// opened again until `linkDeadlineMs` has passed.
const LINK_ERRORS = new Set(["TUNNEL_CLOSED", "TUNNEL_CON_TIMEOUT", "TUNNEL_ACK_TIMEOUT", "TUNNEL_CONNECT_TIMEOUT", "TUNNEL_CONNECT_FAILED"]);
function isLinkError(e: unknown): boolean { return LINK_ERRORS.has((e as { code?: string } | undefined)?.code ?? ""); }

// A post-restart verify read can transiently mismatch while a slow device is still settling its
// memory (it answers the reconnect probe before every byte is stable). Read, check, and on a
// mismatch settle briefly and read ONCE more before declaring failure, so a momentary read does
// not report a successful flash as failed. A genuine mis-write still fails (it persists on re-read).
// Returns the final readback and whether it matched. Settle is injectable for tests.
export async function verifySettled<T>(read: () => Promise<T>, ok: (v: T) => boolean, settleMs = 1500): Promise<{ value: T; ok: boolean }> {
  let value = await read();
  if (!ok(value)) { await sleep(settleMs); value = await read(); }
  return { value, ok: ok(value) };
}

// Fold a segment's decoded device values into the programmed baseline.
//
// Only refs the memory image ENCODES appear in `deviceVals`, and only those may be
// re-baselined: a parameter with no memory offset (a channel-count that lives solely in the
// project, say) is unobservable on the bus, so the read must leave its baseline untouched
// rather than adopt the live value. Adopting it would mark an unflashed edit as "programmed"
// merely because the device cannot contradict it.
//
// For an observable ref: the device's value wins where it differs from what the project would
// write; where it agrees, the baseline is the project's own live value (and stays SPARSE, an
// absent entry meaning "holds the application default", which is exactly what it holds). A ref
// the image writes at its default although the project stores another value for it (`defaulted`,
// an inactive parameter) keeps the device's value: the project's value is not what it holds.
//
// A parameter the device's configuration activates and the project's does not (`device` known) is not
// compared with the project's image: there the image holds what the project writes for a hidden
// parameter (System 7 and System 1 its segment's <Data> byte, System B its default or nothing), not a
// value of the project's. It is compared with the value the project resolves it to under the device's
// configuration, in the form the image gives it (imageValueForm); where none resolves, or the image
// holds none of it, the device's value is recorded.
function foldDeviceValues(
  paramBase: Map<string, string>,
  deviceVals: Map<string, string>,
  projectVals: Map<string, string>,
  liveParams: Map<string, string>,
  model: AppModel,
  device?: DeviceRelevance,
  defaulted?: Set<string>,
): void {
  for (const [refId, devVal] of deviceVals) {
    if (device && !device.relevant.has(refId)) continue;
    const deviceOnly = device !== undefined && device.deviceActive.has(refId) && !device.projectActive.has(refId);
    const resolved = deviceOnly ? device.projectValues.get(refId) : undefined;
    const projectVal = deviceOnly ? (resolved === undefined ? undefined : imageValueForm(model, refId, resolved)) : projectVals.get(refId);
    if (projectVal !== devVal || (!deviceOnly && defaulted?.has(refId))) { paramBase.set(refId, devVal); continue; }
    const live = liveParams.get(refId);
    if (live === undefined) paramBase.delete(refId); else paramBase.set(refId, live);
  }
}

// A text field the read-back's build left unowned (textRefusals "skip": its byte layout is not
// shown by any capture) is compared neither way: its ref leaves the device values, so the read
// keeps the baseline it had instead of reporting the field in sync.
function dropUnownedText(model: AppModel, vals: Map<string, string>, segOf: (p: { codeSegment?: string }) => ReadonlyArray<number> | undefined): void {
  for (const ref of model.refs.values()) {
    const p = model.params.get(ref.paramId);
    if (!p || p.offset === undefined || model.types.get(p.typeId)?.base !== "Text") continue;
    const owned = segOf(p);
    if (owned && !owned[p.offset]) vals.delete(ref.id);
  }
}

// Ascending device addresses as runs of consecutive bytes.
function byteRanges(addresses: number[]): { address: number; length: number }[] {
  const out: { address: number; length: number }[] = [];
  for (const a of addresses) { const last = out[out.length - 1]; if (last && last.address + last.length === a) last.length++; else out.push({ address: a, length: 1 }); }
  return out;
}

// Which refs a read-back records drift for: the ones the project's configuration shows, plus the
// ones the DEVICE's configuration shows. Visibility depends on parameter values (a sensor type set
// to "none" hides every setting of that sensor), so relevance from the project alone skips exactly
// the settings the device has and the project lacks, and a later flash would silently reset them.
// The device's configuration is found by overlaying its values for every parameter active in the
// image (hidden Merker included, since they gate chooses too) on the project, repeated until the
// active set is stable; one that never settles is refused rather than half-read.
// `projectActive`, `deviceActive`: the parameters each configuration places in the image.
// `projectValues`: for the parameters only the device's configuration places, the value the project's
// own values resolve to under it (its values for them, the rest as the device holds them). They are
// resolved together; one that another of them, set back to the project's value, hides is resolved
// alone; one that resolves to none even then has none.
// `values`: the value each active ref resolves to.
interface ConfigRefs { shown: Set<string>; active: Set<string>; values: Map<string, string> }
interface DeviceRelevance { relevant: Set<string>; deviceConfig: Map<string, string>; projectActive: Set<string>; deviceActive: Set<string>; projectValues: Map<string, string>; }
function deviceRelevantRefs(
  deviceVals: Map<string, string>,
  liveParams: Map<string, string>,
  configFor?: (values: Map<string, string>) => ConfigRefs,
): DeviceRelevance | undefined {
  if (!configFor) return undefined;
  const project = configFor(liveParams);
  let cur = project;
  for (let i = 0; i < 16; i++) {
    const effective = new Map(liveParams);
    for (const [refId, v] of deviceVals) if (cur.active.has(refId)) effective.set(refId, v);
    const next = configFor(effective);
    if (next.active.size === cur.active.size && [...next.active].every((r) => cur.active.has(r))) {
      const deviceOnly = [...next.active].filter((r) => !project.active.has(r));
      const asProject = new Map(effective);
      for (const r of deviceOnly) { const v = liveParams.get(r); if (v === undefined) asProject.delete(r); else asProject.set(r, v); }
      const together = deviceOnly.length ? configFor(asProject).values : new Map<string, string>();
      const projectValues = new Map<string, string>();
      for (const r of deviceOnly) {
        let v = together.get(r);
        if (v === undefined) {
          const alone = new Map(effective);
          const own = liveParams.get(r);
          if (own === undefined) alone.delete(r); else alone.set(r, own);
          v = configFor(alone).values.get(r);
        }
        if (v !== undefined) projectValues.set(r, v);
      }
      return { relevant: new Set([...project.shown, ...next.shown]), deviceConfig: effective, projectActive: project.active, deviceActive: next.active, projectValues };
    }
    cur = next;
  }
  throw new ProductError("READBACK_UNSTABLE", "the parameters active under the device's configuration never settled; its state cannot be read back reliably");
}

// Whether every listed load-state machine is LOADED.
async function allLoaded(dev: KnxDevice, objs: number[], memMapped = false): Promise<boolean> {
  for (const obj of objs) if ((await lsmState(dev, obj, memMapped)) !== STATE.LOADED) return false;
  return true;
}

const byteDiff = (a: Buffer, b: Buffer): number => {
  if (a.length !== b.length) return Math.max(a.length, b.length);
  let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++; return d;
};

// A sender entry's last sequence is the device's own receive state, advanced by every telegram it
// accepts from that sender; only the listed addresses are configuration.
const senderAddresses = (t: Buffer) => { const out: number[] = []; for (let i = 0; i + SENDER_ENTRY <= t.length; i += SENDER_ENTRY) out.push(t.readUInt16BE(i)); return out.join(","); };
const sameSecurityObject = (a: SecurityObjectTables, b: SecurityObjectTables) =>
  a.groupKeys.equals(b.groupKeys) && a.goFlags.equals(b.goFlags) && senderAddresses(a.senders) === senderAddresses(b.senders);

// Only System B's secured tables are loaded the way ETS does it (planSecurityObjectLoad); on any
// other memory model the security object would be left behind the tables it belongs to.
function refuseSecureTables(ctx: { security?: SecureTablesCtx }, family: string): void {
  if (ctx.security) {
    throw new ProductError("SECURE_TABLES_UNSUPPORTED", `this device runs KNX Data Secure, and loading its security object with its group tables is implemented for System B devices only, not ${family}`);
  }
}

// Firmware families hardware-verified to persist their configuration at LoadCompleted rather than on
// the closing A_Restart, so a restart that does not reboot is not a failure (KnxDevice.restart's
// requireReboot=false path). Each entry is a manufacturer id PROVEN on real hardware by a power
// cycle: the parameter segment read back byte-identical after power-down. Everything NOT listed keeps
// the safe default — persistence happens on the restart (thelsing/knx, OpenKNX) — so an unproven
// device still refuses on a restart it could not confirm.
//   0x0085 GVS (K-BUS): AMMA-04/06.S full download survived a power cycle byte-identical.
const PERSIST_ON_LOAD_COMPLETED = new Set<number>([0x0085]);
const appManufacturer = (app: AppConfig): number => Number.parseInt(String(app.id).split("_")[0].replace("M-", ""), 16);

// Does this application's firmware persist at LoadCompleted (so the closing A_Restart need not prove
// a reboot)? Exported for the test that guards the default-strict gate: everything not in the
// hardware-verified allowlist must return false, or an OpenKNX device that failed to restart would
// be reported as programmed while it comes back factory-fresh.
export const persistsOnLoadCompleted = (app: AppConfig): boolean => PERSIST_ON_LOAD_COMPLETED.has(appManufacturer(app));

// Firmware families hardware-verified to INVALIDATE their running application when a table it
// references is unloaded underneath it, so a group-address flash must hold the application program
// object in its own load bracket across the rewrite (planSystemBGaFlash holdApplication).
//   0x0004 Jung (Insta stack): a table-only GA flash left all three tables LOADED and byte-perfect while
//   object 4 dropped to ERROR — the device answered management but ran no application, so every link was
//   dead, and only a full download recovered it. With the bracket the same flash keeps object 4 LOADED
//   and the re-pointed link answers on the bus.
// Everything NOT listed keeps the proven table-only bracket, because the extra LoadCompleted is not
// free: on a persist-at-LoadCompleted device (GVS) it triggers an additional flash persist, and the GVS
// smoke failed its very next parameter flash with DEVICE_NOT_ANSWERING when the bracket was applied
// universally. The safety net for an unlisted family is the guard in flashGroupTables: if a GA flash
// does break the application, the flash FAILS loudly (GA_FLASH_BROKE_APPLICATION) instead of reporting
// verified, and the fix is to add that family here once it is proven on hardware.
const HOLD_APPLICATION_ON_GA_FLASH = new Set<number>([0x0004]);
export const holdsApplicationOnGaFlash = (app: AppConfig): boolean => HOLD_APPLICATION_ON_GA_FLASH.has(appManufacturer(app));

// The structural flash (one bracket set over the application, the com-object table and both group
// tables, findings.md §28) is the family's rule, offered on every application its planner runs: ETS runs
// that bracket for a change of parameters and links on both families (the reverts of the Auro
// M-0081_A-FE01, Gira M-0008, Theben TheLuxa P300, Meteodata 140 S, MIX 2 and DALI-Gateway, the MDT
// BE-06001.02, and the com-object-table reshaping downloads of the Jung 400021SE and MDT BE-02001.02,
// each tested in tools/etsdiff.test.ts). Two firmware stacks stay off, hardware-shown not to take the
// bracket: thelsing/OpenKNX loses a download whose tables follow a long parameter write
// (planSystemBFullDownload, SETTLE_BEFORE_RESTART), the GVS stack (PERSIST_ON_LOAD_COMPLETED) failed its
// next flash after an extra LoadCompleted.
const structuralFirmwareOff = (app: AppConfig): boolean => !closesAtOnce(app) || persistsOnLoadCompleted(app);

// Firmware that persists its download on a timer after the last memory write and must be left alone
// before the restart, on a fresh connection (thelsing/OpenKNX, see planSystemBFullDownload). Every other
// System B download closes as ETS closes it: the restart on the same connection right after the steps
// that close it (Theben MIX 2, Jung 400021SE, GVS AMMA, Theben DALI-Gateway captures).
const SETTLE_BEFORE_RESTART = new Set<number>([0x00fa]);
const closesAtOnce = (app: AppConfig): boolean => !SETTLE_BEFORE_RESTART.has(appManufacturer(app));

// The bytes of the parameter segment ETS's image of a full download holds, per byte non-zero:
//  - a segment that declares a <Data> default image is imaged whole, or where it declares a <Mask>
//    the bytes the mask marks and those a parameter owns;
//  - a segment without <Data> holds only the owned bytes under DownloadInvisibleParameters="None" or
//    when DownloadInvisibleParameters is unset with MinEtsVersion 5 or later (OpenKNX RaumController,
//    Theben DALI-Gateway, M-0004/M-00A6/M-0288 captures: inactive union members and unused union
//    bytes stay outside the image), and every byte covered by any declared parameter (union members
//    included, leaving gaps with no declared parameter outside the image even inside a <Union>) under
//    DownloadInvisibleParameters="Background" or when unset with MinEtsVersion below 5 (M-0006,
//    M-0009, M-004E, M-006C, M-019C, M-02D9, M-035D and bussard's Mode-0 syn-relseg-dataless-hidden).
// A mask of another length than the segment, marking single bits, or on a dataless segment, a <Data>
// shorter than the segment, and dataless background/unproven coverage with module parameters,
// unknown-width or unaligned byte-oriented parameters (including unowned TypeRawData, unmodeled
// types, >6-byte integers, and unproven packed TypeTime units/widths), parameters lacking a
// CodeSegment, unreferenced parameters covering unowned bytes, unproven
// DownloadInvisibleParameters/MinEtsVersion combinations with unowned declared parameters, or a
// non-zero Fill on a filled allocation with unowned declared parameter bytes are refused: no capture
// shows them.
export function fullDownloadImageCoverage(
  app: AppConfig,
  owned: ReadonlyArray<number>,
  opts: { fillByte?: number } = {},
): number[] {
  const seg = app.segments.find((x) => x.lsm === LSM);
  if (!seg) return [...owned];
  if (seg.data.length === 0) {
    const fillByte = "fillByte" in opts
      ? opts.fillByte
      : (relParamFullMode(app.loadProcedures) !== "0" ? relParamFillByte(app.loadProcedures) : undefined);
    return datalessImageCoverage(app, seg, owned, fillByte);
  }
  if (seg.data.length !== owned.length) {
    throw new ProductError("FULL_DOWNLOAD_SEGMENT_UNKNOWN", `segment ${seg.id} declares ${seg.data.length} bytes of <Data> for ${owned.length}; the ETS captures show <Data> over the whole segment only, refusing to guess which bytes it writes`);
  }
  const mask = seg.mask;
  if (!mask) return owned.map(() => 0xff);
  if (mask.length !== owned.length || mask.some((b) => b !== 0 && b !== 0xff)) {
    throw new ProductError("FULL_DOWNLOAD_SEGMENT_UNKNOWN", `segment ${seg.id} declares a <Mask> of ${mask.length} bytes for ${owned.length}, or one that marks single bits; the ETS captures show whole-byte masks over the whole segment only, refusing to guess which bytes it writes`);
  }
  return owned.map((o, i) => (mask[i] || o ? 0xff : 0));
}

function datalessImageCoverage(
  app: AppConfig,
  seg: AppConfig["segments"][number],
  owned: ReadonlyArray<number>,
  fillByte?: number,
): number[] {
  if (seg.mask) {
    throw new ProductError("FULL_DOWNLOAD_SEGMENT_UNKNOWN", `segment ${seg.id} declares a <Mask> without <Data>; no ETS capture shows a mask on a dataless segment, refusing to guess which bytes it writes`);
  }
  if (seg.size !== owned.length) {
    throw new ProductError("FULL_DOWNLOAD_SEGMENT_UNKNOWN", `segment ${seg.id} is ${seg.size} bytes where ownership has ${owned.length}; refusing to guess its image coverage`);
  }
  const option = app.downloadInvisibleParameters;
  const major = minEtsMajor(app);
  if (option === "None" || (option === undefined && major !== undefined && major >= 5)) {
    return [...owned];
  }
  const backgroundCovered = option === "Background" || (option === undefined && major !== undefined && major < 5);
  const referencedParams = new Set<string>();
  for (const r of app.refs.values()) if (!r.moduleDefId) referencedParams.add(r.paramId);
  const allOwned = (from: number, to: number): boolean => {
    for (let at = from; at < to; at++) if (!owned[at]) return false;
    return true;
  };

  // On unproven option paths (!backgroundCovered), defer per-parameter refusals until we know
  // whether any normal declared parameter is already unowned (in which case the option refusal
  // itself is the primary reason). Under backgroundCovered, refuse immediately on the first hit.
  let firstParamRefusal: ProductError | undefined;
  const recordRefusal = (message: string) => {
    const err = new ProductError("FULL_DOWNLOAD_SEGMENT_UNKNOWN", message);
    if (backgroundCovered) throw err;
    firstParamRefusal ??= err;
  };

  const out = [...owned];
  for (const p of app.params.values()) {
    if (p.moduleDefId) {
      if ((p.hasMemory || p.offset !== undefined) && (!p.codeSegment || p.codeSegment === seg.id)) {
        const mode = backgroundCovered ? "dataless background image coverage" : "dataless image coverage";
        recordRefusal(`segment ${seg.id} has no <Data> and declares module parameter ${p.id}; no ETS capture shows ${mode} with module parameters, refusing to guess which bytes ETS writes`);
      }
      continue;
    }
    if (!p.hasMemory && p.offset === undefined) continue;
    if (!p.codeSegment) {
      recordRefusal(`segment ${seg.id} has no <Data> and declares memory parameter ${p.id} with no CodeSegment; refusing to guess its image coverage`);
      continue;
    }
    if (p.codeSegment !== seg.id) continue;
    const bitOffset = p.bitOffset ?? 0;
    if (p.offset === undefined || !Number.isInteger(p.offset) || p.offset < 0 || !Number.isInteger(bitOffset) || bitOffset < 0) {
      recordRefusal(`segment ${seg.id} has no <Data> and declares parameter ${p.id} with invalid memory offset ${String(p.offset)}:${String(p.bitOffset)}; refusing to guess its image coverage`);
      continue;
    }
    const t = app.types.get(p.typeId);
    if (t?.kind === "TypeRawData") {
      // A TypeRawData whose entire reserved span (4 + MaxSize) is already owned adds no unowned bytes.
      if (bitOffset === 0 && validRawMaxSize(t.maxSize) && p.offset + 4 + t.maxSize <= out.length && allOwned(p.offset, p.offset + 4 + t.maxSize)) {
        continue;
      }
      recordRefusal(`segment ${seg.id} has no <Data> and declares parameter ${p.id} with unknown width (${t.kind}); refusing to guess its image coverage`);
      continue;
    }
    const isPackedTime = t?.kind === "TypeTime" && !!t.unit?.startsWith("Packed");
    const layoutBase: ParamBase = !t
      ? "Other"
      : t.kind === "TypeTime"
        ? (isPackedTime ? "Time" : "Number")
        : t.kind === "TypeColor"
          ? (colorBits(app, p.typeId) !== undefined ? "Color" : "Other")
          : t.base;
    const bits = t?.kind === "TypeColor" ? (colorBits(app, p.typeId) ?? 0) : (t?.sizeInBit ?? 0);
    const layout = checkParamLayout(layoutBase, bits, bitOffset, isPackedTime ? t!.unit : undefined);
    if (!layout.ok) {
      if (layout.kind === "unknown-width") {
        recordRefusal(`segment ${seg.id} has no <Data> and declares parameter ${p.id} with unknown width (${t?.kind ?? "missing type"}); refusing to guess its image coverage`);
      } else if (layout.kind === "packed-time") {
        recordRefusal(`segment ${seg.id} has no <Data> and declares packed TypeTime parameter ${p.id} (${t!.unit}, ${bits} bits at bit offset ${bitOffset}); no ETS capture shows this packed time layout, refusing to guess its image coverage`);
      } else if (layout.kind === "float-width") {
        recordRefusal(`segment ${seg.id} has no <Data> and declares float parameter ${p.id} with unsupported width ${bits} bits; refusing to guess its image coverage`);
      } else if (layout.kind === "ip-width") {
        recordRefusal(`segment ${seg.id} has no <Data> and declares IP address parameter ${p.id} with unsupported width ${bits} bits; refusing to guess its image coverage`);
      } else if (layout.kind === "unaligned") {
        recordRefusal(`segment ${seg.id} has no <Data> and declares byte-oriented parameter ${p.id} (${t!.kind}) with ${bits} bits at bit offset ${bitOffset}; no ETS capture shows unaligned byte-oriented parameters, refusing to guess its image coverage`);
      } else {
        recordRefusal(`segment ${seg.id} has no <Data> and declares integer parameter ${p.id} spanning ${byteWidth(bits, bitOffset)} bytes (> ${MAX_INT_BYTES}); relativeSegmentTarget skips >6-byte integers and no ETS capture shows their dataless background coverage, refusing to guess`);
      }
      continue;
    }
    const { firstByte: first, span } = layout;
    if (p.offset + span > out.length) {
      recordRefusal(`segment ${seg.id} has no <Data> and declares parameter ${p.id} reaching offset ${p.offset + span} past ${out.length} bytes; refusing to guess its image coverage`);
      continue;
    }
    if (!referencedParams.has(p.id) && !allOwned(p.offset + first, p.offset + span)) {
      recordRefusal(`segment ${seg.id} has no <Data> and declares parameter ${p.id} with no ParameterRef; no ETS capture shows whether an unreferenced parameter is in ETS's image, refusing to guess`);
      continue;
    }
    for (let b = first; b < span; b++) if (!out[p.offset + b]) out[p.offset + b] = 0xff;
  }
  const hasUnownedDeclared = out.some((v, i) => v !== 0 && !owned[i]);
  if (!backgroundCovered) {
    if (hasUnownedDeclared) {
      throw new ProductError("FULL_DOWNLOAD_SEGMENT_UNKNOWN", `segment ${seg.id} has no <Data> with ${declaredHiddenOptions(app)}; no ETS capture shows whether unowned declared parameter bytes are in ETS's image, refusing to guess`);
    }
    if (firstParamRefusal) throw firstParamRefusal;
    return [...owned];
  }
  if (fillByte !== undefined && (fillByte & 0xff) !== 0 && hasUnownedDeclared) {
    throw new ProductError("FULL_DOWNLOAD_SEGMENT_UNKNOWN", `segment ${seg.id} has no <Data> and allocates filled with Fill=0x${(fillByte & 0xff).toString(16).padStart(2, "0")} under background image coverage; no ETS capture shows whether unowned declared parameter bytes hold 0x00 or the fill byte, refusing to guess`);
  }
  return out;
}

// An IP interface's KNXnet/IP settings: the additional individual addresses it serves its tunnelling
// connections from, and its IP configuration. ETS writes them into the KNXnet/IP parameter object (object
// type 11) when it downloads the application they belong to (the MV-0012 capture: PIDs 53, 55, 60-62). No
// System B or System 7 path of Busforge writes that object, and a full download unloads and reallocates
// every load object, so the full download is refused where the device holds such settings: where its
// application declares additional addresses (AdditionalAddressesCount; ETS gives every instance that many,
// so the project holds them even where an archive does not carry them), or where the project gives the
// instance an IP configuration or additional addresses. MaxTunnelingUserEntries alone does not: the MDT IP
// Interface/Router's System B application declares four, its instance holds no settings (the box's System 1
// application holds and writes them), and ETS's full download of it accesses no property of object type 11.
// A declaration that is not a number counts as declaring addresses.
export const declaresTunnelingEntries = (app: AppConfig): boolean => app.maxTunnelingUserEntries !== 0;
export const declaresAdditionalAddresses = (app: AppConfig): boolean => app.additionalAddressesCount !== 0;
// The settings as the project holds them for an instance; null or absent where it holds none.
export type KnxIpSettings = Pick<KnxIpDevice, "ipConfig" | "additionalAddresses"> | null | undefined;
export const holdsKnxIpSettings = (knxIp: KnxIpSettings): boolean =>
  !!knxIp && (knxIp.ipConfig !== null || knxIp.additionalAddresses.length > 0);
export const KNXIP_SETTINGS_REFUSAL: OperationRefusal = {
  code: "FULL_DOWNLOAD_TUNNELING_ENTRIES",
  message: "the device holds KNXnet/IP settings (tunnelling addresses or an IP configuration) that ETS writes into its KNXnet/IP parameter object and no full download of Busforge writes; refusing a full download that would reallocate the interface without them",
};
// Whether these settings are what keeps the full download from this device: its profile would offer it
// without them. A device refused for its family anyway reports that instead.
function fullDownloadRefusedForKnxIp(app: AppConfig, knxIp: KnxIpSettings): boolean {
  return (declaresAdditionalAddresses(app) || holdsKnxIpSettings(knxIp)) && classify({ ...app, additionalAddressesCount: 0 }).capabilities().fullDownload;
}
// The refusal an application's own declaration of additional addresses makes, which every instance holds: named
// among the application's refusals (operationRefusals), after any other reason its profile has.
const declaredKnxIpRefusal = (app: AppConfig): OperationRefusal | undefined =>
  fullDownloadRefusedForKnxIp(app, null) ? KNXIP_SETTINGS_REFUSAL : undefined;
// What the device's KNXnet/IP settings in the project keep Busforge from, on top of its application's own
// refusals (operationRefusals), as hardwareRefusals for its hardware. System 1 writes the settings itself.
export function knxIpRefusals(app: AppConfig, knxIp: KnxIpSettings): OperationRefusals {
  return classify(app).memoryModel !== "bcu1" && fullDownloadRefusedForKnxIp(app, knxIp) ? { fullDownload: KNXIP_SETTINGS_REFUSAL } : {};
}
// The planners' and the download's own refusal, with the code the download route answers.
function refuseKnxIpSettings(app: AppConfig, knxIp: KnxIpSettings): void {
  if (!declaresAdditionalAddresses(app) && !holdsKnxIpSettings(knxIp)) return;
  if (!classify({ ...app, additionalAddressesCount: 0 }).capabilities().fullDownload) {
    throw new ProductError("FULL_DOWNLOAD_UNSUPPORTED", "this application cannot be commissioned from scratch (and the device holds KNXnet/IP settings no Busforge full download writes)");
  }
  throw new ProductError(KNXIP_SETTINGS_REFUSAL.code, KNXIP_SETTINGS_REFUSAL.message);
}

// An operation the application itself keeps Busforge from running, with the code and message the
// operation refuses with. capabilities() withholds exactly the operations a profile's
// operationRefusals() names, and the server answers with the same code before anything is queued, so
// the UI can say why instead of offering a write that is then refused.
export interface OperationRefusal { code: string; message: string }
export type OperationRefusals = Partial<Record<"flashParams" | "flashLinks" | "fullDownload", OperationRefusal>>;

// The full download onto two-application hardware, whose Hardware2Program names a PEI program next to the
// application (@busforge/project CatalogProduct.peiProgram). That is a fact of the device's product, not
// of its application, so the caller that knows the product refuses with this before anything is queued
// (hardwareRefusals). No full download of Busforge loads a PEI program: the System B one unloads it first
// (rule R9) and loads only the parameter segment and the tables, and no ETS capture of ours shows how ETS
// loads one.
export const HARDWARE_PEI_PROGRAM_REFUSAL: OperationRefusal = {
  code: "HARDWARE_PEI_PROGRAM_UNSUPPORTED",
  message: "the device's hardware carries a PEI program next to its application; a full download loads the application only (on System B it unloads the PEI program first and never loads it again), and no ETS capture shows how ETS loads it, refusing before anything is sent",
};

function refuseWith(r: OperationRefusal): never {
  throw new ProductError(r.code, r.message);
}
function refuse(r: OperationRefusal | null | undefined): void {
  if (r) refuseWith(r);
}

// Every step a par-style write is held to must have an explicit disposition (executed / caller /
// documented skip). A step the model cannot execute blocks the write: running a partial recipe and
// reporting "programmed and verified" is exactly the silent-skip class this codebase refuses.
function parRefusal(coverage: ParCoverage, what: string): OperationRefusal | null {
  if (!coverage.blocked.length) return null;
  const details = [...new Set(coverage.blocked.map((b) => b.detail))].join("; ");
  return { code: "LOAD_STEP_UNSUPPORTED", message: `the device's load procedure declares ${coverage.blocked.length} step(s) this ${what} cannot execute yet (${details}); refusing to flash rather than run a partial recipe` };
}

// Guard a par download against its own declared load procedure.
function assertParCoverage(proc: LoadProcedures, model: "absolute" | "relative"): ParCoverage {
  const coverage = assessParCoverage(proc, model);
  refuse(parRefusal(coverage, "parameter download"));
  return coverage;
}

// The same for the System B full download, which runs a master reset the parameter download refuses.
function assertFullParCoverage(proc: LoadProcedures): ParCoverage {
  const coverage = fullDownloadParCoverage(proc);
  refuse(parRefusal(coverage, "parameter download"));
  return coverage;
}

// The absolute parameter flash follows the procedure the application declares; without one there is
// no bracket to follow.
function absoluteParRefusal(proc: LoadProcedures): OperationRefusal | null {
  if (proc.style === "DefaultProcedure" || proc.blocks.length === 0) {
    return { code: "LOAD_PROCEDURE_UNSUPPORTED", message: `device declares no usable load procedure (style ${proc.style}); cannot flash safely` };
  }
  return parRefusal(assessParCoverage(proc, "absolute"), "parameter download");
}

// What a System 7 group-address flash writes and is held to. Besides the address and association
// tables (objects 1 and 2), the com-object table's linked bits where the application names that
// table's segment (object 3). A memory-mapped device (MV-0700/0701) whose application names none is
// refused: its table cannot be located, and a newly linked object would be left without its linked
// bit. A property-mapped one (MV-0705) keeps the device's table untouched (l3 null): its full download
// is refused without that segment, so the table there was written by another tool. The declared steps
// addressed to those objects must each have a disposition, as for the parameter flash. A declared
// CompareProp is a read of the device, not a step on these tables: the group-address flash runs none,
// and whether it should run the application's checks first is an open question (docs/roadmap.md).
// The com-object table segment of a System 7 application where it names one with a template (<Data>).
function system7ComObjSegment(cfg: AppConfig): { address: number; size: number } | null {
  const segId = cfg.groupTables.comObjectSegment;
  const seg = segId === undefined ? undefined : cfg.absoluteSegments.find((s) => s.id === segId);
  return seg && seg.data.length > 0 ? { address: seg.address, size: seg.data.length } : null;
}
function system7GaScope(cfg: AppConfig, mask: string): { l3: { address: number; size: number } | null } | { refusal: OperationRefusal } {
  const l3 = system7ComObjSegment(cfg);
  if (!l3 && isMemoryMappedLsm(mask)) {
    return { refusal: { code: "FULL_DOWNLOAD_TABLE_SEGMENT_MISSING", message: "this application names no com-object table segment with a template; refusing a group-address flash that would leave newly linked objects without their link flag" } };
  }
  const tableSteps = { ...cfg.loadProcedures, blocks: cfg.loadProcedures.blocks.map((b) => ({ ...b, steps: b.steps.filter((st) => st.verb !== "LdCtrlCompareProp") })) };
  const refusal = parRefusal(assessParCoverage(tableSteps, "absolute", new Set([OBJ.ADDR_TABLE, OBJ.ASSOC_TABLE, ...(l3 ? [OBJ.COMOBJ_TABLE] : [])])), "group-address flash");
  if (refusal) return { refusal };
  // What the planner refuses for the application itself (its procedure style, where its tables go) is
  // refused here too, so the flash is not offered only to stop at the plan.
  try {
    planSystem7GaFlash(cfg, cfg.loadProcedures, buildGroupTablesMv0705([], 0), null);
  } catch (e) {
    if (e instanceof ProductError) return { refusal: { code: e.code, message: e.message } };
    throw e;
  }
  return { l3 };
}

// A loaded object's memory-control block as a download's verify reads it (readMcbTable). A read the
// device refuses or answers for another property proves nothing and leaves the segment to the read-back;
// a lost link stops the verify, which opens the link again (verifyAfterRestart).
async function verifyMcb(dev: KnxDevice, obj: number, size: number): Promise<McbEntry[] | null> {
  try { return await readMcbTable(dev, obj, size); }
  catch (e) { if (isLinkError(e)) throw e; return null; }
}

// What a loaded segment holds, as a download's verify compares it: each region whose CRC proves its
// slice of `expected` (mcbProvenRegions) stands as that slice, every other region is read from the
// device at `at`, and a segment whose CRCs prove nothing is read whole. These are the blocks ETS reads
// at the close of every download; a few property reads in place of one memory read per twelve bytes.
// A read of memory that an application without the extended memory services reaches with A_UserMemory,
// refused before any request (USER_MEMORY_UNSUPPORTED): null, the content not shown.
async function unreadIfUserMemory<T>(read: Promise<T>): Promise<T | null> {
  try { return await read; } catch (e) {
    if ((e as { code?: string }).code === "USER_MEMORY_UNSUPPORTED") return null;
    throw e;
  }
}
async function segmentContent(dev: KnxDevice, obj: number, expected: Buffer, at: number, onProgress?: (done: number, total: number) => void): Promise<Buffer> {
  const entries = await verifyMcb(dev, obj, expected.length);
  const proven = mcbProvenRegions(entries, expected);
  if (!entries || !proven) return dev.memRead(at, expected.length, undefined, onProgress);
  const held = Buffer.from(expected);
  let offset = 0;
  for (const [i, e] of entries.entries()) {
    if (!proven[i]) held.set(await dev.memRead(at + offset, e.size), offset);
    offset += e.size;
  }
  return held;
}

// What the group tables hold, as a download's verify compares them: a table whose CRCs prove it holds
// exactly the bytes in `t` (mcbProves) stands as those bytes, every other is read from the device. The
// small address and association tables are read whenever any table is not proven (readGroupTables reads
// them together: the association table's form is told from the address table's count), the com-object
// table only where its own CRC proves nothing.
async function groupTablesContent(dev: KnxDevice, t: { addr: Buffer; assoc: Buffer; comObj: Buffer }, assocForm: AssocForm): Promise<{ addr: Buffer; assoc: Buffer; comObj: Buffer }> {
  const proven = async (obj: number, bytes: Buffer) => mcbProves(await verifyMcb(dev, obj, bytes.length), bytes);
  const addr = await proven(OBJ.ADDR_TABLE, t.addr), assoc = await proven(OBJ.ASSOC_TABLE, t.assoc), comObj = await proven(OBJ.COMOBJ_TABLE, t.comObj);
  if (addr && assoc && comObj) return t;
  const read = await readGroupTables(dev, assocForm, undefined, comObj);
  return { addr: addr ? t.addr : read.addr, assoc: assoc ? t.assoc : read.assoc, comObj: comObj ? t.comObj : read.comObj };
}

// Run the procedure's declared CompareProp pre-flights (the hardware/application check
// ETS performs before a download). Read-only; a mismatch aborts before any write.
async function runDeclaredChecks(dev: KnxDevice, coverage: ParCoverage): Promise<void> {
  for (const c of coverage.checks) {
    const { ok, got } = await compareDeclaredProp(dev, c.obj, c.pid, c.expect, c.mask);
    if (!ok) {
      throw new ProductError("LOAD_PROC_CHECK_FAILED",
        `load-procedure check failed: object ${c.obj} property ${c.pid} reads ${got ? got.toString("hex") : "no element"} but the application declares ${c.expect.toString("hex")} (wrong hardware or application version?)`);
    }
  }
}

// The outcome of a flash operation, as a discriminated union so honesty is
// compiler-enforced: a "flashed" result MUST state whether it verified. The old shape
// (`verified?: boolean`) treated a forgotten field as verified at the persistence
// boundary (baseline reset), which is exactly the fake-green class this codebase bans.
// `structural`: the result of a structural flash (flashStructure), which covers the parameters and
// the group tables together.
// `confirmedOnly`: the bytes of a verified flash the device does not give back when read, verified by
// its write confirmation alone (confirmedMatch); absent when the read-back shows every byte.
// `restartUnproven`: the interface confirmed the closing A_Restart negatively and the device neither
// closed the connection nor answered on it, or the link to the interface failed while the restart was
// being proven (KnxDevice.acceptUnprovenRestart), so `verified` shows the device holds the bytes after
// the restart, not that it restarted and stored them.
// `readsFF` on a dry run: the bytes of `diffBytes` the device reads as FF (differingFF), where a device
// that does not give a byte back reads; absent where there is none, or the operation does not tell them.
// `leftFF`: the bytes the device reads as FF that the project has not changed since the device was last
// programmed, which this operation leaves alone and counts nowhere (leaveUnreadUnchanged); absent where
// there is none.
// `alwaysWrite` on a dry run: the operation is written even where `diffBytes` is 0, since it also writes
// state it does not read (the System 1 download) or what the device holds is not known (the System B
// parameter flash of a device never programmed from this project), so this dry run never reports unchanged.
// `constantsDiffer` on an unchanged result: the constant parameters (deviceimage.ts constantParams) the
// device holds other bits in, no change of the configuration, named so a difference that is no
// download marker is seen; absent where there is none.
export type FlashResult = (
  | { kind: "unchanged"; mask: string; imageBytes: number; backup: string; constantsDiffer?: ConstantDifference[] }
  | { kind: "dryRun"; mask: string; imageBytes: number; diffBytes: number; backup: string; imageDigest?: string; alwaysWrite?: true; readsFF?: ConfirmedOnlyRange[] }
  | { kind: "flashed"; mask: string; imageBytes: number; diffBytes: number; verified: boolean; backup: string; confirmedOnly?: ConfirmedOnlyRange[]; restartUnproven?: true; stamps?: ImageStamp[] }
) & { structural?: true; leftFF?: ConfirmedOnlyRange[] };

// One element of a load-state machine's memory-control block (PID 27: size, CRC control, access, CRC),
// as the closing reads of a download that wrote the application's parameters returned it: ETS's record of
// that download (LdCtrlLoadImageProp). `stamps` on a flashed result: the record of this download; absent
// where the operation keeps none.
// `written`: the download wrote that object's segment, so its image held it (a parameter flash writes only the
// application's).
export interface ImageStamp { obj: number; element: number; hex: string; written?: true }
function stampCollector(wrote: readonly number[]): { stamps: ImageStamp[]; onRead: (obj: number, pid: number, start: number, data: Buffer) => void } {
  const stamps: ImageStamp[] = [];
  return {
    stamps,
    onRead: (obj, pid, start, data) => {
      if (pid !== PID.MCB_TABLE) return;
      if (data.length === 0 || data.length % MCB_ELEMENT_BYTES !== 0) throw new ProductError("STAMP_UNREADABLE", `object ${obj} answered its memory-control block from element ${start} with ${data.length} bytes, not whole 8-byte elements`);
      for (let k = 0; (k + 1) * MCB_ELEMENT_BYTES <= data.length; k++) stamps.push({ obj, element: start + k, hex: data.subarray(k * MCB_ELEMENT_BYTES, (k + 1) * MCB_ELEMENT_BYTES).toString("hex"), ...(wrote.includes(obj) ? { written: true as const } : {}) });
    },
  };
}
// ETS's stamp check before a parameter download: it reads the stamps of the objects that hold the
// application (not the two group tables) and takes its differential download only where every one equals
// its record of its last download that wrote the parameters ("Differential Image Stamp does not match,
// falling back" otherwise: Theben MIX 2, whose firmware clears its download marker after the restart; a
// group-address download leaves the record as it was, Gira M-0008's revert).
// The unit's stamps as read now, null where the record holds none to compare.
// Only the regions ETS sends differentially count: their CRC-control byte (element byte 4) is 0. A region
// with another control byte is written whole whatever its stamp says (Theben DALI-Gateway: its com-object
// table, control 1, changed by a group-address download, and ETS's next parameter download still
// differential; Theben MIX 2, control 0 throughout, falls back).
export const checkedStamps = (record: ImageStamp[] | undefined): ImageStamp[] =>
  (record ?? []).filter((r) => r.obj !== OBJ.ADDR_TABLE && r.obj !== OBJ.ASSOC_TABLE && Buffer.from(r.hex, "hex")[4] === 0);
// `read`: every element of the record's application objects as the unit answers now, the checked ones and
// the others, so the regions of a segment are laid out from all of its elements.
async function currentStamps(dev: KnxDevice, record: ImageStamp[] | undefined): Promise<{ equal: boolean; read: ImageStamp[] } | null> {
  const checked = checkedStamps(record);
  if (!checked.length) return null;
  const read: ImageStamp[] = [];
  for (const r of (record ?? []).filter((x) => x.obj !== OBJ.ADDR_TABLE && x.obj !== OBJ.ASSOC_TABLE)) {
    const v = await dev.propReadIfPresent(r.obj, PID.MCB_TABLE, r.element);
    if (v?.length !== MCB_ELEMENT_BYTES) throw new ProductError("STAMP_UNREADABLE", `object ${r.obj} answered memory-control-block element ${r.element} with ${v ? `${v.length} bytes` : "no element"}, not 8 bytes`);
    read.push({ obj: r.obj, element: r.element, hex: v.toString("hex") });
  }
  return { equal: checked.every((c) => read.find((x) => x.obj === c.obj && x.element === c.element)?.hex === c.hex), read };
}
// The owned bytes a System B parameter flash writes: with the unit's stamps equal to the record, those
// that differ from the unit (`current`), region by region (differentialMask; `regions` as the application
// declares them, else as the unit's stamps report them); otherwise every owned byte. A byte the unit reads as
// FF says nothing of what it holds, so where the image differs there from the programmed baseline's (`base`,
// same size) it counts as changed, as it does for ETS, which compares with its record's image.
export function relativeParWriteSet(image: Buffer, current: Buffer, owned: ReadonlyArray<number>, mcb: McbWrite[], check: { equal: boolean; read: ImageStamp[] } | null, base?: Buffer | null): ReadonlyArray<number> {
  if (!check?.equal) return owned;
  const changed = changedOwned(image, current, owned);
  if (base && base.length === image.length) {
    for (let i = 0; i < image.length; i++) if (owned[i] && current[i] === 0xff && ((image[i] ^ base[i]) & owned[i]) !== 0) changed[i] = 0xff;
  }
  return differentialMask(changed, owned, declaredMcbRegions(mcb) ?? unitMcbRegions(check.read, LSM));
}
// The com-object table bytes a System B group-address flash writes into the table the unit keeps: where the record's
// download wrote the table (`record`, ImageStamp.written) and the unit's stamps equal the record, those that differ from
// the unit (`current`), region by region of the table's memory-control block as the unit reports it (differentialMask);
// otherwise the whole table. ETS's group-address download decides so: it compares with its image of the download its
// record comes from. MEAN WELL KNX-40E-1280D: after a full download, stamps equal, one region of CRC control 0, the one
// byte that differs; its revert, the record from a parameter download whose image held no com-object table, the table
// whole; Theben MIX 2: its application's stamp changed since the record, the table whole.
// A differential that selects no byte goes whole as well: no capture shows ETS's group-address download onto an
// unchanged com-object table (docs/roadmap.md).
export function relativeComObjWriteSet(comObj: Buffer, current: Buffer, record: ImageStamp[] | undefined, check: { equal: boolean; read: ImageStamp[] } | null): number[] {
  const whole = new Array<number>(comObj.length).fill(0xff);
  if (!check?.equal || !record?.some((r) => r.obj === OBJ.COMOBJ_TABLE && r.written)) return whole;
  const mask = differentialMask(differingBytes(comObj, current), whole, unitMcbRegions(check.read, OBJ.COMOBJ_TABLE));
  return mask.some((m) => m !== 0) ? mask : whole;
}
// An object's memory-control-block regions as the unit's stamps report them, in element order; null where none was read.
function unitMcbRegions(read: ImageStamp[], obj: number): McbRegion[] | null {
  const regions = read.filter((x) => x.obj === obj).sort((a, b) => a.element - b.element)
    .map((x) => { const b = Buffer.from(x.hex, "hex"); return { size: b.readUInt32BE(0), control: b[4] }; });
  return regions.length ? regions : null;
}

// The width of the unit's association table entries, as the unit describes the table (assocFormOf): ETS reads the
// description before a download and writes entries of that width. A description of another data type is refused, for
// a read as for a write; a unit describing no table property there is "undescribed", which only a read takes.
async function describedAssocForm(dev: KnxDevice, use: "read" | "write"): Promise<AssocForm> {
  const d = await dev.propertyDescription(ASSOC_TABLE_DESCRIPTION.object, ASSOC_TABLE_DESCRIPTION.pid, 0);
  const form = assocFormOf(d);
  if (form === null) throw new ProductError("ASSOC_TABLE_FORMAT_UNKNOWN", `the unit describes its association table with data type 0x${d.pdt.toString(16)}, neither of the two entry widths shown (PDT_GENERIC_02, PDT_GENERIC_04); refusing to ${use} it`);
  return form;
}
async function assocEntryBytes(dev: KnxDevice): Promise<2 | 4> {
  const form = await describedAssocForm(dev, "write");
  if (form === "undescribed") throw new ProductError("ASSOC_TABLE_FORMAT_UNKNOWN", "the unit describes no table property of its association table object, so the width of its entries is not known; refusing to write it");
  return form;
}
// ETS's partial form of the full download on a unit describing the short association table: no capture shows it.
const PARTIAL_SHORT_ASSOC_REFUSAL: OperationRefusal = {
  code: "ASSOC_TABLE_SHORT_UNSUPPORTED",
  message: "the unit holds this application, so the download takes ETS's partial form, and the unit's association table holds one byte per group index and object number; no capture shows ETS's partial form on such a unit, refusing to write it",
};
// The structural flash builds the association table in its long form only: no capture shows ETS's structural
// bracket on a unit describing the short one.
async function requireLongAssoc(dev: KnxDevice, what: string): Promise<4> {
  if ((await assocEntryBytes(dev)) !== 4) throw new ProductError("ASSOC_TABLE_SHORT_UNSUPPORTED", `the unit's association table holds one byte per group index and object number, which Busforge's ${what} does not build; refusing to write it`);
  return 4;
}

// How many group addresses and associations a System B unit takes is what its application declares
// (<AddressTable MaxEntries>, <AssociationTable MaxEntries>), the limit an ETS project holds a device to. The
// unit's own description of its tables (PID 23 maxElements) is no such limit: it equals the application's on the
// GVS AMMA, Jung 400021SE and MEAN WELL power supply, but the Theben DALI-Gateway describes fewer (1343 of 1744),
// the OpenKNX RaumController more (4095 of 2047) and the MDT IP Interface/Router one. Tables with more entries,
// and an application declaring no capacity, are refused before anything is written.
function refuseTablesOverCapacity(cfg: AppConfig, addr: Buffer, assoc: Buffer): void {
  const { addressMaxEntries: maxGas, associationMaxEntries: maxAssoc } = cfg.groupTables;
  if (maxGas === undefined || maxAssoc === undefined) {
    throw new ProductError("GA_TABLE_CAPACITY_UNDECLARED", "the application declares no capacity for its address or association table (<AddressTable>/<AssociationTable> MaxEntries), so how many links the unit takes is not known; refusing to write its tables");
  }
  const gas = addr.readUInt16BE(0), entries = assoc.readUInt16BE(0);
  if (gas > maxGas || entries > maxAssoc) {
    throw new ProductError("GA_TABLE_TOO_LARGE", `the tables hold ${gas} group addresses and ${entries} associations, more than the application declares the unit takes (${maxGas} group addresses, ${maxAssoc} associations); remove links or assign fewer group addresses`);
  }
}

// One prepared flash operation, handed to runFlashOp by a profile after it has read the
// device's current state and computed the diff. The profile supplies only the
// model-specific pieces; the safety-critical sequencing lives in runFlashOp.
export interface FlashOp {
  imageBytes: number;
  // The full download's image (deviceflash.ts fullDownloadImageDigest), reported by its dry run so a
  // caller can check the plan it compared with the device is the one this server writes.
  imageDigest?: string;
  diffBytes: number;
  // The bytes of diffBytes the device reads as FF (FlashResult.readsFF).
  readsFF?: ConfirmedOnlyRange[];
  // The bytes read as FF this operation leaves alone (FlashResult.leftFF).
  leftFF?: ConfirmedOnlyRange[];
  backup: string;                                 // representative path reported in the result
  backups: { file: string; bytes: Buffer }[];     // on-disk copies of the device's CURRENT state
  // The model-specific download (device restarts after). Where the device's read decides what goes on the
  // bus (read-compare), it returns the bytes it wrote, and the result's diffBytes is that count.
  write: () => Promise<void | number>;
  // The application's <Options SupportsExtendedMemoryServices>: which memory write service the device
  // takes (KnxDevice.setExtendedMemoryServices). Required, so no write path can leave it to the device.
  extendedMemory: boolean;
  // Post-restart read-back comparison. A byte it accepts on the device's write confirmation alone goes
  // into `confirmedOnly` (see confirmedOnlyMatch).
  verify: (confirmedOnly: ConfirmedOnlyRange[]) => Promise<boolean>;
  // A load-state machine this operation concerns is not LOADED (an interrupted earlier write left it
  // Loading, say), so equal bytes are no proof the device runs them. "rewrite": the bracket always
  // covers it, so run it even without a diff and let it finish the load. "refuse": the plan brackets
  // only what differs and could leave it as it is, with or without a diff.
  loadIncomplete?: "rewrite" | "refuse";
  // Written even where every byte compared is equal: the operation writes state it does not read, or what
  // the device holds is not known (FlashResult.alwaysWrite).
  alwaysWrite?: boolean;
  // Filled by `write` with the closing stamp reads of a download that writes the parameters (ImageStamp).
  stamps?: ImageStamp[];
  // The constant parameters the device differs in where nothing else differs (FlashResult.constantsDiffer).
  constantsDiffer?: ConstantDifference[];
}

// The bytes a write put on the bus where read-compare decides them (a memory-mapped System 7 mask): the
// result's diffBytes then (FlashOp.write); undefined elsewhere, where the planned count stands.
function sentBytes(readCompare: boolean): { add: (n: number) => void; total: () => number | undefined } {
  let n = 0;
  return { add: (b) => { n += b; }, total: () => (readCompare ? n : undefined) };
}

// A device that has just rebooted can still be starting its application and drop management frames
// for a while (the OpenKNX RaumController went silent 9 KB into the 21.6 KB read-back, the write
// itself committed and LOADED). One lost read is not a verdict on the write: reconnect and
// read once more; a second silence is reported as it is.
async function verifyAfterRestart(dev: KnxDevice, verify: () => Promise<boolean>): Promise<boolean> {
  try { return await verify(); }
  catch (e) {
    // A garbled secured frame, the device closing the link or answering only with another service (a
    // repetition of an earlier answer), or an interface reporting the device did not acknowledge
    // (still booting, also at a secured session's Sync request) is no verdict on the write either.
    const code = (e as { code?: string }).code;
    if (code !== "DEVICE_NOT_ANSWERING" && code !== "DEVICE_CLOSED_CONNECTION" && code !== "SECURE_ANSWER_REJECTED" && code !== "ANSWER_SERVICE_MISMATCH" && code !== "BUS_SEND_FAILED" && code !== "SECURE_SYNC_NOT_CONFIRMED" && !isLinkError(e)) throw e;
    try { await dev.disconnect(); } catch { /* the link may already be gone */ }
    await reconnectAfterRestart(dev, { initialMs: 5000, linkDown: isLinkError(e) });
    return verify();
  }
}

// The one flash sequence every memory model runs: persist the backups, short-circuit an
// unchanged device and a dry run, write, reconnect across the device's restart, verify.
// Centralized so the invariants (backup BEFORE any write, verify AFTER the restart,
// a "flashed" result always carrying a real verified flag) hold structurally for every
// current and future profile instead of by convention in four hand-rolled copies.
export async function runFlashOp(
  dev: KnxDevice, mask: string,
  ctx: { dryRun: boolean; persistBackups: PersistBackups } & WriteGate,
  op: FlashOp,
): Promise<FlashResult> {
  if (ctx.signal?.aborted) throw new ProductError("READ_ABORTED", "read aborted");
  // Persisting the device's current state is the FIRST step, structurally before any
  // write; the hook is injected (the server stores files on disk) so this layer stays
  // filesystem-free and the ordering is testable with a plain recording stub.
  const backup = ctx.persistBackups(op.backups, op.backup);
  const left = op.leftFF?.length ? { leftFF: op.leftFF } : {};
  if (op.loadIncomplete === "refuse") {
    throw new ProductError("DEVICE_LOAD_INCOMPLETE", "a load-state machine this flash concerns is not LOADED (an earlier write was interrupted), and this flash brackets only what differs, so it could leave it that way; a full download completes the load");
  }
  if (op.diffBytes === 0 && !op.loadIncomplete && !op.alwaysWrite) return { kind: "unchanged", mask, imageBytes: op.imageBytes, backup, ...(op.constantsDiffer?.length ? { constantsDiffer: op.constantsDiffer } : {}), ...left };
  if (ctx.dryRun) return { kind: "dryRun", mask, imageBytes: op.imageBytes, diffBytes: op.diffBytes, backup, ...(op.imageDigest ? { imageDigest: op.imageDigest } : {}), ...(op.alwaysWrite ? { alwaysWrite: true as const } : {}), ...(op.readsFF?.length ? { readsFF: op.readsFF } : {}), ...left };
  // Everything before this line only read the device; from here on the write runs to its end.
  ctx.beforeWrite?.();
  dev.clearConfirmedWrites();
  dev.setExtendedMemoryServices(op.extendedMemory);
  // The closing restart may end unproven (KnxDevice.acceptUnprovenRestart): this operation reads the
  // device back after it and names the gap in the result.
  dev.acceptUnprovenRestart(true);
  try {
    const written = await op.write();
    const restartUnproven = dev.restartUnproven;
    // A lost USB interface is finished for this operation (a stick that comes back is a new transport), so
    // nothing can read the device back here; a failed KNXnet/IP tunnel is opened again by the reconnect.
    const lost = dev.restartLinkFailure as (Error & { code?: string }) | null;
    if (lost?.code === "USB_INTERFACE_LOST") {
      throw new KnxError("FLASH_UNVERIFIED_LINK_DOWN", `the USB interface was lost while the device's restart was being proven (${lost.message}), so the write is not verified; it may well have landed: read the device back`);
    }
    await reconnectAfterRestart(dev, { linkDown: isLinkError(lost) });
    const confirmedOnly: ConfirmedOnlyRange[] = [];
    const verified = await verifyAfterRestart(dev, () => { confirmedOnly.length = 0; return op.verify(confirmedOnly); });
    return { kind: "flashed", mask, imageBytes: op.imageBytes, diffBytes: typeof written === "number" ? written : op.diffBytes, verified, backup, ...(verified && confirmedOnly.length ? { confirmedOnly } : {}), ...(restartUnproven ? { restartUnproven: true as const } : {}), ...(op.stamps ? { stamps: op.stamps } : {}), ...(op.leftFF?.length ? { leftFF: op.leftFF } : {}) };
  } finally { dev.acceptUnprovenRestart(false); }
}

// The read-back check of a segment read at `at` against the bytes it should hold, accepting the bytes
// the device does not give back where this operation's confirmed writes cover them (confirmedMatch).
// `before`: the segment as read before the operation, null where the operation did not read it (then
// every byte has to read back as written). The accepted runs are added to `confirmedOnly` once the
// returned check is the one the verify settles on (see settledMatch).
function confirmedOnlyMatch(dev: KnxDevice, at: number, want: Buffer, mask: ReadonlyArray<number | boolean>, before: Buffer | null) {
  return (back: Buffer) => confirmedMatch(back, want, mask, at, dev.confirmedWrites(), before);
}
function settledMatch(runs: ConfirmedOnlyRange[] | null, confirmedOnly: ConfirmedOnlyRange[]): boolean {
  if (runs === null) return false;
  confirmedOnly.push(...runs);
  return true;
}

const structural = async (r: Promise<FlashResult>): Promise<FlashResult> => ({ ...(await r), structural: true });

// The programmed-baseline read back off the bus (see readState). `paramBase` is sparse like
// device_parameters; the caller persists only the aspects whose *Read flag is true.
// `deviceConfig` is the configuration the read converged on: the project's values with the
// device's own value for every parameter active in its image. It is what the device numbers its
// com-objects by; parameters without a memory offset carry the project's value, since the device
// cannot show them. Absent when the parameters were not read or no configuration was supplied.
// `comObjFlags`: what the device's com-object table shows of each object's flags and priority, by
// object number (decodeComObjectTable, decodeComObjectTableMv0705); absent where the read does not
// cover the table, or could not read it (`comObjFlagsUnreadable` says why: a read of parameters and
// links that has succeeded is not ended by it).
// `hiddenDiffer`: where a read compares them (absolute segments whose configuration hides any parameter bit), the
// device's bytes whose bits of the parameters the read's configuration hides (DeviceSegmentTarget.hidden) are not
// the image's, as address ranges; absent where no such bit was compared.
export interface DeviceReadback { mask: string; paramsRead: boolean; linksRead: boolean; paramBase: Map<string, string>; links: ComObjectLink[]; deviceConfig?: Map<string, string>; comObjFlags?: Map<number, ObservedComObjFlags>; comObjFlagsUnreadable?: string; hiddenDiffer?: { address: number; length: number }[]; }

// The flags a read takes from a com-object table, or why the table gave none: any failure of reading or
// decoding the table alone (a table not loaded, one that contradicts itself or the application, a read
// the device refuses) leaves the flags open; a cancel still ends the read. The table is read with the rest
// of the device's data (readComObjTable) and decoded with it, after the reads (comObjFlagsOf).
type ComObjTableRead = { bytes: Buffer } | { unreadable: string };
const unreadable = (e: unknown) => `${(e as { code?: string }).code ?? "ERROR"}: ${e instanceof Error ? e.message : String(e)}`;
async function readComObjTable(read: () => Promise<Buffer>, signal?: AbortSignal): Promise<ComObjTableRead> {
  try { return { bytes: await read() }; } catch (e) {
    if (signal?.aborted) throw e;
    return { unreadable: unreadable(e) };
  }
}
function comObjFlagsOf(table: ComObjTableRead, decode: (bytes: Buffer) => Map<number, ObservedComObjFlags>, signal?: AbortSignal): Pick<DeviceReadback, "comObjFlags" | "comObjFlagsUnreadable"> {
  if ("unreadable" in table) return { comObjFlagsUnreadable: table.unreadable };
  try { return { comObjFlags: decode(table.bytes) }; } catch (e) {
    if (signal?.aborted) throw e;
    return { comObjFlagsUnreadable: unreadable(e) };
  }
}
// A System B device's com-object table: [count u16] then two bytes per object. A count beyond the highest
// object number the application declares (`declared`) is not this application's table.
async function readSystemBComObjTable(dev: KnxDevice, declared: number, signal?: AbortSignal): Promise<Buffer> {
  const at = await loadedTableAddr(dev, OBJ.COMOBJ_TABLE, "com-object table");
  const count = (await dev.memRead(at, 2, undefined, undefined, signal)).readUInt16BE(0);
  if (count > declared) throw new ProductError("COM_OBJECT_TABLE_UNREADABLE", `the device's com-object table declares ${count} entries, more than the ${declared} objects this application declares`);
  return dev.memRead(at, 2 + count * 2, undefined, undefined, signal);
}

// DeviceCapabilities lives in config.ts (the lower module) so the wire view can carry it without a
// cycle; re-exported here (imported above) because it is the return type of capabilities().
export type { DeviceCapabilities };

export interface ReadStateCtx {
  liveParams: Map<string, string>;
  // The programmed baseline as it stands BEFORE this read. Refs the device's memory image
  // does not encode (parameters with no memory offset, e.g. a channel-count parameter that
  // only ever lived in the project) cannot be observed on the bus, so the read must leave
  // their baseline alone. Seeding the baseline from the LIVE values instead would adopt an
  // unflashed edit as "programmed" purely because the device cannot contradict it, which is
  // the fake-green this whole layer exists to prevent. Omitted => same as live (import time).
  baseParams?: Map<string, string>;
  moduleInstances?: ModuleInstance[];
  // The config view for a given set of values: the param refs it shows, and the refs active in the
  // image. Drift is recorded only for refs the project's or the device's configuration shows
  // (deviceRelevantRefs); omitted => every decodable ref.
  configFor?: (values: Map<string, string>) => ConfigRefs;
  onProgress?: ProgressFn;
  signal?: AbortSignal;
}
// Persist the pre-flash device-state backups somewhere durable and return the
// representative path/name reported in the FlashResult. Injected by the caller (the
// server writes .bin files under the project's backup dir); called by runFlashOp
// BEFORE any write reaches the device.
export type PersistBackups = (files: { file: string; bytes: Buffer }[], representative: string) => string;

// A flash reads the device before it writes anything. `signal` cancels that read-only part;
// `beforeWrite` runs once, right before the first write, and may throw to stop there (a task cancelled
// in time). After it the write is never interrupted by the signal.
export interface WriteGate { signal?: AbortSignal; beforeWrite?: () => void }

export interface ParamFlashCtx extends WriteGate {
  deviceId: string; // used in backup file names
  appXml?: string;
  params: Map<string, string>;
  // The programmed baseline: the parameter set the device was last programmed with, hence the
  // one its (kept-from-device) com-object table was compiled for. REQUIRED, not optional: a
  // caller that forgot it would silently disable the com-object staleness gate, and a safety
  // gate that can be switched off by omission is not a gate. See comobjtable.ts.
  baseParams: Map<string, string>;
  moduleInstances?: ModuleInstance[];
  // A KNXnet/IP device's settings the project keeps outside its parameters, which a download that writes
  // the KNXnet/IP parameter object needs (System 1). Absent: the project holds none for the device.
  knxIp?: KnxIpDevice;
  dryRun: boolean;
  onProgress?: ProgressFn;
  persistBackups: PersistBackups;
  // The stamps of the device's last download that wrote its parameters (ImageStamp), the record ETS
  // keeps; absent where there is none.
  stampRecord?: ImageStamp[];
  // Whether the project is known to hold the values of the parameters without memory that decide what the
  // configuration hides (its configuration came from ETS, or a read-back assumed every one it shows). On
  // System 7, and on System B where the flash writes hidden bytes at the template (RelativeSegmentTarget.hidden), a
  // hidden byte the unit holds otherwise is written like ETS only then, refused otherwise (HiddenBytes). Absent: not known.
  memorylessKnown?: boolean;
  // The device has had no configuration of this project verified on it (it was placed, its product replaced,
  // or ETS never downloaded it), so what it holds is not what `baseParams` describes. The System B flash then
  // writes every byte it owns, also where the unit reads them all as the target, whatever the unit's stamps
  // and the bytes it reads as FF included; the System B and System 7 flashes judge an unencoded colour and a
  // calculation against the application's defaults, as a full download does, and refuse an unencoded raw-data
  // parameter in use, whose bytes no image writes. Absent: the device holds `baseParams`.
  neverProgrammed?: boolean;
}
// Commissioning a device from nothing needs everything at once: the parameters AND the links,
// because the com-object table it writes has to agree with the association table it writes.
export interface FullDownloadCtx extends WriteGate {
  deviceId: string;
  ia: string; // the device's individual address; the System 7 address table stores it, so the plan needs it
  appXml?: string;
  params: Map<string, string>;
  links: ComObjectLink[];
  moduleInstances?: ModuleInstance[];
  // The device's own com-object flags and priority set in the project, by object number
  // (comobjbuild.ts withInstanceOverrides), laid over the application's wherever the com-object table
  // is authored. Absent: the project sets none.
  comObjectOverrides?: ReadonlyMap<number, ComObjInstanceOverride>;
  dryRun: boolean;
  // Read and persist the device's CURRENT memory to .bin files BEFORE the unload/rewrite destroys it,
  // as a recovery copy for a full download that lands on a device holding a configuration we cannot
  // reproduce (e.g. one programmed by ETS, never imported). OFF by default: on a full download every
  // written byte is derived from the project, so the image is reproducible and the backup's payoff is
  // narrow, while reading the whole parameter segment back (~1800 TP round trips, minutes) dominates the
  // wall-clock. The backup PATH stays fully implemented and tested; this only gates whether it runs, so
  // a future UI can offer "back up before commissioning" for the ETS-migration case. See
  // docs/load-procedures.md and docs/roadmap.md.
  backupBeforeUnload?: boolean;
  // Present exactly when the device runs KNX Data Secure: the project's group keys, by address.
  security?: SecureTablesCtx;
  knxIp?: KnxIpDevice; // as ParamFlashCtx.knxIp
  onProgress?: ProgressFn;
  persistBackups: PersistBackups;
}
// A Data Secure device's group-address tables come with its security object (group keys and
// per-object flags), which every write of those tables reloads.
// senders: per group address, the individual addresses the project assigns as its senders;
// otherDevices: per group address, the other devices of the project linked to it (both feed the
// device's security individual address table, see buildSecurityObject). Both absent means none.
export interface SecureTablesCtx {
  groupKeys: ReadonlyMap<number, Buffer>;
  senders?: ReadonlyMap<number, readonly number[]>;
  otherDevices?: ReadonlyMap<number, readonly OtherDevice[]>;
}
const secureSenders = (sec: SecureTablesCtx, ia: string) => ({ byGa: sec.senders ?? new Map(), ownIa: iaToNum(ia), otherDevices: sec.otherDevices ?? new Map<number, OtherDevice[]>() });
export interface GaFlashCtx extends WriteGate {
  deviceId: string; // used in backup file names
  ia: string;
  links: ComObjectLink[];
  // The com-object staleness gate applies here too, and for the same reason: `links` carries the
  // com-object NUMBERS of the live configuration, while the device's com-object table is still
  // the one it was last programmed with. Writing an association onto an object number that table
  // does not configure wires the group address to nothing, and the verify (which only re-reads
  // the tables we wrote) would still report success. Both maps are REQUIRED, like ParamFlashCtx.
  params: Map<string, string>;
  baseParams: Map<string, string>;
  moduleInstances?: ModuleInstance[];
  // The device's own com-object flags and priority set in the project, by object number
  // (comobjbuild.ts withInstanceOverrides), laid over the application's wherever the com-object table
  // is authored. Absent: the project sets none.
  comObjectOverrides?: ReadonlyMap<number, ComObjInstanceOverride>;
  dryRun: boolean;
  security?: SecureTablesCtx;
  onProgress?: ProgressFn;
  persistBackups: PersistBackups;
  // As ParamFlashCtx.stampRecord: with the unit's stamps equal to it, the com-object table goes differentially
  // (relativeComObjWriteSet). A group-address flash leaves the record as it was.
  stampRecord?: ImageStamp[];
  // The object numbers whose flags or priority the project changed since the device was last written.
  // System B writes every object's flags from the project anyway; System 7 writes them for these.
  comObjectFlagChanges?: ReadonlySet<number>;
  // The flags and priority the baseline records for the device (what it was last written with or read
  // back holding), placed on the configuration of `baseParams`. The objects whose flags the flash rewrites
  // must hold these on the device, or it refuses (comObjFlagsDiffering). Absent: the application's.
  comObjectOverrideBase?: ReadonlyMap<number, ComObjInstanceOverride>;
}

// A change that alters the com-object table, written without a full download: the parameters, the
// com-object table those parameters and links imply, and the group tables, in one bracket. It needs
// what a full download needs, and it reads the device first like the surgical flashes.
export interface StructureFlashCtx extends WriteGate {
  deviceId: string;
  ia: string;
  appXml?: string;
  params: Map<string, string>;
  // The programmed baseline: on System 7 a parameter active there and not in `params` goes back to its
  // template value (absoluteStructuralImages). Required, like ParamFlashCtx.baseParams.
  baseParams: Map<string, string>;
  links: ComObjectLink[];
  moduleInstances?: ModuleInstance[];
  // The device's own com-object flags and priority set in the project, by object number
  // (comobjbuild.ts withInstanceOverrides), laid over the application's wherever the com-object table
  // is authored. Absent: the project sets none.
  comObjectOverrides?: ReadonlyMap<number, ComObjInstanceOverride>;
  // As GaFlashCtx.comObjectOverrideBase.
  comObjectOverrideBase?: ReadonlyMap<number, ComObjInstanceOverride>;
  // As ParamFlashCtx.stampRecord: with the unit's stamps equal to it, the parameter bytes go differentially
  // (relativeParWriteSet), and the com-object table too where the record's download wrote it (relativeComObjWriteSet).
  stampRecord?: ImageStamp[];
  // As ParamFlashCtx.memorylessKnown.
  memorylessKnown?: boolean;
  dryRun: boolean;
  security?: SecureTablesCtx;
  onProgress?: ProgressFn;
  persistBackups: PersistBackups;
}

// What a full download needs to build its image; the device-independent part of FullDownloadCtx.
export interface FullDownloadInputs {
  ia: string;
  params: Map<string, string>;
  links: ComObjectLink[];
  moduleInstances?: ModuleInstance[];
  proc: LoadProcedures;
  security?: SecureTablesCtx;
  // The device's own com-object flags and priority set in the project, by object number
  // (comobjbuild.ts withInstanceOverrides), laid over the application's wherever the com-object table
  // is authored. Absent: the project sets none.
  comObjectOverrides?: ReadonlyMap<number, ComObjInstanceOverride>;
  // The unit holds this application, loaded (program id equal, load-state machines 1-3 LOADED). On a
  // System 7 application declaring PreferPartialDownloadIfApplicationLoaded it selects ETS's partial form
  // of the full download (deviceflash.ts absoluteFullForm). On a System B application declaring it, the
  // unit holds it when its application object is LOADED with this program id, and the download takes
  // ETS's partial form (planRelativePartialFullDownload), which needs `unitMemory`.
  // Absent: not known to hold it.
  unitHoldsApplication?: boolean;
  unitMemory?: RelativeUnitMemory;
  knxIp?: KnxIpDevice; // as ParamFlashCtx.knxIp
  // System B: the width of the unit's association table entries, as the unit describes the table
  // (assocEntryBytes), read before the download. Absent: 4, the long form.
  assocEntryBytes?: 2 | 4;
}
// What a System B unit holding the application has in its application segment and com-object table,
// read before the partial form: the bytes, where each segment is, and the memory-control-block regions
// (PID 27) each reports, null where it reports none.
export interface RelativeUnitMemory { params: Buffer; paramsAt: number; paramsMcb: McbRegion[] | null; comObj: Buffer; comObjAt: number; comObjMcb: McbRegion[] | null }
// The images a System B full download writes in either form (SystemBProfile.systemBImages).
type SystemBImages = { target: RelativeSegmentTarget; comObj: Buffer; addr: Buffer; assoc: Buffer; security?: SecurityObjectTables };
// One segment a full download writes. `address` is null where the device assigns it (a System B
// relative segment, allocated during the download); `fillByte` is set where the allocation pre-fills
// the segment, so the bytes of `image` equal to it are not transmitted but are still the segment's content.
export interface FullDownloadSegment {
  id: string;
  lsm: number;
  source: AbsFullSegment["source"];
  address: number | null;
  image: Buffer;
  fillByte?: number;
}
// A full download, planned without touching the device: the load plan and every segment's image.
export interface FullDownloadBuild { plan: LoadPlan; segments: FullDownloadSegment[]; imageBytes: number; }

// An operation a device's memory model does not implement. Carries an ProductError code so the
// HTTP layer surfaces an honest "unsupported" rather than a 500.
export class UnsupportedOperation extends ProductError {
  constructor(op: string, family: SystemFamily, mask: string) {
    super("DEVICE_FAMILY_UNSUPPORTED", `${op} is not supported for ${family} devices (mask ${mask}); this device family is recognised but not yet implemented`);
  }
}

// The System B image model: the device's module instances materialised, and top-level union
// members kept. It must be the SAME model buildRelativeSegmentTarget builds from, because it
// is what read-back decodes with and what the flash guard tests stored values against; a model
// that is narrower than the builder decodes nothing at the offsets the builder writes (a union
// byte would be flashed and then read back as "no drift" whatever the device holds).
function moduleAwareModel(cfg: AppConfig, params: Map<string, string>, provided: ModuleInstance[]): { model: AppModel; instances: ModuleInstance[] } {
  const instances = cfg.hasModules ? (provided.length ? provided : resolveModuleInstances(cfg, params)) : [];
  return { model: toAppModel(cfg, { includeUnions: true, instances }), instances };
}
// A write that rewrites the com-object table refuses where it would change a flag or the priority of an
// object that the device holds otherwise than the baseline records (refuseUnknownDeviceFlags): the objects
// of the configuration the device was last written with (`baseParams`), the baseline's overrides placed on
// it (`comObjectOverrideBase`), only the bits the entry the write puts there changes in the device's.
type FlagBaseline = { baseParams: Map<string, string>; moduleInstances?: ModuleInstance[]; comObjectOverrideBase?: ReadonlyMap<number, ComObjInstanceOverride> };
type BaselineObjects = ReturnType<typeof baselineComObjects>;
// The com-object table a System B write authors for a configuration (`view`), with the project's flags laid over
// the application's and the Communication flag cleared on every object not in `linked`.
function systemBComObjectTable(view: Pick<DeviceConfigBuild, "imageComObjects" | "maxComObjectNumber">, overrides: ReadonlyMap<number, ComObjInstanceOverride> | undefined, linked: ReadonlySet<number>): Buffer {
  refuseObjectZeroOverride(view.imageComObjects, overrides);
  return buildComObjectTable(withInstanceOverrides(view.imageComObjects, overrides), view.maxComObjectNumber, linked);
}
// A build from the application run before an operation's first request to the device (DeviceProfile.readDevice
// says why), handed out where the operation uses it: its refusal is thrown there, after the device checks that
// come first, and only where the operation gets that far.
function builtBefore<T>(build: () => T): () => T {
  try { const v = build(); return () => v; } catch (e) { return () => { throw e; }; }
}
function baselineComObjects(cfg: AppConfig, ctx: FlagBaseline) {
  const instances = cfg.hasModules ? (ctx.moduleInstances?.length ? ctx.moduleInstances : resolveModuleInstances(cfg, ctx.baseParams)) : [];
  return buildDeviceConfig(cfg, ctx.baseParams, undefined, instances).imageComObjects;
}
// System B: the flags byte of each entry (comObjectEntry); the communication flag compared on the objects
// the device's own association table links (on the others the device shows none).
function refuseSystemBUnknownFlags(baseline: () => BaselineObjects, ctx: FlagBaseline, held: { addr: Buffer; assoc: Buffer; long: boolean; comObj: Buffer }, written: Buffer): void {
  const heldCount = held.comObj.length >= 2 ? held.comObj.readUInt16BE(0) : 0;
  const writtenCount = written.readUInt16BE(0);
  const changed = new Map<number, OverridableBit[]>();
  for (let n = 1; n <= Math.max(writtenCount, heldCount); n++) {
    const at = 2 + (n - 1) * 2;
    if (n > heldCount || n > writtenCount || at >= held.comObj.length) changed.set(n, changedEntryBits(0xff, "systemB"));
    else if (written[at] !== held.comObj[at]) changed.set(n, changedEntryBits(written[at] ^ held.comObj[at], "systemB"));
  }
  if (!changed.size) return;
  const linked = new Set(decodeGroupTables(held.addr, held.assoc, held.long).map((l) => l.comObjNum));
  const observed = decodeComObjectTable(held.comObj, linked);
  refuseUnknownDeviceFlags(comObjFlagsDiffering(observed, baseline(), ctx.comObjectOverrideBase, changed), observed);
}
// System 7: the config byte of each entry (buildComObjectTableMv0705); its communication bit compared on
// the objects the device's own association table (`heldTables`) links, so a linked bit a new link sets is
// no flag the device holds.
function refuseSystem7UnknownFlags(baseline: () => BaselineObjects, ctx: FlagBaseline, held: Buffer, written: Buffer, heldTables: { addr: Buffer; assoc: Buffer }): void {
  const heldCount = held.length >= 3 ? held[0] : 0;
  const changed = new Map<number, OverridableBit[]>();
  for (let n = 0; n < written[0]; n++) {
    const at = 3 + n * 4 + 2;
    if (n >= heldCount || at >= held.length) changed.set(n, changedEntryBits(0xff, "system7"));
    else if (written[at] !== held[at]) changed.set(n, changedEntryBits(written[at] ^ held[at], "system7"));
  }
  if (!changed.size) return;
  const observed = decodeComObjectTableMv0705(held, new Set(decodeGroupTablesMv0705(heldTables.addr, heldTables.assoc).map((l) => l.comObjNum)));
  refuseUnknownDeviceFlags(comObjFlagsDiffering(observed, baseline(), ctx.comObjectOverrideBase, changed), observed);
}

// A parameter or structural flash whose change Busforge cannot encode: a colour parameter (refuseColorWrites), an
// unencoded raw-data parameter (refuseRawDataWrites), or a changed parameter of a <ParameterCalculation>
// (refuseCalculationWrites); each configuration's module instances resolved as moduleAwareModel does. Each is judged
// against the configuration the device was last programmed with. On a device never programmed from this project
// (ParamFlashCtx.neverProgrammed) an unencoded colour and a calculation are judged against the defaults, as for a
// full download, and every unencoded raw-data parameter in use is refused: the flash keeps its bytes as the device
// holds them.
function refuseUnencodableChange(cfg: AppConfig, ctx: { params: Map<string, string>; baseParams: Map<string, string>; moduleInstances?: ModuleInstance[]; neverProgrammed?: boolean }, relativeWritten: boolean): void {
  const at = (values: Map<string, string>) => moduleAwareModel(cfg, values, ctx.moduleInstances ?? []).instances;
  const instances = at(ctx.params), base = ctx.neverProgrammed ? undefined : { values: ctx.baseParams, instances: at(ctx.baseParams) };
  refuseColorWrites(cfg, ctx.params, instances, relativeWritten, base);
  refuseRawDataWrites(cfg, ctx.params, instances, relativeWritten, base ?? "unknown");
  refuseCalculationWrites(cfg, ctx.params, instances, base);
}

// Group-table readers (readGroupTables / readGroupTablesMv0705) live in @busforge/knx
// (grouptable-read.ts) next to the layout descriptors the product codec is asserted
// against, so the byte layout has one home instead of a copy per layer.

// ─────────────────────────────────────────────────────────────────────────────

export abstract class DeviceProfile {
  abstract readonly memoryModel: MemoryModel;
  abstract readonly family: SystemFamily;
  // Whether a Data Secure device of this model gets its security object loaded with its group
  // tables (group-address flash and full download); where not, those writes refuse a secure device.
  readonly loadsSecurityObject: boolean = false;
  constructor(readonly mask: string, protected readonly cfg: AppConfig | null) {}

  // Capabilities are a function of the memory model + parsed application alone; they
  // deliberately take NO live parameter state (every implementation ignored it, and the
  // callers paid two DB reads per call to feed it).
  abstract capabilities(): DeviceCapabilities;
  // The bits of a com-object's table entry a project override can set that this family's full
  // download writes (refuseUnwritableOverrides lets them through): the ones the device page offers
  // to edit. None where the family has no full download that authors the com-object table.
  comObjOverridableBits(): readonly OverridableBit[] { return []; }
  // Why capabilities() withholds a write the profile would otherwise offer, where the application
  // itself is the reason (its declared load procedure, the tables a write would have to touch).
  operationRefusals(): OperationRefusals { return {}; }
  // Whether this profile's full download loads the application into a device that does not hold it
  // (a factory device, another application, or one a broken-off write left unloaded), so it is the
  // way back for such a device. Where it is false, ETS is.
  fullDownloadLoadsApplication(): boolean { return this.capabilities().fullDownload; }
  // Whether readState reads the device's com-object table, so a read-back takes each object's flags and
  // priority into the baseline (DeviceReadback.comObjFlags).
  readsComObjFlags(): boolean { return false; }
  // The com-object numbers this family's com-object table holds no entry for, so no read shows their flags
  // and no write carries them.
  comObjNumbersWithoutEntry(): readonly number[] { return []; }
  // A read-back in two steps: readDevice reads everything the read takes off the device and returns its
  // decoding, which needs the device no more. A device closes a transport connection that carries no
  // request for the transport layer's connection timeout (6 s), and decoding a large application's image
  // with its configurations takes seconds on a slow host, so a caller holding a session decodes after the
  // session has closed. What readDevice builds from the application it builds before its first request.
  abstract readDevice(dev: KnxDevice, mask: string, ctx: ReadStateCtx): Promise<() => DeviceReadback>;
  async readState(dev: KnxDevice, mask: string, ctx: ReadStateCtx): Promise<DeviceReadback> {
    return (await this.readDevice(dev, mask, ctx))();
  }
  abstract flashParameters(dev: KnxDevice, mask: string, ctx: ParamFlashCtx): Promise<FlashResult>;
  abstract flashGroupTables(dev: KnxDevice, mask: string, ctx: GaFlashCtx): Promise<FlashResult>;

  // Commission the device from nothing. Default: refuse. A memory model that has not been proven
  // to survive a full download must not fall through into one, because a half-written download
  // leaves a device that answers nothing and has to be recovered by hand.
  async downloadFull(_dev: KnxDevice, _mask: string, _ctx: FullDownloadCtx): Promise<FlashResult> {
    throw new UnsupportedOperation("full download", this.family, this.mask);
  }

  // Write a change that alters the com-object table without a full download. Default: refuse, as
  // capabilities().structuralFlash says.
  async flashStructure(_dev: KnxDevice, _mask: string, _ctx: StructureFlashCtx): Promise<FlashResult> {
    throw new UnsupportedOperation("structural flash", this.family, this.mask);
  }

  // The image and load plan downloadFull writes, built offline. The same refusals apply; the
  // device-side pre-flight (declared property checks) is downloadFull's, not part of the plan.
  planFullDownload(_mask: string, _inputs: FullDownloadInputs): FullDownloadBuild {
    throw new UnsupportedOperation("full download", this.family, this.mask);
  }

  protected requireCfg(op: string): AppConfig {
    if (!this.cfg) throw new ProductError("APP_PROGRAM_MISSING", `${op} needs the application program but it was not provided`);
    return this.cfg;
  }
}

// System B (relative-segment) devices: MV-07B0 and its medium variants. Parameters live in a
// relative LSM4 segment (surgical owned-byte download); group tables use the count-prefixed
// System B layout. Hardware-proven (read and flash, on twisted pair).
export class SystemBProfile extends DeviceProfile {
  readonly memoryModel = "relative" as const;
  override readonly loadsSecurityObject = true;
  constructor(readonly family: SystemFamily, mask: string, cfg: AppConfig | null) { super(mask, cfg); }

  capabilities(): DeviceCapabilities {
    // Parameters are decoded from the LSM4 segment; a relative device WITHOUT one has nowhere
    // to read them from, so don't claim its params verify. Group tables are always present.
    const hasParamSegment = this.hasParamSegment();
    const refused = this.operationRefusals();
    // The structural flash builds the association table in its long form only (requireLongAssoc). The one
    // unit of an application declaring tunnelling entries Busforge knows, the MDT IP Interface/Router,
    // describes the short form, and no capture shows ETS's bracket of a structural change on it, so the
    // structural flash is not offered to such an application rather than offered and refused at the unit.
    return {
      readParams: hasParamSegment, readLinks: true, flashParams: !refused.flashParams, flashLinks: !refused.flashLinks,
      fullDownload: this.fullDownloadOffered() && !refused.fullDownload,
      structuralFlash: hasParamSegment && !!this.cfg && !structuralFirmwareOff(this.cfg) && !declaresTunnelingEntries(this.cfg) && !refused.flashParams && !refused.flashLinks,
    };
  }

  override readsComObjFlags(): boolean { return true; }
  // Entry 0 of the table is its count (comobjbuild.ts buildComObjectTable).
  override comObjNumbersWithoutEntry(): readonly number[] { return [0]; }

  // The System B entry's flags byte has a bit for every flag, and the priority bits
  // (comobjbuild.ts comObjectEntry).
  override comObjOverridableBits(): readonly OverridableBit[] {
    return this.capabilities().fullDownload ? ["read", "write", "comm", "transmit", "update", "readOnInit", "priority"] : [];
  }

  // Both downloads run the mask's base bracket parameterized by the application's fragments, so a
  // fragment step without a disposition refuses the parameter flash and the full download alike. The
  // procedure is checked before the KNXnet/IP settings, so it is the reason given where both apply.
  // The group-address flash refuses a step named for it ("grp" or "all") that it does not run.
  override operationRefusals(): OperationRefusals {
    if (!this.cfg) return {};
    const procedure = malformedStepRefusal(this.cfg.loadProcedures) ?? procedureSizeRefusal(this.cfg, this.cfg.loadProcedures);
    if (procedure) return { flashParams: procedure, flashLinks: procedure, fullDownload: procedure };
    const par = parRefusal(assessParCoverage(this.cfg.loadProcedures, "relative"), "parameter download");
    const grp = parRefusal({ blocked: unrunGrpSteps(this.cfg.loadProcedures), skipped: [], checks: [] }, "group-address flash");
    const table = downloadPluginRefusal(this.cfg) ?? comObjectTableRefusal(this.cfg);
    // The full download runs a master reset the parameter download refuses (fullDownloadParCoverage).
    const full = parRefusal(fullDownloadParCoverage(this.cfg.loadProcedures), "parameter download") ?? relativeFullDownloadRefusal(this.cfg, this.cfg.loadProcedures) ?? table ?? declaredKnxIpRefusal(this.cfg);
    const links = grp ?? table;
    return {
      ...(par ? { flashParams: par } : {}),
      ...(full && this.hasParamSegment() ? { fullDownload: full } : {}),
      ...(links ? { flashLinks: links } : {}),
    };
  }

  private hasParamSegment(): boolean {
    return this.cfg ? toAppModel(this.cfg).segments.some((s) => s.lsm === LSM) : false;
  }

  // A full download needs the parameter segment to fill AND an application to author the
  // com-object table from; without either there is nothing to commission.
  private fullDownloadOffered(): boolean {
    return this.hasParamSegment() && !!this.cfg;
  }

  planFullDownload(mask: string, inputs: FullDownloadInputs): FullDownloadBuild {
    refuse(this.operationRefusals().fullDownload);
    if (inputs.proc.preferPartialIfLoaded && inputs.unitHoldsApplication) {
      const { plan, segments, imageBytes } = this.planSystemBPartial(inputs);
      return { plan, segments, imageBytes };
    }
    return this.planSystemBFull(mask, inputs);
  }

  // `images`: systemBImages of `ctx`, where the caller built them already (builtBefore).
  private planSystemBFull(_mask: string, ctx: FullDownloadInputs, images?: () => SystemBImages): FullDownloadBuild & { params: Buffer; target: RelativeSegmentTarget; comObj: Buffer; addr: Buffer; assoc: Buffer; security?: SecurityObjectTables } {
    const cfg = this.requireCfg("full download");
    const proc = ctx.proc;
    assertFullParCoverage(proc);
    refuseKnxIpSettings(cfg, ctx.knxIp);
    // What the application wants the parameter segment pre-filled with (0 for most, 0xFF for e.g. the
    // GVS AMMA). Threaded into the plan so the allocation and the bytes left out agree with it. The
    // allocation is the filled one (Mode 1, and with fill 0 where the application declares none) or the
    // unfilled one (Mode 0), whose segment is written whole; operationRefusals, which both callers check
    // first, refuses every other mode and the unfilled allocation of a segment no capture shows it with.
    const filled = relParamFullMode(proc) !== "0";
    const fillByte = relParamFillByte(proc);
    const { target, comObj, addr, assoc, security } = images ? images() : this.systemBImages(cfg, ctx, { fullFill: filled ? fillByte : undefined });

    // Whether the closing A_Restart must prove a reboot. thelsing/knx persists ON the restart, so a
    // device that does not reboot lost the download; other firmware persists at LoadCompleted and
    // never goes silent (see PERSIST_ON_LOAD_COMPLETED). Default true keeps the safe behavior.
    const requireReboot = !persistsOnLoadCompleted(cfg);
    const paramsInImage = fullDownloadImageCoverage(cfg, target.owned, { fillByte: filled ? fillByte : undefined });
    const params = filled ? fullDownloadParamImage(cfg, target, fillByte) : target.bytes;
    // The mask's full download unloads the PEI program first (MV-07B0 Load ap1); the application's
    // secure procedure closes with the confirmed restart (IsSecureEnabled), the plain one with A_Restart.
    const plan = withVerifyMode(withClosing(withConfirmedRestart(planSystemBFullDownload({
      params, paramsInImage, comObj, addr, assoc, programId: programIdStamp(cfg),
    }, fillByte, requireReboot, declaredMcbWrites(proc, target.size), security, true, closesAtOnce(cfg), filled, systemBMasterResets(proc, cfg.mask)), proc.secureEnabled), proc, "full"), verifyModeDeclared(cfg.mask));
    const imageBytes = target.size + comObj.length + addr.length + assoc.length;

    return {
      plan, imageBytes, params, target, comObj, addr, assoc, security,
      segments: [
        { id: "L4 parameter segment", lsm: LSM, source: "params", address: null, image: params, ...(filled ? { fillByte } : {}) },
        { id: "L3 com-object table", lsm: OBJ.COMOBJ_TABLE, source: "comObjTable", address: null, image: comObj },
        { id: "L2 association table", lsm: OBJ.ASSOC_TABLE, source: "assocTable", address: null, image: assoc },
        { id: "L1 address table", lsm: OBJ.ADDR_TABLE, source: "addrTable", address: null, image: addr },
      ],
    };
  }

  // ETS's partial form of the full download (planRelativePartialFullDownload), against what the unit
  // holds (`ctx.unitMemory`). The application segment's image is the unit's segment with the owned bytes
  // of this configuration laid over it, so what no parameter owns stays as the unit holds it.
  private planSystemBPartial(ctx: FullDownloadInputs, images?: () => SystemBImages): FullDownloadBuild & { params: Buffer; target: RelativeSegmentTarget; comObj: Buffer; addr: Buffer; assoc: Buffer; security?: SecurityObjectTables; changedBytes: number } {
    const cfg = this.requireCfg("full download");
    const proc = ctx.proc;
    assertParCoverage(proc, "relative");
    refuseKnxIpSettings(cfg, ctx.knxIp);
    if ((ctx.assocEntryBytes ?? 4) !== 4) refuseWith(PARTIAL_SHORT_ASSOC_REFUSAL);
    const unit = ctx.unitMemory;
    if (!unit) {
      throw new ProductError("FULL_DOWNLOAD_UNIT_UNKNOWN", "the unit holds this application, so the download takes ETS's partial form, which writes only what the unit does not hold; it cannot be planned without the unit's application segment and com-object table");
    }
    const { target, comObj, addr, assoc, security } = images ? images() : this.systemBImages(cfg, ctx);
    const unitSize = unit.paramsMcb ? unit.paramsMcb.reduce((n, r) => n + r.size, 0) : unit.params.length;
    if (unit.params.length !== target.size || unitSize !== target.size) {
      throw new ProductError("FULL_DOWNLOAD_UNIT_LAYOUT", `the unit's application segment is ${unitSize} B where this application's is ${target.size} B; refusing to merge into a segment of another layout`);
    }
    const { image } = mergeRelativeTarget(unit.params, target);
    // The application's regions as the application declares them (written again after its allocation),
    // else as the unit reports them; the com-object table's as the unit reports them (differentialMask).
    const mcb = declaredMcbWrites(proc, target.size);
    const paramsWrite = differentialMask(changedOwned(image, unit.params, target.owned), target.owned, declaredMcbRegions(mcb) ?? unit.paramsMcb);
    const comObjWrite = differentialMask(differingBytes(comObj, unit.comObj), new Array<number>(comObj.length).fill(0xff), unit.comObjMcb);
    const writes = (m: number[]) => m.filter((x) => x !== 0).length;
    const plan = withVerifyMode(withClosing(withConfirmedRestart(planRelativePartialFullDownload(LSM, {
      params: writes(paramsWrite) ? { image, owned: paramsWrite, keptAt: unit.paramsAt } : null,
      comObj: writes(comObjWrite) ? { image: comObj, owned: comObjWrite, keptAt: unit.comObjAt } : null,
      addr, assoc,
    }, programIdStamp(cfg), !persistsOnLoadCompleted(cfg), mcb, security), proc.secureEnabled), proc, "full"), verifyModeDeclared(cfg.mask));
    const changedBytes = writes(paramsWrite) + writes(comObjWrite) + addr.length + assoc.length;
    return {
      plan, imageBytes: image.length + comObj.length + addr.length + assoc.length, params: image, target, comObj, addr, assoc, security, changedBytes,
      segments: [
        { id: "L4 parameter segment", lsm: LSM, source: "params", address: unit.paramsAt, image },
        { id: "L3 com-object table", lsm: OBJ.COMOBJ_TABLE, source: "comObjTable", address: unit.comObjAt, image: comObj },
        { id: "L2 association table", lsm: OBJ.ASSOC_TABLE, source: "assocTable", address: null, image: assoc },
        { id: "L1 address table", lsm: OBJ.ADDR_TABLE, source: "addrTable", address: null, image: addr },
      ],
    };
  }

  // The images a full download writes, in either form: the parameter target, the com-object table
  // authored for this configuration and its links, both group tables and, on a Data Secure device, the
  // security object. `full` for the full form, with the filled allocation's fill byte (the partial form
  // keeps the unit's unowned bytes).
  private systemBImages(cfg: AppConfig, ctx: FullDownloadInputs, full?: { fullFill: number | undefined }): SystemBImages {
    const { model, instances } = moduleAwareModel(cfg, ctx.params, ctx.moduleInstances ?? []);
    const unmapped = unmappedParamRefs(model, ctx.params);
    if (unmapped.length) {
      throw new ProductError("CHANNEL_MODULES_UNSUPPORTED",
        `${unmapped.length} stored value(s) cannot be placed in this device's parameter image (e.g. ${unmapped[0]}); refusing to commission a device with a configuration we cannot express`);
    }

    refuseColorWrites(cfg, ctx.params, instances, true);
    refuseRawDataWrites(cfg, ctx.params, instances, true);
    refuseCalculationWrites(cfg, ctx.params, instances);
    // In the full form the download owns the whole segment: every byte we do not derive is the
    // allocation's fill (filled allocation) or the segment's <Data> it writes (unfilled). The partial form
    // merges the owned bytes into the unit's segment.
    const target = buildRelativeSegmentTarget(cfg, ctx.params, LSM, { moduleInstances: instances, ownIdleUnionDefaults: true, ...(full ? { ...full, form: "full" as const } : {}) });
    if (!target || target.size === 0) throw new ProductError("EMPTY_IMAGE", "built an empty parameter image; refusing to download");

    const view = buildDeviceConfig(cfg, ctx.params, undefined, instances);
    if (!ctx.moduleInstances?.length) refuseUnreachedInstances(cfg, view, instances);
    // A link whose com-object this configuration does not activate cannot be programmed: the
    // association table would point a group address at an entry that reads 0x0000, i.e. at an
    // object that does not communicate. Filtering such a link away and carrying on would leave the
    // user with a group address the UI calls programmed and the device ignores. Refuse.
    const active = new Set(view.imageComObjects.keys());
    const orphans = ctx.links.filter((l) => !active.has(l.comObjNum));
    if (orphans.length) {
      throw new ProductError("LINK_COM_OBJECT_INACTIVE",
        `${orphans.length} group-address link(s) target communication objects this configuration does not activate (e.g. #${orphans[0].comObjNum}); the device would ignore them, so refusing to report them as programmed`);
    }
    // The linked objects are exactly those the association table connects; ETS clears the
    // Communication flag on every other object, so the com-object table build needs to know them.
    const linked = new Set(ctx.links.map((l) => l.comObjNum));
    const comObj = systemBComObjectTable(view, ctx.comObjectOverrides, linked);
    // The entry counts do not depend on the association table's form, so the capacity is checked on the long one.
    const counted = buildGroupTables(ctx.links);
    refuseTablesOverCapacity(cfg, counted.addr, counted.assoc);
    const { addr, assoc } = (ctx.assocEntryBytes ?? 4) === 4 ? counted : buildGroupTables(ctx.links, ctx.assocEntryBytes);
    const security = ctx.security ? buildSecurityObject(ctx.links, comObj.readUInt16BE(0), ctx.security.groupKeys, secureSenders(ctx.security, ctx.ia)) : undefined;
    return { target, comObj, addr, assoc, security };
  }

  // Commission a System B device from nothing: write the application id, the parameter image, the
  // com-object table and the two group tables in ONE bracket, in the order the mask's own load
  // procedure prescribes (see planSystemBFullDownload).
  //
  // Unlike every other write in this codebase, this one AUTHORS the com-object table instead of
  // keeping the device's: a virgin device has no table to keep. That is the whole point, and it is
  // also the risk, because the firmware validates nothing it is given (see comobjbuild.ts). So the
  // table is built from the same active-configuration projection the read-back and the staleness
  // gate use, and the result is verified by reading it back off the device afterwards.
  async downloadFull(dev: KnxDevice, mask: string, ctx: FullDownloadCtx): Promise<FlashResult> {
    refuse(this.operationRefusals().fullDownload);
    // The device's own declared pre-flight (hardware type / application id) still runs: a full
    // download to the wrong hardware is the most expensive mistake available here.
    const cfg = this.requireCfg("full download");
    const proc = cfg.loadProcedures;
    const coverage = assertFullParCoverage(proc);
    refuseKnxIpSettings(cfg, ctx.knxIp);
    // For either form, with the association table in its long form; the unit's form is asked below.
    // On a dataless segment with a non-zero filled allocation, the full form checks hidden parameters
    // against the fill byte while the partial form keeps the unit's unowned bytes. Under "Background"
    // hiddenParameterRule takes the full form only.
    const filled = relParamFullMode(proc) !== "0";
    const fillByte = relParamFillByte(proc);
    const fullFill = filled && fillByte !== 0 && cfg.segments.find((s) => s.lsm === LSM)?.data.length === 0 ? fillByte : undefined;
    const canPartial = proc.preferPartialIfLoaded && closesAtOnce(cfg) && !persistsOnLoadCompleted(cfg);
    const fullImages = builtBefore(() => this.systemBImages(cfg, { ...ctx, proc }, { fullFill }));
    const partialImages = canPartial && (fullFill !== undefined || cfg.downloadInvisibleParameters === "Background") ? builtBefore(() => this.systemBImages(cfg, { ...ctx, proc })) : fullImages;
    await runDeclaredChecks(dev, coverage);
    // ETS reads the association table's description first and writes entries of the width it gives: the short
    // form on the MDT IP Interface/Router (its full-download capture), the long one everywhere else captured.
    const assocForm = await assocEntryBytes(dev);
    // Which form ETS runs: an application declaring PreferPartialDownloadIfApplicationLoaded on a unit
    // holding it takes the partial form. ETS tells by the application object's load state and program
    // id (Jung 400021SE, Theben DALI-Gateway captures). The partial form keeps what the unit holds, so
    // Busforge also wants the three tables LOADED and the application segment at this application's
    // size (its memory-control block, PID 27); a unit that is not, which no capture shows ETS on, gets
    // the full form, which rewrites every object. So do the two firmware stacks hardware-shown not to
    // take the structural bracket this form is made of (structuralFirmwareOff).
    if (canPartial) {
      const id = await dev.propReadIfPresent(OBJ.APP_PROGRAM, PID.PROGRAM_ID);
      if (id?.equals(programIdStamp(cfg)) && await allLoaded(dev, [OBJ.APP_PROGRAM, OBJ.COMOBJ_TABLE, OBJ.ASSOC_TABLE, OBJ.ADDR_TABLE])) {
        const size = partialImages().target.size;
        const paramsMcb = await readMcbTable(dev, LSM, size);
        if (paramsMcb && paramsMcb.reduce((n, r) => n + r.size, 0) === size) {
          if (assocForm !== 4) refuseWith(PARTIAL_SHORT_ASSOC_REFUSAL);
          return this.downloadPartialForm(dev, mask, ctx, proc, partialImages, paramsMcb, assocForm);
        }
      }
    }
    // Only the group tables depend on the width, and they are cheap to build with the connection open.
    const formImages = assocForm === 4 ? fullImages : builtBefore(() => ({ ...fullImages(), ...buildGroupTables(ctx.links, assocForm) }));
    const { plan, imageBytes, params, target, comObj, addr, assoc, security, segments } = this.planSystemBFull(mask, { ...ctx, proc, assocEntryBytes: assocForm }, formImages);
    // A full download UNLOADS every segment before it rewrites them, so whatever the device held is
    // gone the moment it starts. A virgin device holds nothing (its load-state machines point at
    // address 0) and there is genuinely nothing to save. A device that was already programmed, by
    // ETS or by us, holds bytes we may not be able to reproduce, and destroying them without a copy
    // is not something this codebase does anywhere else.
    const stamp = Date.now();
    const backups: { file: string; bytes: Buffer }[] = [];
    // The pre-unload backup is OFF by default (ctx.backupBeforeUnload): reading the whole parameter
    // segment back is minutes of bus traffic to preserve bytes a full download reproduces from the
    // project anyway. The whole read stays here, gated, so it can be turned back on (a future UI for
    // the ETS-migration case). See FullDownloadCtx.backupBeforeUnload.
    if (ctx.backupBeforeUnload) {
      ctx.onProgress?.("backup");
      // Sizes first, bytes second. Reading the parameter segment back is ~1800 twelve-byte round
      // trips over TP, i.e. minutes; without a done/total the phase reports 0/0 for all of it and is
      // indistinguishable from a hang. It was mistaken for one. Sum the work before doing it so the
      // progress is against a real total.
      const segs: { obj: number; what: string; at: number; size: number }[] = [];
      for (const [obj, what] of [[LSM, "params"], [OBJ.COMOBJ_TABLE, "comobj"], [OBJ.ASSOC_TABLE, "assoc"], [OBJ.ADDR_TABLE, "addr"]] as [number, string][]) {
        const at = await dev.tableAddr(obj);
        if (at === 0) continue; // never loaded: there is nothing there to lose
        // Size the backup from the DEVICE's own loaded segment, never from the image we are about to
        // write. A device programmed (by ETS or by us) with a LARGER parameter segment than our new
        // image has a tail the unload is about to destroy; sizing this backup by `target.size` would
        // silently omit exactly those bytes and produce a "backup" that cannot restore what it
        // replaced. The parameter segment reports its loaded size in its MCB (PID_MCB_TABLE), as the sum
        // of its regions; the group tables report theirs in their count header. If either cannot be
        // determined, refuse the whole download rather than back up a guessed length.
        let size: number;
        if (obj === LSM) {
          size = (await readMcbTable(dev, LSM))?.reduce((n, e) => n + e.size, 0) ?? 0;
          if (size === 0) {
            throw new ProductError("SEGMENT_SIZE_UNKNOWN",
              `the device will not report the size of its loaded parameter segment (PID_MCB_TABLE); refusing the full download rather than back up a guessed length and let the unload destroy the remainder`);
          }
        } else {
          size = await tableByteLength(dev, obj, at, assocForm);
        }
        segs.push({ obj, what, at, size });
      }
      const backupTotal = segs.reduce((n, s) => n + s.size, 0);
      let backupDone = 0;
      for (const s of segs) {
        const bytes = await dev.memRead(s.at, s.size, undefined, (d) => ctx.onProgress?.("backup", backupDone + d, backupTotal), ctx.signal);
        backupDone += s.size;
        backups.push({ file: `${ctx.deviceId}-full-${stamp}-${s.what}.bin`, bytes });
      }
    }

    const fullStamps = stampCollector([LSM, OBJ.COMOBJ_TABLE, OBJ.ASSOC_TABLE, OBJ.ADDR_TABLE]);
    return runFlashOp(dev, mask, ctx, {
      extendedMemory: this.requireCfg("full download").loadProcedures.extendedMemoryServices,
      imageBytes,
      imageDigest: fullDownloadImageDigest(segments),
      // Everything is written: a full download owns every byte of every segment, so there is no
      // meaningful diff against what was there (and on a virgin device there was nothing).
      diffBytes: imageBytes,
      backup: `${ctx.deviceId}-full-${stamp}`,
      backups,
      stamps: fullStamps.stamps,
      write: async () => {
        await runLoadPlan(dev, plan, { onWrite: (d, t) => ctx.onProgress?.("write", d, t), onRead: fullStamps.onRead });
      },
      // The firmware accepts any bytes it is handed (it validates nothing on LoadCompleted), so this
      // check is the ONLY thing standing between a wrong table and a device that silently
      // mis-communicates. Each segment (the parameter image and the three tables) is checked against
      // the CRCs the device reports per region in its memory-control block (PID_MCB_TABLE), the blocks
      // ETS reads at the close of a download: a few property reads where reading the bytes back is one
      // memory read per twelve bytes (1800 for a 21601-byte image). The convention differs by firmware
      // (thelsing/knx augments the CCITT CRC with 16 zero bits, GVS K-BUS does not), so either is taken
      // (mcbProvenRegions).
      //
      // A region whose CRC does not match, or a segment whose device reports none, is read back and
      // compared as every read-back is: the tables whole, the parameter image in the bytes a parameter
      // covers, less the markers the device sets itself (wholeBytes). No match is NOT a pass and NOT a
      // failure verdict, only no proof. So is a segment past 0xFFFF on an application without the
      // extended memory services whose CRC proves nothing: it was written with A_UserMemory, and no
      // capture shows it read (USER_MEMORY_UNSUPPORTED), so it stands as unread.
      verify: async () => {
        ctx.onProgress?.("verify");
        const { ok } = await verifySettled(
          async () => {
            const gt = await unreadIfUserMemory(groupTablesContent(dev, { addr, assoc, comObj }, assocForm));
            const img = await unreadIfUserMemory(segmentContent(dev, LSM, params, await loadedTableAddr(dev, LSM, "parameter segment")));
            // This form reads no security object before it writes, so a key table the read refuses is
            // only met here, after the write: it leaves the download unverified rather than unloaded.
            const sec = security ? await readSecurityObject(dev, security).catch((e: unknown) => { if (e instanceof ProductError && e.code === "SECURE_KEY_TABLE_UNPROVEN") return null; throw e; }) : null;
            return { gt, img, sec };
          },
          ({ gt, img, sec }) => {
            const tablesOk = gt !== null && gt.addr.equals(addr) && gt.assoc.equals(assoc) && gt.comObj.equals(comObj);
            const paramsOk = img !== null && verifyMaskedBytes(img, params, wholeBytes(target.verify, target.markers));
            const securityOk = !security || (sec !== null && sameSecurityObject(sec, security));
            return tablesOk && paramsOk && securityOk;
          },
        );
        return ok;
      },
    });
  }

  // The partial form on a unit holding the application (planSystemBPartial): the unit's application
  // segment and com-object table are read first, as the base the owned bytes are merged into and the
  // backup, then only what differs is written. The verify checks every byte the way the structural
  // flash does: the owned bits against the new configuration, the rest against what the unit held.
  private async downloadPartialForm(dev: KnxDevice, mask: string, ctx: FullDownloadCtx, proc: LoadProcedures, images: () => SystemBImages, paramsMcb: McbRegion[], assocForm: 4): Promise<FlashResult> {
    const size = images().target.size;
    const paramsAt = await loadedTableAddr(dev, LSM, "parameter segment");
    const current = await dev.memRead(paramsAt, size, undefined, (d, t) => ctx.onProgress?.("backup", d, t), ctx.signal);
    const cur = await readGroupTables(dev, assocForm);
    const comObjAt = await loadedTableAddr(dev, OBJ.COMOBJ_TABLE, "com-object table");
    const unitMemory: RelativeUnitMemory = {
      params: current, paramsAt, paramsMcb,
      comObj: cur.comObj, comObjAt, comObjMcb: await readMcbTable(dev, OBJ.COMOBJ_TABLE, cur.comObj.length),
    };
    const { plan, params, target, comObj, addr, assoc, security, segments, imageBytes, changedBytes } = this.planSystemBPartial({ ...ctx, proc, unitHoldsApplication: true, unitMemory }, images);
    const curSecurity = security ? await readSecurityObject(dev, security) : undefined;
    const prefix = `${ctx.deviceId}-full-partial-${Date.now()}`;
    const partialStamps = stampCollector([LSM, OBJ.COMOBJ_TABLE, OBJ.ASSOC_TABLE, OBJ.ADDR_TABLE]);
    return runFlashOp(dev, mask, ctx, {
      extendedMemory: this.requireCfg("full download").loadProcedures.extendedMemoryServices,
      imageBytes,
      imageDigest: fullDownloadImageDigest(segments),
      diffBytes: changedBytes
        + (security && curSecurity ? byteDiff(security.groupKeys, curSecurity.groupKeys) + byteDiff(security.goFlags, curSecurity.goFlags)
          + (senderAddresses(security.senders) === senderAddresses(curSecurity.senders) ? 0 : Math.max(security.senders.length, curSecurity.senders.length, 1)) : 0),
      backup: `${prefix}-params.bin`,
      backups: ctx.dryRun ? [] : [
        { file: `${prefix}-params.bin`, bytes: current },
        { file: `${prefix}-comobj.bin`, bytes: cur.comObj },
        { file: `${prefix}-assoc.bin`, bytes: cur.assoc },
        { file: `${prefix}-addr.bin`, bytes: cur.addr },
      ],
      stamps: partialStamps.stamps,
      write: () => runLoadPlan(dev, plan, { onWrite: (d, t) => ctx.onProgress?.("write", d, t), onRead: partialStamps.onRead }),
      verify: async (confirmedOnly) => {
        ctx.onProgress?.("verify");
        const paramMask = target.owned.map((m, i) => (~m | target.verify[i]) & 0xff);
        const verifyAt = await dev.tableAddr(LSM);
        const match = confirmedOnlyMatch(dev, verifyAt, params, paramMask, verifyAt === paramsAt ? current : null);
        // Where the device's CRCs prove the bytes this download meant a segment to hold, those bytes stand
        // in for its read-back (segmentContent, groupTablesContent).
        const { value, ok } = await verifySettled(
          async () => ({
            app: await lsmState(dev, OBJ.APP_PROGRAM),
            tablesLoaded: await allLoaded(dev, [OBJ.COMOBJ_TABLE, OBJ.ASSOC_TABLE, OBJ.ADDR_TABLE]),
            back: await segmentContent(dev, LSM, params, verifyAt, (d, t) => ctx.onProgress?.("verify", d, t)),
            tables: await groupTablesContent(dev, { addr, assoc, comObj }, assocForm),
            sec: security ? await readSecurityObject(dev, security) : null,
          }),
          ({ app, tablesLoaded, back, tables, sec }) => app === STATE.LOADED && tablesLoaded && match(back) !== null
            && tables.addr.equals(addr) && tables.assoc.equals(assoc) && tables.comObj.equals(comObj)
            && (!security || (sec !== null && sameSecurityObject(sec, security))),
        );
        return ok && settledMatch(match(value.back), confirmedOnly);
      },
    });
  }

  async readDevice(dev: KnxDevice, mask: string, ctx: ReadStateCtx): Promise<() => DeviceReadback> {
    const cfg = this.requireCfg("read-back");
    const { model, instances } = moduleAwareModel(cfg, ctx.liveParams, ctx.moduleInstances ?? []);
    const support = this.capabilities();
    // Parameters (LSM 4): read the whole segment, decode it, compare against the image the
    // FLASH would write, both normalized via the same codec. The project side is the surgical
    // target (not the legacy full-image build), so read-back compares against exactly the bytes
    // we would put on the device, and union branches resolve to the active one instead of the
    // last writer of an overlapping region. Same shape as the System 7 path below.
    // A text field the codec refuses is left out of the comparison here (textRefusals), not the whole read.
    const target = support.readParams ? buildRelativeSegmentTarget(cfg, ctx.liveParams, LSM, { moduleInstances: instances, textRefusals: "skip" }) : null;
    // The com-object table's count is bounded by every object declared for the configuration's
    // module instances (including inactive module objects, which the device may still hold if its
    // live configuration drifted from the local baseline).
    const written = ctx.baseParams ?? ctx.liveParams;
    const declared = builtBefore(() => support.readLinks ? Math.max(0, buildDeviceConfig(cfg, written, undefined, moduleAwareModel(cfg, written, ctx.moduleInstances ?? []).instances).maxDeclaredComObject ?? 0) : 0);

    // loadedTableAddr, not tableAddr: a device that was never programmed points its parameter
    // segment at address 0, and reading there would decode whatever bytes happen to live at the
    // bottom of its memory into a "programmed baseline". Refuse instead (DEVICE_NOT_PROGRAMMED).
    const img = target ? await dev.memRead(await loadedTableAddr(dev, LSM, "parameter segment"), target.size, undefined, (d, t) => ctx.onProgress?.("params", d, t), ctx.signal) : null;
    // Group-address links: the address + association tables; then the com-object table, for each
    // object's flags and priority (the communication flag only where the device links it).
    let gt: Awaited<ReturnType<typeof readGroupTables>> | null = null;
    let comObj: ComObjTableRead | null = null;
    if (support.readLinks) {
      if (ctx.signal?.aborted) throw new ProductError("READ_ABORTED", "read aborted");
      ctx.onProgress?.("links", 0, 2);
      gt = await readGroupTables(dev, await describedAssocForm(dev, "read"), (d, total) => ctx.onProgress?.("links", d, total), true);
      const bound = declared();
      comObj = await readComObjTable(() => readSystemBComObjTable(dev, bound, ctx.signal), ctx.signal);
    }

    return () => {
      const paramBase = new Map(ctx.baseParams ?? ctx.liveParams);
      let deviceConfig: Map<string, string> | undefined;
      if (target && img) {
        const deviceVals = decodeParameterImage(model, LSM, img, { requireCodeSegment: true });
        dropUnownedText(model, deviceVals, (p) => (p.codeSegment && model.segments.find((s) => s.id === p.codeSegment)?.lsm === LSM ? target.owned : undefined));
        for (const refId of target.refused) deviceVals.delete(refId);
        const device = deviceRelevantRefs(deviceVals, ctx.liveParams, ctx.configFor);
        for (const refId of target.hiddenRefused) if (!device?.deviceActive.has(refId)) deviceVals.delete(refId);
        foldDeviceValues(paramBase, deviceVals, decodeParameterImage(model, LSM, target.bytes, { requireCodeSegment: true }), ctx.liveParams, model, device, target.defaulted);
        deviceConfig = device?.deviceConfig;
      }
      const links = gt ? decodeGroupTables(gt.addr, gt.assoc, gt.long) : [];
      const linked = new Set(links.map((l) => l.comObjNum));
      const flags = comObj ? comObjFlagsOf(comObj, (bytes) => decodeComObjectTable(bytes, linked), ctx.signal) : {};
      return { mask, paramsRead: img !== null, linksRead: gt !== null, paramBase, links, deviceConfig, ...flags };
    };
  }

  async flashParameters(dev: KnxDevice, mask: string, ctx: ParamFlashCtx): Promise<FlashResult> {
    const cfg = this.requireCfg("parameter flash");
    refuse(this.operationRefusals().flashParams);
    // The MergedProcedure fragments parameterize the proven base bracket; every
    // par-applicable fragment step must be dispositioned (executed/skip) or the flash
    // refuses. The declared CompareProp pre-flights run below, before any bus write.
    const proc = cfg.loadProcedures;
    const coverage = assertParCoverage(proc, "relative");
    // Build + safety refusals, all before the first request to the device: they need no device, and a
    // build of a large application takes long enough on a slow host for a device to close an idle
    // transport connection (DeviceProfile.readDevice).
    const { model } = moduleAwareModel(cfg, ctx.params, ctx.moduleInstances ?? []);
    // SAFETY: a stored value the image model cannot place would be silently dropped and its
    // region reset to default. Refuse rather than wipe a configured channel.
    const unmapped = unmappedParamRefs(model, ctx.params);
    if (unmapped.length) {
      throw new ProductError("CHANNEL_MODULES_UNSUPPORTED",
        `parameter programming cannot place ${unmapped.length} stored value(s) for this device (e.g. ${unmapped[0]}); they would be dropped and that region reset to defaults. Refusing to flash to protect the device configuration.`);
    }
    // The device keeps the com-object table it was last programmed with. If these parameters
    // imply a different one, flashing would leave that table stale while reporting success.
    assertComObjectTableStable(cfg, ctx.baseParams, ctx.params, ctx.moduleInstances ?? []);
    refuseUnencodableChange(cfg, ctx, true);
    // Surgical owned-byte target: only these bytes may be written; everything ETS computes that
    // we cannot reproduce is preserved by sourcing unowned bytes from the live read. Top-level
    // unions with no active member are owned at their DefaultUnionParameter where ETS writes them
    // (GVS AMMA partial-download capture: exactly the owned bytes, those included; kept at
    // template for rejected branches under DownloadInvisibleParameters="None").
    const projected = buildRelativeSegmentTarget(cfg, ctx.params, LSM, { moduleInstances: ctx.moduleInstances, ownIdleUnionDefaults: true, form: "changes" });
    if (!projected || projected.size === 0) throw new ProductError("EMPTY_IMAGE", "built an empty parameter image; refusing to flash");
    const mcb = declaredMcbWrites(proc, projected.size, "par");
    // A device never programmed from this project holds nothing its baseline describes, so no baseline decides a byte.
    const baseProjected = ctx.neverProgrammed ? null : (() => {
      try { return buildRelativeSegmentTarget(cfg, ctx.baseParams, LSM, { moduleInstances: ctx.moduleInstances, ownIdleUnionDefaults: true, form: "changes" }); }
      catch (e) {
        if (!(e instanceof ProductError)) throw e;
        throw new ProductError(e.code, `the programmed baseline (the parameters the device was last programmed with), which decides the bytes the device reads as FF: ${e.message}`);
      }
    })();

    await runDeclaredChecks(dev, coverage);
    // A parameter (par) download rewrites an EXISTING segment; on a device whose parameter segment is
    // not loaded there is nothing to back up and nothing to merge our owned bytes into. Refuse: that device
    // needs a full download, which is a different operation (docs/commissioning.md).
    const addr = await loadedTableAddr(dev, LSM, "parameter segment");
    const current = await dev.memRead(addr, projected.size, undefined, (d, t) => ctx.onProgress?.("backup", d, t), ctx.signal);
    const loaded = await allLoaded(dev, [LSM]);
    // The bytes read as FF the project has not changed since the last programming stay as they are, with
    // a stamp record, without one and with one the unit's stamps no longer match (ETS's record of a unit it
    // commissioned holds them as written); not on an application left not LOADED, nor on a device never
    // programmed from this project, which take every owned byte. The baseline's module instances are not
    // kept apart from the project's; the com-object table check above has held the structure the two share.
    const whole = !loaded || ctx.neverProgrammed === true;
    const { target, left: leftFF } = whole ? { target: projected, left: [] } : leaveUnreadUnchanged(current, projected, baseProjected, addr);
    if (!ctx.memorylessKnown) refuseHiddenTemplate(target, addr, current);

    const { image, diffBytes } = mergeRelativeTarget(current, target);
    // A segment the allocation moves is written whole (writeSegmentOwned), the bytes left alone with the
    // project's value: the unit's own there is not readable to carry over. Elsewhere this is `image`.
    const movedImage = leftFF.length ? mergeRelativeTarget(current, projected).image : image;
    let moved = false;
    const constantsDiffer = diffBytes === 0 ? differingConstants(cfg, target.constants, current, image) : [];
    // With the unit's stamps equal to the record, ETS's differential: the owned bytes that differ from the
    // unit, region by region (differentialMask; the regions as the application declares them, else as the
    // unit reports them now). Otherwise every owned byte. The record is the stamps of the last download
    // that wrote the parameters, so when they match the unit holds what that download left and the unit's
    // read stands for ETS's record of it.
    // An application not LOADED (an interrupted write) takes every owned byte, as ETS's differential is
    // shown only onto a loaded one, and so does a device never programmed from this project: whatever its
    // stamps say, its read stands for no download of this project's configuration.
    const written = whole ? target.owned : relativeParWriteSet(image, current, target.owned, mcb, await currentStamps(dev, ctx.stampRecord), baseProjected?.bytes);
    const parStamps = stampCollector([LSM]);
    const backupFile = `${ctx.deviceId}-LSM${LSM}-${Date.now()}.bin`;
    return runFlashOp(dev, mask, ctx, {
      extendedMemory: this.requireCfg("parameter flash").loadProcedures.extendedMemoryServices,
      imageBytes: image.length,
      diffBytes,
      readsFF: differingFF(current, image, target, addr),
      // Read again for the flashed result: a moved segment wrote them.
      get leftFF() { return moved ? undefined : leftFF; },
      constantsDiffer,
      ...(loaded ? {} : { loadIncomplete: "rewrite" as const }),
      ...(ctx.neverProgrammed ? { alwaysWrite: true } : {}),
      backup: backupFile,
      backups: [{ file: backupFile, bytes: current }],
      stamps: parStamps.stamps,
      write: () => runLoadPlan(
        dev,
        withVerifyModeEchoed(withClosing(withConfirmedRestart(planRelativeParFlash(LSM, movedImage, written, addr, appId(model.manufacturer, model.appNumber, model.version), !persistsOnLoadCompleted(cfg), mcb), proc.secureEnabled), proc, "par"), verifyModeDeclared(mask)),
        { onWrite: (d, t) => ctx.onProgress?.("write", d, t), onRead: parStamps.onRead },
      ),
      // The device restarts after load-completed. Every bit is checked: the owned ones against the
      // target (minus Access="None" markers the device re-stamps), the rest against the read before
      // the flash, because only the owned bytes were written and the device had to keep the others.
      verify: async (confirmedOnly) => {
        const verifyAddr = await dev.tableAddr(LSM);
        moved = verifyAddr !== addr;
        const [want, held] = moved ? [movedImage, projected] : [image, target];
        const mask = held.owned.map((m, i) => (~m | held.verify[i]) & 0xff);
        const match = confirmedOnlyMatch(dev, verifyAddr, want, mask, moved ? null : current);
        const { value, ok } = await verifySettled(
          () => dev.memRead(verifyAddr, image.length, undefined, (d, t) => ctx.onProgress?.("verify", d, t)),
          (back) => match(back) !== null,
        );
        return ok && settledMatch(match(value), confirmedOnly);
      },
    });
  }

  async flashGroupTables(dev: KnxDevice, mask: string, ctx: GaFlashCtx): Promise<FlashResult> {
    // `links` numbers its com-objects from the LIVE configuration, but the device's com-object
    // table is the one it was last programmed with. Associating a group address with an object
    // that table does not configure wires it to nothing, and the verify (which only re-reads the
    // tables we wrote) would still report success. Refuse for the same reason the param flash does.
    const cfg = this.requireCfg("group address flash");
    refuse(this.operationRefusals().flashLinks);
    assertComObjectTableStable(cfg, ctx.baseParams, ctx.params, ctx.moduleInstances ?? []);
    // Author the com-object table (L3) that THIS link set implies, and write it alongside the group
    // tables. It is NOT enough to write the address/association tables and keep the device's L3: ETS
    // (and buildComObjectTable) clears the Communication flag on every object WITHOUT a link, so an
    // object that was unlinked at the last full download holds comm=0 in the device's L3. Writing only
    // the association would then wire a group address to an object the device still refuses to talk on
    // — the link reads back byte-perfect (the group tables match our image) yet is functionally dead
    // (hardware-proven on the GVS AMMA: a status object linked by a GA flash never answered a read nor
    // transmitted, while the same object linked by a full download did). So the GA flash rebuilds L3
    // from the current config and writes L3+L1+L2 in one bracket. It stays a SURGICAL flash: L3/L1/L2
    // are small tables, so this never touches the large parameter image (L4) — the point of not
    // promoting a mere link change to a full download. The staleness gate above guarantees the only L3
    // difference is link-driven (params did not move it), so on a pure re-point L3 is byte-identical.
    const view = buildDeviceConfig(cfg, ctx.params, undefined, ctx.moduleInstances ?? []);
    const active = new Set(view.imageComObjects.keys());
    const orphans = ctx.links.filter((l) => !active.has(l.comObjNum));
    if (orphans.length) {
      throw new ProductError("LINK_COM_OBJECT_INACTIVE",
        `${orphans.length} group-address link(s) target communication objects this configuration does not activate (e.g. #${orphans[0].comObjNum}); the device would ignore them, so refusing to report them as programmed`);
    }
    const linked = new Set(ctx.links.map((l) => l.comObjNum));
    const comObj = systemBComObjectTable(view, ctx.comObjectOverrides, linked);
    const security = ctx.security ? buildSecurityObject(ctx.links, comObj.readUInt16BE(0), ctx.security.groupKeys, secureSenders(ctx.security, ctx.ia)) : undefined;
    const flagBaseline = builtBefore(() => baselineComObjects(cfg, ctx));
    // Read the current L3 as well (not just addr/assoc): it is the backup, and its diff against the
    // rebuilt table is what makes the link-driven L3 change visible in the dry-run preview.
    // The entry counts do not depend on the association table's form, so the capacity is checked before the unit is asked.
    const counted = buildGroupTables(ctx.links);
    refuseTablesOverCapacity(cfg, counted.addr, counted.assoc);
    const entryBytes = await assocEntryBytes(dev);
    const cur = await readGroupTables(dev, entryBytes);
    const { addr, assoc } = buildGroupTables(ctx.links, entryBytes);
    // The security object is compared, not backed up: its group keys are secrets, and the project
    // holds them anyway.
    const curSecurity = security ? await readSecurityObject(dev, security) : undefined;
    // The application program object's load state BEFORE the flash. A GA flash unloads and rewrites the
    // three tables the running application references, and on some System B stacks that invalidates the
    // application itself: hardware-proven on the Jung 400021SE (Insta), where the flash leaves all three
    // tables LOADED and byte-perfect while object 4 drops to ERROR — the device keeps answering
    // management (so every table verified green) but its application no longer runs, so the freshly
    // linked object is functionally dead and no cheap recovery exists (a bare LoadCompleted, a
    // LOAD+LoadCompleted and a restart all leave it ERROR; only a full download brings it back).
    // Reporting `verified: true` for that is exactly the fake-green this codebase refuses, so the state
    // is captured here and re-checked after the write.
    const appBefore = await lsmState(dev, OBJ.APP_PROGRAM);
    const prefix = `${ctx.deviceId}-GA-${Date.now()}`;
    const tablesLoaded = await allLoaded(dev, [OBJ.ADDR_TABLE, OBJ.ASSOC_TABLE, OBJ.COMOBJ_TABLE]);
    // The com-object table goes into the one the unit keeps, differentially where the unit's stamps equal the record, as
    // ETS's group-address download decides it; a table not LOADED (an interrupted write) goes whole.
    // A stamp the unit does not give as 8 bytes counts as unequal: the whole table is the form without the check.
    const check = await currentStamps(dev, ctx.stampRecord).catch((e: unknown) => {
      if (e instanceof ProductError && e.code === "STAMP_UNREADABLE") return null;
      throw e;
    });
    const comObjKept = tablesLoaded
      ? { owned: relativeComObjWriteSet(comObj, cur.comObj, ctx.stampRecord, check), keptAt: await loadedTableAddr(dev, OBJ.COMOBJ_TABLE, "com-object table") }
      : undefined;
    // A table not LOADED (an interrupted write) holds no flags the device runs.
    if (tablesLoaded) refuseSystemBUnknownFlags(flagBaseline, ctx, cur, comObj);
    return runFlashOp(dev, mask, ctx, {
      extendedMemory: this.requireCfg("group address flash").loadProcedures.extendedMemoryServices,
      imageBytes: addr.length + assoc.length + comObj.length,
      diffBytes: byteDiff(addr, cur.addr) + byteDiff(assoc, cur.assoc) + byteDiff(comObj, cur.comObj) // 0 iff all three match
        + (security && curSecurity ? byteDiff(security.groupKeys, curSecurity.groupKeys) + byteDiff(security.goFlags, curSecurity.goFlags)
          + (senderAddresses(security.senders) === senderAddresses(curSecurity.senders) ? 0 : Math.max(security.senders.length, curSecurity.senders.length, 1)) : 0),
      ...(tablesLoaded ? {} : { loadIncomplete: "rewrite" as const }),
      backup: prefix,
      backups: [
        { file: `${prefix}-addr.bin`, bytes: cur.addr },
        { file: `${prefix}-assoc.bin`, bytes: cur.assoc },
        ...(ctx.dryRun ? [] : [{ file: `${prefix}-comobj.bin`, bytes: cur.comObj }]),
      ],
      write: async () => {
        ctx.onProgress?.("write");
        // The application object is held in its own load bracket across the table rewrite (see
        // planSystemBGaFlash): unloading a table underneath a running application invalidates it on some
        // System B stacks, and the tables then read back byte-perfect while the device communicates on
        // nothing. Hardware-proven on the Jung 400021SE, where this is the difference between a link that
        // works and one that is silently dead.
        // Hold the application object open across the rewrite, but ONLY for a family hardware-proven to
        // need it (see HOLD_APPLICATION_ON_GA_FLASH: the extra LoadCompleted is not free on a
        // persist-at-LoadCompleted device) and only when its application is actually LOADED (driving
        // LOAD/LoadCompleted on an object holding no application is a transition this flash has no
        // business making, and its assertLoaded would then fail AFTER the tables were written). Any
        // family that needs it but is not listed still cannot fail silently: the guard below refuses.
        // The steps the application closes every download with (closingSteps) close this one too.
        await runLoadPlan(dev, withVerifyModeEchoed(withClosing(withConfirmedRestart(planSystemBGaFlash({ addr, assoc, comObj, comObjKept }, !persistsOnLoadCompleted(cfg), appBefore === STATE.LOADED && holdsApplicationOnGaFlash(cfg), security), cfg.loadProcedures.secureEnabled), cfg.loadProcedures, "grp"), verifyModeDeclared(mask))); // rebuilt L3 carries the correct comm flags for the new link set
      },
      verify: async () => {
        ctx.onProgress?.("verify");
        // The application must still be loaded. Checking the tables alone cannot see that the device
        // stopped running its application (see appBefore above): the tables read back byte-perfect
        // either way. Only a DEGRADATION is an error — a device whose application object was already
        // not LOADED before the flash is left to the table check, so this never invents a new refusal
        // for a device that was in that state to begin with.
        // Read it the same way the table check is read: through verifySettled, so a device still
        // settling after the closing restart is given the same second chance and cannot produce a false
        // "your application is broken, run a full download" (an expensive lie in the other direction).
        const { ok: appOk } = await verifySettled(() => lsmState(dev, OBJ.APP_PROGRAM), (s) => appBefore !== STATE.LOADED || s === STATE.LOADED);
        if (!appOk) {
          throw new ProductError("GA_FLASH_BROKE_APPLICATION",
            "the group-address flash left the device's application program object out of the LOADED state (it was LOADED before): the tables were written but the device is no longer running its application, so the links are not functional. Recover the device with a full download.");
        }
        const { ok } = await verifySettled(
          async () => ({ tables: await readGroupTables(dev, entryBytes), sec: security ? await readSecurityObject(dev, security) : null }),
          ({ tables: back, sec }) => back.addr.equals(addr) && back.assoc.equals(assoc) && back.comObj.equals(comObj)
            && (!security || (sec !== null && sameSecurityObject(sec, security))),
        );
        return ok;
      },
    });
  }

  // A parameter change that alters the com-object table, written the way ETS writes it as a partial
  // download (planRelativeStructuralFlash): the application segment, the com-object table authored for
  // the new parameters and links, and both group tables, in one bracket. The parameter bytes and the
  // com-object table are chosen on one check of the unit's stamps against the record, as ETS's partial
  // download over all four objects chooses them: differentially where the stamps equal the record (the
  // table only where the record's download wrote it), otherwise every owned byte and the table whole.
  // The group tables go whole, and a Data Secure device's security object is reloaded with them. Unlike
  // the full download nothing is pre-filled, so what the device holds outside the written bytes stays.
  override async flashStructure(dev: KnxDevice, mask: string, ctx: StructureFlashCtx): Promise<FlashResult> {
    const cfg = this.requireCfg("structural flash");
    if (!this.capabilities().structuralFlash) throw new UnsupportedOperation("structural flash", this.family, this.mask);
    const proc = cfg.loadProcedures;
    const coverage = assertParCoverage(proc, "relative");
    refuseUnencodableChange(cfg, ctx, true);
    const { model, instances } = moduleAwareModel(cfg, ctx.params, ctx.moduleInstances ?? []);
    const unmapped = unmappedParamRefs(model, ctx.params);
    if (unmapped.length) {
      throw new ProductError("CHANNEL_MODULES_UNSUPPORTED",
        `parameter programming cannot place ${unmapped.length} stored value(s) for this device (e.g. ${unmapped[0]}); they would be dropped and that region reset to defaults. Refusing to flash to protect the device configuration.`);
    }
    const projected = buildRelativeSegmentTarget(cfg, ctx.params, LSM, { moduleInstances: instances, ownIdleUnionDefaults: true, form: "changes" });
    if (!projected || projected.size === 0) throw new ProductError("EMPTY_IMAGE", "built an empty parameter image; refusing to flash");
    // As in the parameter flash: the image of the programmed baseline decides the bytes the unit reads as FF. The
    // change alters the structure, so the baseline is built on its own module instances (the stored ones, else those
    // its parameters resolve, as baselineComObjects takes them); a byte it does not own as the project does is never
    // left alone.
    const baseInstances = cfg.hasModules ? (ctx.moduleInstances?.length ? ctx.moduleInstances : resolveModuleInstances(cfg, ctx.baseParams)) : [];
    const baseProjected = (() => {
      try { return buildRelativeSegmentTarget(cfg, ctx.baseParams, LSM, { moduleInstances: baseInstances, ownIdleUnionDefaults: true, form: "changes" }); }
      catch (e) {
        if (!(e instanceof ProductError)) throw e;
        throw new ProductError(e.code, `the programmed baseline (the parameters the device was last programmed with), which decides the bytes the device reads as FF: ${e.message}`);
      }
    })();
    const view = buildDeviceConfig(cfg, ctx.params, undefined, instances);
    if (!ctx.moduleInstances?.length) refuseUnreachedInstances(cfg, view, instances);
    const active = new Set(view.imageComObjects.keys());
    const orphans = ctx.links.filter((l) => !active.has(l.comObjNum));
    if (orphans.length) {
      throw new ProductError("LINK_COM_OBJECT_INACTIVE",
        `${orphans.length} group-address link(s) target communication objects this configuration does not activate (e.g. #${orphans[0].comObjNum}); the device would ignore them, so refusing to report them as programmed`);
    }
    const comObj = systemBComObjectTable(view, ctx.comObjectOverrides, new Set(ctx.links.map((l) => l.comObjNum)));
    const { addr, assoc } = buildGroupTables(ctx.links);
    refuseTablesOverCapacity(cfg, addr, assoc);
    const security = ctx.security ? buildSecurityObject(ctx.links, comObj.readUInt16BE(0), ctx.security.groupKeys, secureSenders(ctx.security, ctx.ia)) : undefined;
    const mcb = declaredMcbWrites(proc, projected.size, "par");
    const flagBaseline = builtBefore(() => baselineComObjects(cfg, ctx));

    await runDeclaredChecks(dev, coverage);
    const assocForm = await requireLongAssoc(dev, "structural flash");
    const paramsAt = await loadedTableAddr(dev, LSM, "parameter segment");
    const current = await dev.memRead(paramsAt, projected.size, undefined, (d, t) => ctx.onProgress?.("backup", d, t), ctx.signal);
    const loaded = await allLoaded(dev, [LSM, OBJ.COMOBJ_TABLE, OBJ.ASSOC_TABLE, OBJ.ADDR_TABLE]);
    // The bytes read as FF the project has not changed since the last programming stay as they are, as the
    // parameter flash leaves them (leaveUnreadUnchanged); a unit not loaded throughout takes every owned byte.
    const { target, left: leftFF } = loaded ? leaveUnreadUnchanged(current, projected, baseProjected, paramsAt) : { target: projected, left: [] };
    if (!ctx.memorylessKnown) refuseHiddenTemplate(target, paramsAt, current);
    const { image, diffBytes: paramDiff } = mergeRelativeTarget(current, target);
    // A segment the allocation moves is written whole, the bytes left alone with the project's value.
    const movedImage = leftFF.length ? mergeRelativeTarget(current, projected).image : image;
    let moved = false;
    const constantsDiffer = paramDiff === 0 ? differingConstants(cfg, target.constants, current, image) : [];
    const cur = await readGroupTables(dev, assocForm);
    const comObjAt = await loadedTableAddr(dev, OBJ.COMOBJ_TABLE, "com-object table");
    const curSecurity = security ? await readSecurityObject(dev, security) : undefined;
    const prefix = `${ctx.deviceId}-structure-${Date.now()}`;
    if (loaded) refuseSystemBUnknownFlags(flagBaseline, ctx, cur, comObj);
    // A unit not loaded throughout (an interrupted write) takes every owned byte and the table whole. A stamp the unit
    // does not give as 8 bytes counts as unequal, as in the group-address flash.
    const check = loaded ? await currentStamps(dev, ctx.stampRecord).catch((e: unknown) => {
      if (e instanceof ProductError && e.code === "STAMP_UNREADABLE") return null;
      throw e;
    }) : null;
    const plan = planRelativeStructuralFlash(LSM, {
      params: { image: movedImage, owned: relativeParWriteSet(image, current, target.owned, mcb, check, baseProjected?.bytes), keptAt: paramsAt },
      comObj: { image: comObj, owned: relativeComObjWriteSet(comObj, cur.comObj, ctx.stampRecord, check), keptAt: comObjAt },
      addr, assoc,
    }, appId(model.manufacturer, model.appNumber, model.version), !persistsOnLoadCompleted(cfg), mcb, security);
    const closed = withVerifyModeEchoed(withClosing(withConfirmedRestart(plan, proc.secureEnabled), proc, "par"), verifyModeDeclared(mask));
    const structureStamps = stampCollector([LSM, OBJ.COMOBJ_TABLE, OBJ.ASSOC_TABLE, OBJ.ADDR_TABLE]);
    return structural(runFlashOp(dev, mask, ctx, {
      extendedMemory: this.requireCfg("structural flash").loadProcedures.extendedMemoryServices,
      imageBytes: image.length + comObj.length + addr.length + assoc.length,
      diffBytes: paramDiff + byteDiff(addr, cur.addr) + byteDiff(assoc, cur.assoc) + byteDiff(comObj, cur.comObj)
        + (security && curSecurity ? byteDiff(security.groupKeys, curSecurity.groupKeys) + byteDiff(security.goFlags, curSecurity.goFlags)
          + (senderAddresses(security.senders) === senderAddresses(curSecurity.senders) ? 0 : Math.max(security.senders.length, curSecurity.senders.length, 1)) : 0),
      readsFF: differingFF(current, image, target, paramsAt),
      // Read again for the flashed result: a moved segment wrote them.
      get leftFF() { return moved ? undefined : leftFF; },
      constantsDiffer,
      ...(loaded ? {} : { loadIncomplete: "rewrite" as const }),
      backup: `${prefix}-params.bin`,
      backups: ctx.dryRun ? [] : [
        { file: `${prefix}-params.bin`, bytes: current },
        { file: `${prefix}-comobj.bin`, bytes: cur.comObj },
        { file: `${prefix}-assoc.bin`, bytes: cur.assoc },
        { file: `${prefix}-addr.bin`, bytes: cur.addr },
      ],
      stamps: structureStamps.stamps,
      write: () => runLoadPlan(dev, closed, { onWrite: (d, t) => ctx.onProgress?.("write", d, t), onRead: structureStamps.onRead }),
      // Every byte of the parameter segment is checked as the parameter flash checks it, the three
      // tables and the security object whole, and the application and the three tables must be
      // LOADED again after the restart.
      verify: async (confirmedOnly) => {
        ctx.onProgress?.("verify");
        const verifyAt = await dev.tableAddr(LSM);
        moved = verifyAt !== paramsAt;
        const [want, held] = moved ? [movedImage, projected] : [image, target];
        const paramMask = held.owned.map((m, i) => (~m | held.verify[i]) & 0xff);
        const match = confirmedOnlyMatch(dev, verifyAt, want, paramMask, moved ? null : current);
        const { value, ok } = await verifySettled(
          async () => ({
            app: await lsmState(dev, OBJ.APP_PROGRAM),
            tablesLoaded: await allLoaded(dev, [OBJ.COMOBJ_TABLE, OBJ.ASSOC_TABLE, OBJ.ADDR_TABLE]),
            params: await dev.memRead(verifyAt, image.length, undefined, (d, t) => ctx.onProgress?.("verify", d, t)),
            tables: await readGroupTables(dev, assocForm),
            sec: security ? await readSecurityObject(dev, security) : null,
          }),
          ({ app, tablesLoaded, params, tables, sec }) => app === STATE.LOADED && tablesLoaded && match(params) !== null
            && tables.addr.equals(addr) && tables.assoc.equals(assoc) && tables.comObj.equals(comObj)
            && (!security || (sec !== null && sameSecurityObject(sec, security))),
        );
        return ok && settledMatch(match(value.params), confirmedOnly);
      },
    }));
  }
}

// System 7 (absolute-segment) devices: MV-0700/0701/0705 and the RF/IP variants. Parameters
// live at fixed EEPROM addresses (driven by the device's declared LoadProcedure); group tables
// use the System-7 layout. Read-back, parameter flash and GA flash are all hardware-verified
// on twisted-pair (an M-0081 device): identity flash, re-point and revert each byte-matched.
// The bits of a System 7 com-object config byte a project override can set (buildComObjectTableMv0705):
// priority, read, write, transmit, update, and communication, which the linked bit carries on a linked
// object. The config byte has no read-on-init bit.
const MV0705_OVERRIDABLE: readonly OverridableBit[] = ["read", "write", "comm", "transmit", "update", "priority"];

export class System7Profile extends DeviceProfile {
  readonly memoryModel = "absolute" as const;
  constructor(readonly family: SystemFamily, mask: string, cfg: AppConfig | null) { super(mask, cfg); }

  // Only where the writes author the table: the application names its segment and ships its template
  // (<Data>). A memory-mapped one writes the application's own table and refuses every override.
  override readsComObjFlags(): boolean { return !!this.cfg && system7ComObjSegment(this.cfg) !== null; }

  override comObjOverridableBits(): readonly OverridableBit[] {
    const seg = this.cfg?.absoluteSegments.find((s) => s.id === this.cfg?.groupTables.comObjectSegment);
    return this.capabilities().fullDownload && seg !== undefined && seg.data.length > 0 ? MV0705_OVERRIDABLE : [];
  }

  capabilities(): DeviceCapabilities {
    // Parameters (absolute segments) and links (System-7 tables) are both read back. Parameter
    // and GA flash are hardware-proven on TP (an M-0081 device); the RF/IP variants share the codec
    // but have not been exercised on that medium (see the device-support.md medium caveat).
    //
    // Full download needs the group-table segments and, for the memory-mapped System 7 masks
    // (MV-0700/0701, hardware-proven on the ABB US/U 4.2), nothing more: the app ships every
    // segment's <Data> so the whole image is authored from it. The property-mapped MV-0705 variants
    // do NOT ship a configured com-object table; downloadFull authors L3 into the <ComObjectTable
    // CodeSegment>, so a full download is possible exactly when the app declares that segment
    // (buildComObjectTableMv0705). Byte-verified against two ETS captures of the MDT BE-02001.02 and
    // live-hardware certified on it: full download verified=true, and the device answers
    // group communication on a flashed link, unchanged across a bus power-cycle (docs/commissioning.md).
    //
    // Each write is offered only where its planner can run the procedure the application declares
    // (operationRefusals): a full download in at least one of its forms (absoluteFullForm), a parameter or
    // group-address flash with every step addressed to what it writes dispositioned.
    const canAuthor = this.canAuthor();
    // The structural flash authors the com-object table from its segment's template, as the full
    // download does on both LSM styles, so it needs the segment the application names for it.
    const canStructure = canAuthor && !!this.cfg && !structuralFirmwareOff(this.cfg) && this.cfg.groupTables.comObjectSegment !== undefined && this.cfg.loadProcedures.style === "ProductProcedure";
    const refused = this.operationRefusals();
    return {
      readParams: true, readLinks: true, flashParams: !refused.flashParams, flashLinks: !refused.flashLinks,
      // The structural flash authors what the full download authors, so it is offered only where that can be built.
      fullDownload: this.fullDownloadOffered() && !refused.fullDownload, structuralFlash: canStructure && !refused.flashParams && !refused.flashLinks && this.fullDownloadOffered() && !refused.fullDownload,
    };
  }

  override operationRefusals(): OperationRefusals {
    const cfg = this.cfg;
    if (!cfg) return {};
    const procedure = malformedStepRefusal(cfg.loadProcedures) ?? procedureSizeRefusal(cfg, cfg.loadProcedures);
    if (procedure) return { flashParams: procedure, flashLinks: procedure, fullDownload: procedure };
    const out: OperationRefusals = {};
    const par = absoluteParRefusal(cfg.loadProcedures);
    if (par) out.flashParams = par;
    const ga = system7GaScope(cfg, this.mask);
    if ("refusal" in ga) out.flashLinks = ga.refusal;
    // Checked before the KNXnet/IP settings, so the procedure is the reason given where both apply. Offered
    // where one form can run; the unit's state picks the form at download time.
    const mm = isMemoryMappedLsm(this.mask);
    const declared = this.canAuthor() ? absoluteFullStepRefusal(cfg.loadProcedures, "declared", mm) : null;
    const partial = declared && cfg.loadProcedures.preferPartialIfLoaded ? absoluteFullStepRefusal(cfg.loadProcedures, "partial", mm) : declared;
    const full = (declared && partial) ?? (this.canAuthor() ? fullDownloadSegmentRefusal(cfg, cfg.loadProcedures) : null);
    if (full) out.fullDownload = full;
    // Only the writes that put a com-object table into the device: a group-address flash with no table
    // segment writes the group tables alone.
    const plugin = downloadPluginRefusal(cfg);
    if (plugin) {
      if ("l3" in ga && ga.l3) out.flashLinks ??= plugin;
      if (this.fullDownloadOffered()) out.fullDownload ??= plugin;
    }
    const knxIp = this.fullDownloadOffered() ? declaredKnxIpRefusal(cfg) : undefined;
    if (knxIp) out.fullDownload ??= knxIp;
    return out;
  }

  // An application whose declared form cannot run is downloaded only in the partial form, on a unit that
  // holds it (downloadFull refuses FULL_DOWNLOAD_APPLICATION_NOT_LOADED), so a unit left without it goes
  // back to ETS.
  override fullDownloadLoadsApplication(): boolean {
    return super.fullDownloadLoadsApplication() && !(this.cfg && absoluteFullStepRefusal(this.cfg.loadProcedures, "declared", isMemoryMappedLsm(this.mask)));
  }

  private canAuthor(): boolean {
    return !!this.cfg && this.cfg.absoluteSegments.length > 0 &&
      this.cfg.groupTables.addressSegment !== undefined && this.cfg.groupTables.associationSegment !== undefined &&
      (isMemoryMappedLsm(this.mask) || this.cfg.groupTables.comObjectSegment !== undefined);
  }

  private fullDownloadOffered(): boolean {
    return this.canAuthor() && !!this.cfg;
  }

  async readDevice(dev: KnxDevice, mask: string, ctx: ReadStateCtx): Promise<() => DeviceReadback> {
    const cfg = this.requireCfg("read-back");
    const instances = ctx.moduleInstances?.length ? ctx.moduleInstances : (cfg.hasModules ? resolveModuleInstances(cfg, ctx.liveParams) : []);
    const absModel = toAppModel(cfg, { includeUnions: true, instances });
    const absoluteTargets = buildAbsoluteSegmentTargets(cfg, ctx.liveParams, { moduleInstances: ctx.moduleInstances, textRefusals: "skip" });
    // The com-object table where the application names its segment with a template, as the writes find it.
    const l3 = system7ComObjSegment(cfg);

    // memRead reports progress in BYTES; accumulate across segments for a whole-read bar.
    const totalBytes = absoluteTargets.reduce((n, t) => n + t.size, 0);
    let doneBytes = 0;
    const deviceImgs: Buffer[] = [];
    for (const t of absoluteTargets) {
      deviceImgs.push(await dev.memRead(t.address, t.size, undefined, (d) => ctx.onProgress?.("params", doneBytes + d, totalBytes), ctx.signal));
      doneBytes += t.size;
    }
    if (ctx.signal?.aborted) throw new ProductError("READ_ABORTED", "read aborted");
    ctx.onProgress?.("links", 0, 2);
    const gt = await readGroupTablesMv0705(dev, (d, total) => ctx.onProgress?.("links", d, total));
    const comObj = l3 ? await readComObjTable(async () => {
      if (!(await allLoaded(dev, [OBJ.COMOBJ_TABLE], isMemoryMappedLsm(mask)))) throw new ProductError("COM_OBJECT_TABLE_NOT_LOADED", "the device's com-object table is not loaded, so it holds no flags the device runs");
      return dev.memRead(l3.address, l3.size, undefined, undefined, ctx.signal);
    }, ctx.signal) : null;

    return () => {
      const paramBase = new Map(ctx.baseParams ?? ctx.liveParams);
      const deviceVals = new Map<string, string>(), projectVals = new Map<string, string>();
      absoluteTargets.forEach((t, i) => {
        for (const [r, v] of decodeAbsoluteImage(absModel, t.id, deviceImgs[i])) deviceVals.set(r, v);
        for (const [r, v] of decodeAbsoluteImage(absModel, t.id, t.bytes)) projectVals.set(r, v);
      });
      for (const t of absoluteTargets) {
        dropUnownedText(absModel, deviceVals, (p) => (p.codeSegment === t.id ? t.owned : undefined));
        for (const refId of t.refused) deviceVals.delete(refId);
      }
      const device = deviceRelevantRefs(deviceVals, ctx.liveParams, ctx.configFor);
      for (const t of absoluteTargets) {
        for (const refId of t.hiddenRefused) if (!device?.deviceActive.has(refId)) deviceVals.delete(refId);
      }
      foldDeviceValues(paramBase, deviceVals, projectVals, ctx.liveParams, absModel, device);
      const links = decodeGroupTablesMv0705(gt.addr, gt.assoc);
      const linked = new Set(links.map((l) => l.comObjNum));
      const flags = comObj ? comObjFlagsOf(comObj, (bytes) => decodeComObjectTableMv0705(bytes, linked), ctx.signal) : {};
      const compared = absoluteTargets.some((t) => t.hidden.some((h) => h !== 0));
      const hiddenDiffer = compared ? byteRanges(absoluteTargets.flatMap((t, i) => t.hidden.flatMap((h, k) => (((deviceImgs[i][k] ^ t.bytes[k]) & h) !== 0 ? [t.address + k] : [])))) : undefined;
      return { mask, paramsRead: true, linksRead: true, paramBase, links, deviceConfig: device?.deviceConfig, ...flags, ...(hiddenDiffer ? { hiddenDiffer } : {}) };
    };
  }

  async flashParameters(dev: KnxDevice, mask: string, ctx: ParamFlashCtx): Promise<FlashResult> {
    const cfg = this.requireCfg("parameter flash");
    const proc = cfg.loadProcedures;
    refuse(this.operationRefusals().flashParams);
    const coverage = assessParCoverage(proc, "absolute");
    // Same com-object-table staleness gate as System B: the absolute path keeps the device's
    // com-object table too, so a parameter that changes the active object set or its flags
    // would silently invalidate it. See comobjtable.ts.
    assertComObjectTableStable(cfg, ctx.baseParams, ctx.params, ctx.moduleInstances ?? []);
    refuseUnencodableChange(cfg, ctx, false);
    const moduleInstances = ctx.moduleInstances;
    const built = buildAbsoluteParFlash(cfg, ctx.params, { moduleInstances });
    const targets = built.targets.filter((t) => t.size > 0);
    const totalBytes = targets.reduce((n, t) => n + t.size, 0);

    await runDeclaredChecks(dev, coverage);

    // Read each parameter segment at its fixed address; this is the backup and the diff source.
    const current = new Map<string, Buffer>();
    const stamp = Date.now();
    let read = 0;
    for (const t of targets) {
      const onDev = await dev.memRead(t.address, t.size, undefined, (d) => ctx.onProgress?.("backup", read + d, totalBytes), ctx.signal);
      read += t.size;
      current.set(t.id, onDev);
    }

    const { plan, changedBytes, unplaceable, covered, constantsDiffer } = planAbsoluteParFlash(cfg, ctx.params, proc, current, { moduleInstances, requireReboot: !persistsOnLoadCompleted(cfg), built, hiddenBytes: ctx.memorylessKnown ? "write" : "refuse" });
    const writeBytes = plan.reduce((n, st) => n + (st.op === "writeMem" ? st.bytes.length : 0), 0);
    // No-silent-drop: a changed segment with no LSM in the load procedure cannot be programmed.
    if (unplaceable.length) {
      throw new ProductError("FLASH_SEGMENT_UNPLACEABLE", `${unplaceable.length} changed parameter segment(s) are not declared in the device's load procedure; refusing to flash to avoid a silent partial write`);
    }
    // The load-state machines the parameter segments are declared under (LdCtrlAbsSegment).
    const targetAddrs = new Set(targets.map((t) => t.address));
    const declared = proc.blocks.flatMap((b) => b.steps).filter((st) => st.verb === "LdCtrlAbsSegment" && targetAddrs.has(stepAddress(st) ?? -1));
    const paramLsms = [...new Set(declared.flatMap((st) => { const l = lsmIdx(st); return l === undefined ? [] : [l]; }))];
    if (declared.length < targetAddrs.size || paramLsms.length === 0) {
      throw new ProductError("FLASH_SEGMENT_UNPLACEABLE", "a parameter segment is not declared with its load-state machine in the device's load procedure; its load state cannot be checked, so refusing to flash");
    }
    const paramsLoaded = await allLoaded(dev, paramLsms, isMemoryMappedLsm(mask));
    return runFlashOp(dev, mask, ctx, {
      extendedMemory: this.requireCfg("parameter flash").loadProcedures.extendedMemoryServices,
      imageBytes: totalBytes,
      diffBytes: changedBytes,
      constantsDiffer,
      ...(paramsLoaded ? {} : { loadIncomplete: "refuse" as const }),
      backup: `${ctx.deviceId}-${targets[0]?.id.split("_").pop() ?? "AS"}-${stamp}.bin`,
      backups: targets.map((t) => ({ file: `${ctx.deviceId}-${t.id.split("_").pop()}-${stamp}.bin`, bytes: current.get(t.id)! })),
      write: async () => {
        let wrote = 0;
        // The memory-mapped System 7 masks (MV-0700/0701) drive their LSMs over 0x0104, not PID 5;
        // a surgical param flash needs the same transport the full download does, or it would talk
        // to a dead property interface (hardware: the ABB US/U 4.2 flash never acked otherwise).
        const sent = sentBytes(isMemoryMappedLsm(mask));
        await runLoadPlan(dev, withVerifyModeEchoed(plan, verifyModeDeclared(mask)), { memMappedLsms: isMemoryMappedLsm(mask), readCompare: isMemoryMappedLsm(mask), onWritten: sent.add, onStep: (_i, step) => { if (step.op === "writeMem") ctx.onProgress?.("write", (wrote += step.bytes.length), writeBytes); } });
        return sent.total();
      },
      verify: async (confirmedOnly) => {
        for (const t of targets) {
          // Verify only user-facing owned bytes (t.verify). Access="None" device-internal markers
          // are written but excluded: the device re-stamps them on download (e.g. M-008E AS-4B00[0:2]),
          // so checking them would fail every successful flash. Same authority boundary as unowned bytes.
          const match = confirmedOnlyMatch(dev, t.address, t.bytes, t.verify, current.get(t.id) ?? null);
          // The bytes a parameter covers were written as the plan holds them (parWriteSet: the image's <Data>
          // where no active parameter lies, also beside an owned bit, else the device's own bits): those bits
          // must read back as written, as owned bytes must.
          const cov = covered.find((c) => c.id === t.id);
          const keptAsWritten = (back: Buffer) => !cov || cov.covered.every((c, i) => !c || ((back[i] ^ cov.image[i]) & (t.owned[i] !== 0 ? (t.dataBits?.[i] ?? 0) : 0xff)) === 0);
          const { value, ok } = await verifySettled(
            () => dev.memRead(t.address, t.size, undefined, (d, n) => ctx.onProgress?.("verify", d, n)),
            (back) => match(back) !== null && keptAsWritten(back),
          );
          if (!ok || !keptAsWritten(value) || !settledMatch(match(value), confirmedOnly)) return false;
        }
        return true;
      },
    });
  }

  async flashGroupTables(dev: KnxDevice, mask: string, ctx: GaFlashCtx): Promise<FlashResult> {
    refuseSecureTables(ctx, this.family);
    const cfg = this.requireCfg("group address flash");
    refuse(this.operationRefusals().flashLinks);
    const scope = system7GaScope(cfg, mask);
    if ("refusal" in scope) refuseWith(scope.refusal);
    // Same com-object staleness gate as System B: the flash keeps every config byte of the device's
    // com-object table but the linked bit, so an association onto an object that table does not
    // configure is a link to nothing.
    assertComObjectTableStable(cfg, ctx.baseParams, ctx.params, ctx.moduleInstances ?? []);
    // The group-address flash ETS's partial download runs on every System 7 application with its own
    // procedure (planSystem7GaFlash): both tables unloaded and declared where tablePlacement puts them,
    // the com-object table written in the application's bracket.
    const { addr, assoc } = buildGroupTablesMv0705(ctx.links, iaToNum(ctx.ia));
    const flagBaseline = builtBefore(() => baselineComObjects(cfg, ctx));
    const brackets = builtBefore(() => planSystem7TableBrackets(cfg, cfg.loadProcedures, { addr, assoc }));
    const l3View = builtBefore(() => buildDeviceConfig(cfg, ctx.params, undefined, ctx.moduleInstances ?? []));
    const cur = await readGroupTablesMv0705(dev);
    // CAPACITY: a System 7 device's address/association tables sit in PRE-RESERVED absolute
    // segments (no reallocation, unlike System B's allocSegment). The app program declares how
    // many entries the device reserved room for (<AddressTable>/<AssociationTable> MaxEntries),
    // so growing the tables UP TO that capacity stays inside the reserved segment; beyond it the
    // write would overrun adjacent memory (association/com-object table), which the table-only
    // verify below would not catch. Layouts: address = [count:1][own IA:2][GA:2 x N] -> max
    // 3 + 2*addressMaxEntries; association = [count:1][groupIdx:1][comObj:1 x M] -> max
    // 1 + 2*associationMaxEntries. If the program declares no capacity, fall back to the
    // conservative "no growth beyond the current table" bound (the current table demonstrably fits).
    const cap = this.cfg?.groupTables;
    const maxAddr = cap?.addressMaxEntries !== undefined ? 3 + 2 * cap.addressMaxEntries : cur.addr.length;
    const maxAssoc = cap?.associationMaxEntries !== undefined ? 1 + 2 * cap.associationMaxEntries : cur.assoc.length;
    if (addr.length > maxAddr || assoc.length > maxAssoc) {
      throw new ProductError("GA_TABLE_TOO_LARGE",
        `the group tables would need address ${addr.length} B / association ${assoc.length} B, but this device reserves only ${maxAddr} B / ${maxAssoc} B${cap?.addressMaxEntries !== undefined ? ` (${cap.addressMaxEntries} group addresses)` : ""}. Remove links or assign fewer group addresses.`);
    }
    // Each object's L3 config byte carries a linked bit, and ETS rewrites it on a group-address
    // download (comobjbuild.ts withLinkedCommFlags). Keeping the device's table would leave a newly
    // linked object silent, so where the application names the table's segment only that bit is
    // changed in the table the device holds, and the table is verified with the group tables.
    // The bit is set on a linked object whose communication flag the project leaves on (linkedBitObjects),
    // on every object, as ETS's group-address download writes the whole table. An object whose flags the
    // project changed since the device was last written (comObjectFlagChanges) gets its read, write,
    // transmit and update bits and its priority as the project gives them, as ETS's group-address download
    // writes a flag change. The other bits stay as the device holds them.
    const flagChanges = ctx.comObjectFlagChanges ?? new Set<number>();
    if (flagChanges.size && !scope.l3) {
      throw new ProductError("COM_OBJECT_OVERRIDE_UNWRITABLE", `the project changed the flags of ${flagChanges.size} communication object(s), and this application names no com-object table segment the group-address flash could write them into`);
    }
    let authored: Map<number, CfgComObjImage> | undefined;
    let linkedBits = new Set<number>();
    let maxDeclared: number | null = null;
    const allLinkedNums = new Set(ctx.links.map((l) => l.comObjNum));
    if (scope.l3) {
      const view = l3View();
      const active = view.imageComObjects;
      maxDeclared = view.maxDeclaredComObject;
      const changed = new Map([...(ctx.comObjectOverrides ?? [])].filter(([n]) => flagChanges.has(n)));
      refuseUnwritableOverrides(active, changed, MV0705_OVERRIDABLE, "the group-address flash's System 7 com-object table");
      refuseAppCommOffLinks(active, allLinkedNums);
      const withProject = withInstanceOverrides(active, ctx.comObjectOverrides);
      linkedBits = linkedBitObjects(allLinkedNums, withProject);
      if (flagChanges.size) authored = new Map([...flagChanges].flatMap((n) => { const o = withProject.get(n); return o ? [[n, o] as const] : []; }));
    }
    const l3Seg = scope.l3;
    const curL3 = l3Seg ? await dev.memRead(l3Seg.address, l3Seg.size) : null;
    // Also refuse any linked object beyond the device's L3 count even when a project CommunicationFlag="Disabled"
    // override drops it from `linkedBits` (its association is still written in `assoc`).
    if (l3Seg && curL3 && curL3.length >= 3) {
      const beyond = [...allLinkedNums].filter((n) => n >= curL3[0]);
      if (beyond.length) {
        throw new ProductError("COM_OBJECT_TABLE_TEMPLATE_INVALID", `communication object #${Math.max(...beyond)} is beyond the ${curL3[0]}-entry MV-0705 com-object table; refusing to link it`);
      }
    }
    const l3 = l3Seg && curL3 ? { address: l3Seg.address, bytes: withLinkedCommFlags(curL3, linkedBits, maxDeclared, authored) } : null;
    const ga = planSystem7GaFlash(cfg, cfg.loadProcedures, { addr, assoc }, l3, true, brackets());
    // The change is counted over exactly the runs the plan writes, read where it writes them (the address
    // table's own individual address is neither written nor counted); a table the plan moves whose
    // reference the device does not hold at the new address counts whole, since the device does not read
    // it from there.
    let diffBytes = 0;
    for (const [lsm, at] of [[OBJ.ADDR_TABLE, ga.addrAt], [OBJ.ASSOC_TABLE, ga.assocAt]] as const) {
      const placed = (isMemoryMappedLsm(mask) && !ga.moved) || (await dev.tableAddr(lsm)) === at;
      for (const r of ga.writes.filter((w) => w.lsm === lsm)) diffBytes += placed ? byteDiff(r.image, await dev.memRead(r.address, r.image.length)) : r.image.length;
    }
    for (const r of ga.comObjWrites) diffBytes += byteDiff(r.image, await dev.memRead(r.address, r.image.length));
    const prefix = `${ctx.deviceId}-GA-${Date.now()}`;
    const gaTablesLoaded = await allLoaded(dev, [OBJ.ADDR_TABLE, OBJ.ASSOC_TABLE, ...(l3 ? [OBJ.COMOBJ_TABLE] : [])], isMemoryMappedLsm(mask));
    if (gaTablesLoaded && l3 && curL3) refuseSystem7UnknownFlags(flagBaseline, ctx, curL3, l3.bytes, cur);
    return runFlashOp(dev, mask, ctx, {
      extendedMemory: this.requireCfg("group address flash").loadProcedures.extendedMemoryServices,
      imageBytes: [...ga.writes, ...ga.comObjWrites].reduce((n, w) => n + w.image.length, 0),
      ...(gaTablesLoaded ? {} : { loadIncomplete: "refuse" as const }),
      diffBytes,
      backup: prefix,
      backups: [
        { file: `${prefix}-addr.bin`, bytes: cur.addr },
        { file: `${prefix}-assoc.bin`, bytes: cur.assoc },
        ...(curL3 ? [{ file: `${prefix}-comobj.bin`, bytes: curL3 }] : []),
      ],
      write: async () => {
        ctx.onProgress?.("write");
        const sent = sentBytes(isMemoryMappedLsm(mask));
        await runLoadPlan(dev, withVerifyModeEchoed(ga.plan, verifyModeDeclared(mask)), { memMappedLsms: isMemoryMappedLsm(mask), readCompare: isMemoryMappedLsm(mask), onWritten: sent.add }); // same memory-mapped transport as the param flash / download on MV-0700/0701
        return sent.total();
      },
      verify: async () => {
        ctx.onProgress?.("verify");
        // Each table's reference (PID 7) must be the address it was declared at, or the device does not
        // read the bytes written (a memory-mapped mask is not asked unless the plan moved the tables); then
        // exactly the runs written, so the own individual address and the com-object segment's bytes
        // behind its table, which are not written, are not read back either.
        if (ga.moved || !isMemoryMappedLsm(mask)) {
          for (const [lsm, at] of [[OBJ.ADDR_TABLE, ga.addrAt], [OBJ.ASSOC_TABLE, ga.assocAt]] as const) {
            const { ok } = await verifySettled(() => dev.tableAddr(lsm), (got) => got === at);
            if (!ok) return false;
          }
        }
        for (const w of [...ga.writes, ...ga.comObjWrites]) {
          const { ok } = await verifySettled(() => dev.memRead(w.address, w.image.length), (back) => back.equals(w.image));
          if (!ok) return false;
        }
        return true;
      },
    });
  }

  // A parameter change that alters the com-object table, written as ETS writes it in a partial
  // download (planAbsoluteStructuralFlash): the group tables and the application in one bracket set, the
  // com-object table authored from its template for the new parameters and links. Everything is read
  // first, so the comparison is against the device, not against what the project believes it holds.
  override async flashStructure(dev: KnxDevice, mask: string, ctx: StructureFlashCtx): Promise<FlashResult> {
    refuseSecureTables(ctx, this.family);
    const cfg = this.requireCfg("structural flash");
    if (!this.capabilities().structuralFlash) throw new UnsupportedOperation("structural flash", this.family, this.mask);
    const proc = cfg.loadProcedures;
    const coverage = assertParCoverage(proc, "absolute");
    refuseUnencodableChange(cfg, ctx, false);
    const instances = cfg.hasModules ? (ctx.moduleInstances?.length ? ctx.moduleInstances : resolveModuleInstances(cfg, ctx.params)) : [];
    const view = buildDeviceConfig(cfg, ctx.params, undefined, instances);
    if (!ctx.moduleInstances?.length) refuseUnreachedInstances(cfg, view, instances);
    const active = new Set(view.imageComObjects.keys());
    const orphans = ctx.links.filter((l) => !active.has(l.comObjNum));
    if (orphans.length) {
      throw new ProductError("LINK_COM_OBJECT_INACTIVE",
        `${orphans.length} group-address link(s) target communication objects this configuration does not activate (e.g. #${orphans[0].comObjNum}); the device would ignore them, so refusing to report them as programmed`);
    }
    refuseUnwritableOverrides(view.imageComObjects, ctx.comObjectOverrides, MV0705_OVERRIDABLE, "the System 7 com-object table");
    const comObjectTable = { active: withInstanceOverrides(view.imageComObjects, ctx.comObjectOverrides), linked: new Set(ctx.links.map((l) => l.comObjNum)), maxDeclared: view.maxDeclaredComObject };
    refuseAppCommOffLinks(view.imageComObjects, comObjectTable.linked);
    const baseInstances = cfg.hasModules ? (ctx.moduleInstances?.length ? ctx.moduleInstances : resolveModuleInstances(cfg, ctx.baseParams)) : [];
    const images = absoluteStructuralImages(cfg, ctx.params, ctx.links, iaToNum(ctx.ia), { baseValues: ctx.baseParams, baseInstances, moduleInstances: instances, comObjectTable });
    const flagBaseline = builtBefore(() => baselineComObjects(cfg, ctx));
    const structuralBuild = builtBefore(() => absoluteStructuralBuild(cfg, images, proc, instances));
    await runDeclaredChecks(dev, coverage);
    const memMapped = isMemoryMappedLsm(mask);
    const current = new Map<number, Buffer>();
    const total = images.reduce((n, r) => n + r.image.length, 0);
    let read = 0;
    for (const r of images) {
      current.set(r.address, await dev.memRead(r.address, r.image.length, undefined, (d) => ctx.onProgress?.("backup", read + d, total), ctx.signal));
      read += r.image.length;
    }
    // The closing restart is held to what the parameter flash proves on these devices.
    const { plan, changedBytes, concerned, segments, tableRefs } = planAbsoluteStructuralFlash(cfg, images, proc, current, !persistsOnLoadCompleted(cfg), instances, structuralBuild(), ctx.memorylessKnown ? "write" : "refuse");
    const loaded = await allLoaded(dev, concerned, memMapped);
    const l3Seg = system7ComObjSegment(cfg);
    const l3Image = l3Seg ? images.find((r) => r.address === l3Seg.address) : undefined;
    if (loaded && l3Image) refuseSystem7UnknownFlags(flagBaseline, ctx, current.get(l3Image.address)!, l3Image.image, await readGroupTablesMv0705(dev));
    const stamp = Date.now();
    return structural(runFlashOp(dev, mask, ctx, {
      extendedMemory: this.requireCfg("structural flash").loadProcedures.extendedMemoryServices,
      imageBytes: total,
      diffBytes: changedBytes,
      ...(loaded ? {} : { loadIncomplete: "refuse" as const }),
      backup: `${ctx.deviceId}-structure-${stamp}`,
      backups: ctx.dryRun ? [] : images.map((r) => ({ file: `${ctx.deviceId}-structure-${stamp}-${r.id.split("_").pop()}.bin`, bytes: current.get(r.address)! })),
      write: async () => {
        const sent = sentBytes(memMapped);
        await runLoadPlan(dev, withVerifyModeEchoed(plan, verifyModeDeclared(mask)), { memMappedLsms: memMapped, readCompare: memMapped, onWritten: sent.add, onStep: (_i, step) => { if (step.op === "writeMem") ctx.onProgress?.("write"); } });
        return sent.total();
      },
      // Every written segment is read back, and every load-state machine it concerns must be LOADED.
      verify: async () => {
        ctx.onProgress?.("verify");
        const { ok: loadedAfter } = await verifySettled(() => allLoaded(dev, concerned, memMapped), (l) => l);
        if (!loadedAfter) return false;
        for (const t of tableRefs ?? []) {
          const { ok } = await verifySettled(() => dev.tableAddr(t.lsm), (got) => got === t.address);
          if (!ok) return false;
        }
        for (const s of segments) {
          const { ok } = await verifySettled(() => dev.memRead(s.address, s.image.length), (back) => verifyMaskedBytes(back, s.image, s.verify));
          if (!ok) return false;
        }
        return true;
      },
    }));
  }

  planFullDownload(mask: string, inputs: FullDownloadInputs): FullDownloadBuild {
    refuseSecureTables(inputs, this.family);
    const { plan, segments, imageBytes } = this.planSystem7Full(mask, inputs);
    return { plan, imageBytes, segments: segments.map((s) => ({ id: s.id, lsm: s.lsm, source: s.source, address: s.address, image: s.image })) };
  }

  private planSystem7Full(mask: string, ctx: FullDownloadInputs): { plan: LoadPlan; segments: AbsFullSegment[]; imageBytes: number; tableRefs?: { lsm: number; address: number }[] } {
    const cfg = this.requireCfg("full download");
    const proc = ctx.proc;
    const propertyMapped = !isMemoryMappedLsm(mask);
    if (propertyMapped && !cfg.groupTables.comObjectSegment) {
      throw new ProductError("FULL_DOWNLOAD_UNSUPPORTED",
        `property-mapped device (mask ${mask}) declares no <ComObjectTable CodeSegment>; cannot author its com-object table, refusing to write a manufacturer-default L3`);
    }
    refuse(absoluteFullStepRefusal(proc, absoluteFullForm(proc, ctx.unitHoldsApplication ?? false), !propertyMapped) ?? fullDownloadSegmentRefusal(cfg, proc) ?? downloadPluginRefusal(cfg));
    refuseKnxIpSettings(cfg, ctx.knxIp);
    const instances = cfg.hasModules ? (ctx.moduleInstances?.length ? ctx.moduleInstances : resolveModuleInstances(cfg, ctx.params)) : [];
    refuseColorWrites(cfg, ctx.params, instances, false);
    refuseRawDataWrites(cfg, ctx.params, instances, false);
    refuseCalculationWrites(cfg, ctx.params, instances);
    const view = buildDeviceConfig(cfg, ctx.params, undefined, instances);
    if (!ctx.moduleInstances?.length) refuseUnreachedInstances(cfg, view, instances);
    // A link whose com-object this configuration does not activate would build an association to an
    // object the device ignores: a group address the UI calls programmed and the device never answers.
    // Refuse, exactly as the surgical GA flash and the System B full download do. Without this the
    // MV-0705 L3 author clears the (inactive) object's linked bit while the association is still emitted.
    const active = new Set(view.imageComObjects.keys());
    const orphans = ctx.links.filter((l) => !active.has(l.comObjNum));
    if (orphans.length) {
      throw new ProductError("LINK_COM_OBJECT_INACTIVE",
        `${orphans.length} group-address link(s) target communication objects this configuration does not activate (e.g. #${orphans[0].comObjNum}); the device would ignore them, so refusing to report them as programmed`);
    }
    // The com-object table is authored on both LSM styles where the application names its segment:
    // the visibility-gated active objects (imageComObjects) overlaid on the segment's static template,
    // with the linked set from the group-address links (comobjbuild.ts buildComObjectTableMv0705;
    // MDT BE-02001.02 and ABB US/U 4.2 ETS captures).
    const comObjectTable = cfg.groupTables.comObjectSegment !== undefined
      ? { active: withInstanceOverrides(view.imageComObjects, ctx.comObjectOverrides), linked: new Set(ctx.links.map((l) => l.comObjNum)), maxDeclared: view.maxDeclaredComObject }
      : undefined;
    if (comObjectTable) refuseAppCommOffLinks(view.imageComObjects, comObjectTable.linked);
    refuseUnwritableOverrides(view.imageComObjects, ctx.comObjectOverrides, comObjectTable ? MV0705_OVERRIDABLE : [],
      comObjectTable ? "the System 7 com-object table" : "this full download, which writes the application's own com-object table");
    // These devices persist to EEPROM as each segment is written, so the closing A_Restart only
    // re-runs the application; it is not the persistence boundary (unlike thelsing/knx). Do not
    // demand a reboot signal the BIM M112 firmware need not give; the post-restart read-back proves
    // the configuration is really there.
    const form = absoluteFullForm(proc, ctx.unitHoldsApplication ?? false);
    const { plan, segments, imageBytes, tableRefs } = planAbsoluteFullDownload(cfg, ctx.params, ctx.links, iaToNum(ctx.ia), proc, { moduleInstances: instances, requireReboot: false, propertyMapped, comObjectTable, form });
    if (imageBytes === 0) throw new ProductError("EMPTY_IMAGE", "built an empty download image; refusing to commission nothing");

    return { plan: withVerifyMode(plan, verifyModeDeclared(cfg.mask)), segments, imageBytes, ...(tableRefs ? { tableRefs } : {}) };
  }

  // Commission an absolute-segment (System 7) device from its declared load procedure: author the
  // address + association tables (from the links), every parameter-bearing segment (its <Data>
  // overlaid with the active parameters), and the static application segments (com-object table +
  // code, straight from their <Data>), driving the LSM brackets over the memory-mapped interface
  // (MV-0700/0701). Unlike the surgical par flash this writes EVERY segment, so a virgin device
  // comes up running. The device validates none of it; the read-back after the restart is the
  // only proof, so a "flashed" result carries a real verified flag.
  async downloadFull(dev: KnxDevice, mask: string, ctx: FullDownloadCtx): Promise<FlashResult> {
    refuseSecureTables(ctx, this.family);
    const cfg = this.requireCfg("full download");
    refuse(this.operationRefusals().fullDownload);
    // Property-mapped System 7 (MV-0705) authors its com-object table (L3); memory-mapped MV-0700/0701
    // writes L3 as the manufacturer's static <Data>. The two paths share planAbsoluteFullDownload; the
    // difference is whether `comObjectTable` is supplied (see deviceflash.ts). The plan switches verify
    // mode on where the mask declares it, as ETS does (withVerifyMode), and reads every write back besides.
    const propertyMapped = !isMemoryMappedLsm(mask);
    if (propertyMapped && !cfg.groupTables.comObjectSegment) {
      throw new ProductError("FULL_DOWNLOAD_UNSUPPORTED",
        `property-mapped device (mask ${mask}) declares no <ComObjectTable CodeSegment>; cannot author its com-object table, refusing to write a manufacturer-default L3`);
    }
    const proc = cfg.loadProcedures;
    refuseKnxIpSettings(cfg, ctx.knxIp);
    // The plan of each form the reads below may select.
    const planned = new Map([false, ...(proc.preferPartialIfLoaded ? [true] : [])].map((holds) => [holds, builtBefore(() => this.planSystem7Full(mask, { ...ctx, proc, unitHoldsApplication: holds }))]));
    // App-id pre-flight, virgin-aware. The checks come from the download's OWN "full" steps (not
    // the "par" list), so a CompareProp declared AppliesTo="full" is never missed. A match = the
    // device already holds this application (re-commission); an all-zero read, or no element, = a virgin device
    // (the intended from-nothing case); a DIFFERENT non-zero application is refused, so a full
    // download never lands the wrong app's image on a device. Unmodeled *steps* are refused by the
    // planner (planAbsoluteFullDownload's default case), which walks the same "full" list.
    for (const c of declaredPropChecks(proc, "full")) {
      const { ok, got } = await compareDeclaredProp(dev, c.obj, c.pid, c.expect, c.mask);
      if (!ok && got && got.some((b) => b !== 0)) {
        throw new ProductError("LOAD_PROC_CHECK_FAILED",
          `object ${c.obj} property ${c.pid} reads ${got.toString("hex")} but this application is ${c.expect.toString("hex")}; refusing to commission a different application onto this device`);
      }
    }
    // Which form ETS runs (absoluteFullForm): an application declaring PreferPartialDownloadIfApplicationLoaded
    // on a unit that holds it, loaded, takes the partial form; ETS reads the program id and the load states
    // to tell (ABB US/U 4.2, Gira M-0008 captures). The declared form reads nothing first.
    // A unit holding another application (a non-zero program id that is not this one) is not overwritten:
    // which application a device runs is the user's decision, made in the project, not the download's.
    const id = await dev.propReadIfPresent(OBJ.COMOBJ_TABLE, PID.PROGRAM_ID);
    if (id && id.some((x) => x !== 0) && !id.equals(programIdStamp(cfg))) {
      throw new ProductError("LOAD_PROC_CHECK_FAILED", `the device holds program id ${id.toString("hex")} where this application is ${programIdStamp(cfg).toString("hex")}; refusing to commission a different application onto it`);
    }
    let unitHoldsApplication = false;
    if (proc.preferPartialIfLoaded) {
      const states = [];
      for (const obj of [OBJ.ADDR_TABLE, OBJ.ASSOC_TABLE, OBJ.COMOBJ_TABLE]) states.push(await lsmState(dev, obj, isMemoryMappedLsm(mask)));
      unitHoldsApplication = id !== null && id.equals(programIdStamp(cfg)) && states.every((st) => st === STATE.LOADED);
    }
    const form = absoluteFullForm(proc, unitHoldsApplication);
    const stepRefusal = absoluteFullStepRefusal(proc, form, isMemoryMappedLsm(mask));
    if (stepRefusal && form === "declared" && proc.preferPartialIfLoaded && !absoluteFullStepRefusal(proc, "partial", isMemoryMappedLsm(mask))) {
      throw new ProductError("FULL_DOWNLOAD_APPLICATION_NOT_LOADED",
        `the device does not hold this application loaded (program id ${programIdStamp(cfg).toString("hex")}, load-state machines 1-3), and the procedure ETS runs on such a device cannot be executed: ${stepRefusal.message}`);
    }
    refuse(stepRefusal ?? fullDownloadSegmentRefusal(cfg, proc));
    if (form === "partial") {
      // ETS authorizes with the free key first and is granted level 0 (gira-m0008-ets-fulldownload.log); a
      // device that grants less was not captured taking the partial form.
      const level = await dev.authorizeFreeKey();
      if (level !== 0) {
        throw new ProductError("FULL_DOWNLOAD_ACCESS_LEVEL", `the device grants access level ${level} to the free key where the ETS capture of the partial download shows level 0; refusing to start a download it may refuse halfway`);
      }
    }

    const { plan, segments, imageBytes, tableRefs } = planned.get(unitHoldsApplication)!();

    // Back up every declared absolute segment before the unload/rewrite destroys it, sized by the
    // app's own segment declarations. OFF by default (ctx.backupBeforeUnload): the download rebuilds
    // every segment from the project, so reading them all back first is minutes of bus traffic for a
    // recovery copy whose payoff is narrow (see FullDownloadCtx.backupBeforeUnload). The read stays
    // here, gated, for a future opt-in.
    const stamp = Date.now();
    const backups: { file: string; bytes: Buffer }[] = [];
    if (ctx.backupBeforeUnload) {
      ctx.onProgress?.("backup");
      const backTotal = cfg.absoluteSegments.reduce((n, s) => n + s.size, 0);
      let backDone = 0;
      for (const seg of cfg.absoluteSegments) {
        const bytes = await dev.memRead(seg.address, seg.size, undefined, (d) => ctx.onProgress?.("backup", backDone + d, backTotal), ctx.signal);
        backDone += seg.size;
        backups.push({ file: `${ctx.deviceId}-abs-${seg.id.split("_").pop()}-${stamp}.bin`, bytes });
      }
    }

    const memMappedLsms = isMemoryMappedLsm(mask);
    return runFlashOp(dev, mask, ctx, {
      extendedMemory: this.requireCfg("full download").loadProcedures.extendedMemoryServices,
      imageBytes,
      imageDigest: fullDownloadImageDigest(segments),
      diffBytes: imageBytes, // a full download owns every byte it writes
      backup: `${ctx.deviceId}-full-${stamp}`,
      backups,
      write: async () => {
        const planned = plan.reduce((n, st) => n + (st.op === "writeMem" ? st.bytes.length : 0), 0);
        let done = 0;
        const sent = sentBytes(memMappedLsms);
        await runLoadPlan(dev, plan, {
          memMappedLsms, readCompare: memMappedLsms, onWritten: sent.add,
          onStep: (_i, step) => { if (step.op === "writeMem") ctx.onProgress?.("write", (done += step.bytes.length), planned); },
        });
        return sent.total();
      },
      // Read every written segment back and compare to what we built, masking out the download-
      // recognition bytes the device re-stamps for itself (the MV-0701 P-2228 "Downloaderkennung").
      // Only a full byte-match across every segment is a verified download.
      verify: async () => {
        // Tables re-declared away from their declared segments: the bytes alone do not show the device
        // reads them there, so each table's reference (PID 7) must be the address it was declared at.
        for (const t of tableRefs ?? []) {
          const { ok } = await verifySettled(() => dev.tableAddr(t.lsm), (at) => at === t.address);
          if (!ok) return false;
        }
        for (const s of segments) {
          const back = await dev.memRead(s.address, s.image.length, undefined, (d, n) => ctx.onProgress?.("verify", d, n));
          if (!verifyMaskedBytes(back, s.image, s.verify)) return false;
        }
        return true;
      },
    });
  }
}


// System 1 (BCU1) devices: the application's parameters and every table in the EEPROM segment at 0x0100
// (system1.ts). Read: the segment, where it holds this application loaded, decoded at the offsets the
// application gives, and the group tables where they are empty. Written: the download ETS's capture shows
// for a Data Secure KNXnet/IP interface (planSystem1Download), on the parameter route and the full-download
// route alike, since the mask declares one procedure ("all") and such an application no partial download
// (LegacyNoPartialDownload). Group tables are not written: no capture shows a System 1 group-address download.
export class System1Profile extends DeviceProfile {
  readonly memoryModel = "bcu1" as const;
  // The download loads the security object (its tables cleared; the application has no group objects).
  override readonly loadsSecurityObject = true;
  // The download refuses a unit whose IP or tunnelling addresses are not the project's and has run only on a
  // unit holding the application, so it is no way back for a factory unit or one with another application.
  override fullDownloadLoadsApplication(): boolean { return false; }
  constructor(readonly family: SystemFamily, mask: string, cfg: AppConfig | null) { super(mask, cfg); }

  capabilities(): DeviceCapabilities {
    const read = !!this.cfg && bcu1Segment(this.cfg) !== undefined;
    const write = read && !system1LoadRefusal(this.cfg!);
    return { readParams: read, readLinks: read, flashParams: write, flashLinks: false, fullDownload: write, structuralFlash: false };
  }

  override operationRefusals(): OperationRefusals {
    if (!this.cfg) return {};
    const load = system1LoadRefusal(this.cfg);
    return { ...(load ? { flashParams: load, fullDownload: load } : {}), flashLinks: SYSTEM1_GROUP_TABLES_REFUSAL };
  }

  async readDevice(dev: KnxDevice, mask: string, ctx: ReadStateCtx): Promise<() => DeviceReadback> {
    const cfg = this.requireCfg("read-back");
    const seg = bcu1Segment(cfg);
    if (!seg) throw new UnsupportedOperation("read-back", this.family, this.mask);
    const model = toAppModel(cfg, { includeUnions: true, instances: [] });
    const target = buildAbsoluteSegmentTargets(cfg, ctx.liveParams, { textRefusals: "skip" }).find((t) => t.id === seg.id);
    const eeprom = await dev.memRead(seg.address, seg.size, undefined, (d) => ctx.onProgress?.("params", d, seg.size), ctx.signal);
    return () => {
      refuse(bcu1ApplicationRefusal(cfg, eeprom));
      const paramBase = new Map(ctx.baseParams ?? ctx.liveParams);
      const deviceVals = decodeAbsoluteImage(model, seg.id, eeprom);
      const projectVals = target ? decodeAbsoluteImage(model, seg.id, target.bytes) : new Map<string, string>();
      if (target) {
        dropUnownedText(model, deviceVals, (p) => (p.codeSegment === seg.id ? target.owned : undefined));
        for (const refId of target.refused) deviceVals.delete(refId);
      }
      const device = deviceRelevantRefs(deviceVals, ctx.liveParams, ctx.configFor);
      if (target) for (const refId of target.hiddenRefused) if (!device?.deviceActive.has(refId)) deviceVals.delete(refId);
      foldDeviceValues(paramBase, deviceVals, projectVals, ctx.liveParams, model, device);
      const links = decodeEmptyBcu1Tables(eeprom);
      return { mask, paramsRead: true, linksRead: links !== null, paramBase, links: links ?? [], deviceConfig: device?.deviceConfig };
    };
  }

  async flashParameters(dev: KnxDevice, mask: string, ctx: ParamFlashCtx): Promise<FlashResult> {
    return this.download(dev, mask, ctx, "parameter flash");
  }
  async flashGroupTables(): Promise<FlashResult> { refuseWith(SYSTEM1_GROUP_TABLES_REFUSAL); }
  override async downloadFull(dev: KnxDevice, mask: string, ctx: FullDownloadCtx): Promise<FlashResult> {
    return this.download(dev, mask, ctx, "full download");
  }
  override planFullDownload(_mask: string, inputs: FullDownloadInputs): FullDownloadBuild {
    const build = this.plan(inputs.params, inputs.knxIp, "full download");
    return { plan: build.plan, imageBytes: build.written.filter(Boolean).length, segments: [{ id: bcu1Segment(this.cfg!)!.id, lsm: 0, source: "params", address: BCU1_EEPROM.address, image: build.image }] };
  }

  private plan(params: Map<string, string>, knxIp: KnxIpDevice | undefined, op: string, heldName?: Buffer | null): System1Download {
    const cfg = this.requireCfg(op);
    refuse(system1LoadRefusal(cfg));
    if (!knxIp) {
      throw new ProductError("SYSTEM1_KNXIP_MISSING", "the project holds no KNXnet/IP settings for this device (IP configuration, additional addresses), which this download writes; re-import the .knxproj");
    }
    refuseRawDataWrites(cfg, params, [], false);
    refuseCalculationWrites(cfg, params, []);
    return planSystem1Download(cfg, params, knxIp, heldName);
  }

  // Refused before anything is read: a project without the device's KNXnet/IP settings, links to write (the
  // plan writes the group tables empty), a session that is not secured (the capture is a secured download, and
  // the plan loads the security object), a KNX USB link (it drops secured requests of 40 octets and more, and
  // the friendly name is one 30-byte write). Read first: the EEPROM segment, the MAC address (the plan reads it
  // after the security object's load completed; a unit without it is refused here), the friendly name (its
  // language is kept) and the other KNXnet/IP properties: the backup, the change count, the precondition ETS
  // reads and the settings the capture does not show. A change of the address settings (PID 55, 60-62, 53) is
  // refused: the capture writes the values the unit holds, and the link this download runs over may be the
  // unit's own tunnel, which such a change would move. Always written, never reported unchanged: the download
  // also writes state it does not read (the secured service families, the security object, 0x00CE-0x00DF).
  // Verified after the restart: the run error FF, every written byte that reads back as written (verify), and
  // every written property.
  private async download(dev: KnxDevice, mask: string, ctx: (ParamFlashCtx | FullDownloadCtx), op: string): Promise<FlashResult> {
    const cfg = this.requireCfg(op);
    refuse(system1LoadRefusal(cfg));
    if (!ctx.knxIp) this.plan(ctx.params, ctx.knxIp, op);
    if ("links" in ctx && ctx.links.length) throw new ProductError("SYSTEM1_LOAD_UNCAPTURED", "the project links this System 1 device to group addresses, and its download writes the group tables empty; refusing to drop them");
    if (!dev.secured) throw new ProductError("SYSTEM1_SECURE_SESSION_REQUIRED", "the ETS capture of this download is a secured one, and it loads the device's security object; refusing to run it without the device's tool key");
    if (dev.overUsb) throw new ProductError("SYSTEM1_TRANSPORT_UNCAPTURED", "this download writes the KNXnet/IP object's friendly name in one 30-byte secured request, which a KNX USB interface does not carry; refusing to run it over USB");
    const eeprom = await dev.memRead(BCU1_EEPROM.address, BCU1_EEPROM.size, undefined, (d) => ctx.onProgress?.("backup", d, BCU1_EEPROM.size), ctx.signal);
    // The plan reads the MAC address after the security object's load completed; a unit that does not give it
    // would stop the plan there, so it is asked first.
    if (!(await readKnxIpProperty(dev, KNXIP_PID.MAC_ADDRESS, 1))) {
      throw new ProductError("SYSTEM1_UNIT_UNCAPTURED", "the device does not give its KNXnet/IP MAC address, which the download reads as ETS does; refusing to start it");
    }
    const heldName = await readKnxIpProperty(dev, KNXIP_PID.FRIENDLY_NAME, 30);
    const build = this.plan(ctx.params, ctx.knxIp, op, heldName);
    refuse(system1PreconditionRefusal(cfg, build.image, eeprom));
    const props: { pid: number; held: Buffer | null }[] = [];
    for (const w of build.knxIp) props.push({ pid: w.pid, held: w.pid === KNXIP_PID.FRIENDLY_NAME ? heldName : await readKnxIpProperty(dev, w.pid, w.count) });
    for (const [i, w] of build.knxIp.entries()) {
      const held = props[i].held;
      if (KNXIP_ADDRESSING.includes(w.pid) && !(held && held.equals(w.data))) {
        throw new ProductError("SYSTEM1_IP_CHANGE_UNCAPTURED", `the device's KNXnet/IP property ${w.pid} holds ${held?.toString("hex") ?? "nothing readable"} where the project sets ${w.data.toString("hex")}; no capture shows ETS changing a unit's IP or tunnelling addresses, and this download may run over the unit's own tunnel, so refusing`);
      }
    }
    let diffBytes = build.verify.reduce((n, v, i) => n + (v && eeprom[i] !== build.image[i] ? 1 : 0), 0);
    build.knxIp.forEach((w, i) => { const held = props[i].held; diffBytes += held && held.length === w.data.length ? byteDiff(w.data, held) : w.data.length; });
    const stamp = Date.now();
    return runFlashOp(dev, mask, ctx, {
      extendedMemory: cfg.loadProcedures.extendedMemoryServices,
      imageBytes: build.written.filter(Boolean).length + build.knxIp.reduce((n, w) => n + w.data.length, 0),
      diffBytes,
      alwaysWrite: true,
      backup: `${ctx.deviceId}-AS-0100-${stamp}.bin`,
      backups: [
        { file: `${ctx.deviceId}-AS-0100-${stamp}.bin`, bytes: eeprom },
        { file: `${ctx.deviceId}-knxip-${stamp}.json`, bytes: Buffer.from(JSON.stringify(props.map((p) => ({ pid: p.pid, held: p.held?.toString("hex") ?? null })))) },
      ],
      write: async () => {
        let n = 0;
        await runLoadPlan(dev, build.plan, { onStep: (_i, _s, total) => ctx.onProgress?.("write", ++n, total) });
      },
      verify: async () => {
        ctx.onProgress?.("verify");
        const runs = (back: Buffer) => back[BCU1_RUN_ERROR] === 0xff && build.verify.every((v, i) => !v || back[i] === build.image[i]);
        const { ok } = await verifySettled(() => dev.memRead(BCU1_EEPROM.address, BCU1_EEPROM.size), runs);
        if (!ok) return false;
        for (const w of build.knxIp) {
          const { ok: same } = await verifySettled(() => dev.propExtRead(OBJECT_TYPE_KNXNETIP, 1, w.pid, 1, w.count), (back) => back.equals(w.data));
          if (!same) return false;
        }
        return true;
      },
    });
  }
}

// The KNXnet/IP properties that address the interface on the network and on the bus: the assignment method,
// IP address, mask, gateway and the additional (tunnelling) addresses.
const KNXIP_ADDRESSING: readonly number[] = [KNXIP_PID.IP_ASSIGNMENT_METHOD, KNXIP_PID.IP_ADDRESS, KNXIP_PID.SUBNET_MASK, KNXIP_PID.DEFAULT_GATEWAY, KNXIP_PID.ADDITIONAL_INDIVIDUAL_ADDRESSES];

// A KNXnet/IP object property as the device holds it before a download, or null where it does not give
// it (a read it refuses); the write then counts every byte as changed.
async function readKnxIpProperty(dev: KnxDevice, pid: number, count: number): Promise<Buffer | null> {
  try { return await dev.propExtRead(OBJECT_TYPE_KNXNETIP, 1, pid, 1, count); }
  catch (e) { if (e instanceof KnxError && e.code === "PROPERTY_EXT_READ_REFUSED") return null; throw e; }
}

// Every recognised-but-not-implemented memory model: System 2 (BCU2), System 300, couplers,
// interfaces, IR decoders, media couplers, RF-only, unknown masks.
// Capabilities are all false and every operation throws, so such a device is reported as
// honestly unsupported instead of being misrouted into a path that would fabricate a result.
export class UnsupportedProfile extends DeviceProfile {
  constructor(readonly memoryModel: MemoryModel, readonly family: SystemFamily, mask: string, cfg: AppConfig | null) { super(mask, cfg); }
  capabilities(): DeviceCapabilities { return { readParams: false, readLinks: false, flashParams: false, flashLinks: false, fullDownload: false, structuralFlash: false }; }
  async readDevice(): Promise<() => DeviceReadback> { throw new UnsupportedOperation("read-back", this.family, this.mask); }
  async flashParameters(): Promise<FlashResult> { throw new UnsupportedOperation("parameter flash", this.family, this.mask); }
  async flashGroupTables(): Promise<FlashResult> { throw new UnsupportedOperation("group-address flash", this.family, this.mask); }
}

function profileFor(mask: string, cfg: AppConfig | null): DeviceProfile {
  const info = maskInfo(mask);
  switch (info.memoryModel) {
    case "relative": return new SystemBProfile(info.family, mask, cfg);
    case "absolute": return new System7Profile(info.family, mask, cfg);
    case "bcu1": return new System1Profile(info.family, mask, cfg);
    // Memory models nobody has implemented. They resolve to a profile whose every operation
    // throws, which is the whole point (see UnsupportedProfile). Enumerated rather than caught by
    // a `default`, so that a model added to masks.ts cannot land here by accident and be declared
    // unsupported when someone has in fact implemented it.
    case "bcu2": case "system300": case "none":
      return new UnsupportedProfile(info.memoryModel, info.family, mask, cfg);
  }
}

// Resolve a parsed application to its device profile. Dispatches on the MEMORY MODEL the mask
// version implies (masks.ts), never on incidental structure (the old "has an absolute segment"
// heuristic misrouted System 1 devices that happen to carry one).
// The operations the device's hardware keeps Busforge from running with this application, on top of the
// application's own (operationRefusals): on hardware that carries a PEI program the full download, and on
// System 1 the parameter download as well, which is its full download.
export function hardwareRefusals(cfg: AppConfig, hardware: { peiProgram: boolean }): OperationRefusals {
  if (!hardware.peiProgram) return {};
  return classify(cfg).memoryModel === "bcu1"
    ? { fullDownload: HARDWARE_PEI_PROGRAM_REFUSAL, flashParams: HARDWARE_PEI_PROGRAM_REFUSAL }
    : { fullDownload: HARDWARE_PEI_PROGRAM_REFUSAL };
}

export function classify(cfg: AppConfig): DeviceProfile {
  return profileFor(cfg.mask, cfg);
}

// Resolve a profile from a mask string alone, for the GA-flash path where the application is
// not re-parsed (group tables depend only on the memory model). Parameter operations on the
// returned profile throw (no cfg); the GA path never calls them.
export function classifyByMask(mask: string): DeviceProfile {
  return profileFor(mask, null);
}


// The reader (grouptable-read.ts) refuses a group table whose count header exceeds this; the
// backup path matches it so the two twins agree on what "not in the expected format" means.
const MAX_BACKUP_TABLE_ENTRIES = 2048;

// How many bytes a loaded group table occupies on the device, from its own count header. Used to
// back up an already-programmed device's tables before a full download destroys them. An
// implausible count means the loaded table is not in the expected System B form, so its true
// length is unknown: backing up a guessed span and then unloading the real table would destroy
// bytes the "backup" never captured. Refuse the whole download instead (the same coded error the
// reader raises on the same condition), rather than silently skipping the table and unloading it.
async function tableByteLength(dev: KnxDevice, obj: number, at: number, assocEntryBytes: 2 | 4): Promise<number> {
  const head = await dev.memRead(at, 2);
  const count = (head[0] << 8) | head[1];
  if (count > MAX_BACKUP_TABLE_ENTRIES) {
    throw new GroupTableUnreadable(
      `loaded group object ${obj} table reports ${count} entries (implausible); refusing the full download rather than unloading a table this backup cannot capture`);
  }
  const entryBytes = obj === OBJ.ASSOC_TABLE ? assocEntryBytes : 2;
  return 2 + count * entryBytes;
}
