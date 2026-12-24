#!/usr/bin/env bun
// A sweep row: ETS's download of one application at one configuration into a simulated unit
// (tools/sim-unit.ts, captured by tools/knxproxy.ts) against Busforge's download of the same configuration
// into a fresh simulated unit of the same product, judged by the final state both leave.
//
//   BUSFORGE_CORPUS=... bun run tools/ets-sweep.ts [<application>/<variant>]... [--keep=<dir>]
//
// runs every named row (all rows without one) side by side in worker threads (tools/ets-sweep-workers.ts), prints
// each verdict once its row is judged and writes the corpus's manifest (MANIFEST). --keep keeps Busforge's capture and
// the simulator's lines of each row under <dir>.
//
//   BUSFORGE_CORPUS=... bun run tools/ets-sweep.ts --rejudge [<application>/<variant>]... [--out <dir> | --in-place]
//
// reruns the rows the same way after a change to the comparison or to Busforge and writes, in the corpus's layout,
// the manifest with their entries and the explained.json of each row whose verdict, differences or detail moved
// (rejudge): a difference that stays keeps its cause, a new one gets cause null and the command exits 1 naming it, as
// it does for a verdict moved to a refusal or a failure and for a refusal's or failure's detail that moved. notes.md
// is not written; the output names what moved for it. It writes to --out (an empty directory outside the corpus, by
// default a new one under the system's temporary directory), into the corpus only with --in-place.
//
//   BUSFORGE_CORPUS=... KNXPROJ_PASSWORDS=... CAPTURE_KEYS=... bun run tools/ets-sweep.ts --import-dir <dir> [--dry-run] [--apps <list>] [--apps-file <path>]
//
// discovers completed (and sim-refused with wire logs) sweep rows under <dir> (outside the corpus), snapshots only the
// allow-listed canonical capture files, pre-judges each against Busforge, pre-stages captures/ets-download-records.json.gz
// and verifies capture-index keys (KNXPROJ_PASSWORDS, CAPTURE_KEYS) before mutating the corpus, copies the allow-listed
// files into captures/ets-sweep/<application>/<variant>/, updates explained.json through rejudge and writes notes.md
// (preserving an existing non-empty notes.md), and refreshes internal/ets-sweep/manifest.json,
// captures/ets-download-records.json.gz and internal/captures/{INDEX.md,index.json}. --dry-run stops after pre-judging
// and pre-staging records, printing the verdict table, differs details and LoadedImage record summary without touching
// the corpus. Exits 1 on a real import when any row has an unexplained difference or calibration position (cause null),
// or when an updated row's verdict moves to a refusal/failure or its refusal/failure detail moves.
//
// A ROW lives in the corpus under captures/ets-sweep/<application id>/<variant>/ (ROW_FILES):
//   row.json            what the row is (RowSpec): the simulated unit, ETS's build, the simulator's endpoint
//                       ETS was set to, ETS's project export where the row has one, the capture of ETS's
//                       download of the configuration into the real unit where the row is calibrated by it
//   configuration.json  the device's configuration ETS downloaded (RowConfiguration), which Busforge downloads
//   ets.log             ETS's download into the simulator, as tools/knxproxy.ts logs it
//   ets.log.sim.txt     the simulator's lines of that run, every refusal among them
//   ets6.log.txt        ETS6.log of the run
//   explained.json      the verdict the row has today and every difference with its cause, for a refusal or a
//                       failure the verdict whole (its detail), and where the row is calibrated, every position its
//                       ETS capture differs from the real unit's (Explained)
//
// WHAT IS COMPARED (runState, compareRuns). Each run's requests as the unit took them (a transport-layer
// repetition once; a frame the line confirmed negatively or a numbered one outside a connection not at all)
// and the unit's answers: every segment octet either side wrote or an allocation with fill set, a later one
// winning (a byte only one side set is a difference, and so is one both set by different memory services);
// every property write by object and PID, with its elements, in order; each load-state machine's load
// controls (events and allocation records) in order; every function-property command; the load state and
// table reference the unit last reported for each machine; the restart form; every other service that is
// no read, in order. Reads and the requests the unit did not take are recorded, not compared.
//
// VERDICTS (judge), exactly one per row: identical; differs (the differences, the first first, each with its
// cause once explained); refused (Busforge's coded refusal, a ProductError or ApiError, where ETS downloads); busforge-only (Busforge
// writes where ETS failed or the simulator refused ETS); sim-refused (the simulator refused a request of
// either run); ets-failed; driver-failed (ETS6.log shows no download into the simulator alone).
//
// BESIDE THE VERDICT, where the row has ETS's project export: Busforge's images against ETS's record of the
// download in it (LoadedImage, tools/ets-records.ts).
//
// THE UNIT. A row's unit is an own unit (tools/sim-units.ts, row.json's `unit` its id) or, for an application without
// one, a catalogue unit (tools/sim-unit-catalogue.ts): a donor of the application's mask with the product's identity
// over it, row.json's `unit` naming the donor, the rule that chose it, the identity loop's lines and the source of each
// property the unit answers otherwise than its donor (CatalogueUnitRecord). The manifest says per row: `unitSource`
// (own, or the donor and its rule, and the donor the rule picks now where that is another), `propertySources` (a
// catalogue unit's sources, product or identity loop; everything else is the donor's), and `etsBranches` (where ETS
// went by an answer of the unit, which a catalogue unit gives as its donor does: the maximum APDU, the verify mode,
// the answer to a confirmed restart, whether PreferPartialDownloadIfApplicationLoaded triggered, MV-0701's read before
// write; function etsBranches).
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { APCI, KnxIpServer, MM_CTRL_ADDR, MM_STATUS_BASE, PID, iaToNum, numToIa, realTcpListener } from "../packages/knx/src/index.ts";
import { appProgramId, etsLoadedCompletely, etsNotDownloaded, extractAppPrograms, hardwareApplications, loadKnxproj, type Project } from "../packages/project/src/index.ts";
import { isMemoryMappedLsm, parseAppConfig, parseLoadProcedures, ProductError, type ComObjectLink, type ComObjInstanceOverride, type FlashResult, type ModuleInstance } from "../packages/product/src/index.ts";
import { downloadDeviceFull } from "../apps/server/src/deviceprofile.ts";
import type { Connection } from "../apps/server/src/db/connections.ts";
import { ApiError } from "../apps/server/src/errors.ts";
import { apciName, buildIndex, documentedKeyringPasswords, INDEX_DIRS, INDEX_FORMAT, INDEX_JSON, INDEX_MD, KEYS_ENV, renderMarkdown, type CaptureIndex } from "./capture-index.ts";
import { CORPUS_ENV, corpusPath, corpusUnlistedPath, ETS_RECORDS_FILE, refuseDotenv } from "./corpus.ts";
import { openWithPasswords, passwords, PASSWORDS_ENV } from "./corpus-archives.ts";
import { BATCH_LOG, readResult as readBatchResult, RESULT_FILE, type RowResult as BatchRowResult } from "./ets-batch.ts";
import { captureLData, capturedOnLoadedUnit, dialogueDifferences, memWriteOf, parseCapture } from "./etsdiff.ts";
import { commitEtsRecordsUpdate, etsRecordPasswordCandidates, loadedImageComparison, prepareEtsRecordsUpdate, type EtsRecords, type RecordsUpdateResult } from "./ets-records.ts";
import { gitRevision } from "./evidence.ts";
import { startProxy } from "./knxproxy.ts";
import { corpusKeys, parseKeyList, type NamedKey } from "./secure-capture.ts";
import type { SimUnit } from "./sim-unit.ts";
import { catalogueUnit, catalogueUnitRecord, catalogueUnitSpec, chooseDonor, donorDigest, hasProgramIdStampSource, isCatalogueUnit, loadStateMachineAt, newRowUnit, readMaybeGzipped, unitAppXml, type CatalogueUnitRecord, type RowUnit } from "./sim-unit-catalogue.ts";
import { simUnitSpec } from "./sim-units.ts";
import { removeTempDir, tempDir } from "./test-temp.ts";

export const SWEEP_DIR = "captures/ets-sweep";
export const MANIFEST = "internal/ets-sweep/manifest.json";
export const ROW_FORMAT = "busforge-ets-sweep-row/1";
export const MANIFEST_FORMAT = "busforge-ets-sweep-manifest/1";
export const ROW_FILES = {
  row: "row.json", configuration: "configuration.json", ets: "ets.log", etsSim: "ets.log.sim.txt", ets6log: "ets6.log.txt", explained: "explained.json",
} as const;
export const NOTES_FILE = "notes.md";
// Canonical capture files copied by --import-dir (beside spec.export, when set).
export const IMPORT_REQUIRED_FILES = [
  ROW_FILES.row, ROW_FILES.configuration, ROW_FILES.ets, ROW_FILES.etsSim, ROW_FILES.ets6log,
] as const;
export const IMPORT_OPTIONAL_FILES = ["ets.log.serve.txt", "ets.pcapng", "ets.log.dumpcap.txt"] as const;
const SAFE_EXPORT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.knxproj(?:\.gz)?$/;

function assertSafeExportName(exportName: string, id: string): void {
  if (!SAFE_EXPORT_NAME.test(exportName)) {
    throw new Error(`row ${id}: export ${JSON.stringify(exportName)} is not a plain .knxproj filename`);
  }
}

export interface RowSpec {
  format: typeof ROW_FORMAT;
  // The simulated unit both runs download into: an own unit (tools/sim-units.ts) whose application is the row's, by its
  // id; or a catalogue unit of the row's application (tools/sim-unit-catalogue.ts), by its donor and sources.
  unit: string | CatalogueUnitRecord;
  // ETS's version and build, as its about box and ETS6.log name it.
  etsBuild: string;
  // The interface ETS was set to: the simulator's proxy, "<host>:<port>".
  simulator: string;
  // ETS's project export after the download, a file of the row (gzipped or not); a project's password stays on
  // its export, which then opens with one of KNXPROJ_PASSWORDS.
  export?: string;
  // The calibration: ETS's capture of the same configuration downloaded into the real unit, relative to the
  // corpus root. ETS's dialogue with the simulator is held to it position by position (tools/etsdiff.ts
  // dialogueDifferences), every position that differs explained in explained.json's `calibration`.
  calibration?: string;
  // Where in the calibration capture's dialogue the download this row's ETS run repeats begins: the frames before it
  // are ETS's steps the row does not run (an address assignment before the application download).
  calibrationFrom?: number;
  // The application id the export gives the device where it is another build of the unit's (same manufacturer,
  // number and version) that parses as the unit's: configuration.json names the unit's parameter and module ids,
  // its appRef the export's build (tools/ets-driver.ts).
  exportApplication?: string;
}

export interface RowConfiguration {
  ia: string;
  // The Hardware2Program id of the device in ETS's project, where known: it must name the row's application.
  appRef?: string;
  params: [string, string][];
  links: ComObjectLink[];
  moduleInstances?: ModuleInstance[];
  comObjectOverrides?: [number, ComObjInstanceOverride][];
}

export type Verdict =
  | { verdict: "identical" }
  | { verdict: "differs"; differences: string[] }
  | { verdict: "refused"; code: string; message: string }
  // Busforge wrote where ETS did not download; `busforgeRefused` where it then refused.
  | { verdict: "busforge-only"; ets: string; busforgeWrites: number; busforgeRefused?: string }
  // Where ETS's run failed, `busforge` says how Busforge's ended.
  | { verdict: "sim-refused"; run: "ETS" | "Busforge"; refusals: string[]; busforge?: string }
  | { verdict: "ets-failed"; why: string; busforge?: string }
  | { verdict: "driver-failed"; why: string };

// What a row's explained.json holds: the verdict the row has today and the cause of every difference. A cause
// is null where --rejudge found the difference new (rejudge); tools/ets-sweep.test.ts fails on it.
export interface Explained {
  verdict: Verdict["verdict"];
  differences: { difference: string; cause: string | null }[];
  // For a verdict other than identical and differs: the verdict as the run gives it (verdictDetail), its refusals
  // with their run, or its failure, so a refusal or failure of another cause is a verdict that moved.
  detail?: Record<string, unknown>;
  // Where row.json names a calibration: each position ETS's dialogue with the simulator differs from its
  // dialogue with the real unit, with its cause.
  calibration?: { difference: string; cause: string | null }[];
}

// ---- one run's final state ----

// The memory-mapped load-state machines of MV-0700/0701 (docs/load-procedures.md): the load control is a
// memory write to MM_CTRL_ADDR with the machine in the high nibble of its first octet, the state the byte at
// MM_STATUS_BASE + the machine.
const MM_LSMS = [1, 2, 3, 4];
const L_DATA_REQ = 0x11, L_DATA_CON = 0x2e, L_DATA_IND = 0x29;
// A function-property command (A_FunctionPropertyCommand, its extended form); its state reads are reads.
const FUNCTION_PROPERTY_SERVICES = new Set([0x2c7, APCI.FUNCTION_PROPERTY_EXT_COMMAND]);
// The requests that leave the unit as it was: reads, and the authorization that opens the session.
const READ_SERVICES = new Set([
  APCI.MEMORY_EXT_READ, APCI.PROPERTY_READ, APCI.PROPERTY_DESCRIPTION_READ, APCI.PROPERTY_EXT_READ, APCI.AUTHORIZE_REQUEST,
  0x2c8, // A_FunctionPropertyState_Read
  APCI.FUNCTION_PROPERTY_EXT_STATE_READ, // A_FunctionPropertyExtState_Read
  0x1d2, // A_PropertyExtDescription_Read
  0x2c0, // A_UserMemory_Read
  0x2c5, // A_UserManufacturerInfo_Read
]);
const READ_GROUPS = new Set([APCI.MEMORY_READ, APCI.DEVICE_DESCRIPTOR_READ, 0x180 /* A_ADC_Read */]);
// Whether a request's APCI is a read, a service of a read group by its high bits; a one-octet TPDU a T_Connect or a
// T_Disconnect.
const isRead = (raw: number) => READ_SERVICES.has(raw) || READ_GROUPS.has(raw & 0x3c0);
const isConnect = (t: Buffer) => t.length === 1 && (t[0] & 0xc3) === 0x80;
const isDisconnect = (t: Buffer) => t.length === 1 && (t[0] & 0xc3) === 0x81;

export interface RunState {
  // Every octet the run left in the unit's segments: its writes, a later one winning, and the fill of an
  // allocation with fill where it came after them.
  memory: Map<number, number>;
  // address -> the service that set it last (A_Memory_Write, A_UserMemory_Write, A_MemoryExtended_Write, the
  // allocation's fill).
  memoryService: Map<number, string>;
  // "<object>/<PID>" -> its writes in order, each "<count>@<start> <value>".
  properties: Map<string, string[]>;
  // load-state machine -> its load controls, in order.
  loadControls: Map<number, string[]>;
  functionCalls: string[];
  loadStates: Map<number, number>;
  tableReferences: Map<number, string>;
  restarts: string[];
  other: string[];
  reads: Set<string>;
  // Requests the unit did not take: negatively confirmed on the line, or numbered outside a connection
  // (the unit drops them or answers T_Disconnect). Recorded, not compared.
  notTaken: string[];
  // Allocations with fill the run shows no table reference for: their segment's octets are not known. ETS asks for
  // no reference where its image is the fill throughout (M-01F9_A-0001-01-E827); a run the simulator refused may
  // hold one too. compareRuns places them by the other run or refuses the comparison.
  unplaced: { lsm: number; size: number; fill: number }[];
  // The requests that change the unit: every one but the reads.
  writes: number;
  // How many of them the unit took after its last restart (the restart not counted); null without a restart.
  changesAfterRestart: number | null;
}

const hexOf = (b: Buffer) => b.toString("hex");

// Each request of `tool` to the unit at `device` with its confirmation on the line, and the unit's frames, in order.
type LineItem = { request: true; t: Buffer; neg: boolean } | { request: false; t: Buffer };
function lineItems(text: string, tool: string, device: number): LineItem[] {
  const items: LineItem[] = [], pending: { t: Buffer; neg: boolean }[] = [];
  for (const fr of captureLData(text, tool)) {
    if (fr.group) continue;
    if (fr.fromTool && fr.code === L_DATA_REQ && fr.dst === device) { const it: LineItem = { request: true, t: fr.tpdu, neg: false }; items.push(it); pending.push(it); }
    else if (!fr.fromTool && fr.code === L_DATA_CON && fr.dst === device) {
      // The confirmation repeats the request's frame: it confirms the oldest request still waiting with it.
      const i = pending.findIndex((p) => p.t.equals(fr.tpdu));
      if (i >= 0) pending.splice(i, 1)[0].neg = fr.line.includes("CON-NEG");
    }
    else if (!fr.fromTool && fr.code === L_DATA_IND && fr.src === device) items.push({ request: false, t: fr.tpdu });
  }
  return items;
}

// The line's items as the unit took them, with each request it did not take in `notTaken`. The transport connection as
// the unit keeps it (KNX 3/3/4): a T_Connect while connected is taken as nothing, so only a new connection, after a
// disconnect or a restart, starts the sequence numbers again; a numbered request outside a connection is not taken, a
// repetition (the same sequence number again) taken once, and so is a repetition of the unit's own numbered frame.
function takenItems(items: LineItem[], notTaken: string[]): LineItem[] {
  const out: LineItem[] = [];
  let connected = false, lastSeq: number | null = null, unitSeq: number | null = null;
  const numbered = (t: Buffer) => t.length >= 2 && (t[0] & 0xc0) === 0x40;
  for (const it of items) {
    const t = it.t;
    if (!it.request) {
      if (isDisconnect(t)) connected = false;
      else if (numbered(t)) { const seq = (t[0] >> 2) & 0x0f; if (seq === unitSeq) continue; unitSeq = seq; }
      out.push(it);
      continue;
    }
    const restart = isRestart(t);
    // A frame the line did not confirm did not reach the unit, but for a restart: a unit that restarts at
    // once acknowledges it on no layer (tools/sim-units.ts) and the tool sees it confirmed negatively.
    if (it.neg && !restart) { notTaken.push(`not confirmed: ${hexOf(t)}`); continue; }
    if (t.length === 1) {
      if (isConnect(t) && !connected) { connected = true; lastSeq = null; unitSeq = null; }
      if (isDisconnect(t)) connected = false;
      out.push(it);
      continue;
    }
    if (numbered(t)) {
      if (!connected) { notTaken.push(`outside a connection: ${hexOf(t)}`); continue; }
      const seq = (t[0] >> 2) & 0x0f;
      // The unit acknowledges a repetition again and does not execute it.
      if (seq === lastSeq) continue;
      lastSeq = seq;
    }
    out.push(it);
    if (restart) connected = false;
  }
  return out;
}

// A capture's frames between `tool` and the unit at `device`, as tools/knxproxy.ts logs them.
export function runState(text: string, tool: string, device: number, mask: string): RunState {
  const s: RunState = { memory: new Map(), memoryService: new Map(), properties: new Map(), loadControls: new Map(), functionCalls: [], loadStates: new Map(), tableReferences: new Map(), restarts: [], other: [], reads: new Set(), notTaken: [], unplaced: [], writes: 0, changesAfterRestart: null };
  const memoryMapped = isMemoryMappedLsm(mask);
  const r: Replay = { s, memoryMapped, order: new Map(), fills: [], mmStates: new Map(), n: 0 };
  for (const it of takenItems(lineItems(text, tool, device), s.notTaken)) {
    if (it.t.length < 2) continue;
    if (it.request) request(r, it.t); else answer(r, it.t);
  }
  // An allocation with fill sets its whole segment, where the unit reported it, over every earlier write.
  for (const f of r.fills) {
    const ref = s.tableReferences.get(f.lsm);
    if (ref === undefined) { s.unplaced.push({ lsm: f.lsm, size: f.size, fill: f.fill }); continue; }
    const at = parseInt(ref, 16);
    for (let a = at; a < at + f.size; a++) if ((r.order.get(a) ?? -1) < f.n) { s.memory.set(a, f.fill); s.memoryService.set(a, "allocation fill"); r.order.set(a, f.n); }
  }
  // A memory-mapped machine's state, for the machines the run controlled.
  for (const [lsm, state] of r.mmStates) if (MM_LSMS.includes(lsm) || s.loadControls.has(lsm)) s.loadStates.set(lsm, state);
  return s;
}

const isRestart = (t: Buffer) => t.length >= 2 && (((t[0] & 0x03) << 8 | t[1]) & 0x3c0) === APCI.RESTART;

interface Replay {
  s: RunState;
  memoryMapped: boolean;
  // address -> the number of the request that last set it.
  order: Map<number, number>;
  // The allocations with fill (load control 03 0B <size:4> 01 <fill>), numbered in the run.
  fills: { lsm: number; size: number; fill: number; n: number }[];
  // A memory-mapped machine (up to 15) -> the state byte the unit last answered for it.
  mmStates: Map<number, number>;
  n: number;
}

const push = <K>(m: Map<K, string[]>, k: K, v: string) => { (m.get(k) ?? m.set(k, []).get(k)!).push(v); };

function request(r: Replay, t: Buffer): void {
  const { s, memoryMapped } = r;
  const n = r.n++;
  const raw = ((t[0] & 0x03) << 8) | t[1];
  const data = t.subarray(2);
  if (READ_SERVICES.has(raw)) { s.reads.add(`${apciName(raw)} ${hexOf(data)}`); return; }
  // The services of a group carry a count or a type in the APCI's low six bits.
  if (READ_GROUPS.has(raw & 0x3c0)) { s.reads.add(`${apciName(raw)} ${hexOf(Buffer.concat([Buffer.from([raw & 0x3f]), data]))}`); return; }
  s.writes++;
  if (isRestart(t)) s.changesAfterRestart = 0;
  else if (s.changesAfterRestart !== null) s.changesAfterRestart++;
  const mem = memWriteOf(t, raw);
  if (mem && memoryMapped && mem.addr === MM_CTRL_ADDR) { push(s.loadControls, mem.data[0] >> 4, hexOf(mem.data)); return; }
  if (mem) { mem.data.forEach((b, i) => { s.memory.set(mem.addr + i, b); s.memoryService.set(mem.addr + i, mem.service); r.order.set(mem.addr + i, n); }); return; }
  if (raw === APCI.PROPERTY_WRITE && t.length >= 6) {
    const [obj, pid] = [t[2], t[3]];
    const value = t.subarray(6);
    if (pid !== PID.LOAD_STATE_CONTROL) { push(s.properties, `${obj}/${pid}`, `${t[4] >> 4}@${((t[4] & 0x0f) << 8) | t[5]} ${hexOf(value)}`); return; }
    push(s.loadControls, obj, hexOf(value));
    if (value.length >= 8 && value[0] === 0x03 && value[1] === 0x0b && value[6] === 1) r.fills.push({ lsm: obj, size: value.readUInt32BE(2), fill: value[7], n });
    return;
  }
  if (FUNCTION_PROPERTY_SERVICES.has(raw)) { s.functionCalls.push(`${apciName(raw)} ${hexOf(data)}`); return; }
  if ((raw & 0x3c0) === APCI.RESTART) { s.restarts.push(hexOf(Buffer.concat([Buffer.from([raw >> 8, raw & 0xff]), data]))); return; }
  s.other.push(`${apciName(raw)} ${hexOf(data)}`);
}

function answer(r: Replay, t: Buffer): void {
  const { s } = r;
  const raw = ((t[0] & 0x03) << 8) | t[1];
  if (raw === APCI.PROPERTY_RESPONSE && t.length >= 7 && t[4] >> 4 > 0) {
    if (t[3] === PID.LOAD_STATE_CONTROL) s.loadStates.set(t[2], t[6]);
    if (t[3] === PID.TABLE_REFERENCE) s.tableReferences.set(t[2], hexOf(t.subarray(6)));
    return;
  }
  if (r.memoryMapped && (raw & 0x3c0) === APCI.MEMORY_RESPONSE && t.length >= 4) {
    const at = t.readUInt16BE(2), bytes = t.subarray(4, 4 + (raw & 0x3f));
    for (let lsm = 1; lsm <= 15; lsm++) { const i = MM_STATUS_BASE + lsm - at; if (i >= 0 && i < bytes.length) r.mmStates.set(lsm, bytes[i]); }
  }
}

// ---- the comparison ----

// Octets as hex; long ones cut to their first 16, with their count and a digest of all of them, so the text
// still tells every two runs apart.
function octets(hex: string): string {
  return hex.length <= 32 ? hex : `${hex.slice(0, 32)}... (${hex.length / 2} octets, sha256 ${createHash("sha256").update(hex).digest("hex").slice(0, 16)})`;
}
const list = (xs: string[] | undefined) => xs === undefined || xs.length === 0 ? "none" : xs.map(octets).join(", ");

// The run with its unplaced allocations at the reference the unit gave the other run, which sent that object the same
// load controls: a run that never asked for the reference wrote nothing into the segment, which holds the fill.
function placedByOther(who: string, run: RunState, other: RunState): RunState {
  if (!run.unplaced.length) return run;
  const memory = new Map(run.memory), memoryService = new Map(run.memoryService);
  const left = run.unplaced.filter(({ lsm, size, fill }) => {
    const ref = other.tableReferences.get(lsm);
    if (ref === undefined || JSON.stringify(run.loadControls.get(lsm)) !== JSON.stringify(other.loadControls.get(lsm))) return true;
    const at = parseInt(ref, 16);
    for (let a = at; a < at + size; a++) {
      if (memory.has(a)) return true;
      memory.set(a, fill);
      memoryService.set(a, "allocation fill");
    }
    return false;
  });
  if (left.length) throw new Error(`${who}'s run cannot be compared: ${left.map((u) => `object ${u.lsm} allocated with fill ${u.fill.toString(16).padStart(2, "0")}, at no table reference the run shows`).join("; ")}`);
  return { ...run, memory, memoryService };
}

// Every difference of Busforge's run from ETS's, the first first: memory, property writes, load controls,
// function-property commands, load states and table references at the end, the restart, other services.
export function compareRuns(etsRun: RunState, busforgeRun: RunState): string[] {
  const ets = placedByOther("ETS", etsRun, busforgeRun), busforge = placedByOther("Busforge", busforgeRun, etsRun);
  const out: string[] = [];
  const at = (n: number) => `0x${n.toString(16).padStart(4, "0")}`;
  const addrs = [...new Set([...ets.memory.keys(), ...busforge.memory.keys()])].sort((a, b) => a - b);
  // Each run of consecutive addresses where `get` differs, as one difference.
  const runs = <V>(what: string, get: (st: RunState, a: number) => V | undefined, text: (vs: (V | undefined)[]) => string) => {
    for (let i = 0; i < addrs.length;) {
      const differ = (a: number) => get(ets, a) !== get(busforge, a);
      if (!differ(addrs[i])) { i++; continue; }
      let j = i;
      while (j + 1 < addrs.length && addrs[j + 1] === addrs[j] + 1 && differ(addrs[j + 1])) j++;
      const span = addrs.slice(i, j + 1);
      out.push(`${what} ${at(addrs[i])}${j > i ? `-${at(addrs[j])}` : ""}: ETS ${text(span.map((a) => get(ets, a)))}, Busforge ${text(span.map((a) => get(busforge, a)))}`);
      i = j + 1;
    }
  };
  runs("memory", (st, a) => st.memory.get(a), (vs) => octets(vs.map((v) => v?.toString(16).padStart(2, "0") ?? "--").join("")));
  // Where both set an octet, they set it by the same service.
  runs("memory service", (st, a) => (ets.memory.has(a) && busforge.memory.has(a) ? st.memoryService.get(a) : undefined), (vs) => [...new Set(vs)].join(", "));
  const keyed = <K>(what: string, a: Map<K, string[]>, b: Map<K, string[]>, order: (x: K, y: K) => number) => {
    for (const k of [...new Set([...a.keys(), ...b.keys()])].sort(order)) {
      if (JSON.stringify(a.get(k) ?? []) !== JSON.stringify(b.get(k) ?? [])) out.push(`${what} ${String(k)}: ETS ${list(a.get(k))}, Busforge ${list(b.get(k))}`);
    }
  };
  keyed("property write", ets.properties, busforge.properties, (x, y) => x.localeCompare(y, "en", { numeric: true }));
  keyed("load controls of object", ets.loadControls, busforge.loadControls, (x, y) => x - y);
  if (JSON.stringify(ets.functionCalls) !== JSON.stringify(busforge.functionCalls)) out.push(`function-property calls: ETS ${list(ets.functionCalls)}, Busforge ${list(busforge.functionCalls)}`);
  // A state the unit reported to one run only is that run's read, not compared: the load controls both runs sent
  // are, above. (A memory-mapped machine reports its state only to a run that reads it.)
  for (const [what, a, b] of [["load state", ets.loadStates, busforge.loadStates], ["table reference", ets.tableReferences, busforge.tableReferences]] as const) {
    for (const k of [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y)) {
      if (a.has(k) && b.has(k) && a.get(k) !== b.get(k)) out.push(`${what} of object ${k} at the end: ETS ${String(a.get(k))}, Busforge ${String(b.get(k))}`);
    }
  }
  if (JSON.stringify(ets.restarts) !== JSON.stringify(busforge.restarts)) out.push(`restart: ETS ${list(ets.restarts)}, Busforge ${list(busforge.restarts)}`);
  if (JSON.stringify(ets.other) !== JSON.stringify(busforge.other)) out.push(`other services: ETS ${list(ets.other)}, Busforge ${list(busforge.other)}`);
  return out;
}

// ---- ETS's side: did ETS download into the simulator, and only into it ----

// ETS6.log's line for a load task that failed: its LoadDeviceTask logs the exception that ended it
// ("WARN  Knx.Ets.Hawk.LoadDeviceTask - Knx.Ets.Hawk.DeviceManagementException: ..."). Its other warnings, such
// as "Differential Image Stamp does not match, falling back to partial download", are followed by the task's end.
export const ETS_TASK_FAILED = /\s(?:WARN|ERROR)\s+Knx\.Ets\.Hawk\.LoadDeviceTask - [\w.]+Exception:/;

export type EtsOutcome ={ kind: "completed" } | { kind: "ets-failed"; why: string } | { kind: "driver-failed"; why: string };

// From ETS6.log: the application download of `ia` (from ETS's StartLoadDevice to the end of its load task)
// connected to the simulator's endpoint alone, and ETS recorded the application, its parameters and group
// addresses as loaded. Anything less is not shown to be a download into the simulator. `form`: the download as
// ETS's StartLoadDevice names it, the application's or a partial one.
export function etsOutcome(ets6log: string, ia: string, endpoint: string, form: "Application" | "Partial" = "Application"): EtsOutcome {
  const lines = ets6log.split("\n");
  const starts = lines.flatMap((l, i) => (l.includes(`StartLoadDevice(${form}) ${ia} `) ? [i] : []));
  if (starts.length !== 1) return { kind: "driver-failed", why: `ETS6.log holds ${starts.length} ${form.toLowerCase()} downloads of ${ia}, not one` };
  const end = lines.findIndex((l, i) => i > starts[0] && l.includes(`LoadDeviceTask - End LoadApplicationProgram ${ia} `));
  // A load task that fails ends without that line: ETS logs the task's exception instead and goes on
  // reconnecting to the interface afterwards.
  const failed = end >= 0 ? -1 : lines.findIndex((l, i) => i > starts[0] && ETS_TASK_FAILED.test(l));
  const last = end >= 0 ? end : failed;
  const window = lines.slice(starts[0], last < 0 ? undefined : last + 1);
  const connects = window.flatMap((l) => [...l.matchAll(/ - Connect\(([^)]*)\)/g)].map((c) => c[1]));
  const elsewhere = connects.filter((c) => c !== endpoint);
  if (connects.length === 0) return { kind: "driver-failed", why: "ETS6.log shows no connection of the download" };
  if (elsewhere.length) return { kind: "driver-failed", why: `the download connected to ${[...new Set(elsewhere)].join(", ")}, not only to the simulator at ${endpoint}` };
  if (failed >= 0) return { kind: "ets-failed", why: `ETS's load task failed: ${lines[failed].replace(/^.*?LoadDeviceTask - /, "").split(" ---> ")[0].trim()}` };
  if (end < 0) return { kind: "ets-failed", why: "ETS6.log shows no end of the download's load task" };
  // ETS also writes the project's earlier programming state when its load task begins; only the state it
  // records after the last load-procedure step it executed is this download's.
  const lastStep = window.findLastIndex((l) => l.includes("Impl.LoadProcedure - Executing: <LdCtrl"));
  const state = window.findLastIndex((l) => l.includes("UpdateProgramingState: Adr="));
  if (lastStep < 0) return { kind: "ets-failed", why: "ETS6.log shows no load-procedure step executed" };
  if (state < lastStep || !/UpdateProgramingState: Adr=True, Cfg=True, App=True, Par=True, Grp=True\s*$/.test(window[state])) return { kind: "ets-failed", why: "ETS did not record the address, configuration, application, parameters and group addresses as loaded after the download's steps" };
  return { kind: "completed" };
}

// The simulator's refusals among its lines (tools/sim-unit.ts writes each as "sim-refused ...").
export function simRefusals(simLines: string): string[] {
  return simLines.split("\n").flatMap((l) => { const m = l.match(/(?:^|\s)(sim-refused .*)$/); return m ? [m[1]] : []; });
}

// Whether a request changes nothing a comparison covers: a T_Connect or T_Disconnect (it opens or closes a transport
// connection, which no compared item holds) or a read (as request() reads them).
function changesNothing(hex: string): boolean {
  const t = Buffer.from(hex, "hex");
  if (t.length === 1) return isConnect(t) || isDisconnect(t);
  return t.length >= 2 && (t[0] & 0xc0) !== 0x80 && isRead(((t[0] & 0x03) << 8) | t[1]);
}

// The simulator's refusals of one run that leave the comparison whole, and the others. A refusal leaves it whole
// only where (a) it comes after the run's last restart, after which the run changed nothing, (b) the refused
// request changes nothing compared (a T_Connect or T_Disconnect, a read, a read on the connection the restart
// ended), and (c) every request of the run the unit did not take changes nothing either (no write or load request
// among them; a T_Connect it did not take leaves the connection closed, so a write after it is not taken either). Such refusals stand beside the verdict;
// one of `others` makes the row sim-refused.
export function refusalsAfterRestart(simLines: string, run: RunState): { after: string[]; others: string[] } {
  // Every refusal simRefusals finds is classified; one of another form is one of `others`.
  const lines = simLines.split("\n");
  const restart = lines.findLastIndex((l) => /(?:^|\s)restart\s*$/.test(l));
  const whole = restart >= 0 && run.changesAfterRestart === 0 && run.notTaken.every((n) => changesNothing(n.replace(/^.*: /, "")));
  const after: string[] = [], others: string[] = [];
  lines.forEach((l, i) => {
    const r = simRefusals(l)[0];
    if (r === undefined) return;
    const m = r.match(/^sim-refused (?:([0-9a-f]+) \d+ ms after the restart: |numbered frame ([0-9a-f]+) from \S+ on the connection the restart ended: )/);
    (whole && i > restart && m && changesNothing(m[1] ?? m[2]) ? after : others).push(r);
  });
  return { after, others };
}

// ---- where ETS went by an answer of the unit ----

// One place ETS's download went by an answer of the unit: what the unit answered and what ETS made of it, as its
// lines show (`evidence`: the ETS6.log lines without their time, or the frames summed up). A catalogue unit answers
// these as its donor does, so a row's verdict holds for what ETS sends a unit that answers so.
export interface EtsBranch { on: "max-apdu" | "verify-mode" | "confirmed-restart" | "prefer-partial" | "read-before-write"; answer: string; evidence: string[] }

const MAX_APDU_LINE = /\[(c[ol] \S+ \w+)\] (?:PID_MAX_APDULENGTH=(\d+)|Failed to read PID_MAX_APDULENGTH \((.*)\); assuming (\d+)|NegotiateMaxApduLength -> (\d+), restricted by (\w+))/;
const VERIFY_LINE = /Detected memory verify mode (on|off)|Switching on AutoVerifyMode/;
const CONFIRMED_RESTART_ANSWER = /Received ConfirmedRestart_Response_ind .*Error=(\w+) ProcessTime=(\S+)/;
const PREFER_PARTIAL_LINE = /LoadDeviceTask - Trying partial\/differential download because of PreferPartialDownloadIfApplicationLoaded\b/;
const PARTIAL_NOT_POSSIBLE_LINE = /LoadDeviceTask - Partial download not possible\b/;
const DIFFERENTIAL_FALLBACK_LINE = /LoadDeviceTask - Differential Image Stamp does not match, falling back to partial download\b/;
const DOWNLOAD_START = /(?:StartLoadDevice\(Application\)|Begin LoadApplicationProgram) (\d+\.\d+\.\d+)\b/;
const DOWNLOAD_END = /LoadDeviceTask - End LoadApplicationProgram (\d+\.\d+\.\d+)\b/;
const logText = (l: string) => l.replace(/^\S+ \S+ \[\d+\]\s+/, "").trim();

// Lines belonging to `ia`'s application download(s) in an ETS6.log excerpt, or all lines when the excerpt carries no
// StartLoadDevice / Begin LoadApplicationProgram markers (unit-test snippets). Excludes another device's download so
// fallback lines logged for a different device are never attributed to `ia`.
function deviceDownloadLines(lines: string[], ia: string): string[] {
  if (!lines.some((l) => DOWNLOAD_START.test(l))) return lines;
  const out: string[] = [];
  let active = false;
  for (const l of lines) {
    const start = DOWNLOAD_START.exec(l);
    if (start) {
      active = start[1] === ia;
      if (active) out.push(l);
      continue;
    }
    if (!active) continue;
    out.push(l);
    const end = DOWNLOAD_END.exec(l);
    if ((end && end[1] === ia) || ETS_TASK_FAILED.test(l)) active = false;
  }
  return out;
}

// From a row's ETS6.log and ETS's capture of its run into the unit at `device`: the maximum APDU ETS negotiated from
// the unit's PID 56 (each ETS task's, once), the memory verify mode ETS detected and whether it switched it on, the
// unit's answers to confirmed restarts (the lines of `device`; the verify-mode lines name no device, the row's ETS6.log
// is of its one download), whether ETS tried a partial or differential download for
// PreferPartialDownloadIfApplicationLoaded and any subsequent fallback (`Partial download not possible` or
// `Differential Image Stamp does not match, falling back to partial download`, scoped to `device`'s download window
// when markers are present), and on MV-0701 (memory-mapped; ETS reads before it writes and writes only what
// differs) how many octets the unit answered ETS before ETS wrote there and how many of them ETS then wrote, each
// frame as the unit took it (runState: a repetition once; a write the line confirmed negatively, or a numbered one
// outside a connection, none).
export function etsBranches(ets6log: string, capture: string, device: number, mask: string): EtsBranch[] {
  const lines = ets6log.split(/\r?\n/), ia = numToIa(device);
  const out: EtsBranch[] = [];
  const asked = new Map<string, { answer: string; line: string }>(), negotiated = new Set<string>();
  for (const l of lines) {
    const m = MAX_APDU_LINE.exec(l);
    if (!m) continue;
    const [, task, length, failure, assumed, to, by] = m;
    if (task.split(" ")[1] !== ia) continue;
    if (length !== undefined) { asked.set(task, { answer: `PID 56 answered ${length}`, line: logText(l) }); continue; }
    if (assumed !== undefined) { asked.set(task, { answer: `PID 56 not answered (${failure}), ETS assumed ${assumed}`, line: logText(l) }); continue; }
    const a = asked.get(task);
    const answer = `${a?.answer ?? "PID 56 not read"}; ETS negotiated ${to}, restricted by ${by}`;
    if (negotiated.has(answer)) continue;
    negotiated.add(answer);
    out.push({ on: "max-apdu", answer, evidence: [...(a ? [a.line] : []), logText(l)] });
  }
  const verify = lines.filter((l) => VERIFY_LINE.test(l));
  const detected = verify.flatMap((l) => l.match(/Detected memory verify mode (on|off)/)?.[1] ?? []);
  if (verify.length) {
    const switched = verify.filter((l) => l.includes("Switching on AutoVerifyMode")).length;
    out.push({ on: "verify-mode", answer: `ETS detected memory verify mode ${detected.length ? detected.join(", then ") : "nowhere"}; it switched AutoVerifyMode on ${switched} times`, evidence: [...new Set(verify.map(logText))] });
  }
  // The unit's answers to confirmed restarts, each distinct one once (ETS logs each answer twice).
  const restart = lines.filter((l) => CONFIRMED_RESTART_ANSWER.test(l) && l.includes(`<- ${ia} `));
  const answers = new Map<string, string[]>();
  for (const l of restart) { const [, error, time] = CONFIRMED_RESTART_ANSWER.exec(l)!; push(answers, `${error}, process time ${time}`, logText(l)); }
  for (const [answer, evidence] of answers) out.push({ on: "confirmed-restart", answer: `the unit answered the confirmed restart with ${answer}`, evidence: [...new Set(evidence)] });
  if (!answers.size && lines.some((l) => l.includes(`Send ConfirmedRestart_req -> ${ia} `))) {
    out.push({ on: "confirmed-restart", answer: "ETS sent a confirmed restart, and ETS6.log shows no answer of the unit", evidence: [...new Set(lines.filter((l) => l.includes("ConfirmedRestart")).map(logText))] });
  }
  const scoped = deviceDownloadLines(lines, ia);
  const firstTrigger = scoped.findIndex((l) => PREFER_PARTIAL_LINE.test(l));
  const afterTrigger = firstTrigger >= 0 ? scoped.slice(firstTrigger + 1) : scoped;
  const notPossible = afterTrigger.filter((l) => PARTIAL_NOT_POSSIBLE_LINE.test(l));
  const diffFallback = firstTrigger >= 0 ? afterTrigger.filter((l) => DIFFERENTIAL_FALLBACK_LINE.test(l)) : [];
  if (firstTrigger >= 0) {
    const preferPartial = scoped.filter((l) => PREFER_PARTIAL_LINE.test(l));
    const fallbacks = [...notPossible, ...diffFallback];
    const reasons = [...new Set(fallbacks.map((l) => logText(l).replace(/^.*?LoadDeviceTask - /, "")))];
    out.push({
      on: "prefer-partial",
      answer: notPossible.length
        ? `ETS tried partial/differential download because of PreferPartialDownloadIfApplicationLoaded, then fell back (${reasons.join("; ")})`
        : diffFallback.length
          ? `ETS tried partial/differential download because of PreferPartialDownloadIfApplicationLoaded (${reasons.join("; ")})`
          : "ETS tried partial/differential download because of PreferPartialDownloadIfApplicationLoaded",
      evidence: [...new Set([...preferPartial, ...fallbacks].map(logText))],
    });
  } else if (notPossible.length) {
    const reasons = [...new Set(notPossible.map((l) => logText(l).replace(/^.*?LoadDeviceTask - /, "")))];
    out.push({
      on: "prefer-partial",
      answer: `ETS reported partial download not possible (${reasons.join("; ")})`,
      evidence: [...new Set(notPossible.map(logText))],
    });
  }
  if (isMemoryMappedLsm(mask)) {
    // The load controls at MM_CTRL_ADDR and the load states after MM_STATUS_BASE are no memory ETS compares.
    // The load-control register is 11 octets (packages/knx/src/flash.ts).
    const compared = (a: number) => !(a >= MM_CTRL_ADDR && a < MM_CTRL_ADDR + 11) && loadStateMachineAt(a) === null;
    const readFirst = new Set<number>(), written = new Set<number>();
    let reads = 0, writes = 0;
    for (const it of takenItems(lineItems(capture, "ETS", device), [])) {
      if (it.t.length < 4) continue;
      const raw = ((it.t[0] & 0x03) << 8) | it.t[1];
      // The octets the unit answered, which ETS compares with what it would write.
      if (!it.request) {
        if ((raw & 0x3c0) !== APCI.MEMORY_RESPONSE) continue;
        const at = it.t.readUInt16BE(2);
        if (compared(at)) reads++;
        for (let a = at; a < at + (raw & 0x3f); a++) if (compared(a) && !written.has(a)) readFirst.add(a);
        continue;
      }
      const w = memWriteOf(it.t, raw);
      if (!w || w.addr === MM_CTRL_ADDR) continue;
      writes++;
      w.data.forEach((_, i) => written.add(w.addr + i));
    }
    const rewritten = [...readFirst].filter((a) => written.has(a)).length;
    if (readFirst.size) out.push({ on: "read-before-write", answer: `the unit answered ETS ${readFirst.size} octets of its memory before ETS wrote there; ETS then wrote ${rewritten} of them and left ${readFirst.size - rewritten} as the unit answered them`, evidence: [`${reads} memory answers of the unit, ${writes} memory writes of ETS the line took`] });
  }
  return out;
}

// ---- the verdict ----

export interface BusforgeRun {
  capture: string;
  refusals: string[];
  // Busforge's coded refusal (a ProductError of its planner, an ApiError of its server), or null.
  refused: { code: string; message: string } | null;
  // Any other error of its download, where the simulator refused a request of it (which the error follows
  // from); without a refusal such an error is thrown.
  error: string | null;
  result: FlashResult | null;
}

export function judge(ets: { outcome: EtsOutcome; refusals: string[] }, busforge: { refusals: string[]; refused: BusforgeRun["refused"]; writes: number }, differences: () => string[]): Verdict {
  if (ets.outcome.kind === "driver-failed") return { verdict: "driver-failed", why: ets.outcome.why };
  const etsDown = ets.refusals.length ? `the simulator refused ETS: ${ets.refusals[0]}` : ets.outcome.kind === "ets-failed" ? ets.outcome.why : null;
  if (etsDown !== null) {
    if (busforge.writes > 0 && busforge.refusals.length === 0) return { verdict: "busforge-only", ets: etsDown, busforgeWrites: busforge.writes, ...(busforge.refused ? { busforgeRefused: busforge.refused.code } : {}) };
    const bf = busforge.refusals.length ? `the simulator refused Busforge: ${busforge.refusals[0]}` : busforge.refused ? `Busforge refused: ${busforge.refused.code}` : "Busforge wrote nothing";
    return ets.refusals.length ? { verdict: "sim-refused", run: "ETS", refusals: ets.refusals, busforge: bf } : { verdict: "ets-failed", why: etsDown, busforge: bf };
  }
  if (busforge.refusals.length) return { verdict: "sim-refused", run: "Busforge", refusals: busforge.refusals };
  if (busforge.refused) return { verdict: "refused", ...busforge.refused };
  const d = differences();
  return d.length ? { verdict: "differs", differences: d } : { verdict: "identical" };
}

// ---- Busforge's run into a fresh simulated unit ----

// Busforge's full download of `conf` into a fresh unit of `spec`, through the KNXnet/IP server ETS connects
// to and the logging proxy ETS's capture is taken with: the server's own download task.
// `sim`: the fresh unit, where the caller built it already.
export async function busforgeIntoSim(spec: RowUnit, conf: RowConfiguration, sim: SimUnit = newRowUnit(spec)): Promise<BusforgeRun & { sim: SimUnit }> {
  const { value, capture } = await busforgeSessionIntoSim(sim, spec, async (connection, dataDir) => {
    let result: FlashResult | null = null, refused: BusforgeRun["refused"] = null, error: string | null = null;
    try {
      result = await downloadDeviceFull({
        projectId: "sweep", deviceId: "row", ia: conf.ia, appXml: unitAppXml(spec), dataDir, connection,
        params: new Map(conf.params), links: conf.links, moduleInstances: conf.moduleInstances, comObjectOverrides: new Map(conf.comObjectOverrides ?? []), dryRun: false,
      });
    } catch (e) {
      if (e instanceof ProductError || e instanceof ApiError) refused = { code: e.code, message: e.message };
      else if (sim.refusals.length) error = e instanceof Error ? e.message : String(e);
      else throw e;
    }
    return { result, refused, error };
  }, ({ result }) => result !== null);
  return { capture, refusals: [...sim.refusals], ...value, sim };
}

// One task of Busforge's server (`run`, given the connection and a data directory) into the unit `sim`, through
// the KNXnet/IP server ETS connects to and the logging proxy ETS's capture is taken with, and the proxy's log of
// it. The capture is complete once every KNXnet/IP connection Busforge opened is closed (its T_Disconnect goes
// before the tunnel's DISCONNECT_REQ); a session that does not end within 10 s of a result that `succeeded`
// says the task wrote is refused, after a refusal the session may end otherwise.
export async function busforgeSessionIntoSim<T>(sim: SimUnit, spec: RowUnit, run: (connection: Connection, dataDir: string) => Promise<T>, succeeded: (value: T) => boolean): Promise<{ value: T; capture: string }> {
  const dir = tempDir("busforge-ets-sweep-");
  // The server on ports the system gives (rows run side by side), the proxy to its TCP listener.
  let port: number | undefined;
  const server = new KnxIpServer({ transport: sim, maxApdu: spec.interfaceMaxApdu, port: 0, createTcpListener: () => realTcpListener((p) => { port = p; }) });
  const log = join(dir, "capture.log");
  let proxy: ReturnType<typeof startProxy> | undefined;
  try {
    await server.start();
    if (port === undefined) throw new Error("the KNXnet/IP server's TCP listener named no port");
    proxy = startProxy({ port: 0, bridgeHost: "127.0.0.1", bridgePort: port, log, tool: "Busforge" });
    await new Promise<void>((r) => proxy!.listen(0, "127.0.0.1", () => r()));
    const proxyPort = (proxy.address() as { port: number }).port;
    const connection: Connection = { id: "sim", name: "sim", type: "ip", host: "127.0.0.1", port: proxyPort, ipTransport: "tcp", usbVendorId: null, usbProductId: null, usbSerial: null, createdAt: 0 };
    const value = await run(connection, dir);
    const ended = () => { const t = existsSync(log) ? readFileSync(log, "utf8") : ""; const n = (svc: string) => t.split("\n").filter((l) => l.includes(`Busforge->BRIDGE ${svc} `)).length; return n("CONNECT_REQ") > 0 && n("DISCONNECT_REQ") >= n("CONNECT_REQ"); };
    for (let i = 0; !ended(); i++) {
      if (i === 100) { if (succeeded(value)) throw new Error("Busforge's session did not end within 10 s of the task's result"); break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    return { value, capture: existsSync(log) ? readFileSync(log, "utf8") : "" };
  } finally {
    proxy?.close();
    await server.stop();
    removeTempDir(dir);
  }
}

// ---- the second check: ETS's record of the download in its export ----

export type LoadedImageCheck =
  | { state: "no export" }
  | { state: "not compared"; why: string }
  | { state: "equal"; bytes: number }
  | { state: "differs"; bytes: number; mismatches: string[] };

// Busforge's images for `conf` against ETS's LoadedImage of the device at conf.ia in the project export.
// `unitHoldsApplication`: whether the unit held the application when ETS downloaded (etsdiff.ts
// capturedOnLoadedUnit), which decides the form of the download the images are planned for. `exportApplication`:
// the build of the unit's application the export names (RowSpec).
export function loadedImageCheck(proj: Project, appXml: string, conf: RowConfiguration, unitHoldsApplication: boolean, exportApplication?: string): LoadedImageCheck {
  const d = proj.devices.find((x) => x.ia === conf.ia);
  if (!d) return { state: "not compared", why: `the export holds no device ${conf.ia}` };
  const cfg = parseAppConfig(appXml);
  if (d.appProgramId !== cfg.id && d.appProgramId !== exportApplication) return { state: "not compared", why: `the export's ${conf.ia} runs ${d.appProgramId || `no one application its product data name (${d.appRef})`}, not ${cfg.id}` };
  if (!etsLoadedCompletely(d)) return { state: "not compared", why: `ETS marks ${(etsNotDownloaded(d) ?? ["the application"]).join(", ")} as not loaded` };
  if (d.etsLoadedImage === undefined) return { state: "not compared", why: "the export carries no LoadedImage for the device (its load procedure names no LdCtrlLoadImageProp)" };
  const o = loadedImageComparison(cfg, parseLoadProcedures(appXml), conf.ia, {
    params: new Map(conf.params), instances: conf.moduleInstances ?? [], links: conf.links, comObjectOverrides: new Map(conf.comObjectOverrides ?? []),
  }, d.etsLoadedImage, unitHoldsApplication);
  if ("refused" in o) return { state: "not compared", why: `Busforge refuses the full download: ${o.refused}` };
  return o.mismatches.length ? { state: "differs", bytes: o.bytes, mismatches: o.mismatches } : { state: "equal", bytes: o.bytes };
}

// ---- a row ----

export interface Row { id: string; application: string; variant: string; dir: string; spec: RowSpec; unit: RowUnit; conf: RowConfiguration; explained: Explained }

// Every row under `<root>/captures/ets-sweep`, as "<application>/<variant>".
export function listRowsAt(corpusRootDir: string): string[] {
  const root = join(corpusRootDir, SWEEP_DIR);
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((a) => statSync(join(root, a)).isDirectory()).sort()
    .flatMap((a) => readdirSync(join(root, a)).filter((v) => statSync(join(root, a, v)).isDirectory()).sort().map((v) => `${a}/${v}`));
}

// Every row in the corpus, as "<application>/<variant>".
export function listRows(): string[] {
  // Validate corpus presence and that SWEEP_DIR is a listed walked directory before reading.
  corpusPath(SWEEP_DIR);
  return listRowsAt(corpusUnlistedPath(""));
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

function parseRowId(id: string): [application: string, variant: string] {
  const [application, variant, ...rest] = id.split("/");
  if (!application || !variant || rest.length || application === "." || application === ".." || variant === "." || variant === "..") {
    throw new Error(`a row is named "<application>/<variant>", not "${id}"`);
  }
  return [application, variant];
}

// A row's directory in the corpus.
function rowDir(id: string): string {
  parseRowId(id);
  return corpusPath(`${SWEEP_DIR}/${id}`);
}

export function readRowAt(
  id: string, dir: string, options: { requireExplained?: boolean; existingExplained?: Explained } = {},
): Row {
  const [application, variant] = parseRowId(id);
  const requireExplained = options.requireExplained ?? true;
  const required = requireExplained ? Object.values(ROW_FILES) : [...IMPORT_REQUIRED_FILES];
  const missing = required.filter((f) => !existsSync(join(dir, f)));
  if (missing.length) throw new Error(`row ${id} lacks ${missing.join(", ")}`);
  const spec = readJson<RowSpec>(join(dir, ROW_FILES.row));
  const format: unknown = spec.format;
  if (format !== ROW_FORMAT) throw new Error(`row ${id}: ${ROW_FILES.row} is of format ${String(format)}, not ${ROW_FORMAT}`);
  if (spec.export !== undefined) {
    assertSafeExportName(spec.export, id);
    if (!existsSync(join(dir, spec.export))) throw new Error(`row ${id}: the export ${spec.export} is missing`);
  }
  const unit = rowUnit(id, dir, application, spec);
  const conf = readJson<RowConfiguration>(join(dir, ROW_FILES.configuration));
  if (conf.appRef !== undefined) {
    const runs = configuredApplication(conf.appRef, spec.export === undefined ? undefined : readMaybeGzipped(join(dir, spec.export)));
    if (runs === "") throw new Error(`row ${id}: the export's product data name no one application of ${conf.appRef}`);
    if (runs !== application && runs !== spec.exportApplication) throw new Error(`row ${id}: the configuration is of ${conf.appRef}, which runs ${runs}, not ${application}`);
  }
  if (spec.calibration !== undefined && !existsSync(corpusPath(spec.calibration))) throw new Error(`row ${id}: the calibration capture ${spec.calibration} is missing`);
  const from: unknown = spec.calibrationFrom;
  if (from !== undefined && (spec.calibration === undefined || typeof from !== "number" || !Number.isInteger(from) || from < 0)) throw new Error(`row ${id}: calibrationFrom ${JSON.stringify(from)} is no position of a calibration capture`);
  const explained = requireExplained
    ? readJson<Explained>(join(dir, ROW_FILES.explained))
    : (options.existingExplained ?? { verdict: "identical", differences: [] });
  return { id, application, variant, dir, spec, unit, conf, explained };
}

export function readRow(id: string): Row {
  return readRowAt(id, rowDir(id));
}

// The application a configuration's Hardware2Program runs, as the row's export names it (hardwareApplications, as a
// project's Device.appProgramId: on hardware with a PEI program the id carries both programs' numbers, which
// appProgramId alone reads as one); "" where the product data name no one application. appProgramId's reading where
// the row has no export or the export describes no such Hardware2Program.
export function configuredApplication(appRef: string, exportBytes: Buffer | undefined): string {
  return (exportBytes === undefined ? undefined : hardwareApplications(exportBytes).get(appRef)) ?? appProgramId(appRef);
}

// A row's unit as row.json names it (RowSpec.unit). A catalogue unit's application program is the one in the row's
// export (the corpus's catalogue/ holds none of a catalogue row's).
export function rowUnit(id: string, dir: string, application: string, spec: RowSpec): RowUnit {
  const named = spec.unit;
  if (typeof named === "string") {
    const unit = simUnitSpec(named);
    const unitApp = unit.catalogue.replace(/\.xml\.gz$/, "");
    if (unitApp !== application) throw new Error(`row ${id}: the simulated unit ${unit.id} runs ${unitApp}, not ${application}`);
    return unit;
  }
  const source: unknown = named.source, donor: unknown = named.donor, identity: unknown = named.identity, rule: unknown = named.rule;
  if (source !== "donor") throw new Error(`row ${id}: its unit's source is ${String(source)}, not donor`);
  if (typeof donor !== "string" || typeof rule !== "string" || !Array.isArray(identity) || identity.some((l) => typeof l !== "string")) throw new Error(`row ${id}: its unit names no donor, rule and identity loop lines`);
  if (spec.export === undefined) throw new Error(`row ${id}: a catalogue unit's application program comes from the row's export, and row.json names none`);
  const appXml = extractAppPrograms(readMaybeGzipped(join(dir, spec.export)), [application]).get(application);
  if (appXml === undefined) throw new Error(`row ${id}: its export ${spec.export} holds no application program ${application}`);
  const skipPropertyHardwareType = named.properties["0/78"]?.startsWith("identity loop:") === true;
  const stampProgramId = hasProgramIdStampSource(named.properties["4/13"]);
  const unit = catalogueUnitSpec(application, appXml, { donor: named.donor, learned: named.identity, recordedRule: rule, skipPropertyHardwareType, stampProgramId });
  if ("refused" in unit) throw new Error(`row ${id}: no catalogue unit: ${unit.refused}`);
  if (unit.rule !== named.rule) throw new Error(`row ${id}: its unit was chosen by the rule "${named.rule}", the rule of its mask is now "${unit.rule}": the row is to run again`);
  if (donorDigest(unit.donor) !== named.donorDigest) throw new Error(`row ${id}: its donor ${donor} was collected again, run on another application program or given another behaviour since the row ran: the row is to run again`);
  return unit;
}

export interface RowResult {
  verdict: Verdict;
  // The reads only one run made (recorded, not compared).
  reads: { onlyEts: string[]; onlyBusforge: string[] };
  loadedImage: LoadedImageCheck;
  // The requests the unit did not take, per run (recorded, not compared).
  notTaken: { ets: string[]; busforge: string[] };
  // The simulator's refusals after a run's restart that leave the comparison whole (refusalsAfterRestart), each
  // with its request and its time after the restart.
  refusalsAfterRestart: { run: "ETS" | "Busforge"; refusal: string }[];
  // Where the row is calibrated: each position ETS's dialogue with the simulator differs from its dialogue with
  // the real unit, with the cause explained.json gives it (null where none).
  calibration: { capture: string; differences: { difference: string; cause: string | null }[] } | null;
  etsBranches: EtsBranch[];
  busforge: BusforgeRun & { sim: SimUnit };
}

export async function runRow(row: Row): Promise<RowResult> {
  const read = (f: string) => readFileSync(join(row.dir, f), "utf8");
  const sim = (() => {
    if (!isCatalogueUnit(row.unit) || typeof row.spec.unit === "string") return newRowUnit(row.unit);
    // The property sources row.json names are the ones the unit has today (readRow held the donor to its digest): the
    // product or the identity loop's lines read otherwise would give ETS's run another unit than the one it ran into.
    const unit = catalogueUnit(row.unit), now = catalogueUnitRecord(unit).properties;
    const sorted = (x: Record<string, string>) => JSON.stringify(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)));
    if (sorted(now) !== sorted(row.spec.unit.properties)) throw new Error(`row ${row.id}: its unit's property sources are now ${JSON.stringify(now)}, row.json names ${JSON.stringify(row.spec.unit.properties)}: the row is to run again`);
    return unit.make();
  })();
  if (iaToNum(row.conf.ia) !== sim.deviceIa) throw new Error(`row ${row.id}: the configuration is of ${row.conf.ia}, the simulated unit answers at another address`);
  const mask = parseAppConfig(unitAppXml(row.unit)).mask;
  const etsText = read(ROW_FILES.ets);
  const ets6log = readFileSync(join(row.dir, ROW_FILES.ets6log), "latin1");
  const etsRun = runState(etsText, "ETS", sim.deviceIa, mask);
  const busforge = await busforgeIntoSim(row.unit, row.conf, sim);
  const bfRun = runState(busforge.capture, "Busforge", sim.deviceIa, mask);
  const etsRefusals = refusalsAfterRestart(read(ROW_FILES.etsSim), etsRun);
  // A Busforge download that ended in an error leaves no comparison whole, whatever was refused.
  const bfRefusals = busforge.error === null ? refusalsAfterRestart(busforge.sim.lines.join("\n"), bfRun) : { after: [], others: busforge.refusals };
  const verdict = judge(
    { outcome: etsOutcome(ets6log, row.conf.ia, row.spec.simulator), refusals: etsRefusals.others },
    { refusals: bfRefusals.others, refused: busforge.refused, writes: bfRun.writes },
    () => compareRuns(etsRun, bfRun),
  );
  const exportFile = row.spec.export;
  const loadedImage: LoadedImageCheck = (() => {
    if (exportFile === undefined) return { state: "no export" };
    const bytes = readMaybeGzipped(join(row.dir, exportFile));
    const proj = openWithPasswords((password) => loadKnxproj(bytes, password, "export"));
    if (proj === null) return { state: "not compared", why: `the export is password-protected and none of the ${passwords().length} password(s) in ${PASSWORDS_ENV} opens it` };
    return loadedImageCheck(proj, unitAppXml(row.unit), row.conf, capturedOnLoadedUnit(parseCapture(etsText, sim.deviceIa)), row.spec.exportApplication);
  })();
  const calibration = row.spec.calibration === undefined ? null : {
    capture: row.spec.calibration,
    differences: dialogueDifferences(readFileSync(corpusPath(row.spec.calibration), "utf8"), etsText, sim.deviceIa, "ETS", row.spec.calibrationFrom)
      .map((d) => withCause(d, row.explained.calibration)),
  };
  const refusals = [...etsRefusals.after.map((r) => ({ run: "ETS" as const, refusal: r })), ...bfRefusals.after.map((r) => ({ run: "Busforge" as const, refusal: r }))];
  return {
    verdict, loadedImage, busforge, calibration, refusalsAfterRestart: refusals, notTaken: { ets: etsRun.notTaken, busforge: bfRun.notTaken },
    etsBranches: etsBranches(ets6log, etsText, sim.deviceIa, mask),
    reads: { onlyEts: [...etsRun.reads].filter((r) => !bfRun.reads.has(r)).sort(), onlyBusforge: [...bfRun.reads].filter((r) => !etsRun.reads.has(r)).sort() },
  };
}

// A difference found, with the cause `given` (explained.json's list) names for it; null where it names none.
export const withCause = (difference: string, given: Explained["differences"] | undefined) => ({ difference, cause: given?.find((e) => e.difference === difference)?.cause ?? null });

// A refusal's time after the restart as `<n> ms` (tools/sim-unit.ts writes it "<n> ms after the restart:" and "while the
// unit restarts (<n> ms)"): Busforge's run is timed by the wall clock, so it moves from run to run.
export const timeless = (x: string): string => x.replace(/\b\d+ ms after the restart:/g, "<n> ms after the restart:").replace(/while the unit restarts \(\d+ ms\)/g, "while the unit restarts (<n> ms)");

// A verdict other than identical and differs without its kind, every time after a restart in it timeless: what
// explained.json's `detail` holds of it. Undefined for identical and differs, whose differences explained.json holds.
export function verdictDetail(v: Verdict): Record<string, unknown> | undefined {
  if (v.verdict === "identical" || v.verdict === "differs") return undefined;
  const { verdict: _, ...rest } = v;
  return JSON.parse(JSON.stringify(rest), (_k, x: unknown) => (typeof x === "string" ? timeless(x) : x)) as Record<string, unknown>;
}

// What tools/ets-sweep.test.ts holds a row's run to: its verdict, its differences and the verdict's detail; and the
// same as the row's explained.json gives them.
export const judged = (v: Verdict) => ({ verdict: v.verdict, differences: v.verdict === "differs" ? v.differences : [], detail: verdictDetail(v) ?? null });
export const expected = (e: Explained) => ({ verdict: e.verdict, differences: e.differences.map((d) => d.difference), detail: e.detail ?? null });

// The differences of a verdict, with the cause explained.json gives each; null where none is given.
export function causes(verdict: Verdict, explained: Explained): { difference: string; cause: string | null }[] {
  if (verdict.verdict !== "differs") return [];
  return verdict.differences.map((d) => withCause(d, explained.differences));
}

// ---- the manifest ----

export interface ManifestRow {
  application: string; variant: string; unit: string; product: string; mask: string; manufacturer: string; etsBuild: string;
  verdict: Verdict["verdict"];
  // The first difference, refusal or failure; null for an identical row.
  first: string | null;
  // Its cause, where explained; for a refusal or failure the reason itself.
  cause: string | null;
  differences: { difference: string; cause: string | null }[];
  // For a verdict other than identical and differs, all of it (verdictDetail); absent in an entry kept from a manifest
  // the tool wrote before it recorded it.
  detail?: Record<string, unknown>;
  reads: RowResult["reads"];
  notTaken: RowResult["notTaken"];
  loadedImage: LoadedImageCheck;
  // Both absent in an entry kept from a manifest the tool wrote before it recorded them.
  calibration?: RowResult["calibration"];
  refusalsAfterRestart?: RowResult["refusalsAfterRestart"];
  // The three absent in an entry kept from a manifest the tool wrote before it recorded them. `propertySources` only
  // for a catalogue unit.
  unitSource?: { source: "own"; unit: string } | { source: "donor"; donor: string; rule: string; rulePicksNow?: string };
  propertySources?: Record<string, string>;
  etsBranches?: EtsBranch[];
  files: string[];
}
export interface Manifest { format: typeof MANIFEST_FORMAT; busforgeRevision: string | null; rows: ManifestRow[] }

export function manifestRow(row: Row, r: RowResult): ManifestRow {
  const v = r.verdict;
  const diffs = causes(v, row.explained);
  const [first, cause] = v.verdict === "identical" ? [null, null]
    : v.verdict === "differs" ? [diffs[0].difference, diffs[0].cause]
    : v.verdict === "refused" ? [v.code, v.message]
    : v.verdict === "sim-refused" ? [v.refusals[0], `the simulator refused ${v.run}${v.busforge ? `; ${v.busforge}` : ""}`]
    : v.verdict === "busforge-only" ? [`Busforge wrote ${v.busforgeWrites} requests${v.busforgeRefused ? ` and then refused: ${v.busforgeRefused}` : ""}`, v.ets]
    : v.verdict === "ets-failed" ? [v.why, v.busforge ? `${v.why}; ${v.busforge}` : v.why]
    : [v.why, v.why];
  const appXml = unitAppXml(row.unit);
  const cfg = parseAppConfig(appXml);
  const unitSource: ManifestRow["unitSource"] = (() => {
    if (!isCatalogueUnit(row.unit)) return { source: "own", unit: row.unit.id };
    const now = chooseDonor(appXml);
    const picks = "refused" in now ? `none: ${now.refused}` : now.donor.id;
    return { source: "donor", donor: row.unit.donor.id, rule: row.unit.rule, ...(picks === row.unit.donor.id ? {} : { rulePicksNow: picks }) };
  })();
  const detail = verdictDetail(v);
  return {
    application: row.application, variant: row.variant, unit: row.unit.id, product: row.unit.name, mask: cfg.mask,
    manufacturer: row.application.split("_")[0], etsBuild: row.spec.etsBuild, verdict: v.verdict, first, cause, differences: diffs, ...(detail ? { detail } : {}),
    reads: r.reads, notTaken: r.notTaken, loadedImage: r.loadedImage,
    calibration: r.calibration, refusalsAfterRestart: r.refusalsAfterRestart,
    unitSource, ...(typeof row.spec.unit === "string" ? {} : { propertySources: row.spec.unit.properties }), etsBranches: r.etsBranches,
    files: readdirSync(row.dir).sort().map((f) => `${SWEEP_DIR}/${row.id}/${f}`),
  };
}

// The manifest under `corpusRootDir`, or null where it has none yet.
export function readManifestAt(corpusRootDir: string): Manifest | null {
  const path = join(corpusRootDir, MANIFEST);
  const old: Manifest | null = existsSync(path) ? readJson<Manifest>(path) : null;
  const format: unknown = old?.format;
  if (old && format !== MANIFEST_FORMAT) throw new Error(`${MANIFEST} is of format ${String(format)}, not ${MANIFEST_FORMAT}`);
  return old;
}

// The corpus's manifest, or null where it has none yet.
export function readManifest(): Manifest | null {
  return readManifestAt(corpusUnlistedPath(""));
}

const entryId = (r: ManifestRow) => `${r.application}/${r.variant}`;

// The manifest `old` with these rows' entries replaced, and the entries of rows no longer in the corpus dropped.
export function updateManifest(old: Manifest | null, results: ManifestRow[], present: string[]): Manifest {
  const fresh = new Set(results.map(entryId));
  const rows = [...(old?.rows ?? []).filter((r) => present.includes(entryId(r)) && !fresh.has(entryId(r))), ...results].sort((a, b) => entryId(a).localeCompare(entryId(b)));
  return { format: MANIFEST_FORMAT, busforgeRevision: gitRevision(), rows };
}

// ---- rejudging a row ----

// Whether a cause explains nothing, as tools/ets-sweep.test.ts holds explained.json to it.
const noCause = (cause: string | null) => !cause?.trim();

// A row's explained.json after a rerun (its manifest entry `m`, whose causes are the ones `old` gives, manifestRow):
// the verdict and the differences as the run found them, a difference that stays with its cause, a new one with
// cause null (none is invented); the same for a calibrated row's positions; a refusal's or failure's detail as the run
// gives it. `moved` where it is not `old` again. `unexplained`: each difference or position without a cause, a verdict
// that moved to one explained.json holds no cause of (a refusal or a failure: its reason is said in notes.md), and the
// detail of such a verdict that moved (a refusal of another cause, or one recorded for the first time).
// `gone`: the explained ones the run no longer finds, with the cause they had.
export function rejudge(old: Explained, m: ManifestRow): { explained: Explained; moved: boolean; unexplained: string[]; gone: string[] } {
  const calibration = m.calibration?.differences;
  const explained: Explained = {
    verdict: m.verdict, differences: m.differences, ...(m.detail ? { detail: m.detail } : {}),
    ...(calibration !== undefined && (calibration.length > 0 || old.calibration !== undefined) ? { calibration } : {}),
  };
  const same = (e: Explained) => JSON.stringify([e.verdict, e.differences, e.detail ?? null, e.calibration ?? []]);
  const refusalOrFailure = m.verdict !== "identical" && m.verdict !== "differs";
  const unexplained = [
    ...(old.verdict !== m.verdict && refusalOrFailure ? [`verdict: ${old.verdict} -> ${m.verdict}: ${m.first ?? ""}`] : []),
    ...(old.verdict === m.verdict && refusalOrFailure && JSON.stringify(old.detail ?? null) !== JSON.stringify(m.detail ?? null) ? [`${m.verdict}: its detail moved: ${JSON.stringify(old.detail ?? null)} -> ${JSON.stringify(m.detail ?? null)}`] : []),
    ...explained.differences.filter((d) => noCause(d.cause)).map((d) => `difference: ${d.difference}`),
    ...(explained.calibration ?? []).filter((d) => noCause(d.cause)).map((d) => `calibration: ${d.difference}`),
  ];
  const left = (what: string, was: Explained["differences"] | undefined, now: Explained["differences"] | undefined) =>
    (was ?? []).filter((d) => !(now ?? []).some((n) => n.difference === d.difference)).map((d) => `${what}: ${d.difference}\n      cause it had: ${d.cause ?? "none"}`);
  const gone = [...left("difference", old.differences, explained.differences), ...left("calibration", old.calibration, explained.calibration)];
  return { explained, moved: same(explained) !== same(old), unexplained, gone };
}

// What moved in a row's entry since the manifest's `before`, for its notes.md, which --rejudge does not write.
export function movedSince(before: ManifestRow | undefined, m: ManifestRow): string[] {
  if (before === undefined) return ["the manifest has no entry of the row yet"];
  const out: string[] = [];
  if (before.verdict !== m.verdict) out.push(`verdict: ${before.verdict} -> ${m.verdict}`);
  if (before.first !== m.first) out.push(timeless(before.first ?? "none") === timeless(m.first ?? "none") ? "first: only its time after the restart moved" : `first: ${before.first ?? "none"} -> ${m.first ?? "none"}`);
  if (JSON.stringify(before.detail ?? null) !== JSON.stringify(m.detail ?? null)) out.push(`detail: ${JSON.stringify(before.detail ?? null)} -> ${JSON.stringify(m.detail ?? null)}`);
  // Each item whose count moved.
  const items = (what: string, a: string[], b: string[]) => {
    const n = (xs: string[], x: string) => xs.filter((y) => y === x).length;
    for (const x of new Set([...a, ...b])) {
      const [was, now] = [n(a, x), n(b, x)];
      if (was !== now) out.push(`${what} ${now === 0 ? "gone" : was === 0 ? "new" : `${was} -> ${now} times`}: ${x}`);
    }
  };
  const named = (xs: { difference: string }[] | undefined) => (xs ?? []).map((d) => d.difference);
  items("difference", named(before.differences), named(m.differences));
  items("calibration position", named(before.calibration?.differences), named(m.calibration?.differences));
  const refusals = (e: ManifestRow) => (e.refusalsAfterRestart ?? []).map((x) => `${x.run}: ${x.refusal}`);
  const timelessAll = (xs: string[]) => JSON.stringify(xs.map(timeless));
  if (timelessAll(refusals(before)) !== timelessAll(refusals(m))) items("refusal after the restart", refusals(before), refusals(m));
  else if (JSON.stringify(refusals(before)) !== JSON.stringify(refusals(m))) out.push("refusals after the restart: only their times after the restart moved");
  items("read only ETS made", before.reads.onlyEts, m.reads.onlyEts);
  items("read only Busforge made", before.reads.onlyBusforge, m.reads.onlyBusforge);
  items("not taken by the unit, ETS", before.notTaken.ets, m.notTaken.ets);
  items("not taken by the unit, Busforge", before.notTaken.busforge, m.notTaken.busforge);
  if (JSON.stringify(before.loadedImage) !== JSON.stringify(m.loadedImage)) out.push(`LoadedImage: ${JSON.stringify(before.loadedImage)} -> ${JSON.stringify(m.loadedImage)}`);
  return out;
}

// Writes under `root` (the corpus root with --in-place, else a directory outside it, in the corpus's layout) the
// explained.json of each rerun row (`results`, its explained.json before in `olds`) whose explained.json moved and
// the manifest `manifest`; returns what it reports and the exit code: 1 where anything is unexplained (rejudge),
// else 0.
export function writeRejudged(root: string, results: ManifestRow[], olds: Map<string, Explained>, before: Manifest | null, manifest: Manifest): { report: string[]; exit: number } {
  const report: string[] = [], unexplained: string[] = [];
  for (const entry of results) {
    const id = entryId(entry), explained = olds.get(id);
    if (explained === undefined) throw new Error(`row ${id}: no explained.json before the rerun`);
    const r = rejudge(explained, entry);
    report.push(`${id}: explained.json ${r.moved ? "moved" : "unchanged, not written"}`);
    if (r.moved) {
      const path = join(root, SWEEP_DIR, id, ROW_FILES.explained);
      mkdirSync(join(root, SWEEP_DIR, id), { recursive: true });
      writeFileSync(path, JSON.stringify(r.explained, null, 2) + "\n");
      report.push(`  written: ${path}`);
    }
    for (const u of r.unexplained) { unexplained.push(`${id}: ${u}`); report.push(`  NOT EXPLAINED: ${u}`); }
    for (const g of r.gone) report.push(`  gone: ${g}`);
    const moved = movedSince(before?.rows.find((b) => entryId(b) === id), entry);
    report.push(moved.length ? "  moved since the manifest (for notes.md):" : "  nothing moved since the manifest (notes.md stays)", ...moved.map((x) => `    ${x}`));
  }
  const path = join(root, MANIFEST);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
  report.push(`manifest: ${path} (${manifest.rows.length} rows)`);
  if (unexplained.length) report.push(`${unexplained.length} unexplained (a difference in explained.json, a verdict in notes.md):`, ...unexplained.map((u) => `  ${u}`));
  return { report, exit: unexplained.length ? 1 : 0 };
}

// ---- importing a batch/driver directory into the corpus (--import-dir) ----

const IGNORED_IMPORT_DIRS = new Set(["attempts", "screenshots"]);

function isSymlink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

function isRegularFile(path: string): boolean {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

function firstLine(path: string): string | undefined {
  if (!isRegularFile(path)) return undefined;
  return readFileSync(path, "utf8").split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
}

function writeFileAtomic(path: string, content: string | Buffer): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
}

// Verifies that no existing component of `rel` under `root` is a symlink and that the existing ancestor
// resolves inside `root`, so writes/unlinks cannot follow a symlink out of the target corpus row or corpus.
function assertSafeTargetPath(root: string, rel: string): void {
  const rootReal = realpathSync(root);
  const parts = rel.split("/").filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    if (isSymlink(cur)) throw new Error(`target path ${rel} has a symlink at ${cur}; refusing to write through it`);
    if (existsSync(cur)) {
      const r = relative(rootReal, realpathSync(cur));
      if (isAbsolute(r) || r.split(sep)[0] === "..") {
        throw new Error(`target path ${rel} resolves outside corpus root ${root}`);
      }
    }
  }
}

// Returns the allow-listed canonical capture files present in `srcDir`: the five required row files,
// `spec.export` (when set), and whichever of the three driver sidecars exist as regular files.
// Never copies batch-result.json, attempts/, screenshots/, failure.*/dialog.*, or stray/temp files.
// Refuses symlinks and unsafe export filenames.
export function importCopyFiles(srcDir: string, spec: RowSpec, id = srcDir): string[] {
  if (spec.export !== undefined) assertSafeExportName(spec.export, id);
  const required = [...IMPORT_REQUIRED_FILES, ...(spec.export !== undefined ? [spec.export] : [])];
  for (const f of required) {
    const p = join(srcDir, f);
    if (isSymlink(p)) throw new Error(`row ${id}: ${f} is a symlink, not a regular file`);
    if (!isRegularFile(p)) throw new Error(`row ${id}: required file ${f} is missing`);
  }
  const optional: string[] = [];
  for (const f of IMPORT_OPTIONAL_FILES) {
    const p = join(srcDir, f);
    if (isSymlink(p)) throw new Error(`row ${id}: ${f} is a symlink, not a regular file`);
    if (isRegularFile(p)) optional.push(f);
  }
  return [...new Set([...required, ...optional])].sort();
}

export interface DiscoveredImportRow {
  id: string;
  application: string;
  variant: string;
  dir: string;
  spec: RowSpec;
  conf: RowConfiguration;
  batchResult: BatchRowResult | null;
  files: string[];
}

export interface SkippedImportRow {
  id: string;
  reason: string;
}

export interface ImportDiscovery {
  rows: DiscoveredImportRow[];
  skipped: SkippedImportRow[];
}

// Discovers completed (and sim-refused with wire logs) sweep rows under `importDir` (<application>/<variant>/).
// Skips unfinished/failed rows, driver-refused rows, and sim-refused rows without wire logs cleanly with reasons.
// Uses lstat so dangling symlinks do not crash discovery and symlinked row directories are refused.
export function discoverImportRows(importDir: string, options: { filter?: readonly string[] } = {}): ImportDiscovery {
  if (!existsSync(importDir) || !statSync(importDir).isDirectory()) {
    throw new Error(`--import-dir ${importDir} is not a directory`);
  }
  const rawCandidates: { id: string; application: string; variant: string; dir: string }[] = [];
  for (const app of readdirSync(importDir).sort()) {
    if (app.startsWith(".") || IGNORED_IMPORT_DIRS.has(app)) continue;
    const appDir = join(importDir, app);
    const appStat = lstatSync(appDir);
    if (appStat.isSymbolicLink()) throw new Error(`${appDir} is a symlink, not a row directory`);
    if (!appStat.isDirectory()) continue;
    for (const variant of readdirSync(appDir).sort()) {
      if (variant.startsWith(".") || IGNORED_IMPORT_DIRS.has(variant)) continue;
      const dir = join(appDir, variant);
      const dirStat = lstatSync(dir);
      if (dirStat.isSymbolicLink()) throw new Error(`${dir} is a symlink, not a row directory`);
      if (!dirStat.isDirectory()) continue;
      rawCandidates.push({ id: `${app}/${variant}`, application: app, variant, dir });
    }
  }
  if (rawCandidates.length === 0) {
    const hint = existsSync(join(importDir, ROW_FILES.row)) || existsSync(join(importDir, RESULT_FILE))
      ? " (it looks like a single row directory; pass its parent directory holding <application>/<variant>/ subdirectories)"
      : "";
    throw new Error(`no <application>/<variant> row directories found under ${importDir}${hint}`);
  }
  const isBatchDir = existsSync(join(importDir, BATCH_LOG)) || rawCandidates.some((c) => existsSync(join(c.dir, RESULT_FILE)));
  const filter = options.filter;
  let candidates = rawCandidates;
  if (filter !== undefined && filter.length > 0) {
    const matches = (c: { id: string; application: string }, token: string) => (token.includes("/") ? c.id === token : c.application === token);
    const unmatched = filter.filter((token) => !rawCandidates.some((c) => matches(c, token)));
    if (unmatched.length) throw new Error(`filter matched no row under ${importDir}: ${unmatched.join(", ")}`);
    candidates = rawCandidates.filter((c) => filter.some((token) => matches(c, token)));
  }

  const rows: DiscoveredImportRow[] = [];
  const skipped: SkippedImportRow[] = [];
  for (const c of candidates) {
    const resultPath = join(c.dir, RESULT_FILE);
    let batchResult: BatchRowResult | null = null;
    if (existsSync(resultPath)) {
      batchResult = readBatchResult(c.dir);
      if (batchResult !== null && batchResult.application !== c.application) {
        throw new Error(`row ${c.id}: ${RESULT_FILE} names application ${batchResult.application}, not ${c.application}`);
      }
    }
    if (batchResult !== null) {
      if (batchResult.kind === "driver-refused" || batchResult.kind === "driver-failed" || batchResult.kind === "ets-failed") {
        skipped.push({ id: c.id, reason: `${batchResult.kind}${batchResult.why ? `: ${batchResult.why}` : ""}` });
        continue;
      }
      if (batchResult.kind !== "completed" && batchResult.kind !== "sim-refused") {
        skipped.push({ id: c.id, reason: `unsupported batch kind: ${String(batchResult.kind)}` });
        continue;
      }
    } else if (isBatchDir) {
      skipped.push({ id: c.id, reason: `unfinished (no ${RESULT_FILE})` });
      continue;
    } else {
      if (existsSync(join(c.dir, "driver-refused.txt"))) {
        const why = firstLine(join(c.dir, "driver-refused.txt"));
        skipped.push({ id: c.id, reason: `driver-refused${why ? `: ${why}` : ""}` });
        continue;
      }
      if (existsSync(join(c.dir, "driver-failed.txt"))) {
        const why = firstLine(join(c.dir, "driver-failed.txt"));
        skipped.push({ id: c.id, reason: `driver-failed${why ? `: ${why}` : ""}` });
        continue;
      }
    }

    const simRefusedRow = batchResult?.kind === "sim-refused" || existsSync(join(c.dir, "sim-refused.txt"));
    const simRefusedWhy = batchResult?.why ?? firstLine(join(c.dir, "sim-refused.txt"));
    const missingRequired = IMPORT_REQUIRED_FILES.filter((f) => !isSymlink(join(c.dir, f)) && !isRegularFile(join(c.dir, f)));
    if (missingRequired.length) {
      skipped.push({
        id: c.id,
        reason: simRefusedRow
          ? `sim-refused without wire logs (${simRefusedWhy ?? `missing ${missingRequired.join(", ")}`})`
          : `incomplete (missing ${missingRequired.join(", ")})`,
      });
      continue;
    }
    if (isRegularFile(join(c.dir, ROW_FILES.ets)) && lstatSync(join(c.dir, ROW_FILES.ets)).size === 0) {
      skipped.push({
        id: c.id,
        reason: simRefusedRow
          ? `sim-refused without wire logs (empty ${ROW_FILES.ets}${simRefusedWhy ? `: ${simRefusedWhy}` : ""})`
          : `incomplete (empty ${ROW_FILES.ets})`,
      });
      continue;
    }
    const spec = readJson<RowSpec>(join(c.dir, ROW_FILES.row));
    const format: unknown = spec.format;
    if (format !== ROW_FORMAT) throw new Error(`row ${c.id}: ${ROW_FILES.row} is of format ${String(format)}, not ${ROW_FORMAT}`);
    if (spec.export !== undefined) {
      assertSafeExportName(spec.export, c.id);
      const exportPath = join(c.dir, spec.export);
      if (!isSymlink(exportPath) && !isRegularFile(exportPath)) {
        skipped.push({
          id: c.id,
          reason: simRefusedRow ? `sim-refused without export ${spec.export}` : `incomplete (missing ${spec.export})`,
        });
        continue;
      }
    }
    const files = importCopyFiles(c.dir, spec, c.id);
    const conf = readJson<RowConfiguration>(join(c.dir, ROW_FILES.configuration));
    // In a standalone driver directory (no batch-result.json), classify ETS's outcome the same way
    // tools/ets-driver.ts writtenRowKind does so ets-failed/driver-failed rows are skipped.
    if (batchResult === null) {
      const outcome = etsOutcome(readFileSync(join(c.dir, ROW_FILES.ets6log), "latin1"), conf.ia, spec.simulator);
      if (outcome.kind === "driver-failed") {
        skipped.push({ id: c.id, reason: `driver-failed: ${outcome.why}` });
        continue;
      }
      if (outcome.kind === "ets-failed") {
        // Mask only switches memory-mapped LSM decoding; changesAfterRestart and notTaken are mask-independent.
        const etsRun = runState(readFileSync(join(c.dir, ROW_FILES.ets), "utf8"), "ETS", iaToNum(conf.ia), "MV-07B0");
        const split = refusalsAfterRestart(readFileSync(join(c.dir, ROW_FILES.etsSim), "utf8"), etsRun);
        if (split.others.length === 0) {
          skipped.push({ id: c.id, reason: `ets-failed: ${outcome.why}` });
          continue;
        }
      }
    }
    rows.push({ id: c.id, application: c.application, variant: c.variant, dir: c.dir, spec, conf, batchResult, files });
  }
  return { rows, skipped };
}

// Renders a clean structured default notes.md for a newly imported sweep row.
export function renderRowNotes(
  row: Pick<DiscoveredImportRow, "id" | "application" | "variant" | "spec" | "conf" | "batchResult">,
  entry: ManifestRow,
  explained: Explained,
): string {
  const lines: string[] = [];
  lines.push(`# Sweep row: ${row.application} at ${row.variant}`, "");
  const unitDesc = typeof row.spec.unit === "string"
    ? `own unit \`${row.spec.unit}\``
    : `catalogue unit on donor \`${row.spec.unit.donor}\``;
  const exportDesc = row.spec.export ? `export \`${row.spec.export}\`` : "no export";
  const identityLines = typeof row.spec.unit === "string" ? [] : row.spec.unit.identity;
  const identityDesc = identityLines.length === 0
    ? "No identity-loop retries needed."
    : `Identity loop learned ${identityLines.length} property mismatch(es) (${identityLines.join("; ")}).`;
  const driverMeta = row.batchResult !== null
    ? `driven by \`tools/ets-driver.ts batch\` (order number \`${row.batchResult.orderNumber}\`, manufacturer \`${entry.manufacturer}\`, mask \`${entry.mask}\`, address ${row.conf.ia}, ${unitDesc}, interface ${row.spec.simulator}, ${exportDesc}). ${identityDesc} Driver time ${row.batchResult.minutes.toFixed(1)} min (${row.batchResult.attempts.length} ${row.batchResult.attempts.length === 1 ? "attempt" : "attempts"}).`
    : `driven by \`tools/ets-driver.ts\` (manufacturer \`${entry.manufacturer}\`, mask \`${entry.mask}\`, address ${row.conf.ia}, ${unitDesc}, interface ${row.spec.simulator}, ${exportDesc}). ${identityDesc}`;
  lines.push(`${row.spec.etsBuild}, ${driverMeta}`, "");

  const preferPartial = (entry.etsBranches ?? []).find((b) => b.on === "prefer-partial");
  if (preferPartial) lines.push(`PreferPartial branch: ${preferPartial.answer}.`, "");

  lines.push(`## Verdict: ${entry.verdict}`, "");
  switch (entry.verdict) {
    case "identical":
      lines.push("Busforge's full download into a fresh simulated unit equals ETS's in every compared item.", "");
      break;
    case "differs": {
      lines.push(`${entry.differences.length} difference(s); first: \`${entry.first ?? ""}\`.`, "");
      const distinctCauses = [...new Set(explained.differences.map((d) => d.cause?.trim()).filter((c): c is string => Boolean(c)))];
      const hasUnexplained = explained.differences.some((d) => noCause(d.cause));
      if (distinctCauses.length > 0 && !hasUnexplained) lines.push(`Cause: ${distinctCauses.join("; ")}`, "");
      else if (distinctCauses.length > 0) lines.push(`Cause: ${distinctCauses.join("; ")} (plus unexplained difference(s) in explained.json).`, "");
      else lines.push("Cause: pending investigation (see explained.json).", "");
      break;
    }
    case "refused": {
      const code = typeof entry.detail?.code === "string" ? entry.detail.code : entry.first ?? "unknown";
      const message = typeof entry.detail?.message === "string" ? entry.detail.message : entry.cause ?? "";
      lines.push(`ETS completed cleanly; Busforge refused with \`${code}\`: ${message}`, "");
      break;
    }
    case "sim-refused": {
      const run = typeof entry.detail?.run === "string" ? entry.detail.run : "ETS";
      const refusals = Array.isArray(entry.detail?.refusals) ? (entry.detail.refusals as string[]) : (entry.first ? [entry.first] : []);
      lines.push(`Simulator refused ${run} (${refusals.length} refusal(s)): \`${refusals[0] ?? ""}\``, "");
      if (typeof entry.detail?.busforge === "string") lines.push(`Busforge side: ${entry.detail.busforge}`, "");
      break;
    }
    case "busforge-only":
      lines.push(`${entry.first ?? "Busforge wrote where ETS did not download"} (${entry.cause ?? ""}).`, "");
      break;
    case "ets-failed":
    case "driver-failed":
      lines.push(`${entry.cause ?? entry.first ?? entry.verdict}`, "");
      break;
  }

  const refusalsAfter = (entry.refusalsAfterRestart ?? []).map((x) => `${x.run}: ${timeless(x.refusal)}`);
  const refusalsText = refusalsAfter.length ? refusalsAfter.join("; ") : "none";
  const li = entry.loadedImage;
  const loadedImageText = li.state === "equal"
    ? `LoadedImage equal (${li.bytes} bytes)`
    : li.state === "differs"
      ? `LoadedImage differs (${li.bytes} bytes, ${li.mismatches.length} mismatch(es))`
      : li.state === "not compared"
        ? `not compared (${li.why})`
        : "no export";
  lines.push(`Refusals after restart: ${refusalsText}. Second check: ${loadedImageText}.`, "");
  return lines.join("\n");
}

export interface PlannedImportItem {
  discovered: DiscoveredImportRow;
  action: "new" | "update";
  manifest: ManifestRow;
  explained: Explained;
  existingNotes: string | null;
  oldExport: string | undefined;
  exportRel: string | null;
  exportStatus: "none" | "new" | "update";
  recordedLoadedImages: number;
  moved: string[];
  unexplained: string[];
  gone: string[];
}

export interface ImportPlan {
  importDir: string;
  corpusRoot: string;
  items: PlannedImportItem[];
  skipped: SkippedImportRow[];
  indexKeyMissing: { envKeys: string[]; unreadableFiles: string[] };
}

export interface ImportDirOptions {
  importDir: string;
  corpusRoot: string;
  dryRun?: boolean;
  filter?: readonly string[];
  // Custom row judge (for unit tests without real corpus donors); defaults to RowPool judging from staged dir.
  judge?: (discovered: DiscoveredImportRow, existingExplained: Explained | null) => Promise<ManifestRow>;
  passwords?: readonly string[];
  captureKeys?: readonly NamedKey[];
}

export interface ImportDirResult {
  plan: ImportPlan;
  report: string[];
  wrote: boolean;
  exit: number;
  manifestRows?: number;
  records?: RecordsUpdateResult | null;
  index?: { files: number; notIndexed: number; unreadableKeys: number } | null;
}

function readExistingExport(dir: string): string | undefined {
  const p = join(dir, ROW_FILES.row);
  if (!isRegularFile(p)) return undefined;
  const spec = readJson<Partial<RowSpec>>(p);
  return typeof spec.export === "string" && SAFE_EXPORT_NAME.test(spec.export) ? spec.export : undefined;
}

function readRecordedProjectPaths(corpusRootDir: string): Set<string> {
  const p = join(corpusRootDir, ETS_RECORDS_FILE);
  if (!existsSync(p) || !statSync(p).isFile()) return new Set();
  const parsed = JSON.parse(gunzipSync(readFileSync(p)).toString("utf8")) as Partial<EtsRecords>;
  if (!Array.isArray(parsed.projects)) return new Set();
  return new Set(parsed.projects.map((x) => x.path));
}

// Checks before any corpus mutation whether refreshing capture-index would lose previously read Data Secure keys
// from existing internal/captures/index.json (missing CAPTURE_KEYS or missing KNXPROJ_PASSWORDS).
function checkCaptureIndexPreconditions(
  corpusRootDir: string, indexPasswords: readonly string[], indexKeys: readonly NamedKey[],
): { envKeys: string[]; unreadableFiles: string[] } {
  for (const d of INDEX_DIRS) {
    if (!existsSync(join(corpusRootDir, d))) {
      throw new Error(`the corpus has no ${d}/, which INDEX_DIRS names; cannot refresh capture index`);
    }
  }
  const indexPath = join(corpusRootDir, INDEX_JSON);
  if (!existsSync(indexPath) || !statSync(indexPath).isFile()) return { envKeys: [], unreadableFiles: [] };
  const existing = JSON.parse(readFileSync(indexPath, "utf8")) as Partial<CaptureIndex>;
  if (existing.format !== INDEX_FORMAT || !existing.keys) return { envKeys: [], unreadableFiles: [] };
  const providedEnv = new Set(indexKeys.map((k) => k.name));
  const envKeys = (existing.keys.environment ?? []).filter((name) => !providedEnv.has(name));
  const previouslyRead = (existing.keys.read ?? [])
    .map((r) => r.file)
    .filter((f) => existsSync(join(corpusRootDir, f)));
  const unreadableFiles = previouslyRead.length === 0
    ? []
    : corpusKeys(corpusRootDir, previouslyRead, [...indexPasswords, ...documentedKeyringPasswords(corpusRootDir)])
      .notRead.map((n) => n.file);
  return { envKeys, unreadableFiles };
}

function loadedImageCell(li: LoadedImageCheck): string {
  if (li.state === "equal") return `equal (${li.bytes} B)`;
  if (li.state === "differs") return `differs (${li.bytes} B, ${li.mismatches.length} mis)`;
  if (li.state === "not compared") return "not compared";
  return "no export";
}

function firstCell(m: ManifestRow): string {
  const raw = m.verdict === "identical" ? "-"
    : m.verdict === "differs" ? `${m.differences.length} diff: ${m.first ?? ""}`
    : (m.first ?? m.cause ?? "-");
  return raw.replace(/\s+/g, " ").trim();
}

// Renders the pre-judgement summary (skipped rows, verdict table, totals, differs details, LoadedImage summary).
export function formatImportSummary(plan: ImportPlan, options: { dryRun: boolean }): string[] {
  const out: string[] = [];
  if (plan.skipped.length > 0) {
    out.push(`Skipped ${plan.skipped.length} row(s):`);
    for (const s of plan.skipped) out.push(`  ${s.id}: ${s.reason}`);
  }
  if (plan.items.length === 0) {
    out.push(`0 importable row(s) under ${plan.importDir}; corpus untouched.`);
    return out;
  }

  const headers = ["Row", "Action", "Mask", "Verdict", "LoadedImage", "First / Detail"];
  const rows = plan.items.map((it) => [
    it.discovered.id,
    it.action,
    it.manifest.mask,
    it.manifest.verdict,
    loadedImageCell(it.manifest.loadedImage),
    firstCell(it.manifest).slice(0, 90),
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  out.push(`${options.dryRun ? "Dry-run" : "Judged"} ${plan.items.length} row(s) (${plan.items.filter((i) => i.action === "new").length} new, ${plan.items.filter((i) => i.action === "update").length} update):`);
  out.push(fmt(headers));
  out.push(fmt(widths.map((w) => "-".repeat(w))));
  for (const r of rows) out.push(fmt(r));

  const counts = new Map<Verdict["verdict"], number>();
  for (const it of plan.items) counts.set(it.manifest.verdict, (counts.get(it.manifest.verdict) ?? 0) + 1);
  const verdictSummary = [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([v, n]) => `${v}: ${n}`).join(", ");
  out.push(`Verdicts: ${verdictSummary}`);

  const differing = plan.items.filter((it) => it.manifest.verdict === "differs");
  if (differing.length > 0) {
    out.push(`Differs details (${differing.length} row(s)):`);
    for (const it of differing) {
      out.push(`  ${it.discovered.id} (${it.manifest.differences.length} difference(s)):`);
      for (const d of it.manifest.differences) {
        out.push(`    - ${d.difference}`);
        out.push(`      cause: ${d.cause ?? "NOT EXPLAINED"}`);
      }
    }
  }

  const newExports = plan.items.filter((it) => it.exportStatus === "new");
  const updatedExports = plan.items.filter((it) => it.exportStatus === "update");
  const newLiRecords = newExports.reduce((sum, it) => sum + it.recordedLoadedImages, 0);
  const updatedLiRecords = updatedExports.reduce((sum, it) => sum + it.recordedLoadedImages, 0);
  const liEqual = plan.items.filter((it) => it.manifest.loadedImage.state === "equal");
  const liDiffers = plan.items.filter((it) => it.manifest.loadedImage.state === "differs");
  const liBytes = [...liEqual, ...liDiffers].reduce((sum, it) => sum + ("bytes" in it.manifest.loadedImage ? it.manifest.loadedImage.bytes : 0), 0);
  if (newExports.length > 0 || updatedExports.length > 0 || liEqual.length > 0 || liDiffers.length > 0) {
    out.push(
      `LoadedImage / .knxproj exports: ${newExports.length} new (${newLiRecords} LoadedImage record(s)), `
      + `${updatedExports.length} updated (${updatedLiRecords} LoadedImage record(s)); `
      + `compared: ${liEqual.length} equal, ${liDiffers.length} differs (${liBytes} bytes)`,
    );
    for (const it of liDiffers) {
      const li = it.manifest.loadedImage;
      if (li.state !== "differs") continue;
      out.push(`  LoadedImage mismatch in ${it.discovered.id}: ${li.mismatches.length} byte(s), first: ${li.mismatches[0]}`);
    }
    if (newExports.length > 0 || updatedExports.length > 0) {
      out.push("  Note: new/updated .knxproj exports move pinned counts in tools/ets-records.test.ts.");
    }
  }
  if (options.dryRun) {
    if (plan.indexKeyMissing.envKeys.length > 0 || plan.indexKeyMissing.unreadableFiles.length > 0) {
      const need: string[] = [];
      if (plan.indexKeyMissing.unreadableFiles.length > 0) need.push(`${PASSWORDS_ENV} (${plan.indexKeyMissing.unreadableFiles.length} protected project(s)/keyring(s))`);
      if (plan.indexKeyMissing.envKeys.length > 0) need.push(`${KEYS_ENV} (${plan.indexKeyMissing.envKeys.join(", ")})`);
      out.push(`  Note: real import will require ${need.join(" and ")} to refresh ${INDEX_MD} without dropping keys.`);
    }
    out.push(`dry-run: corpus untouched (${plan.items.length} row(s) would be imported, ${plan.skipped.length} skipped).`);
  }
  return out;
}

// Imports completed (and sim-refused with wire logs) rows from `options.importDir` into `options.corpusRoot`.
export async function importSweepDir(options: ImportDirOptions): Promise<ImportDirResult> {
  const { importDir, corpusRoot: targetCorpus } = options;
  const dryRun = options.dryRun ?? false;
  if (inCorpus(importDir, targetCorpus)) {
    throw new Error(`--import-dir ${importDir} lies in the corpus; import from a directory outside the corpus`);
  }
  if (!options.judge) {
    const envCorpus = process.env[CORPUS_ENV];
    if (!envCorpus || !existsSync(envCorpus) || realpathSync(envCorpus) !== realpathSync(targetCorpus)) {
      throw new Error(`importSweepDir without a custom judge requires ${CORPUS_ENV} to match corpusRoot (${targetCorpus})`);
    }
  }
  // Parse keys/passwords before touching anything so invalid CAPTURE_KEYS fails before any corpus mutation.
  const indexKeys = options.captureKeys !== undefined ? [...options.captureKeys] : parseKeyList(process.env[KEYS_ENV]);
  const indexPasswords = options.passwords !== undefined ? [...options.passwords] : passwords();
  const recordCandidates = options.passwords !== undefined ? [...options.passwords] : etsRecordPasswordCandidates();

  const discovery = discoverImportRows(importDir, { filter: options.filter });
  for (const d of discovery.rows) {
    if (inCorpus(d.dir, targetCorpus)) throw new Error(`row ${d.id} at ${d.dir} lies in the corpus`);
  }
  if (discovery.rows.length === 0) {
    const plan: ImportPlan = {
      importDir, corpusRoot: targetCorpus, items: [], skipped: discovery.skipped,
      indexKeyMissing: { envKeys: [], unreadableFiles: [] },
    };
    return { plan, report: formatImportSummary(plan, { dryRun }), wrote: false, exit: 0 };
  }

  // Snapshot the allow-listed files into an isolated staging directory so judging, ets-records pre-staging,
  // and final corpus copying all operate on the exact same immutable bytes.
  const stagingDir = tempDir("ets-sweep-import-stage-");
  try {
    const stagedDirOf = new Map<string, string>();
    for (const d of discovery.rows) {
      const staged = join(stagingDir, d.id);
      mkdirSync(staged, { recursive: true });
      for (const f of d.files) copyFileSync(join(d.dir, f), join(staged, f));
      stagedDirOf.set(d.id, staged);
    }

    const before = readManifestAt(targetCorpus);
    const recordedProjects = readRecordedProjectPaths(targetCorpus);
    const existingByRow = new Map(discovery.rows.map((d) => {
      const targetDir = join(targetCorpus, SWEEP_DIR, d.id);
      const existed = existsSync(join(targetDir, ROW_FILES.row));
      const existingExplained = isRegularFile(join(targetDir, ROW_FILES.explained))
        ? readJson<Explained>(join(targetDir, ROW_FILES.explained))
        : null;
      const existingNotes = isRegularFile(join(targetDir, NOTES_FILE))
        ? readFileSync(join(targetDir, NOTES_FILE), "utf8")
        : null;
      const oldExport = readExistingExport(targetDir);
      return [d.id, { targetDir, existed, existingExplained, existingNotes, oldExport }] as const;
    }));

    // Judge every discovered row from the immutable snapshot before mutating a single corpus file.
    let judgedEntries: Map<string, ManifestRow>;
    if (options.judge) {
      judgedEntries = new Map();
      for (const d of discovery.rows) {
        const ex = existingByRow.get(d.id)!;
        const stagedRow: DiscoveredImportRow = { ...d, dir: stagedDirOf.get(d.id)! };
        judgedEntries.set(d.id, await options.judge(stagedRow, ex.existingExplained));
      }
    } else {
      const { ROW_WORKERS, RowPool } = await import("./ets-sweep-workers.ts");
      const pool = new RowPool(Math.min(ROW_WORKERS, discovery.rows.length));
      try {
        const pairs = await Promise.all(discovery.rows.map(async (d) => {
          const ex = existingByRow.get(d.id)!;
          const { manifest: m } = await pool.judge(d.id, {
            manifest: true,
            dir: stagedDirOf.get(d.id)!,
            existingExplained: ex.existingExplained ?? undefined,
          });
          return [d.id, m!] as const;
        }));
        judgedEntries = new Map(pairs);
      } finally {
        pool.close();
      }
    }

    // Pre-stage ets-download-records.json.gz from the staged exports before mutating the corpus,
    // giving exact LoadedImage record counts for dry-run and failing early if any export cannot be recorded.
    const recordTargets: { path: string; sourcePath: string }[] = [];
    const removedExports: string[] = [];
    for (const d of discovery.rows) {
      const ex = existingByRow.get(d.id)!;
      if (d.spec.export?.endsWith(".knxproj")) {
        recordTargets.push({ path: `${SWEEP_DIR}/${d.id}/${d.spec.export}`, sourcePath: join(stagedDirOf.get(d.id)!, d.spec.export) });
      }
      if (ex.oldExport && ex.oldExport !== d.spec.export && ex.oldExport.endsWith(".knxproj")) {
        removedExports.push(`${SWEEP_DIR}/${d.id}/${ex.oldExport}`);
      }
    }
    const preparedRecords = (recordTargets.length > 0 || removedExports.length > 0)
      ? prepareEtsRecordsUpdate(targetCorpus, recordTargets, recordCandidates)
      : null;
    const loadedImageCountByExport = new Map((preparedRecords?.recorded ?? []).map((r) => [r.path, r.withLoadedImage]));

    const indexKeyMissing = checkCaptureIndexPreconditions(targetCorpus, indexPasswords, indexKeys);

    const items: PlannedImportItem[] = discovery.rows.map((d) => {
      const ex = existingByRow.get(d.id)!;
      const manifest: ManifestRow = { ...judgedEntries.get(d.id)! };
      // New rows get fresh notes.md, so only unexplained differences/calibration fail; updated rows preserve
      // notes.md, so rejudge also flags verdicts moving to a refusal/failure or a refusal/failure detail moving.
      const baseline: Explained = ex.existingExplained ?? {
        verdict: manifest.verdict,
        differences: [],
        ...(manifest.detail ? { detail: manifest.detail } : {}),
      };
      const judged = rejudge(baseline, manifest);
      const exportRel = d.spec.export?.endsWith(".knxproj") ? `${SWEEP_DIR}/${d.id}/${d.spec.export}` : null;
      const exportStatus: PlannedImportItem["exportStatus"] = exportRel === null
        ? "none"
        : recordedProjects.has(exportRel) ? "update" : "new";
      const moved = ex.existed ? movedSince(before?.rows.find((b) => entryId(b) === d.id), manifest) : [];
      return {
        discovered: d,
        action: ex.existed ? "update" : "new",
        manifest,
        explained: judged.explained,
        existingNotes: ex.existingNotes,
        oldExport: ex.oldExport,
        exportRel,
        exportStatus,
        recordedLoadedImages: exportRel ? (loadedImageCountByExport.get(exportRel) ?? 0) : 0,
        moved,
        unexplained: judged.unexplained,
        gone: judged.gone,
      };
    });

    const plan: ImportPlan = { importDir, corpusRoot: targetCorpus, items, skipped: discovery.skipped, indexKeyMissing };
    const report = formatImportSummary(plan, { dryRun });
    if (dryRun) return { plan, report, wrote: false, exit: 0 };

    // Refuse before mutating anything if refreshing capture-index would strip previously read Data Secure keys.
    if (indexKeyMissing.envKeys.length > 0 || indexKeyMissing.unreadableFiles.length > 0) {
      const parts: string[] = [];
      if (indexKeyMissing.unreadableFiles.length > 0) {
        parts.push(`${indexKeyMissing.unreadableFiles.length} protected project(s)/keyring(s) cannot be read without ${PASSWORDS_ENV} (first: ${indexKeyMissing.unreadableFiles[0]})`);
      }
      if (indexKeyMissing.envKeys.length > 0) {
        parts.push(`${KEYS_ENV} is missing previously indexed key(s): ${indexKeyMissing.envKeys.join(", ")}`);
      }
      throw new Error(`refusing to overwrite ${INDEX_MD}/${INDEX_JSON} with missing Data Secure keys: ${parts.join("; ")}`);
    }

    // Verify no target corpus path or parent directory is a symlink before writing anything.
    for (const item of items) {
      const rowRel = `${SWEEP_DIR}/${item.discovered.id}`;
      assertSafeTargetPath(targetCorpus, rowRel);
      for (const f of [...item.discovered.files, ROW_FILES.explained, NOTES_FILE, ...IMPORT_OPTIONAL_FILES, ...(item.oldExport ? [item.oldExport] : [])]) {
        assertSafeTargetPath(targetCorpus, `${rowRel}/${f}`);
      }
    }
    for (const metaRel of [MANIFEST, ETS_RECORDS_FILE, INDEX_JSON, INDEX_MD]) {
      assertSafeTargetPath(targetCorpus, metaRel);
    }

    const allUnexplained: string[] = [];
    for (const item of items) {
      const d = item.discovered;
      const staged = stagedDirOf.get(d.id)!;
      const targetDir = join(targetCorpus, SWEEP_DIR, d.id);
      mkdirSync(targetDir, { recursive: true });
      // Remove stale replaced export or absent optional capture sidecars so old run artifacts never mix with new ones.
      if (item.oldExport && item.oldExport !== d.spec.export && isRegularFile(join(targetDir, item.oldExport))) {
        unlinkSync(join(targetDir, item.oldExport));
      }
      for (const opt of IMPORT_OPTIONAL_FILES) {
        if (!d.files.includes(opt) && isRegularFile(join(targetDir, opt))) unlinkSync(join(targetDir, opt));
      }
      for (const f of d.files) copyFileSync(join(staged, f), join(targetDir, f));
      writeFileAtomic(join(targetDir, ROW_FILES.explained), JSON.stringify(item.explained, null, 2) + "\n");
      const notesPreserved = item.existingNotes !== null && item.existingNotes.trim().length > 0;
      if (!notesPreserved) {
        writeFileAtomic(join(targetDir, NOTES_FILE), renderRowNotes(d, item.manifest, item.explained));
      }
      item.manifest.files = readdirSync(targetDir).sort().map((f) => `${SWEEP_DIR}/${d.id}/${f}`);
      report.push(`wrote ${SWEEP_DIR}/${d.id}/ (${d.files.length} capture file(s), explained.json, notes.md ${notesPreserved ? "preserved" : "written"})`);
      if (notesPreserved && item.moved.length > 0) {
        report.push("  moved since the manifest (review preserved notes.md):", ...item.moved.map((x) => `    ${x}`));
      }
      for (const g of item.gone) report.push(`  gone: ${g}`);
      for (const u of item.unexplained) {
        allUnexplained.push(`${d.id}: ${u}`);
        report.push(`  NOT EXPLAINED: ${u}`);
      }
    }

    // Re-read the latest manifest right before merging so concurrent imports do not drop each other's entries.
    const latestManifest = readManifestAt(targetCorpus);
    const manifest = updateManifest(latestManifest, items.map((it) => it.manifest), listRowsAt(targetCorpus));
    const manifestPath = join(targetCorpus, MANIFEST);
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    report.push(`manifest: ${MANIFEST} (${manifest.rows.length} rows)`);

    let records: RecordsUpdateResult | null = null;
    if (preparedRecords !== null) {
      records = commitEtsRecordsUpdate(targetCorpus, preparedRecords, { dropPaths: removedExports });
      report.push(
        `ets-records: recorded ${records.recorded.length} project(s)`
        + `${records.dropped.length ? `, dropped ${records.dropped.length}` : ""} (${records.totalProjects} total in ${ETS_RECORDS_FILE})`,
      );
    }

    const index = buildIndex(targetCorpus, { passwords: indexPasswords, environment: indexKeys });
    mkdirSync(dirname(join(targetCorpus, INDEX_JSON)), { recursive: true });
    writeFileAtomic(join(targetCorpus, INDEX_JSON), JSON.stringify(index, null, 1) + "\n");
    writeFileAtomic(join(targetCorpus, INDEX_MD), renderMarkdown(index));
    const indexSummary: ImportDirResult["index"] = {
      files: index.files.length, notIndexed: index.notIndexed.length, unreadableKeys: index.keys.notRead.length,
    };
    report.push(`capture-index: ${index.files.length} files read, ${index.notIndexed.length} not read -> ${INDEX_MD}, ${INDEX_JSON}`);

    if (allUnexplained.length > 0) {
      report.push(`${allUnexplained.length} unexplained (a difference in explained.json, a verdict in notes.md):`, ...allUnexplained.map((u) => `  ${u}`));
    }
    return {
      plan,
      report,
      wrote: true,
      exit: allUnexplained.length > 0 ? 1 : 0,
      manifestRows: manifest.rows.length,
      records,
      index: indexSummary,
    };
  } finally {
    removeTempDir(stagingDir);
  }
}

const USAGE = "usage: bun run tools/ets-sweep.ts [<application>/<variant>]... [--keep=<dir>] | --rejudge [<application>/<variant>]... [--out <dir> | --in-place] | --import-dir <dir> [--dry-run] [--apps <list>] [--apps-file <path>]";

// Whether `dir` lies in the corpus, as written and with the symlinks of the part of it that exists resolved.
export function inCorpus(dir: string, corpus = corpusUnlistedPath("")): boolean {
  let at = resolve(dir), rest = "";
  while (!existsSync(at)) { rest = join(basename(at), rest); at = dirname(at); }
  return [resolve(dir), join(realpathSync(at), rest)].some((d) => [corpus, realpathSync(corpus)].some((c) => {
    const rel = relative(c, d);
    return !isAbsolute(rel) && rel.split(sep)[0] !== "..";
  }));
}

// Where --rejudge writes: the corpus root with --in-place, else `out` (a new directory under the system's temporary
// directory where none is given), which must lie outside the corpus and be empty.
function rejudgeRoot(out: string | undefined, inPlace: boolean): string {
  if (inPlace) { if (out !== undefined) throw new Error("--out and --in-place exclude each other"); return corpusUnlistedPath(""); }
  if (out === undefined) return mkdtempSync(join(tmpdir(), "ets-sweep-rejudge-"));
  if (inCorpus(out)) throw new Error(`--out ${out} lies in the corpus; write into the corpus only with --in-place`);
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length) throw new Error(`--out ${out} is not empty`);
  return out;
}

export function parseAppFilters(appsArg: string | undefined, appsFile: string | undefined): string[] | undefined {
  if (appsArg === undefined && appsFile === undefined) return undefined;
  const out: string[] = [];
  if (appsArg !== undefined) {
    const raw = appsArg.split(",");
    if (raw.some((s) => !s.trim())) throw new Error(`--apps contains an empty entry: ${JSON.stringify(appsArg)}`);
    for (const s of raw) out.push(s.trim());
  }
  if (appsFile !== undefined) {
    if (!existsSync(appsFile) || !statSync(appsFile).isFile()) throw new Error(`--apps-file ${appsFile} is not a file`);
    const entries = readFileSync(appsFile, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("#"));
    if (entries.length === 0) throw new Error(`--apps-file ${appsFile} names no application or row`);
    out.push(...entries);
  }
  return [...new Set(out)];
}

export type SweepCliMode =
  | { mode: "judge"; ids: string[]; keep?: string }
  | { mode: "rejudge"; ids: string[]; keep?: string; out?: string; inPlace: boolean }
  | { mode: "import"; importDir: string; dryRun: boolean; apps?: string; appsFile?: string };

export function parseSweepArgs(args: readonly string[]): SweepCliMode {
  let out: string | undefined;
  let importDir: string | undefined;
  let apps: string | undefined;
  let appsFile: string | undefined;
  let keep: string | undefined;
  let rejudging = false, inPlace = false, dryRun = false;
  const ids: string[] = [];
  const unknown: string[] = [];

  const takeValue = (flag: string, current: string | undefined, i: number, eqValue: string | undefined): [string, number] => {
    if (current !== undefined) throw new Error(`${flag} is given more than once; ${USAGE}`);
    if (eqValue !== undefined) {
      if (!eqValue) throw new Error(`${flag} takes a value; ${USAGE}`);
      return [eqValue, i];
    }
    const next = args[i + 1];
    if (!next || next.startsWith("--")) throw new Error(`${flag} takes a value; ${USAGE}`);
    return [next, i + 1];
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--rejudge") rejudging = true;
    else if (a === "--in-place") inPlace = true;
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--out" || a.startsWith("--out=")) [out, i] = takeValue("--out", out, i, a.startsWith("--out=") ? a.slice(6) : undefined);
    else if (a === "--import-dir" || a.startsWith("--import-dir=")) [importDir, i] = takeValue("--import-dir", importDir, i, a.startsWith("--import-dir=") ? a.slice(13) : undefined);
    else if (a === "--apps" || a.startsWith("--apps=")) [apps, i] = takeValue("--apps", apps, i, a.startsWith("--apps=") ? a.slice(7) : undefined);
    else if (a === "--apps-file" || a.startsWith("--apps-file=")) [appsFile, i] = takeValue("--apps-file", appsFile, i, a.startsWith("--apps-file=") ? a.slice(12) : undefined);
    else if (a.startsWith("--keep=")) {
      if (keep !== undefined) throw new Error(`--keep is given more than once; ${USAGE}`);
      keep = a.slice(7);
      if (!keep) throw new Error(`--keep takes a directory; ${USAGE}`);
    } else if (a.startsWith("--")) unknown.push(a);
    else ids.push(a);
  }
  if (unknown.length) throw new Error(`unknown option(s): ${unknown.join(" ")}; ${USAGE}`);

  if (importDir !== undefined) {
    if (rejudging || out !== undefined || inPlace || keep !== undefined) {
      throw new Error(`--import-dir cannot be combined with --rejudge, --out, --in-place or --keep; ${USAGE}`);
    }
    if (ids.length > 0) throw new Error(`--import-dir takes no positional row ids (use --apps or --apps-file); ${USAGE}`);
    return { mode: "import", importDir, dryRun, apps, appsFile };
  }
  if (dryRun || apps !== undefined || appsFile !== undefined) {
    throw new Error(`--dry-run, --apps and --apps-file go with --import-dir; ${USAGE}`);
  }
  if (!rejudging && (out !== undefined || inPlace)) throw new Error(`--out and --in-place go with --rejudge; ${USAGE}`);
  return rejudging ? { mode: "rejudge", ids, keep, out, inPlace } : { mode: "judge", ids, keep };
}

async function main(): Promise<number> {
  const cli = parseSweepArgs(process.argv.slice(2));
  if (cli.mode === "import") {
    refuseDotenv(KEYS_ENV);
    const corpus = corpusUnlistedPath("");
    const filter = parseAppFilters(cli.apps, cli.appsFile);
    const res = await importSweepDir({
      importDir: cli.importDir,
      corpusRoot: corpus,
      dryRun: cli.dryRun,
      filter,
    });
    for (const l of res.report) console.log(l);
    return res.exit;
  }

  const keep = cli.keep;
  if (keep !== undefined && inCorpus(keep)) throw new Error(`--keep=${keep} lies in the corpus`);
  const present = listRows();
  const todo = cli.ids.length ? [...new Set(cli.ids)] : present;
  if (todo.length === 0) throw new Error(`no row under ${SWEEP_DIR}`);
  // Before the rows run, so a wrong --out is refused at once.
  const root = cli.mode === "rejudge" ? rejudgeRoot(cli.out, cli.inPlace) : null;
  // What the rows' explained.json hold before the run; each worker reads and checks its row itself.
  const olds = new Map(todo.map((id) => [id, readJson<Explained>(join(rowDir(id), ROW_FILES.explained))]));
  // The rows side by side, as tools/ets-sweep.test.ts judges them; imported here, as the pool's workers import this
  // module.
  const { RowPool } = await import("./ets-sweep-workers.ts");
  const pool = new RowPool();
  let results: ManifestRow[];
  try {
    results = await Promise.all(todo.map(async (id) => {
      const { manifest: m, kept } = await pool.judge(id, { manifest: true, keep: keep !== undefined });
      printRow(id, m!, keep, kept);
      return m!;
    }));
  } finally { pool.close(); }
  const before = readManifest();
  const manifest = updateManifest(before, results, present);
  if (root !== null) {
    const { report, exit } = writeRejudged(root, results, olds, before, manifest);
    for (const l of report) console.log(l);
    return exit;
  }
  writeFileSync(corpusUnlistedPath(MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`manifest: ${MANIFEST} (${manifest.rows.length} rows)`);
  return 0;
}

// A row's verdict and what was recorded beside it, as the tool prints it once the row is judged; with --keep,
// Busforge's capture and the simulator's lines kept under `keep`.
function printRow(id: string, m: ManifestRow, keep: string | undefined, kept: { capture: string; simLines: string[] } | undefined): void {
  console.log(`${id}: ${m.verdict}${m.first ? `: ${m.first}` : ""}`);
  for (const d of m.differences) console.log(`  ${d.difference}\n    cause: ${d.cause ?? "NOT EXPLAINED"}`);
  if (m.reads.onlyEts.length || m.reads.onlyBusforge.length) console.log(`  reads only ETS made: ${list(m.reads.onlyEts)}\n  reads only Busforge made: ${list(m.reads.onlyBusforge)}`);
  if (m.notTaken.ets.length || m.notTaken.busforge.length) console.log(`  not taken by the unit, ETS: ${list(m.notTaken.ets)}\n  not taken by the unit, Busforge: ${list(m.notTaken.busforge)}`);
  for (const x of m.refusalsAfterRestart ?? []) console.log(`  after the restart, refused (comparison whole): ${x.run}: ${x.refusal}`);
  console.log(`  LoadedImage: ${m.loadedImage.state}${"why" in m.loadedImage ? ` (${m.loadedImage.why})` : ""}${"bytes" in m.loadedImage ? `, ${m.loadedImage.bytes} bytes` : ""}`);
  if (keep && kept) {
    const out = join(keep, id);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "busforge.log"), kept.capture);
    writeFileSync(join(out, "busforge.log.sim.txt"), kept.simLines.join("\n") + "\n");
    copyFileSync(join(rowDir(id), ROW_FILES.ets), join(out, "ets.log"));
    console.log(`  kept in ${out}`);
  }
}

if (import.meta.main) {
  try { process.exit(await main()); }
  catch (e) { console.error(`ets-sweep: ${e instanceof Error ? e.message : String(e)}`); process.exit(2); }
}
