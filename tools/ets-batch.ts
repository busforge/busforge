// The bookkeeping of an unattended batch of sweep rows (tools/ets-driver.ts batch): which rows of the catalogue list
// (tools/ets-catalogue.ts) a batch runs, which of them it has finished, where it resumes, what a failure of a row
// means for the batch, and its log. Nothing here touches ETS; the driver does.
//
// A batch writes each row as the driver writes it, under <out>/<application>/<variant>/ (the corpus's row layout,
// outside the corpus until the row is judged), and beside the row's files RESULT_FILE: how the row ended. A row
// with a result is finished and never run again unless asked; a row directory without one is a run that stopped
// in the middle (the batch paused, the bench host slept, the runner was killed): it is moved aside under
// <out>/.interrupted/ and the row runs again from its start. <out>/batch.log holds one line per row with its
// minutes and how it ended, every restart of ETS and every pause, and a heartbeat line every few minutes.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogueList, Row as ListRow } from "./ets-catalogue.ts";

// The catalogue list's format (tools/ets-catalogue.ts writes it; kept here, as that tool imports the driver).
export const CATALOGUE_LIST_FORMAT = "busforge-ets-catalogue-list/1";
export const RESULT_FILE = "batch-result.json";
export const RESULT_FORMAT = "busforge-ets-batch-result/1";
export const BATCH_LOG = "batch.log";
export const VARIANT = "defaults";

// How a row of a batch ended. completed: ETS's download into the simulator ended and the row is written, to be
// judged (tools/ets-sweep.ts); ets-failed: ETS's load task failed, the row written with it; both with any refusal of
// the unit after its restart that leaves the comparison whole named; sim-refused: no unit for the row (no donor of its
// mask, the product's identity does not fit its donor), nothing downloaded, or the unit refused a request of ETS's run
// that leaves the comparison not whole (the row written, ETS's message beside the refusal); driver-refused: the driver
// refused to drive the row for a known, permanent reason (the product's plug-ins need ETS's compatibility mode, which
// does not run under Wine; a hardware's second program is no PEI program), skipped by --rerun-failed; driver-failed:
// the driver could not finish the row, with the reason.
export type RowKind = "completed" | "ets-failed" | "sim-refused" | "driver-refused" | "driver-failed";

// One run of the row: a row runs again after ETS was restarted under it, and for each round of the identity loop.
export interface Attempt { kind: RowKind | "restarted" | "identity"; why?: string; minutes: number; dir?: string }

export interface RowResult {
  format: typeof RESULT_FORMAT;
  application: string; manufacturer: string; mask: string; orderNumber: string;
  kind: RowKind; why?: string;
  // Minutes from the row's start to its end, every attempt counted.
  minutes: number; startedAt: string; endedAt: string;
  attempts: Attempt[];
  // The unit: an own unit's id, or the catalogue unit's donor.
  unit?: string;
  // A full-resolution screenshot of the refusal or failure, a file of the row's directory.
  screenshot?: string;
  // True when the row ended locally before touching ETS (offline ProductStore pre-check or non-PEI second program).
  offline?: true;
  // Set on the row that tripped the batch's cascade circuit breaker: why the batch paused after it.
  paused?: string;
}

// ---- which rows ----

export interface Selection { only?: string[]; from?: string; count?: number }

// The rows of a batch, in the list's order: those `only` names (every one of them must be a row of the list), from
// the row of the application `from` on, at most `count` of them.
export function batchRows(list: Pick<CatalogueList, "rows">, sel: Selection): ListRow[] {
  let rows = list.rows;
  if (sel.only) {
    const want = new Set(sel.only);
    const missing = [...want].filter((a) => !rows.some((r) => r.application === a));
    if (missing.length) throw new Error(`not rows of the list: ${missing.join(", ")}`);
    rows = rows.filter((r) => want.has(r.application));
  }
  if (sel.from !== undefined) {
    const i = rows.findIndex((r) => r.application === sel.from);
    if (i < 0) throw new Error(`${sel.from} is no row of the batch`);
    rows = rows.slice(i);
  }
  return sel.count === undefined ? rows : rows.slice(0, sel.count);
}

// ---- where a batch stands ----

export const rowDirOf = (out: string, application: string) => join(out, application, VARIANT);

export function readResult(dir: string): RowResult | null {
  const f = join(dir, RESULT_FILE);
  if (!existsSync(f)) return null;
  const r = JSON.parse(readFileSync(f, "utf8")) as RowResult;
  const format: unknown = r.format;
  if (format !== RESULT_FORMAT) throw new Error(`${f} is of format ${String(format)}, not ${RESULT_FORMAT}`);
  return r;
}

// What the batch does with each row: run it (no result yet, or a rerun asked for its kind or its application), or
// pass it with the result it has. driver-refused is its own kind, so a rerun of driver-failed passes it (and older
// results that recorded a refusal as driver-failed with `why` "refused: …" too); naming the row or its kind reruns it.
export interface Plan { run: ListRow[]; finished: { row: ListRow; result: RowResult }[] }
export function planBatch(out: string, rows: ListRow[], rerun: { kinds?: RowKind[]; applications?: string[] } = {}): Plan {
  const plan: Plan = { run: [], finished: [] };
  for (const row of rows) {
    const result = readResult(rowDirOf(out, row.application));
    const legacyRefused = result?.kind === "driver-failed" && result.why?.startsWith("refused:");
    const again = result && ((rerun.kinds?.includes(result.kind) && !legacyRefused) || rerun.applications?.includes(row.application));
    if (result && !again) plan.finished.push({ row, result });
    else plan.run.push(row);
  }
  return plan;
}

// A row's result written whole or not at all (a stop while writing leaves no half file to read as finished).
export function writeResult(out: string, r: RowResult): void {
  const dir = rowDirOf(out, r.application), tmp = join(dir, `.${RESULT_FILE}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(r, null, 1)}\n`);
  renameSync(tmp, join(dir, RESULT_FILE));
}

// A run of a row that does not stand (ETS restarted under it, a round of the identity loop) moved from the row's
// directory to <out>/.attempts/<application>/<n>, n the next number free there (an earlier batch's attempts stay).
export function moveAttempt(out: string, application: string): string {
  const base = join(out, ".attempts", application);
  mkdirSync(base, { recursive: true });
  const n = Math.max(0, ...readdirSync(base).filter((f) => /^\d+$/.test(f)).map(Number)) + 1;
  const to = join(base, String(n));
  renameSync(rowDirOf(out, application), to);
  return to;
}

// A row's directory cleared for a run: what an earlier run left there (a run that stopped in the middle, or a
// finished row asked to run again) moved aside under <out>/.interrupted/, never deleted. Returns where it went.
export function clearRowDir(out: string, application: string, stamp: string): string | null {
  const dir = rowDirOf(out, application);
  if (!existsSync(dir) || readdirSync(dir).length === 0) return null;
  const aside = join(out, ".interrupted", `${application}-${stamp}`);
  mkdirSync(join(out, ".interrupted"), { recursive: true });
  renameSync(dir, aside);
  return aside;
}

// ---- what a failure means for the batch ----

// pause: the batch stops and returns early, the row without a result (it runs again on resume): the bench host
// does not answer (asleep), the KNX-ID login lapsed, the online catalogue does not answer, ETS cannot be started or
// brought back (the driver then pauses it: runRow). restart: ETS is gone, shows one of its internal errors, refuses
// to delete a device locked by an active operation, or leaves a non-ETS window open on the display; ETS is restarted
// and the row runs once more. dialog: a dialog the driver does not know (WPF modal or native Win32/Wine popup); the
// row is driver-failed with its screenshot, the dialog closed or ETS restarted. row: the row's own failure,
// driver-failed.
export type FailureClass =
  | { kind: "pause"; reason: "host" | "login" | "catalogue" | "ets"; why: string }
  | { kind: "restart"; reason: "ets-gone" | "ets-internal" | "ets-locked" | "ets-window"; why: string }
  | { kind: "dialog"; why: string }
  | { kind: "row"; why: string };

// The driver's messages that name a dialog it did not expect, with the dialog's text after the colon.
export const UNKNOWN_DIALOG = "ETS shows a dialog the driver does not know";

// ssh's own failures (spawnSync's and ssh's messages): the bench host is down, asleep or off the network.
// A connection dropped in the middle of a command (the host suspending or rebooting) says so in ssh's own words too.
const HOST_DOWN = /spawnSync ssh (?:ETIMEDOUT|ENOENT)|ssh: connect to host .* (?:Operation timed out|Host is down|No route to host|Connection refused|Network is unreachable)|ssh: Could not resolve hostname|Connection (?:timed out|closed by remote host) during banner exchange|kex_exchange_identification|Connection to \S+ closed by remote host|client_loop: send disconnect|Broken pipe|Connection reset by peer/;
// A login ETS asks for: its KNX ID (the online catalogue's account, logged in by a QR code on Thorben's phone).
const LOGIN = /KNX[ -]?ID|Anmeld|QR[ -]?Code|\bLogin\b|einloggen/i;
// The online catalogue that does not answer or refuses (OCR reads "fehlgeschlagen" as "fehigeschlagen").
const CATALOGUE = /Online-Katalog|Produktdownload|WebException|Katalog.{0,40}(?:nicht erreichbar|Verbindung)/i;
// ETS's internal errors: an exception's text in a dialog ("Die Sammlung wurde geändert", .NET's "Collection was
// modified"), or ETS's own error report.
const ETS_INTERNAL = /Sammlung wurde ge|Collection was modified|Exception|unerwartete[nr]? Fehler|Ein Fehler ist aufgetreten|Fehlerbericht|Unhandled/i;
const ETS_GONE = /^ETS's window is gone/;
const ETS_LOCKED = /^ETS refuses to delete .*locked by an active operation/;
const ETS_FOREIGN_WINDOW = /^a non-ETS window stays open on the display:/;
// ETS that cannot be started, is not this driver's, or runs in compatibility mode (ETS6C.exe): nothing a row can change.
const ETS_UNAVAILABLE = /ETS did not start:|ETS needs a restart|an ETS this driver did not start|another Xvfb serves|ETS not recovered|compatibility mode \(ETS6C\.exe\)/;

// The OCR text carried after the prefix of a dialog failure message, without splitting on colons inside a native
// window's title (`window "Vendor: Notice"`). Anchored at the start so wrapper failures (`ETS not recovered: ... (after:
// ETS shows a dialog ...)`) still fall through to `ETS_UNAVAILABLE`.
function extractDialogText(why: string): string | null {
  if (why.startsWith(UNKNOWN_DIALOG)) {
    const m = why.match(/^ETS shows a dialog the driver does not know \((?:before "[^"]*"(?:, window "[^"]*")?|[^()]*)\):\s*([\s\S]*)$/);
    if (m) return m[1];
  }
  return why.startsWith(UNKNOWN_DIALOG) || /^ETS shows a dialog/.test(why) ? why.replace(/^[^:]*:\s*/, "") : null;
}

// What a failure of a row means for the batch, from the driver's message.
export function classifyFailure(why: string): FailureClass {
  // ETS gone under a step, whatever the step met then (a dialog's text among it).
  if (ETS_GONE.test(why)) return { kind: "restart", reason: "ets-gone", why };
  if (ETS_LOCKED.test(why)) return { kind: "restart", reason: "ets-locked", why };
  if (ETS_FOREIGN_WINDOW.test(why)) return { kind: "restart", reason: "ets-window", why };
  // Check anchored dialog messages before HOST_DOWN / ETS_UNAVAILABLE so an untrusted native window title or OCR text
  // (e.g. `window "Vendor: Connection reset by peer"`) cannot falsely pause the batch.
  const dialog = extractDialogText(why);
  if (dialog !== null) {
    if (LOGIN.test(dialog)) return { kind: "pause", reason: "login", why };
    if (CATALOGUE.test(dialog)) return { kind: "pause", reason: "catalogue", why };
    if (ETS_INTERNAL.test(dialog)) return { kind: "restart", reason: "ets-internal", why };
    return { kind: "dialog", why };
  }
  if (HOST_DOWN.test(why)) return { kind: "pause", reason: "host", why };
  if (ETS_UNAVAILABLE.test(why)) return { kind: "pause", reason: "ets", why };
  return { kind: "row", why };
}

// ---- cascade circuit breaker ----

// Consecutive driver-failed rows without intervening ETS progress that pause an unattended batch early:
// 3 rows failing with the same normalized driver message, or 5 rows failing for any driver reason in a row.
export const CASCADE_SAME_LIMIT = 3;
export const CASCADE_ANY_LIMIT = 5;

const LOG_REASON_LIMIT = 300;
export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

// Per-run streak state (never persisted across resumes: each runBatch invocation starts at INITIAL_CASCADE).
export interface CascadeState {
  consecutiveFailed: number;
  consecutiveSame: number;
  lastSignature?: string;
  applications: string[];
}

export interface CascadeTrip {
  kind: "same" | "any";
  count: number;
  signature: string;
  applications: string[];
  why: string;
}

export const INITIAL_CASCADE: CascadeState = { consecutiveFailed: 0, consecutiveSame: 0, applications: [] };

// Normalize transient per-row details out of a driver-failed message so a cascade across consecutive rows (different
// line-1.1 individual addresses, KNX ids, or absolute row paths) maps to the same failure signature.
export function normalizeFailureWhy(why: string | undefined): string {
  const collapsed = oneLine(why ?? "");
  if (!collapsed) return "(no reason)";
  return collapsed
    // Quoted Windows or Unix absolute paths (may contain spaces or parentheses), leaving URLs (://) alone.
    .replace(/"(?:[A-Za-z]:\\|\/(?!\/))[^"\r\n]+"/g, '"<path>"')
    .replace(/'(?:[A-Za-z]:\\|\/(?!\/))[^'\r\n]+'/g, "'<path>'")
    // Unquoted Windows or Unix absolute paths, leaving URLs (://) and relative slash tokens (0/78, TB/U1) alone.
    .replace(/(?:^|(?<=[\s(:=]))[A-Za-z]:\\[^\s"',;:()[\]{}]+/g, "<path>")
    .replace(/(?:^|(?<=[\s(:=]))\/(?!\/)[^\s"',;:()[\]{}]+/g, "<path>")
    // KNX application ids, other manufacturer-prefixed KNX ids (hardware/product refs, which may contain dots,
    // non-hex order tokens, and -O/_HP suffixes), and standalone manufacturer ids.
    .replace(/\bM-[0-9A-F]{4}_A-[0-9A-F]{4}-[0-9A-F]{2}-[0-9A-F]{4}(?:-O[0-9A-F]+)?(?:_[A-Z0-9-]+)*\b/g, "<app>")
    .replace(/\bM-[0-9A-F]{4}_[A-Z]-[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\b/g, "<id>")
    .replace(/\bM-[0-9A-F]{4}\b/g, "<mfr>")
    // Line-1.1 KNX individual addresses (all batch rows place devices on line 1.1), leaving 2-part line labels
    // ("line 1.1"), IPv4 addresses, URL path segments (/plugin/1.1.101), and version strings (version 1.1.21, 6.4.1, 1.2.3) alone.
    .replace(/(?<!\b(?:version|ver\.?|rev\.?|build|release|ets)[:\s]+)(?<![./\w-])1\.1\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!(?:\.\w|[/\w-]))/gi, "<ia>");
}

// Pure transition of the batch cascade circuit breaker after one finished row. Any ETS-driven outcome other than
// driver-failed (completed, ets-failed, sim-refused, driver-refused) counts as progress and resets the counters.
// Offline refusals (which never touched ETS) are neutral: they neither trip the breaker nor mask a wedged ETS.
export function stepCascade(
  state: CascadeState,
  row: { kind: RowKind; why?: string; application?: string; attempts?: readonly Attempt[]; offline?: boolean },
): { state: CascadeState; trip: CascadeTrip | null } {
  switch (row.kind) {
    case "completed":
    case "ets-failed":
    case "sim-refused":
    case "driver-refused":
      return { state: row.offline ? state : INITIAL_CASCADE, trip: null };
    case "driver-failed": {
      // Use the final driver-failed attempt's own message where present, so varying simulator-refusal notes appended
      // to RowResult.why by batchRow do not hide identical driver failures across consecutive rows.
      const last = row.attempts?.at(-1);
      const rawWhy = last?.kind === "driver-failed" && last.why !== undefined ? last.why : row.why;
      const signature = normalizeFailureWhy(rawWhy);
      const consecutiveFailed = state.consecutiveFailed + 1;
      const consecutiveSame = state.lastSignature === signature ? state.consecutiveSame + 1 : 1;
      const applications = row.application ? [...state.applications, row.application] : [...state.applications];
      const next: CascadeState = { consecutiveFailed, consecutiveSame, lastSignature: signature, applications };
      const shown = signature.slice(0, LOG_REASON_LIMIT);
      if (consecutiveSame >= CASCADE_SAME_LIMIT) {
        const affected = applications.slice(-consecutiveSame);
        const list = affected.length ? ` (${affected.join(", ")})` : "";
        return {
          state: next,
          trip: { kind: "same", count: consecutiveSame, signature, applications: affected, why: `${consecutiveSame} consecutive driver-failed rows with the same failure${list}: ${shown}` },
        };
      }
      if (consecutiveFailed >= CASCADE_ANY_LIMIT) {
        const list = applications.length ? ` (${applications.join(", ")})` : "";
        return {
          state: next,
          trip: { kind: "any", count: consecutiveFailed, signature, applications, why: `${consecutiveFailed} consecutive driver-failed rows without progress${list} (last: ${shown})` },
        };
      }
      return { state: next, trip: null };
    }
  }
}

// ---- the batch's log ----

const minutes = (m: number) => `${m.toFixed(1)} min`;
export const logLine = (at: Date, text: string) => `${at.toISOString()} ${text}\n`;
export const rowLine = (n: number, total: number, r: RowResult) =>
  `row ${n}/${total} ${r.application} ${r.manufacturer} ${r.mask}: ${r.kind} ${minutes(r.minutes)}${r.attempts.length > 1 ? ` (${r.attempts.length} attempts)` : ""}${r.why ? `: ${oneLine(r.why).slice(0, LOG_REASON_LIMIT)}` : ""}`;
export const heartbeatLine = (n: number, total: number, application: string, step: string, rowMinutes: number) =>
  `heartbeat row ${n}/${total} ${application} at "${step}" for ${minutes(rowMinutes)}`;

export function appendLog(out: string, text: string, at = new Date()): void {
  appendFileSync(join(out, BATCH_LOG), logLine(at, text));
}

// The rows of a batch log: the last line of each row (a row run again counts once, as it ended last).
export interface LoggedRow { application: string; kind: RowKind; minutes: number; attempts: number }
export function loggedRows(log: string): LoggedRow[] {
  const out = new Map<string, LoggedRow>();
  for (const l of log.split("\n")) {
    const m = l.match(/^\S+ row \d+\/\d+ (\S+) \S+ \S+: (completed|ets-failed|sim-refused|driver-refused|driver-failed) ([\d.]+) min(?: \((\d+) attempts\))?/);
    if (m) { out.delete(m[1]); out.set(m[1], { application: m[1], kind: m[2] as RowKind, minutes: Number(m[3]), attempts: m[4] ? Number(m[4]) : 1 }); }
  }
  return [...out.values()];
}

// Counts and minutes per kind, as a batch ends.
export function summary(rows: LoggedRow[]): string {
  const by = Object.groupBy(rows, (r) => r.kind);
  const parts = Object.entries(by).map(([k, rs]) => `${k} ${rs!.length} (${minutes(rs!.reduce((a, r) => a + r.minutes, 0) / rs!.length)} each)`);
  return `${rows.length} rows: ${parts.join(", ")}`;
}
