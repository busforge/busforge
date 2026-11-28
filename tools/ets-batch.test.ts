import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { batchRows, CASCADE_ANY_LIMIT, CASCADE_SAME_LIMIT, classifyFailure, clearRowDir, heartbeatLine, INITIAL_CASCADE, loggedRows, logLine, moveAttempt, normalizeFailureWhy, planBatch, readResult, RESULT_FILE, RESULT_FORMAT, rowDirOf, rowLine, stepCascade, summary, UNKNOWN_DIALOG, writeResult, type FailureClass, type RowKind, type RowResult } from "./ets-batch.ts";
import type { Row } from "./ets-catalogue.ts";
import { tempDir } from "./test-temp.ts";

const row = (application: string, manufacturer = application.slice(0, 6)): Row => ({
  application, manufacturer, manufacturerName: manufacturer, mask: "07B0", version: "1.1", name: application, orderNumber: `ON ${application}`, orderNumbers: [`ON ${application}`], catalogueEntries: 1,
});
const list = { rows: ["M-0001_A-0001-11-AAAA", "M-0002_A-0002-11-BBBB", "M-0003_A-0003-11-CCCC", "M-0004_A-0004-11-DDDD", "M-0005_A-0005-11-EEEE"].map((a) => row(a)) };
const ids = (rows: Row[]) => rows.map((r) => r.application.slice(0, 6));

const named = (f: FailureClass) => `${f.kind}${"reason" in f ? ` ${f.reason}` : ""}`;

const result = (application: string, kind: RowKind): RowResult => ({
  format: RESULT_FORMAT, application, manufacturer: application.slice(0, 6), mask: "07B0", orderNumber: `ON ${application}`, kind,
  minutes: 4.2, startedAt: "2026-11-25T12:00:00.000Z", endedAt: "2026-11-25T12:04:12.000Z", attempts: [{ kind, minutes: 4.2 }],
});
const finish = (out: string, application: string, kind: RowKind) => {
  mkdirSync(rowDirOf(out, application), { recursive: true });
  writeFileSync(join(rowDirOf(out, application), RESULT_FILE), JSON.stringify(result(application, kind)));
};

test("a batch's rows: the list's order, those named, from a row on, a count of them", () => {
  expect(ids(batchRows(list, {}))).toEqual(["M-0001", "M-0002", "M-0003", "M-0004", "M-0005"]);
  // Named in another order, run in the list's.
  expect(ids(batchRows(list, { only: ["M-0004_A-0004-11-DDDD", "M-0002_A-0002-11-BBBB"] }))).toEqual(["M-0002", "M-0004"]);
  expect(ids(batchRows(list, { from: "M-0003_A-0003-11-CCCC", count: 2 }))).toEqual(["M-0003", "M-0004"]);
  expect(() => batchRows(list, { only: ["M-0009_A-0009-11-9999"] })).toThrow("not rows of the list: M-0009_A-0009-11-9999");
  expect(() => batchRows(list, { only: ["M-0002_A-0002-11-BBBB"], from: "M-0001_A-0001-11-AAAA" })).toThrow("is no row of the batch");
});

test("a batch resumes at the first row without a result and passes the finished ones", () => {
  const out = tempDir("ets-batch");
  const rows = batchRows(list, {});
  finish(out, "M-0001_A-0001-11-AAAA", "completed");
  finish(out, "M-0002_A-0002-11-BBBB", "driver-failed");
  // A run that stopped in the middle of row 3: its directory without a result.
  mkdirSync(rowDirOf(out, "M-0003_A-0003-11-CCCC"), { recursive: true });
  writeFileSync(join(rowDirOf(out, "M-0003_A-0003-11-CCCC"), "ets6.log.txt"), "the row's start\n");
  finish(out, "M-0004_A-0004-11-DDDD", "sim-refused");
  const plan = planBatch(out, rows);
  expect(ids(plan.run)).toEqual(["M-0003", "M-0005"]);
  expect(plan.finished.map((f) => `${f.row.application.slice(0, 6)} ${f.result.kind}`)).toEqual(["M-0001 completed", "M-0002 driver-failed", "M-0004 sim-refused"]);
  // Asked: the driver-failed rows again, and one named row.
  expect(ids(planBatch(out, rows, { kinds: ["driver-failed"] }).run)).toEqual(["M-0002", "M-0003", "M-0005"]);
  // A driver-refused row is its own kind: --rerun-failed (driver-failed) passes it; naming the row or its kind reruns it.
  writeFileSync(join(rowDirOf(out, "M-0002_A-0002-11-BBBB"), RESULT_FILE), JSON.stringify({ ...result("M-0002_A-0002-11-BBBB", "driver-refused"), why: "the product's plug-ins need ETS's compatibility mode (ETS asks to restart in it after the insert); the driver runs ETS in its normal mode" }));
  expect(ids(planBatch(out, rows, { kinds: ["driver-failed"] }).run)).toEqual(["M-0003", "M-0005"]);
  expect(ids(planBatch(out, rows, { kinds: ["driver-refused"] }).run)).toEqual(["M-0002", "M-0003", "M-0005"]);
  expect(ids(planBatch(out, rows, { kinds: ["driver-failed"], applications: ["M-0002_A-0002-11-BBBB"] }).run)).toEqual(["M-0002", "M-0003", "M-0005"]);
  // An older batch result that recorded a refusal as driver-failed with `why` "refused: …" stays skipped by --rerun-failed too.
  writeFileSync(join(rowDirOf(out, "M-0002_A-0002-11-BBBB"), RESULT_FILE), JSON.stringify({ ...result("M-0002_A-0002-11-BBBB", "driver-failed"), why: "refused: the product's plug-ins need ETS's compatibility mode" }));
  expect(ids(planBatch(out, rows, { kinds: ["driver-failed"] }).run)).toEqual(["M-0003", "M-0005"]);
  expect(ids(planBatch(out, rows, { kinds: ["driver-failed"], applications: ["M-0002_A-0002-11-BBBB"] }).run)).toEqual(["M-0002", "M-0003", "M-0005"]);
  expect(ids(planBatch(out, rows, { applications: ["M-0001_A-0001-11-AAAA"] }).run)).toEqual(["M-0001", "M-0003", "M-0005"]);
  // The stopped row's directory moved aside before it runs again, never deleted; an empty or missing one stays.
  const aside = clearRowDir(out, "M-0003_A-0003-11-CCCC", "t1");
  expect(aside).toBe(join(out, ".interrupted", "M-0003_A-0003-11-CCCC-t1"));
  expect(readdirSync(aside!)).toEqual(["ets6.log.txt"]);
  expect(existsSync(rowDirOf(out, "M-0003_A-0003-11-CCCC"))).toBe(false);
  expect(clearRowDir(out, "M-0005_A-0005-11-EEEE", "t1")).toBeNull();
  // A result of another format is refused, not taken as finished or as missing.
  writeFileSync(join(rowDirOf(out, "M-0004_A-0004-11-DDDD"), RESULT_FILE), JSON.stringify({ ...result("M-0004_A-0004-11-DDDD", "completed"), format: "busforge-ets-batch-result/0" }));
  expect(() => planBatch(out, rows)).toThrow("is of format busforge-ets-batch-result/0");
});

test("a row's attempts kept under the next free number, an earlier batch's too; its result written whole", () => {
  const out = tempDir("ets-batch-attempts");
  const app = "M-0002_A-0002-11-BBBB";
  const run = (text: string) => { mkdirSync(rowDirOf(out, app), { recursive: true }); writeFileSync(join(rowDirOf(out, app), "ets6.log.txt"), text); };
  run("first");
  expect(moveAttempt(out, app)).toBe(join(out, ".attempts", app, "1"));
  // A batch paused after that attempt, resumed: its next attempt does not land on the first one's.
  run("second");
  expect(moveAttempt(out, app)).toBe(join(out, ".attempts", app, "2"));
  expect(readdirSync(join(out, ".attempts", app)).sort()).toEqual(["1", "2"]);
  run("third");
  writeResult(out, result(app, "completed"));
  expect(readResult(rowDirOf(out, app))?.kind).toBe("completed");
  expect(readdirSync(rowDirOf(out, app)).sort()).toEqual([RESULT_FILE, "ets6.log.txt"]);
});

// The driver's messages: as recorded in batch logs and row directories on the bench host and in the logs of the
// catalogue download (tools/ets-driver.ts catalogue-download), whose bench host went to sleep; and as
// the driver composes them from such (ETS gone wrapped around what a step met, a failed recovery).
test("a failure's class from the driver's recorded messages", () => {
  const c = (why: string) => named(classifyFailure(why));
  // The bench host asleep: spawnSync's timeout of the ssh call, ssh's own message.
  expect(c("the driver broke off: spawnSync ssh ETIMEDOUT")).toBe("pause host");
  expect(c("the driver broke off: on tf@192.168.1.231 (255): ssh: connect to host 192.168.1.231 port 22: Operation timed out\nbash -s")).toBe("pause host");
  expect(c("the driver broke off: on tf@192.168.1.231 (255): ssh: connect to host 192.168.1.231 port 22: Host is down")).toBe("pause host");
  // The online catalogue refusing a product download (OCR reads "fehigeschlagen").
  expect(c("ETS shows a dialog after the insert: 4 Online-Katalog-Download fehigeschlagen UGW Triple-XT Profinet/LON Der Produktdownload aus dem Online-Katalog ist fehlgeschlagen. Bitte tiberp")).toBe("pause catalogue");
  // ETS killed under the row (--inject-kill), and ETS gone while a step failed on what it met.
  expect(c("ETS's window is gone (before \"insert\")")).toBe("restart ets-gone");
  expect(c("ETS's window is gone: the catalogue's insert target is not line 1.1")).toBe("restart ets-gone");
  // ETS refusing to delete a device locked by a stuck download, or a lingering non-ETS window at row start, triggers a clean ETS restart and retry of the row.
  expect(c("ETS refuses to delete line 1.1's device (locked by an active operation): Validierung fehlgeschlagen")).toBe("restart ets-locked");
  expect(c("a non-ETS window stays open on the display: Hinweis")).toBe("restart ets-window");
  // Untrusted native Win32 window titles (with colons or host/ETS keywords) do not hijack dialog classification.
  expect(c(`${UNKNOWN_DIALOG} (before "the download's end", window "Hersteller: Login fehlgeschlagen"): OK`)).toBe("dialog");
  expect(c(`${UNKNOWN_DIALOG} (before "the download's end", window "Vendor: Connection reset by peer"): OK`)).toBe("dialog");
  expect(c(`${UNKNOWN_DIALOG} (before "the download's end", window "Vendor: ETS needs a restart"): OK`)).toBe("dialog");
  expect(c(`${UNKNOWN_DIALOG} (before "the download's end", window "Hersteller: Hinweis"): Bitte mit KNX ID anmelden`)).toBe("pause login");
  // Recovery failure wrapping an unknown dialog still pauses as ETS unavailable.
  expect(c(`ETS not recovered: a non-ETS window survived ETS restart (after: ${UNKNOWN_DIALOG} (before "the download's end", window "Hinweis"): OK)`)).toBe("pause ets");
  // A dialog the driver does not know: ETS's project details, opened under a row (--inject-dialog).
  expect(c(`${UNKNOWN_DIALOG} (before "insert"): 4 Busforge Sweep @ Details > © Historie > Beschreibung ++ Projekt-Eintrag hinzufiigen Zuletzt geandert Geschatzte ProjektgréRe 11/25/2026 2:12:14 PM P Projektverfolgung 10 Eintrage Vv 552,99 KB = G`)).toBe("dialog");
  // ETS's compatibility warning that did not close on Escape stays a driver failure of the row.
  expect(c("ETS's compatibility warning stays open after Escape")).toBe("row");
  // ETS gone while a step read a dialog: ETS gone, not the dialog.
  expect(c("ETS's window is gone: ETS shows a dialog after the insert: Kompatibilitatswarnung Das Gerat enthalt Plug-Ins")).toBe("restart ets-gone");
  // ETS that cannot be brought back, or is not this driver's, or runs in compatibility mode: no row could run.
  expect(c("ETS not recovered: ETS did not start: no ETS6 process in its prefix after the launcher (after: ETS's window is gone)")).toBe("pause ets");
  expect(c("an ETS this driver did not start runs on the bench host")).toBe("pause ets");
  expect(c("ETS started in its compatibility mode (ETS6C.exe); the driver runs ETS in its normal mode only")).toBe("pause ets");
  // ETS that does not start the download is the row's (recorded: a download plug-in's compatibility warning held it).
  expect(c("ETS did not start the application download of 1.1.201 within 30 s of its shortcut")).toBe("row");
  // A row's own failure.
  expect(c("no catalogue row with order number GW90883 runs M-0019_A-5222-12-B809-O00C9 (read: Gws308s3 $5222 1.2 B809)")).toBe("row");
  expect(c("the catalogue lists more rows for order number 1 than its grid shows at once")).toBe("row");
});

// Dialog texts no run has shown yet, in the forms ETS gives them: each is a class the runner acts on, so each is
// pinned by its words alone.
test("a dialog's class from the words that name it", () => {
  const c = (dialog: string) => named(classifyFailure(`${UNKNOWN_DIALOG} (before "insert"): ${dialog}`));
  expect(c("Anmelden Melden Sie sich mit Ihrer KNX ID an")).toBe("pause login");
  expect(c("Scannen Sie den QR-Code")).toBe("pause login");
  expect(c("Fehler Die Sammlung wurde geändert. Der Enumerationsvorgang kann möglicherweise nicht ausgeführt werden.")).toBe("restart ets-internal");
  expect(c("System.ArgumentOutOfRangeException: Index and length must refer to a location within the string.")).toBe("restart ets-internal");
  expect(c("Projektpasswort setzen")).toBe("dialog");
  // ssh's words for a connection dropped in the middle of a command (the host suspending): the host, not the row.
  for (const drop of ["Connection to 192.168.1.231 closed by remote host.", "client_loop: send disconnect: Broken pipe", "Read from remote host 192.168.1.231: Connection reset by peer"]) {
    expect(named(classifyFailure(`the driver broke off: on tf@192.168.1.231 (255): ${drop}`))).toBe("pause host");
  }
});

test("the batch log: a line per row with its minutes and kind, the last of a row counted", () => {
  const at = new Date("2026-11-25T12:00:00.000Z");
  const r = { ...result("M-0002_A-0002-11-BBBB", "driver-failed"), why: "ETS's window is gone: x\n y", attempts: [{ kind: "restarted" as const, minutes: 2 }, { kind: "driver-failed" as const, minutes: 2.2 }] };
  const refused = { ...result("M-0004_A-0004-11-DDDD", "driver-refused"), why: "the product's plug-ins need ETS's compatibility mode (ETS asks to restart in it after the insert); the driver runs ETS in its normal mode" };
  const log = [
    logLine(at, "batch of 4 rows of list.json: 0 with a result, 4 to run"),
    logLine(at, rowLine(1, 4, result("M-0001_A-0001-11-AAAA", "completed"))),
    logLine(at, heartbeatLine(2, 4, "M-0002_A-0002-11-BBBB", "insert", 3.04)),
    logLine(at, rowLine(2, 4, r)),
    logLine(at, rowLine(3, 4, result("M-0003_A-0003-11-CCCC", "sim-refused"))),
    logLine(at, rowLine(4, 4, refused)),
    // Row 2 run again (--rerun-failed): its last line counts.
    logLine(at, rowLine(2, 4, result("M-0002_A-0002-11-BBBB", "completed"))),
  ].join("");
  expect(log.split("\n")[2]).toBe('2026-11-25T12:00:00.000Z heartbeat row 2/4 M-0002_A-0002-11-BBBB at "insert" for 3.0 min');
  expect(log.split("\n")[3]).toBe("2026-11-25T12:00:00.000Z row 2/4 M-0002_A-0002-11-BBBB M-0002 07B0: driver-failed 4.2 min (2 attempts): ETS's window is gone: x y");
  expect(log.split("\n")[5]).toBe("2026-11-25T12:00:00.000Z row 4/4 M-0004_A-0004-11-DDDD M-0004 07B0: driver-refused 4.2 min: the product's plug-ins need ETS's compatibility mode (ETS asks to restart in it after the insert); the driver runs ETS in its normal mode");
  expect(loggedRows(log)).toEqual([
    { application: "M-0001_A-0001-11-AAAA", kind: "completed", minutes: 4.2, attempts: 1 },
    { application: "M-0003_A-0003-11-CCCC", kind: "sim-refused", minutes: 4.2, attempts: 1 },
    { application: "M-0004_A-0004-11-DDDD", kind: "driver-refused", minutes: 4.2, attempts: 1 },
    { application: "M-0002_A-0002-11-BBBB", kind: "completed", minutes: 4.2, attempts: 1 },
  ]);
  expect(summary(loggedRows(log))).toBe("4 rows: completed 2 (4.2 min each), sim-refused 1 (4.2 min each), driver-refused 1 (4.2 min each)");
});

test("normalizeFailureWhy strips per-row line-1.1 addresses, KNX ids and absolute paths while preserving line labels, IPv4, URLs, versions and relative slash tokens", () => {
  // Exact Batch-2 cascade message: 2-part line label stays intact.
  expect(normalizeFailureWhy("the device list of line 1.1 shows no header")).toBe("the device list of line 1.1 shows no header");
  // Line-1.1 individual addresses normalize to <ia>, including sentence-final punctuation.
  expect(normalizeFailureWhy("ETS did not start the application download of 1.1.201 within 30 s of its shortcut"))
    .toBe(normalizeFailureWhy("ETS did not start the application download of 1.1.55 within 30 s of its shortcut"));
  expect(normalizeFailureWhy("ETS's export holds no device 1.1.42.")).toBe("ETS's export holds no device <ia>.");
  // IPv4 addresses, URL paths with 1.1.x segments, and version strings (including 1.1.x) stay intact.
  expect(normalizeFailureWhy("http://127.0.0.1:3701/plugin/1.1.101 on 192.168.1.231 and 10.0.0.1 (v1.2.3, ETS 6.4.1)"))
    .toBe("http://127.0.0.1:3701/plugin/1.1.101 on 192.168.1.231 and 10.0.0.1 (v1.2.3, ETS 6.4.1)");
  expect(normalizeFailureWhy("plugin failed on version 1.2.3")).not.toBe(normalizeFailureWhy("plugin failed on version 1.2.4"));
  expect(normalizeFailureWhy("plugin version 1.1.21 failed")).not.toBe(normalizeFailureWhy("plugin version 1.1.22 failed"));
  expect(normalizeFailureWhy("plugin Version: 1.1.21 failed")).not.toBe(normalizeFailureWhy("plugin Version: 1.1.22 failed"));
  expect(normalizeFailureWhy("GET http://example/plugin/1.1.101")).not.toBe(normalizeFailureWhy("GET http://example/plugin/1.1.102"));
  // Relative slash tokens stay intact, while quoted (including spaces/parens) and unquoted absolute paths normalize to <path>.
  expect(normalizeFailureWhy("open '/tmp/batch-2/M-0001_A-0001-11-AAAA/defaults/export.knxproj' for TB/U1 prop 0/78 Profinet/LON"))
    .toBe("open '<path>' for TB/U1 prop 0/78 Profinet/LON");
  expect(normalizeFailureWhy('open "/tmp/ETS (row one)/export.knxproj" and "C:\\Program Files (x86)\\ETS6\\ETS6N.exe"'))
    .toBe('open "<path>" and "<path>"');
  expect(normalizeFailureWhy("failed at Z:\\home\\tf\\ets\\sweep-driver\\export\\M-0001_A-0001-11-AAAA.knxproj"))
    .toBe("failed at <path>");
  // KNX application, hardware/product (including dots, non-hex order tokens, -O/_HP suffixes), and manufacturer ids normalize out; whitespace collapses.
  expect(normalizeFailureWhy("row M-0008_A-0004-62-8649-O007C (M-0008_H-2089.2000-1_HP-0004-62-8649-O007C):\n  still holds M-0051"))
    .toBe(normalizeFailureWhy("row M-0083_A-0137-20-7EB2 (M-0083_H-AKK.2D1616.2E03-1_HP-0137-20-7EB2): still holds M-0002"));
  expect(normalizeFailureWhy("   \n\t ")).toBe("(no reason)");
  expect(normalizeFailureWhy(undefined)).toBe("(no reason)");
});

test("stepCascade trips on 3 identical normalized driver-failed rows, resets on ETS progress, stays neutral on offline refusals, and caps arbitrary streaks at 5", () => {
  expect([CASCADE_SAME_LIMIT, CASCADE_ANY_LIMIT]).toEqual([3, 5]);
  const feed = (rows: Parameters<typeof stepCascade>[1][]) => {
    let state = INITIAL_CASCADE;
    return rows.map((r) => {
      const next = stepCascade(state, r);
      state = next.state;
      return next;
    });
  };

  // 3 consecutive driver-failed rows whose messages differ only by IA / path trip on the 3rd, naming affected apps.
  const sameRun = feed([
    { application: "M-0001_A-0001-11-AAAA", kind: "driver-failed", why: "ETS did not end the download of 1.1.20 within 300 s (in /tmp/b/M-0001_A-0001-11-AAAA/defaults)" },
    { application: "M-0002_A-0002-11-BBBB", kind: "driver-failed", why: "ETS did not end the download of 1.1.21 within 300 s (in /tmp/b/M-0002_A-0002-11-BBBB/defaults)" },
    { application: "M-0003_A-0003-11-CCCC", kind: "driver-failed", why: "ETS did not end the download of 1.1.22 within 300 s (in /tmp/b/M-0003_A-0003-11-CCCC/defaults)" },
  ]);
  expect(sameRun.map((x) => x.trip?.kind ?? null)).toEqual([null, null, "same"]);
  expect(sameRun[2].trip).toEqual({
    kind: "same",
    count: 3,
    signature: "ETS did not end the download of <ia> within 300 s (in <path>)",
    applications: ["M-0001_A-0001-11-AAAA", "M-0002_A-0002-11-BBBB", "M-0003_A-0003-11-CCCC"],
    why: "3 consecutive driver-failed rows with the same failure (M-0001_A-0001-11-AAAA, M-0002_A-0002-11-BBBB, M-0003_A-0003-11-CCCC): ETS did not end the download of <ia> within 300 s (in <path>)",
  });

  // Varying simulator-refusal notes appended to RowResult.why by batchRow do not hide identical driver failures in attempts.
  const withSimSuffix = feed([
    {
      kind: "driver-failed",
      why: "ETS did not end the download of 1.1.20 within 300 s; the simulator refused 1: A_PropertyValue_Write 3/5",
      attempts: [{ kind: "driver-failed", why: "ETS did not end the download of 1.1.20 within 300 s", minutes: 5 }],
    },
    {
      kind: "driver-failed",
      why: "ETS did not end the download of 1.1.21 within 300 s; the simulator refused 2: A_PropertyValue_Write 4/27",
      attempts: [{ kind: "driver-failed", why: "ETS did not end the download of 1.1.21 within 300 s", minutes: 5 }],
    },
    {
      kind: "driver-failed",
      why: "ETS did not end the download of 1.1.22 within 300 s; the simulator refused 3: A_Memory_Write 0x1000",
      attempts: [{ kind: "driver-failed", why: "ETS did not end the download of 1.1.22 within 300 s", minutes: 5 }],
    },
  ]);
  expect(withSimSuffix.map((x) => x.trip?.kind ?? null)).toEqual([null, null, "same"]);

  // Every ETS-driven non-driver-failed kind counts as progress and resets both counters.
  for (const progress of [
    { kind: "completed" as const },
    { kind: "ets-failed" as const, why: "load task failed" },
    { kind: "sim-refused" as const, why: "no donor for MV-0705" },
    { kind: "sim-refused" as const, why: "no product unit: LdCtrlCompareMem" },
    { kind: "driver-refused" as const, why: "the product's plug-ins need ETS's compatibility mode" },
  ]) {
    const out = feed([
      { kind: "driver-failed", why: "the device list of line 1.1 shows no header" },
      { kind: "driver-failed", why: "the device list of line 1.1 shows no header" },
      progress,
      { kind: "driver-failed", why: "the device list of line 1.1 shows no header" },
      { kind: "driver-failed", why: "the device list of line 1.1 shows no header" },
    ]);
    expect(out.every((x) => x.trip === null)).toBe(true);
    expect(out[2].state).toEqual(INITIAL_CASCADE);
    expect(out[4].state.consecutiveFailed).toBe(2);
    expect(out[4].state.consecutiveSame).toBe(2);
  }

  // Offline refusals (which never touched ETS) neither trip the breaker nor reset an active ETS failure streak.
  const offlineMasked = feed([
    { application: "M-0001_A-0001-11-AAAA", kind: "driver-failed", why: "the device list of line 1.1 shows no header" },
    { application: "M-0002_A-0002-11-BBBB", kind: "sim-refused", why: "no donor for MV-0705", offline: true },
    { application: "M-0003_A-0003-11-CCCC", kind: "driver-failed", why: "the device list of line 1.1 shows no header" },
    { application: "M-0004_A-0004-11-DDDD", kind: "driver-refused", why: "second program is no PEI program", offline: true },
    { application: "M-0005_A-0005-11-EEEE", kind: "driver-failed", why: "the device list of line 1.1 shows no header" },
  ]);
  expect(offlineMasked.map((x) => x.trip?.kind ?? null)).toEqual([null, null, null, null, "same"]);
  expect(offlineMasked[4].trip?.applications).toEqual(["M-0001_A-0001-11-AAAA", "M-0003_A-0003-11-CCCC", "M-0005_A-0005-11-EEEE"]);

  // Long stretches of legitimate driver-refused / sim-refused rows (both ETS-driven and offline) never trip.
  const refusedRun = feed(Array.from({ length: 10 }, (_, i) => ({
    kind: i % 2 === 0 ? "sim-refused" as const : "driver-refused" as const,
    why: i % 2 === 0 ? "no donor for MV-0705" : "compatibility mode",
    ...(i < 5 ? { offline: true } : {}),
  })));
  expect(refusedRun.every((x) => x.trip === null && x.state.consecutiveFailed === 0)).toBe(true);

  // Varying driver-failed rows do not trip at 3 or 4, and trip on the 5th.
  const varying = feed(["a", "b", "c", "d", "e"].map((why) => ({ kind: "driver-failed" as const, why })));
  expect(varying.map((x) => x.trip?.kind ?? null)).toEqual([null, null, null, null, "any"]);
  expect(varying[4].trip).toEqual({
    kind: "any",
    count: 5,
    signature: "e",
    applications: [],
    why: "5 consecutive driver-failed rows without progress (last: e)",
  });

  // 1 failure of A followed by 3 identical failures of B trips as `same` on row 4, naming only the 3 B apps.
  const shift = feed([
    { application: "M-0001_A-0001-11-AAAA", kind: "driver-failed", why: "a" },
    { application: "M-0002_A-0002-11-BBBB", kind: "driver-failed", why: "b" },
    { application: "M-0003_A-0003-11-CCCC", kind: "driver-failed", why: "b" },
    { application: "M-0004_A-0004-11-DDDD", kind: "driver-failed", why: "b" },
  ]);
  expect(shift.map((x) => x.trip?.kind ?? null)).toEqual([null, null, null, "same"]);
  expect(shift[3].state).toEqual({
    consecutiveFailed: 4,
    consecutiveSame: 3,
    lastSignature: "b",
    applications: ["M-0001_A-0001-11-AAAA", "M-0002_A-0002-11-BBBB", "M-0003_A-0003-11-CCCC", "M-0004_A-0004-11-DDDD"],
  });
  expect(shift[3].trip?.applications).toEqual(["M-0002_A-0002-11-BBBB", "M-0003_A-0003-11-CCCC", "M-0004_A-0004-11-DDDD"]);

  // 2 of A, 1 of B, 2 of A trips as `any` on row 5 (same streak never reached 3).
  const interleaved = feed(["a", "a", "b", "a", "a"].map((why) => ({ kind: "driver-failed" as const, why })));
  expect(interleaved.map((x) => x.trip?.kind ?? null)).toEqual([null, null, null, null, "any"]);
  expect(interleaved[4].state).toEqual({ consecutiveFailed: 5, consecutiveSame: 2, lastSignature: "a", applications: [] });
});
