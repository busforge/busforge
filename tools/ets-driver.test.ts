import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { catalogueXml } from "./corpus.ts";
import { corpusDescribe } from "./corpus-test.ts";
import { BATCH_LOG, CATALOGUE_LIST_FORMAT, readResult, RESULT_FORMAT, rowDirOf, type RowKind, type RowResult } from "./ets-batch.ts";
import { acquireBatchLock, BATCH_LOCK, BATCH_LOCK_RECLAIM, batchOptions, batchRowPrecheck, benchSimArgs, BOTTOM_BAR_LINE_11, bottomBarInsertIn, compatibilityRefusalWhy, editDistance, expanderOpen, isCatalogueProgress, isCompatibilityWarningText, isDeleteProgressDialogText, isLockedDeleteDialogText, LINE_11, narrowedCatalogueQuery, needsEtsRestart, nextBatchSize, notLoadedMark, oneRowSelected, parseForeignWindows, pcapOf, pickCatalogueRow, productStoreAppPath, propertiesTabIn, readProductStoreApp, releaseBatchLock, runBatch, selectedSamples, simRowFiles, simStartScript, waitDialogButton, writtenRowKind } from "./ets-driver.ts";
import { catalogueUnit, catalogueUnitSpec, PRODUCT_STORE_TAGS } from "./sim-unit-catalogue.ts";
import { tempDir } from "./test-temp.ts";

test("a catalogue batch halves after a refusal and grows from the last size that loaded", () => {
  const walk = (outcomes: ("loaded" | "refused" | "skipped")[], max = 150) => {
    let size = max;
    return outcomes.map((o) => (size = nextBatchSize(size, o, max)));
  };
  // Refused down to 19 rows, which load: the next batches grow from 19, not from 150.
  expect(walk(["refused", "refused", "refused", "loaded", "loaded", "loaded"])).toEqual([75, 38, 19, 24, 30, 38]);
  // A row refused alone stays one row until one loads, then grows by at least a row.
  expect(walk(["refused", "refused", "refused", "refused", "refused", "refused", "refused", "refused", "refused", "loaded", "loaded"])).toEqual([75, 38, 19, 10, 5, 3, 2, 1, 1, 2, 3]);
  // Batches of loaded rows keep the size; growth stops at the maximum.
  expect(walk(["refused", "skipped", "loaded", "loaded", "loaded", "loaded"])).toEqual([75, 75, 94, 118, 148, 150]);
});

test("the grid's selection read from magick's samples of its rows' background", () => {
  // magick's txt: output of ETS 6.4.1's colours: white, stripe grey #FBFBFB, row under the mouse #EAEAEA, selected #DBEAFF.
  const txt = (pixels: string[]) => ["# ImageMagick pixel enumeration: 1,4,0,255,srgb", ...pixels.map((p, y) => `0,${y}: ${p}`), ""].join("\n");
  const white = "(255,255,255)  #FFFFFF  white", stripe = "(251,251,251)  #FBFBFB  srgb(251,251,251)";
  const hover = "(234,234,234)  #EAEAEA  srgb(234,234,234)", selected = "(219,234,255)  #DBEAFF  srgb(219,234,255)";
  expect(selectedSamples(txt([white, selected, selected, stripe]))).toBe("0110");
  // The row under the mouse reads unselected, so the mouse is moved aside before the grid is read.
  expect(selectedSamples(txt([white, hover, selected, stripe]))).toBe("0010");
  expect(() => selectedSamples(txt(["(255)  #FFFFFF  gray(255)"]))).toThrow("no pixel in magick's line");
});

test("one row selected: one run of selected samples, a row high at most", () => {
  expect(oneRowSelected("0000111100000")).toBe(true);
  expect(oneRowSelected("0000111110000")).toBe(true);
  // Two rows, or two runs, or nothing.
  expect(oneRowSelected("00001111111100")).toBe(false);
  expect(oneRowSelected("0011000011000")).toBe(false);
  expect(oneRowSelected("0000000000000")).toBe(false);
  // A run at the grid's edge may be the visible end of a longer selection.
  expect(oneRowSelected("1111000000000")).toBe(false);
  expect(oneRowSelected("0000000001111")).toBe(false);
});

test("the catalogue row inserted: the one whose read application is the row's, whatever else the search lists", () => {
  const e = (orderNumber: string, deviceType: string, version: string, fingerprint: string, y: number) => ({ orderNumber, deviceType, version, fingerprint, y });
  const pick = (entries: ReturnType<typeof e>[], orderNumber: string, application: string) => {
    const r = pickCatalogueRow(entries, orderNumber, application);
    return "refused" in r ? r : { row: entries.indexOf(r.hit), rows: r.rows, exact: r.exact };
  };
  // ETS's search for TB/U1 lists both ABB brands' rows at 1.3 and 1.7 and the TB/U12.7 ones, as on the bench host; the
  // two 1.3 fingerprints are the list's (6B9E read in ETS's properties panel), the others stand in for any. Each
  // application by its fingerprint.
  const tbu1 = [e("TB/U1", "$4201", "1.3", "D98E", 731), e("TB/U1", "$4201", "1.7", "2C3A", 751), e("TB/U12.7", "$4202", "1.3", "11AF", 771),
    e("TB/U1", "$4201", "1.3", "6B9E", 873), e("TB/U1", "$4201", "1.7", "88D1", 893)];
  expect(pick(tbu1, "TB/U1", "M-0002_A-4201-13-6B9E-O0007")).toEqual({ row: 3, rows: 1, exact: true });
  expect(pick(tbu1, "TB/U1", "M-0007_A-4201-13-D98E")).toEqual({ row: 0, rows: 1, exact: true });
  // Fingerprints OCR misread (as OCR reads them on the bench host): the one row at the type and version, and
  // one application in two catalogue items read alike, are taken, not exact (the insert is checked on the export).
  expect(pick([e("4093KRMTSD", "$1471", "1.2", "1634", 700)], "4093KRMTSD", "M-0004_A-1471-12-163A-O00F4")).toEqual({ row: 0, rows: 1, exact: false });
  expect(pick([e("75314019", "$20B3", "1.1", "DCc3s0", 700), e("75314019", "$20B3", "1.1", "DCc3s0", 720)], "75314019", "M-0006_A-20B3-11-DC90-O000A")).toEqual({ row: 0, rows: 2, exact: false });
  // Two applications at one type and version, one fingerprint misread: the closer reading; two readings as close
  // are refused.
  expect(pick([e("TB/U1", "$4201", "1.3", "D9BE", 731), e("TB/U1", "$4201", "1.3", "6B93E", 873)], "TB/U1", "M-0002_A-4201-13-6B9E-O0007")).toEqual({ row: 1, rows: 1, exact: false });
  expect(pick([e("X", "$4201", "1.3", "6B0E", 731), e("X", "$4201", "1.3", "6B9F", 873)], "X", "M-0002_A-4201-13-6B9E-O0007")).toEqual({ refused: "2 catalogue rows with order number X at $4201 1.3 read no fingerprint closest to 6B9E alone (read: X $4201 1.3 6B0E; X $4201 1.3 6B9F)" });
  // The order number a row reads is not what tells it apart (OCR reads GW90883 as "Gws308s3");
  // order numbers that differ only where OCR confuses letters are told apart by the application, and OCR's "S" for the
  // device type's "$" and O for 0 are read as meant.
  expect(pick([e("Gws308s3", "$5222", "1.2", "B809", 700)], "GW90883", "M-0019_A-5222-12-B809-O00C9")).toEqual({ row: 0, rows: 1, exact: true });
  const folded = [e("GH Q631 0070 RO111", "S0A01", "1.3", "1111", 700), e("GH Q631 0070 R0111", "$A001", "1.3", "63C2", 720)];
  expect(pick(folded, "GH Q631 0070 R0111", "M-0002_A-A001-13-63C2")).toEqual({ row: 1, rows: 1, exact: true });
  // OCR also doubles "$" as "S$" on a device type ("S$FEO1" for $FE01) and reads 7 as T ("SAOAT" for $A0A7, "ATD6" for A7D6), all recorded on the bench host.
  expect(pick([e("180-02", "S$FEO1", "1.1", "75D9", 731), e("77024-180-02", "SAC12", "1.2", "C529", 751)], "180-02", "M-0081_A-FE01-11-75D9")).toEqual({ row: 0, rows: 1, exact: true });
  expect(pickCatalogueRow([{ deviceType: "SAOAT", version: "1.0", fingerprint: "33B9" }], "2CDG 110 192 R0011", "M-0002_A-A0A7-10-33B9")).toMatchObject({ rows: 1, exact: true });
  expect(pickCatalogueRow([{ deviceType: "S10BA", version: "1.0", fingerprint: "ATD6" }], "70251", "M-00C9_A-10BA-10-A7D6-O00A2")).toMatchObject({ rows: 1, exact: true });
  // OCR also reads 5 as S inside a device type or fingerprint ("SOSE2" for $05E2, "S5E2" for 55E2).
  expect(pickCatalogueRow([{ deviceType: "SOSE2", version: "1.0", fingerprint: "FC64" }], "01506", "M-002C_A-05E2-10-FC64")).toMatchObject({ rows: 1, exact: true });
  expect(pickCatalogueRow([{ deviceType: "$05E2", version: "1.0", fingerprint: "S5E2" }], "01506", "M-002C_A-05E2-10-55E2")).toMatchObject({ rows: 1, exact: true });
  // A version or device type that differs is never taken.
  expect("refused" in pickCatalogueRow([e("X1", "$A0B1", "1.2", "1234", 700), e("X1", "$A0B2", "1.1", "1234", 720)], "X1", "M-00FA_A-A0B1-11-1234")).toBe(true);
  expect(editDistance("DC390", "DC90")).toBe(1);
  expect(editDistance("", "6B9E")).toBe(4);
});

test("narrowedCatalogueQuery narrows an overflowing order-number search by ASCII manufacturer tokens and version", () => {
  expect(narrowedCatalogueQuery("2089 00", "M-0008_A-0004-62-8649-O007C", "GIRA Giersiepen")).toBe("GIRA Giersiepen 2089 00 6.2");
  expect(narrowedCatalogueQuery("push button", "M-0310_A-0001-10-64AA", "prado europe bv")).toBe("prado europe push button 1.0");
  // Non-ASCII tokens (en-dash) and single-character words are dropped; words already in the order number are not repeated.
  expect(narrowedCatalogueQuery("GW612110", "M-009E_A-1051-01-D32F", "Bes – Ingenium")).toBe("Bes Ingenium GW612110 0.1");
  expect(narrowedCatalogueQuery("GIRA 2089", "M-0008_A-0004-62-8649-O007C", "GIRA Giersiepen")).toBe("Giersiepen GIRA 2089 6.2");
  expect(narrowedCatalogueQuery("2089 00", "M-0008_A-0004-62-8649-O007C")).toBe("2089 00 6.2");
  // When both manufacturer words and version are already present (or no manufacturer and version is already present), returns null.
  expect(narrowedCatalogueQuery("2089 6.2", "M-0008_A-0004-62-8649-O007C")).toBeNull();
  expect(narrowedCatalogueQuery("GIRA 6.2", "M-0008_A-0004-62-8649-O007C", "GIRA")).toBeNull();
});

test("line 1.1's row of the topology tree, as OCR reads the tree's rows", () => {
  // Recorded on the bench host: line 1.1 plain, selected ("111P Line"), and the rows around it.
  for (const line of ["v EE 11 TP Linie", "v EB 11TP Linie", "v ES 111P Line"]) expect(LINE_11.test(line)).toBe(true);
  for (const other of ["TIT 0.0 IP Backbone-Linie", "v [&] 1.0 IP Hauptiinie", "Y [J LO IP Hauptiinie", "BS © Keiner Linie zugewiesen", "BS 1 Programmieren notwendig",
    "J 1.1.1 6108/06-BS-500 Tasterankopplung 2-fa", "{J 1.1.1TB/U1 Tacteo Bedienelement 1-fach"]) expect(LINE_11.test(other)).toBe(false);
  // A device whose name ends as a line's does: its address says it is a device.
  expect(LINE_11.test("{J 1.1.20 KNX Line")).toBe(false);
});

test("the catalogue's bottom bar insert target: line 1.1 with joined tokens, rejecting other lines", () => {
  for (const ok of ["Elemente 1 in Topologie 1.1 TP Linie Hinzufügen", "Elemente 1 in opologie ¥ 1.1TP Linie ¥ Hinzufligen", "1.1TPLinie", "1.1TP Line"]) {
    expect(BOTTOM_BAR_LINE_11.test(ok)).toBe(true);
  }
  for (const bad of ["1.0 IP Hauptlinie", "1.2 TP Linie", "11.1 TP Linie", "l1.1 TP Linie", "1.10 TP Linie", "2.1.1 TP Linie", "Elemente in Gebaudeteile"]) {
    expect(BOTTOM_BAR_LINE_11.test(bad)).toBe(false);
  }
  const w = (text: string, x: number) => ({ text, x, y: 1177, w: 30, h: 10, line: "1.1.1" });
  const ready = bottomBarInsertIn([w("1.1TP", 343), w("Linie", 381), w("Hinzufligen", 649)]);
  expect(ready.line11).toBe(true);
  expect(ready.text).toBe("1.1TP Linie Hinzufligen");
  expect(ready.add?.x).toBe(649);
  const wrong = bottomBarInsertIn([w("l1.1TP", 343), w("Linie", 381), w("Hinzufugen", 649)]);
  expect(wrong.line11).toBe(false);
  expect(wrong.text).toBe("l1.1TP Linie Hinzufugen");
});

test("a catalogue group's expander read open or closed from its arrow's pixels", () => {
  // The dark pixels of the two arrows as magick printed them from the bench host's screen (grey, 20 px square at the
  // group row's start), on the expander's light background.
  const txt = (dark: [number, number, number][]) => ["# ImageMagick pixel enumeration: 20,20,0,255,gray", ...Array.from({ length: 400 }, (_, i) => {
    const [x, y] = [i % 20, Math.floor(i / 20)], v = dark.find((d) => d[0] === x && d[1] === y)?.[2] ?? 0xe5;
    const h = v.toString(16).toUpperCase().padStart(2, "0");
    return `${x},${y}: (${v})  #${h}${h}${h}  gray(${v})`;
  })].join("\n");
  const closed: [number, number, number][] = [[7, 8, 0x48], [13, 8, 0x48], [7, 9, 0x16], [8, 9, 0x24], [12, 9, 0x24], [13, 9, 0x0b], [8, 10, 0x16], [9, 10, 0x24], [11, 10, 0x24], [12, 10, 0x0b], [9, 11, 0x16], [10, 11, 0x00], [11, 11, 0x0b], [10, 12, 0x20]];
  const open: [number, number, number][] = [[10, 8, 0x39], [9, 9, 0x24], [10, 9, 0x00], [11, 9, 0x16], [8, 10, 0x24], [9, 10, 0x16], [11, 10, 0x16], [12, 10, 0x16], [7, 11, 0x24], [8, 11, 0x16], [12, 11, 0x16], [13, 11, 0x16], [7, 12, 0x2b], [13, 12, 0x2b]];
  expect(expanderOpen(txt(closed))).toBe(false);
  expect(expanderOpen(txt(open))).toBe(true);
  // The closed expander's box border (#989898) is no arrow; nothing dark is no expander.
  expect(expanderOpen(txt([[19, 1, 0x98], [19, 2, 0x98]]))).toBeNull();
  // The cloud of a row whose product data ETS has not loaded, as magick printed it (its outline at the grid's left,
  // 16 px wide, 10 high), whole and as a row OCR places 9 px too high cuts it: no arrow, not loaded. A group header's
  // arrow and a loaded row's empty square are no such mark.
  const cloudRows = ["...........-+++.....", ".........-#-...#....", ".......#+#......#...", "......#.........+-..", ".....-#.........-#-.",
    "....++............+-", "....#..............#", "....#..............#", "....+-............-#", ".....+#############."];
  const cloud = (top: number) => cloudRows.flatMap((r, i) => r.split("").flatMap((c, x) => (c === "#" && top + i < 20 ? [[x, top + i, 0x10] as [number, number, number]] : [])));
  for (const top of [5, 14]) {
    expect(expanderOpen(txt(cloud(top)))).toBeNull();
    expect(notLoadedMark(txt(cloud(top)))).toBe(true);
  }
  expect([notLoadedMark(txt(open)), notLoadedMark(txt(closed)), notLoadedMark(txt([]))]).toEqual([false, false, false]);
});

test("ETS's refused catalogue download is no progress dialog, its title as OCR misreads it too", () => {
  // As OCR read ETS's refusal on the bench host ("fehigeschlagen"), up to where its body says it again.
  expect(isCatalogueProgress("4 Online-Katalog-Download fehigeschlagen UGW Triple-XT Profinet/LON Der Produktdownload aus dem Online-Katalog")).toBe(false);
  expect(isCatalogueProgress("Importiere Daten... Hersteller = Download aus dem Online-Katalog")).toBe(true);
});

test("a written row ends sim-refused where the unit refused first, ETS's message beside the refusal", () => {
  // The simulator's lines of rows ETS failed on with "Das Gerät antwortet nicht", as recorded on the bench host.
  const ets = { kind: "ets-failed" as const, why: "ETS's load task failed: Knx.Ets.Hawk.DeviceManagementException: Das Gerät antwortet nicht." };
  const segment = "sim-refused A_PropertyValue_Write 3/5 030b0000096e00000000: 2414 bytes at 0x1c06 reach into the segment of object 4; where the unit places them then is not known";
  const order = "sim-refused A_PropertyValue_Write 4/27 0000080000320000: element 2 before element 1";
  const sim = (refusal: string) => ["2026-11-25T14:57:56.745Z catalogue unit of …", `2026-11-25T14:58:25.751Z ${refusal}`, `2026-11-25T14:58:30.987Z ${refusal}`].join("\n");
  expect(writtenRowKind(ets, sim(segment), "", "1.1.20", "MV-07B0")).toEqual({ kind: "sim-refused", why: `the simulator refused 2: ${segment}; ETS: ${ets.why}` });
  expect(writtenRowKind(ets, sim(order), "", "1.1.20", "MV-07B0")).toEqual({ kind: "sim-refused", why: `the simulator refused 2: ${order}; ETS: ${ets.why}` });
  // Nothing refused: ETS's outcome as it is.
  expect(writtenRowKind(ets, "2026-11-25T14:57:56.745Z catalogue unit of …", "", "1.1.20", "MV-07B0")).toEqual({ kind: "ets-failed", why: ets.why });
  expect(writtenRowKind({ kind: "completed" }, "", "", "1.1.20", "MV-07B0")).toEqual({ kind: "completed" });
  // A refusal after the unit's restart that leaves the comparison whole (ETS's T_Disconnect after the restart, confirmed
  // negatively on the line): ETS's outcome stays, the refusal named.
  const dev = 0x110a, tool = 0x11ff;
  const frame = (tpdu: string, code: number, src: number, dst: number) => {
    const t = Buffer.from(tpdu, "hex");
    const cemi = Buffer.concat([Buffer.from([code, 0x00, 0xb0, 0x60, src >> 8, src & 0xff, dst >> 8, dst & 0xff, t.length - 1]), t]);
    return Buffer.concat([Buffer.from([0x06, 0x10, 0x04, 0x20, 0x00, 10 + cemi.length, 0x04, 0x01, 0x00, 0x00]), cemi]).toString("hex");
  };
  const sent = (tpdu: string) => `2026-01-01T00:00:00.000Z ETS->BRIDGE TUNNELLING_REQ  | ${frame(tpdu, 0x11, tool, dev)}`;
  const capture = [sent("80"), sent("4282400001"), sent("4780"), sent("81"), `2026-01-01T00:00:00.000Z BRIDGE->ETS TUNNELLING_REQ CON-NEG  | ${frame("81", 0x2e, tool, dev)}`].join("\n");
  const after = "sim-refused 81 1275 ms after the restart: whether the unit acknowledges a frame then is not shown";
  expect(writtenRowKind({ kind: "completed" }, ["connected to 1.1.255", "restart", `2026-01-01T00:00:01.000Z ${after}`].join("\n"), capture, "1.1.10", "MV-07B0"))
    .toEqual({ kind: "completed", why: `the simulator refused 1 after the restart, the comparison whole: ${after}` });
});

test("of rows at one application number and version, the row's manufacturer's where OCR cannot tell the fingerprints apart", () => {
  const e = (manufacturer: string, fingerprint: string, y: number) => ({ orderNumber: "TB/U1", deviceType: "$4201", version: "1.3", fingerprint, manufacturer, y });
  // Both read alike: without a manufacturer the first, with it the one whose manufacturer reads as the row's.
  const alike = [e("ABB AG - BUSCH-JAEGER", "6B8E", 731), e("ABB AG - STOTZ-KONTAKT", "6B8E", 873)];
  expect(pickCatalogueRow(alike, "TB/U1", "M-0002_A-4201-13-6B9E-O0007")).toMatchObject({ hit: alike[0] });
  expect(pickCatalogueRow(alike, "TB/U1", "M-0002_A-4201-13-6B9E-O0007", "ABB AG - STOTZ-KONTAKT")).toMatchObject({ hit: alike[1], rows: 1 });
  // A manufacturer no row reads as narrows nothing: the insert is checked afterwards.
  expect(pickCatalogueRow(alike, "TB/U1", "M-0002_A-4201-13-6B9E-O0007", "Siemens")).toMatchObject({ hit: alike[0] });
});

test("the simulator's files on the bench host: the product and each learned ETS6.log copied beside its logs, in order", () => {
  const unit = ["M-0007_A-A0B3-12-7C29-O0002", "--product", "/tmp/p/M-0007.knxproj", "--donor", "openknx-raumcontroller", "--learned-from", "/rows/a/1/ets6.log.txt", "--learned-from", "/rows/a/2/ets6.log.txt"];
  const { args, uploads } = benchSimArgs(unit, "/h/sim-3701");
  expect(args).toEqual(["M-0007_A-A0B3-12-7C29-O0002", "--product", "/h/sim-3701/in-0-M-0007.knxproj", "--donor", "openknx-raumcontroller", "--learned-from", "/h/sim-3701/in-1-ets6.log.txt", "--learned-from", "/h/sim-3701/in-2-ets6.log.txt"]);
  expect(uploads).toEqual([["/tmp/p/M-0007.knxproj", "/h/sim-3701/in-0-M-0007.knxproj"], ["/rows/a/1/ets6.log.txt", "/h/sim-3701/in-1-ets6.log.txt"], ["/rows/a/2/ets6.log.txt", "/h/sim-3701/in-2-ets6.log.txt"]]);
  expect(benchSimArgs(["meanwell-knx40e"], "/h/sim-3701")).toEqual({ args: ["meanwell-knx40e"], uploads: [] });
});

test("the simulator starts on the bench host after its capture on loopback, each recorded by PID in its own file", () => {
  const script = simStartScript({ code: "/h/code", corpus: "/h/corpus", dir: "/h/sim-3701", state: "/h", pids: "sim-3701.pids", capturePids: "sim-3701-capture.pids", args: ["meanwell-knx40e"], log: "ets.log", port: 3701, advertise: "127.0.0.1", overrides: ["0/78=", "it's"] });
  const lines = script.split("\n");
  expect(lines[0]).toEndWith("cd '/h/code' || exit 1");
  // Both detached from ssh's stdin and output, or the ssh call would wait for them.
  expect(lines[1]).toBe(`setsid nohup dumpcap -q -i lo -f 'tcp port 3701' -w '/h/sim-3701/ets.pcapng' > '/h/sim-3701/dumpcap.txt' 2>&1 < /dev/null & echo "dumpcap $! $(st $!)" > '/h/sim-3701-capture.pids'`);
  expect(lines[2]).toBe(`BUSFORGE_CORPUS='/h/corpus' setsid nohup 'bun' 'run' 'tools/sim-unit-serve.ts' 'meanwell-knx40e' '--tool' 'ETS' '--log' '/h/sim-3701/ets.log' '--port' '3700' '--proxy-port' '3701' '--advertise' '127.0.0.1' '--override' '0/78=' '--override' 'it'\\''s' > '/h/sim-3701/serve.txt' 2>&1 < /dev/null & echo "sim $! $(st $!)" > '/h/sim-3701.pids'`);
  expect(lines.length).toBe(3);
});

test("what a stopped simulator leaves goes into the row beside its log", () => {
  expect(simRowFiles("ets.log", "/rows/x/defaults/ets.log")).toEqual([
    ["ets.log", "/rows/x/defaults/ets.log"], ["ets.log.sim.txt", "/rows/x/defaults/ets.log.sim.txt"], ["serve.txt", "/rows/x/defaults/ets.log.serve.txt"],
    ["ets.pcapng", "/rows/x/defaults/ets.pcapng"], ["dumpcap.txt", "/rows/x/defaults/ets.log.dumpcap.txt"],
  ]);
  expect(pcapOf("/rows/x/defaults/wrong-interface.log")).toBe("/rows/x/defaults/wrong-interface.pcapng");
});

test("ETS's compatibility warning: recognized from OCR text with or without umlauts, refusal reason names when", () => {
  expect(isCompatibilityWarningText("Kompatibilitätswarnung Das Gerät enthält Plug-Ins")).toBe(true);
  expect(isCompatibilityWarningText("Kompatibilitatswarnung Diese Gerate verwenden ein Download Plug-in und benotigen einen aktivierten Kompatibilitatsmodus")).toBe(true);
  expect(isCompatibilityWarningText("Verbindung auswählen Die Verbindung Sim-Local ist nicht verfügbar")).toBe(false);
  expect(isCompatibilityWarningText("Projektpasswort setzen")).toBe(false);
  expect(compatibilityRefusalWhy("after the insert")).toBe("the product's plug-ins need ETS's compatibility mode (ETS asks to restart in it after the insert); the driver runs ETS in its normal mode");
  expect(compatibilityRefusalWhy("at the download")).toBe("the product's plug-ins need ETS's compatibility mode (ETS asks to restart in it at the download); the driver runs ETS in its normal mode");
});

test("propertiesTabIn matches the tab prefix above y=165 and rejects longer description words", () => {
  const w = (text: string, y: number, line = "1.1.1") => ({ text, x: 1650, y, w: 60, h: 11, line });
  expect(propertiesTabIn([w("Applikationsprogramm", 140)], "Applikation")).toBeNull();
  expect(propertiesTabIn([w("Applikation", 180)], "Applikation")).toBeNull();
  expect(propertiesTabIn([w("Applikationsprogramm", 140, "1.1.1"), w("Appli", 144, "1.1.2")], "Applikation")?.text).toBe("Appli");
  expect(propertiesTabIn([w("Katal", 144)], "Katalog")?.text).toBe("Katal");
});

test("waitDialogButton returns immediately when painted, retries transient misses only on the same dialog, and stops after attempts", async () => {
  const initialBox = { x: 600, y: 400, w: 720, h: 320 };
  const grownBox = { x: 600, y: 400, w: 720, h: 360 };
  const otherBox = { x: 650, y: 420, w: 620, h: 280 };
  const okBox = { x: 1233, y: 730, w: 20, h: 14, cx: 1243, cy: 737, text: "OK" };

  // Painted on the first frame: no extra snap, no box re-read, no dialog re-check, no sleep.
  let snaps = 0, boxReads = 0, dialogChecks = 0;
  const sleeps: number[] = [];
  const wait = async (ms: number) => { sleeps.push(ms); };
  expect(await waitDialogButton(
    { png: "frame-0.png", box: initialBox },
    "OK",
    () => { dialogChecks++; return true; },
    { snap: () => `frame-${++snaps}.png`, boxOf: () => { boxReads++; return initialBox; }, readButton: () => okBox, wait },
  )).toEqual(okBox);
  expect([snaps, boxReads, dialogChecks, sleeps]).toEqual([0, 0, 0, []]);

  // Transiently unpainted on the first frame, missing dialog box on the second, foreign dialog with OK on the third,
  // then the expected dialog with its grown box and OK on the fourth.
  snaps = 0;
  sleeps.length = 0;
  const calls: [string, typeof initialBox, string][] = [];
  expect(await waitDialogButton(
    { png: "frame-0.png", box: initialBox },
    "OK",
    (png) => png !== "frame-2.png",
    {
      snap: () => `frame-${++snaps}.png`,
      attempts: 5,
      delayMs: 250,
      boxOf: (png) => (png === "frame-1.png" ? null : png === "frame-2.png" ? otherBox : grownBox),
      readButton: (png, box, label) => {
        calls.push([png, box, label]);
        return png === "frame-2.png" || png === "frame-3.png" ? okBox : null;
      },
      wait,
    },
  )).toEqual(okBox);
  expect(snaps).toBe(3);
  expect(sleeps).toEqual([250, 250, 250]);
  expect(calls).toEqual([
    ["frame-0.png", initialBox, "OK"],
    ["frame-3.png", grownBox, "OK"],
  ]);

  // Different dialog replaces the original one on every retry: its OK button is never accepted.
  snaps = 0;
  sleeps.length = 0;
  let reads = 0;
  expect(await waitDialogButton(
    { png: "frame-0.png", box: initialBox },
    "OK",
    () => false,
    {
      snap: () => `frame-${++snaps}.png`,
      attempts: 4,
      delayMs: 200,
      boxOf: () => otherBox,
      readButton: (png) => { reads++; return png === "frame-0.png" ? null : okBox; },
      wait,
    },
  )).toBeNull();
  expect([reads, snaps, sleeps]).toEqual([1, 3, [200, 200, 200]]);

  // Never appears on the same dialog: tries `attempts` times with `attempts - 1` sleeps (no trailing sleep) and returns null.
  snaps = 0;
  sleeps.length = 0;
  reads = 0;
  expect(await waitDialogButton(
    { png: "frame-0.png", box: initialBox },
    "OK",
    () => true,
    {
      snap: () => `frame-${++snaps}.png`,
      attempts: 4,
      delayMs: 300,
      boxOf: () => initialBox,
      readButton: () => { reads++; return null; },
      wait,
    },
  )).toBeNull();
  expect([reads, snaps, sleeps]).toEqual([4, 3, [300, 300, 300]]);
});

test("parseForeignWindows filters ETS's main window, malformed/nameless rows, and tiny helpers, clamps geometry, and surfaces Win32 popups", () => {
  const out = [
    "25165840\t0\t0\t1920\t1200\tETS6 - Busforge Sweep",
    "25165841\t0\t0\t1920\t1200\tETS6 - Übersicht",
    "25165842\t0\t0\t1920\t1200\t",
    "25165843\t\t0\t256\t125\tMalformed",
    "25165899\t10\t10\t20\t20\tWine Helper",
    "25165912\t832\t540\t256\t125\tHinweis",
    "25165955\t-10\t1100\t200\t150\tPlug-in\tNotice",
  ].join("\n");
  expect(parseForeignWindows(out)).toEqual([
    { id: "25165912", name: "Hinweis", region: { x: 832, y: 540, w: 256, h: 125 } },
    { id: "25165955", name: "Plug-in\tNotice", region: { x: 0, y: 1100, w: 190, h: 100 } },
  ]);
});

test("isLockedDeleteDialogText matches ETS's locked-device validation failure and rejects normal delete dialogs", () => {
  expect(isLockedDeleteDialogText("A\\ Validierung fehigeschlagen Linie 1.1 TP Linie' geloéscht Ein oder mehrere Gerate sind zur Bearbeitung gesperrt. Wahrscheinlich werden diese Gerate gerade heruntergeladen. Y OK")).toBe(true);
  expect(isLockedDeleteDialogText("Möchten Sie das ausgewählte Gerät wirklich löschen? Ja Nein")).toBe(false);
  expect(isLockedDeleteDialogText("Validierung fehlgeschlagen Ungültige Adresse")).toBe(false);
});

test("isDeleteProgressDialogText matches ETS's transient delete progress modal and rejects confirmation, failure, and locked dialogs", () => {
  expect(isDeleteProgressDialogText("Loschen ... Gerat ‘1.1.55 ST_KX_BS138E' geloscht. Gruppenadressen trennen ¥ 00:00 Gerate-Plug-in aufrufen. ¥ 00:00 Losche ¥ 00:00 Abgeschlossen + 00:00 <a Abbrechen")).toBe(true);
  expect(isDeleteProgressDialogText("Löschen ... Gerät '1.1.55 OK Controller' gelöscht. Gruppenadressen trennen 00:00 Abbrechen")).toBe(true);
  expect(isDeleteProgressDialogText("Löschen ... Gerät '1.1.10' gelöscht. Geräte-Plug-in aufrufen. 00:00 Abbrechen")).toBe(true);
  expect(isDeleteProgressDialogText("Löschen ... Gerät '1.1.10' gelöscht. Geräte-Plug- in aufrufen. 00:00 Abbrechen")).toBe(true);
  expect(isDeleteProgressDialogText("Löschen ... Gerät '1.1.10' gelöscht. Geräte-Plugin aufrufen. 00:00 Abbrechen")).toBe(true);
  expect(isDeleteProgressDialogText("Gruppenadressen trennen? Ja Nein")).toBe(false);
  expect(isDeleteProgressDialogText("Gruppenadressen trennen? Löschen Abbrechen")).toBe(false);
  expect(isDeleteProgressDialogText("Löschen fehlgeschlagen Gruppenadressen trennen 00:00 Abbrechen")).toBe(false);
  expect(isDeleteProgressDialogText("Möchten Sie die markierten Objekte wirklich löschen? Ja Nein")).toBe(false);
  expect(isDeleteProgressDialogText("Validierung fehlgeschlagen Ein oder mehrere Geräte sind zur Bearbeitung gesperrt")).toBe(false);
});

test("pickCatalogueRow falls back to edit-distance-1 malformed device type when version and fingerprint match exactly", () => {
  // Real OCR readings where Tesseract split, duplicated, or dropped one glyph inside the $XXXX device type.
  expect(pickCatalogueRow(
    [{ deviceType: "SFFS5O", version: "1.3", fingerprint: "F655", manufacturer: "IMI Hydronic Engineering" }],
    "3222240130X",
    "M-0052_A-FF50-13-F655",
  )).toMatchObject({ exact: false, rows: 1 });
  expect(pickCatalogueRow(
    [{ deviceType: "SOQ10F", version: "1.1", fingerprint: "6A03", manufacturer: "CNS" }],
    "DT202015",
    "M-023F_A-010F-11-6A03",
  )).toMatchObject({ exact: false, rows: 1 });
  expect(pickCatalogueRow(
    [{ deviceType: "$FF5", version: "1.3", fingerprint: "F655", manufacturer: "IMI Hydronic Engineering" }],
    "3222240130X",
    "M-0052_A-FF50-13-F655",
  )).toMatchObject({ exact: false, rows: 1 });
  // Exact-fingerprint malformed row beats a clean-type row whose fingerprint differs by > 1.
  const wrongClean = { deviceType: "$FF50", version: "1.3", fingerprint: "0000", manufacturer: "Other" };
  const rightNear = { deviceType: "SFFS5O", version: "1.3", fingerprint: "F655", manufacturer: "IMI Hydronic Engineering" };
  expect(pickCatalogueRow([wrongClean, rightNear], "3222240130X", "M-0052_A-FF50-13-F655")).toMatchObject({ hit: rightNear, exact: false, rows: 1 });
  // Competing clean-type row at fingerprint distance 1 and malformed-type exact-fingerprint row refuse as ambiguous.
  expect(pickCatalogueRow(
    [{ deviceType: "$FF50", version: "1.3", fingerprint: "F656" }, rightNear],
    "3222240130X",
    "M-0052_A-FF50-13-F655",
  )).toHaveProperty("refused");
  // Manufacturer narrowing applies inside the malformed device-type fallback too.
  const mfrA = { deviceType: "SFFS5O", version: "1.3", fingerprint: "F655", manufacturer: "Other Brand" };
  const mfrB = { deviceType: "SFF5OO", version: "1.3", fingerprint: "F655", manufacturer: "IMI Hydronic Engineering" };
  expect(pickCatalogueRow([mfrA, mfrB], "3222240130X", "M-0052_A-FF50-13-F655", "IMI Hydronic Engineering")).toMatchObject({ hit: mfrB, exact: false, rows: 1 });
  // Clean 4-hex-digit differing device type (even at distance 1), malformed distance > 1, wrong version, or wrong fingerprint stay refused.
  expect(pickCatalogueRow([{ deviceType: "$FF51", version: "1.3", fingerprint: "F655" }], "3222240130X", "M-0052_A-FF50-13-F655")).toHaveProperty("refused");
  expect(pickCatalogueRow([{ deviceType: "SFFS55O", version: "1.3", fingerprint: "F655" }], "3222240130X", "M-0052_A-FF50-13-F655")).toHaveProperty("refused");
  expect(pickCatalogueRow([{ deviceType: "SFFS5O", version: "1.2", fingerprint: "F655" }], "3222240130X", "M-0052_A-FF50-13-F655")).toHaveProperty("refused");
  expect(pickCatalogueRow([{ deviceType: "SFFS5O", version: "1.3", fingerprint: "F656" }], "3222240130X", "M-0052_A-FF50-13-F655")).toHaveProperty("refused");
  // Two distinct malformed distance-1 device type readings with the same version and fingerprint stay refused as ambiguous,
  // even when another clean-type row with a distant fingerprint is also present (never falls through to the distant row).
  expect(pickCatalogueRow(
    [
      { deviceType: "SFFS5O", version: "1.3", fingerprint: "F655" },
      { deviceType: "SFF5OO", version: "1.3", fingerprint: "F655" },
    ],
    "3222240130X",
    "M-0052_A-FF50-13-F655",
  )).toHaveProperty("refused");
  expect(pickCatalogueRow(
    [
      { deviceType: "SFFS5O", version: "1.3", fingerprint: "F655" },
      { deviceType: "SFF5OO", version: "1.3", fingerprint: "F655" },
      { deviceType: "$FF50", version: "1.3", fingerprint: "0000" },
    ],
    "3222240130X",
    "M-0052_A-FF50-13-F655",
  )).toHaveProperty("refused");
});

test("needsEtsRestart restarts ETS on restart-classified failures and active-download failures, never on pause", () => {
  expect(needsEtsRestart({ kind: "restart", reason: "ets-gone", why: "gone" }, { downloadActive: false })).toBe(true);
  expect(needsEtsRestart({ kind: "restart", reason: "ets-locked", why: "locked" }, { downloadActive: false })).toBe(true);
  expect(needsEtsRestart({ kind: "restart", reason: "ets-window", why: "window" }, { downloadActive: false })).toBe(true);
  expect(needsEtsRestart({ kind: "row", why: "ETS did not end the download of 1.1.55 within 300 s" }, { downloadActive: true })).toBe(true);
  expect(needsEtsRestart({ kind: "dialog", why: 'ETS shows a dialog the driver does not know (before "the download\'s end", window "Hinweis"): ...' }, { downloadActive: true })).toBe(true);
  expect(needsEtsRestart({ kind: "pause", reason: "host", why: "ssh timeout" }, { downloadActive: true })).toBe(false);
  expect(needsEtsRestart({ kind: "pause", reason: "login", why: "KNX ID" }, { downloadActive: true })).toBe(false);
  expect(needsEtsRestart({ kind: "row", why: "no catalogue row" }, { downloadActive: false })).toBe(false);
  expect(needsEtsRestart({ kind: "dialog", why: "ETS shows a dialog" }, { downloadActive: false })).toBe(false);
});

test("productStoreAppPath validates manufacturer and application ids and rejects traversal", () => {
  expect(productStoreAppPath("M-0008", "M-0008_A-A030-11-AE5D-O00F4")).toBe("M-0008/M-0008_A-A030-11-AE5D-O00F4/A");
  expect(productStoreAppPath("M-0083", "M-0083_A-0006-32-2FF2")).toBe("M-0083/M-0083_A-0006-32-2FF2/A");
  expect(productStoreAppPath("../M-0008", "M-0008_A-A030-11-AE5D-O00F4")).toBeNull();
  expect(productStoreAppPath("M-0008", "M-0008_A-A030-11-AE5D/../../etc")).toBeNull();
});

test("batchOptions validates --product-store and parses --no-precheck", () => {
  const store = tempDir("ets-opts-store-");
  const regularFile = join(store, "not-a-dir");
  writeFileSync(regularFile, "");
  expect(batchOptions(["list.json", "--out", "/tmp/out", "--product-store", store, "--no-precheck"])).toMatchObject({ productStore: store, noPrecheck: true });
  expect(batchOptions(["list.json", "--out", "/tmp/out"])).toMatchObject({ productStore: undefined, noPrecheck: false });
  expect(() => batchOptions(["list.json", "--out", "/tmp/out", "--product-store", ""])).toThrow("is not an existing directory");
  expect(() => batchOptions(["list.json", "--out", "/tmp/out", "--product-store", join(store, "missing")])).toThrow("is not an existing directory");
  expect(() => batchOptions(["list.json", "--out", "/tmp/out", "--product-store", regularFile])).toThrow("is not an existing directory");
});

test("runBatch pauses with exit code 3 on a driver-failed cascade, records the reason in batch.log and batch-result.json, and resets state on resume", async () => {
  const root = tempDir("ets-batch-cascade-");
  const apps = [
    "M-0001_A-0001-11-AAAA",
    "M-0002_A-0002-11-BBBB",
    "M-0003_A-0003-11-CCCC",
    "M-0004_A-0004-11-DDDD",
    "M-0005_A-0005-11-EEEE",
    "M-0006_A-0006-11-FFFF",
  ];
  const listFile = join(root, "list.json");
  writeFileSync(listFile, JSON.stringify({
    format: CATALOGUE_LIST_FORMAT,
    rows: apps.map((application) => ({
      application,
      manufacturer: application.slice(0, 6),
      manufacturerName: application.slice(0, 6),
      mask: "07B0",
      version: "1.1",
      name: application,
      orderNumber: `ON ${application}`,
      orderNumbers: [`ON ${application}`],
      catalogueEntries: 1,
    })),
  }));
  const makeResult = (out: string, application: string, kind: RowKind, why?: string, extra: Partial<RowResult> = {}): RowResult => {
    mkdirSync(rowDirOf(out, application), { recursive: true });
    return {
      format: RESULT_FORMAT,
      application,
      manufacturer: application.slice(0, 6),
      mask: "07B0",
      orderNumber: `ON ${application}`,
      kind,
      ...(why === undefined ? {} : { why }),
      minutes: 1.0,
      startedAt: "2026-11-28T12:00:00.000Z",
      endedAt: "2026-11-28T12:01:00.000Z",
      attempts: [{ kind, ...(why === undefined ? {} : { why }), minutes: 1.0 }],
      ...extra,
    };
  };

  // 1. 3 consecutive identical normalized driver-failed rows pause at row 3 without burning rows 4..6.
  const out = join(root, "run1");
  const ran1: string[] = [];
  const opts = batchOptions([listFile, "--out", out]);
  const code1 = await runBatch(opts, {
    checkAwake: async () => {},
    installSignals: false,
    runOne: async (row) => {
      ran1.push(row.application);
      const ia = `1.1.${20 + ran1.length}`;
      return makeResult(out, row.application, "driver-failed", `ETS did not start the application download of ${ia} within 30 s of its shortcut`);
    },
  });
  const expectedPause1 = `3 consecutive driver-failed rows with the same failure (${apps.slice(0, 3).join(", ")}): ETS did not start the application download of <ia> within 30 s of its shortcut`;
  expect(code1).toBe(3);
  expect(ran1).toEqual(apps.slice(0, 3));
  expect(readResult(rowDirOf(out, apps[0]))?.paused).toBeUndefined();
  expect(readResult(rowDirOf(out, apps[1]))?.paused).toBeUndefined();
  expect(readResult(rowDirOf(out, apps[2]))).toMatchObject({ kind: "driver-failed", paused: expectedPause1 });
  expect(readResult(rowDirOf(out, apps[3]))).toBeNull();
  const log1 = readFileSync(join(out, BATCH_LOG), "utf8");
  expect(log1).toContain(`paused at row 3/6 ${apps[2]} (cascade): ${expectedPause1}`);

  // 2. Resuming the paused batch starts with a fresh breaker: row 4 failing once with the same error does not trip,
  //    and row 5 driver-refused + row 6 completed finish the batch with exit code 0.
  const ran2: string[] = [];
  const code2 = await runBatch(opts, {
    checkAwake: async () => {},
    installSignals: false,
    runOne: async (row) => {
      ran2.push(row.application);
      if (row.application === apps[3]) {
        return makeResult(out, row.application, "driver-failed", "ETS did not start the application download of 1.1.24 within 30 s of its shortcut");
      }
      if (row.application === apps[4]) {
        return makeResult(out, row.application, "driver-refused", "the product's plug-ins need ETS's compatibility mode");
      }
      return makeResult(out, row.application, "completed");
    },
  });
  expect(code2).toBe(0);
  expect(ran2).toEqual(apps.slice(3));
  expect(readResult(rowDirOf(out, apps[3]))?.paused).toBeUndefined();

  // 3. --rerun-failed reruns the 4 driver-failed rows cleanly from a fresh breaker state.
  const ranRerun: string[] = [];
  const codeRerun = await runBatch(batchOptions([listFile, "--out", out, "--rerun-failed"]), {
    checkAwake: async () => {},
    installSignals: false,
    runOne: async (row) => {
      ranRerun.push(row.application);
      return makeResult(out, row.application, "completed");
    },
  });
  expect(codeRerun).toBe(0);
  expect(ranRerun).toEqual(apps.slice(0, 4));
  expect(readResult(rowDirOf(out, apps[2]))).toMatchObject({ kind: "completed" });
  expect(readResult(rowDirOf(out, apps[2]))?.paused).toBeUndefined();

  // 4. An offline sim-refused row between driver-failed rows does not reset the ETS failure streak.
  const outOffline = join(root, "run-offline");
  const ranOffline: string[] = [];
  const codeOffline = await runBatch(batchOptions([listFile, "--out", outOffline]), {
    checkAwake: async () => {},
    installSignals: false,
    runOne: async (row) => {
      ranOffline.push(row.application);
      if (row.application === apps[1]) {
        return makeResult(outOffline, row.application, "sim-refused", "no donor for MV-0705", { offline: true });
      }
      return makeResult(outOffline, row.application, "driver-failed", "the device list of line 1.1 shows no header");
    },
  });
  expect(codeOffline).toBe(3);
  expect(ranOffline).toEqual(apps.slice(0, 4));
  expect(readResult(rowDirOf(outOffline, apps[3]))?.paused)
    .toBe(`3 consecutive driver-failed rows with the same failure (${apps[0]}, ${apps[2]}, ${apps[3]}): the device list of line 1.1 shows no header`);

  // 5. 5 consecutive varying driver-failed rows pause at row 5 without running row 6.
  const outAny = join(root, "run-any");
  const ranAny: string[] = [];
  const codeAny = await runBatch(batchOptions([listFile, "--out", outAny]), {
    checkAwake: async () => {},
    installSignals: false,
    runOne: async (row) => {
      ranAny.push(row.application);
      return makeResult(outAny, row.application, "driver-failed", `distinct failure #${ranAny.length}`);
    },
  });
  const expectedPauseAny = `5 consecutive driver-failed rows without progress (${apps.slice(0, 5).join(", ")}) (last: distinct failure #5)`;
  expect(codeAny).toBe(3);
  expect(ranAny).toEqual(apps.slice(0, 5));
  expect(readResult(rowDirOf(outAny, apps[4]))?.paused).toBe(expectedPauseAny);
  expect(readResult(rowDirOf(outAny, apps[5]))).toBeNull();
  expect(readFileSync(join(outAny, BATCH_LOG), "utf8")).toContain(`paused at row 5/6 ${apps[4]} (cascade): ${expectedPauseAny}`);
});

// Awaits a rejection cleanly under oxlint's typescript/await-thenable rule (bun-types' rejects.toThrow is not typed as PromiseLike).
const rejectMessage = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => { throw new Error("expected promise to reject"); },
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );

const LOCK_TEST_APP = "M-0001_A-0001-11-AAAA";

function writeSingleRowList(dir: string, application = LOCK_TEST_APP): string {
  const listFile = join(dir, "list.json");
  writeFileSync(listFile, JSON.stringify({
    format: CATALOGUE_LIST_FORMAT,
    rows: [{
      application,
      manufacturer: application.slice(0, 6),
      manufacturerName: "Test",
      mask: "07B0",
      version: "1.1",
      name: application,
      orderNumber: "ON-1",
      orderNumbers: ["ON-1"],
      catalogueEntries: 1,
    }],
  }));
  return listFile;
}

function completedBatchResult(out: string, application = LOCK_TEST_APP): RowResult {
  mkdirSync(rowDirOf(out, application), { recursive: true });
  return {
    format: RESULT_FORMAT,
    application,
    manufacturer: application.slice(0, 6),
    mask: "07B0",
    orderNumber: "ON-1",
    kind: "completed",
    minutes: 0.1,
    startedAt: "2026-11-29T12:00:00.000Z",
    endedAt: "2026-11-29T12:00:06.000Z",
    attempts: [{ kind: "completed", minutes: 0.1 }],
  };
}

test("runBatch acquires and releases .batch.lock on normal completion, pause, and thrown error", async () => {
  const root = tempDir("ets-batch-lock-lifecycle-");
  const listFile = writeSingleRowList(root);

  // 1. Normal completion (return 0): lock exists during checkAwake and runOne, removed afterwards.
  const outOk = join(root, "ok");
  const lockOk = join(outOk, BATCH_LOCK);
  let seenDuringAwake = false;
  let seenDuringRow: { pid?: number; token?: string; startedAt?: string } | null = null;
  const codeOk = await runBatch(batchOptions([listFile, "--out", outOk]), {
    installSignals: false,
    checkAwake: async () => { seenDuringAwake = existsSync(lockOk); },
    runOne: async () => {
      seenDuringRow = JSON.parse(readFileSync(lockOk, "utf8")) as { pid?: number; token?: string; startedAt?: string };
      return completedBatchResult(outOk);
    },
  });
  expect(codeOk).toBe(0);
  expect(seenDuringAwake).toBe(true);
  expect(seenDuringRow).toMatchObject({ pid: process.pid, token: expect.any(String), startedAt: expect.any(String) });
  expect(existsSync(lockOk)).toBe(false);

  // 2. Pause exit (return 3): lock removed afterwards.
  const outPause = join(root, "pause");
  const lockPause = join(outPause, BATCH_LOCK);
  let lockSeenOnPause = false;
  const codePause = await runBatch(batchOptions([listFile, "--out", outPause]), {
    installSignals: false,
    checkAwake: async () => {},
    runOne: async () => {
      lockSeenOnPause = existsSync(lockPause);
      return { pause: { kind: "pause", reason: "host", why: "ssh timeout" } };
    },
  });
  expect(codePause).toBe(3);
  expect(lockSeenOnPause).toBe(true);
  expect(existsSync(lockPause)).toBe(false);

  // 3. Thrown error inside runOne: lock removed afterwards.
  const outErr = join(root, "err");
  const lockErr = join(outErr, BATCH_LOCK);
  expect(await rejectMessage(runBatch(batchOptions([listFile, "--out", outErr]), {
    installSignals: false,
    checkAwake: async () => {},
    runOne: async () => {
      expect(existsSync(lockErr)).toBe(true);
      throw new Error("boom in row");
    },
  }))).toContain("boom in row");
  expect(existsSync(lockErr)).toBe(false);

  // 4. Thrown error inside checkAwake (before batch.log starts): lock removed afterwards and batch.log untouched.
  const outAwakeErr = join(root, "awake-err");
  const lockAwakeErr = join(outAwakeErr, BATCH_LOCK);
  expect(await rejectMessage(runBatch(batchOptions([listFile, "--out", outAwakeErr]), {
    installSignals: false,
    checkAwake: async () => {
      expect(existsSync(lockAwakeErr)).toBe(true);
      throw new Error("switch.x390_wach is off");
    },
    runOne: async () => { throw new Error("should not run"); },
  }))).toContain("switch.x390_wach is off");
  expect(existsSync(lockAwakeErr)).toBe(false);
  expect(existsSync(join(outAwakeErr, BATCH_LOG))).toBe(false);
});

test("runBatch refuses a live .batch.lock without calling checkAwake or runOne, and recovers cleanly from a stale lock", async () => {
  const root = tempDir("ets-batch-lock-contention-");
  const listFile = writeSingleRowList(root);

  // 1. Existing live lockfile refuses immediately before checkAwake / runOne / batch.log, leaves lockfile intact, and
  //    removes signal listeners installed before lock acquisition.
  const outLive = join(root, "live");
  mkdirSync(outLive, { recursive: true });
  const liveLockPath = join(outLive, BATCH_LOCK);
  const liveLockBody = `${JSON.stringify({ pid: 424242, token: "live-owner", startedAt: "2026-11-29T16:45:00.000Z" })}\n`;
  writeFileSync(liveLockPath, liveLockBody);
  const beforeSigint = process.listeners("SIGINT").length;
  const beforeSigterm = process.listeners("SIGTERM").length;
  let awakeCalls = 0;
  let rowCalls = 0;
  expect(await rejectMessage(runBatch(batchOptions([listFile, "--out", outLive]), {
    installSignals: true,
    isPidAlive: (pid) => pid === 424242,
    checkAwake: async () => { awakeCalls++; },
    runOne: async () => { rowCalls++; return completedBatchResult(outLive); },
  }))).toContain(`locked by live PID 424242 (${liveLockPath}, started 2026-11-29T16:45:00.000Z)`);
  expect([awakeCalls, rowCalls]).toEqual([0, 0]);
  expect([process.listeners("SIGINT").length, process.listeners("SIGTERM").length]).toEqual([beforeSigint, beforeSigterm]);
  expect(existsSync(join(outLive, BATCH_LOG))).toBe(false);
  expect(readFileSync(liveLockPath, "utf8")).toBe(liveLockBody);

  // 2. Concurrent second runBatch() while first is mid-row is refused and does not disturb the first run's lock.
  const outConcurrent = join(root, "concurrent");
  const concurrentLockPath = join(outConcurrent, BATCH_LOCK);
  let secondAwakeCalls = 0;
  let secondRowCalls = 0;
  let holderToken = "";
  const firstCode = await runBatch(batchOptions([listFile, "--out", outConcurrent]), {
    installSignals: false,
    checkAwake: async () => {},
    runOne: async () => {
      const held = JSON.parse(readFileSync(concurrentLockPath, "utf8")) as { pid: number; token: string };
      holderToken = held.token;
      expect(await rejectMessage(runBatch(batchOptions([listFile, "--out", outConcurrent]), {
        installSignals: false,
        checkAwake: async () => { secondAwakeCalls++; },
        runOne: async () => { secondRowCalls++; return completedBatchResult(outConcurrent); },
      }))).toContain(`locked by live PID ${process.pid} (${concurrentLockPath}`);
      // First run's lock is still intact with the same token.
      expect((JSON.parse(readFileSync(concurrentLockPath, "utf8")) as { token: string }).token).toBe(holderToken);
      return completedBatchResult(outConcurrent);
    },
  });
  expect(firstCode).toBe(0);
  expect([secondAwakeCalls, secondRowCalls]).toEqual([0, 0]);
  expect(existsSync(concurrentLockPath)).toBe(false);

  // 3. Stale lockfile (dead PID) is replaced and cleaned up cleanly after the batch completes.
  const outStale = join(root, "stale");
  mkdirSync(outStale, { recursive: true });
  const staleLockPath = join(outStale, BATCH_LOCK);
  writeFileSync(staleLockPath, `${JSON.stringify({ pid: 999999, token: "dead-owner", startedAt: "2026-11-29T10:00:00.000Z" })}\n`);
  let replacedMeta: { pid?: number; token?: string } | null = null;
  const staleCode = await runBatch(batchOptions([listFile, "--out", outStale]), {
    installSignals: false,
    isPidAlive: (pid) => pid === process.pid,
    checkAwake: async () => {},
    runOne: async () => {
      replacedMeta = JSON.parse(readFileSync(staleLockPath, "utf8")) as { pid?: number; token?: string };
      return completedBatchResult(outStale);
    },
  });
  expect(staleCode).toBe(0);
  expect(replacedMeta).toMatchObject({ pid: process.pid });
  expect(replacedMeta!.token).not.toBe("dead-owner");
  expect(existsSync(staleLockPath)).toBe(false);
  expect(readdirSync(outStale).filter((f) => f.startsWith(BATCH_LOCK))).toEqual([]);
});

test("acquireBatchLock handles reclaim-guard contention, partial-write races, unreadable locks, and ownership-checked release", async () => {
  const root = tempDir("ets-batch-lock-races-");

  // 1. Live reclaim-guard contention: contender waits without deleting the live guard, then refuses once the winner finishes.
  const outReclaimLive = join(root, "reclaim-live");
  mkdirSync(outReclaimLive, { recursive: true });
  const liveLock = join(outReclaimLive, BATCH_LOCK);
  const liveReclaim = join(outReclaimLive, BATCH_LOCK_RECLAIM);
  writeFileSync(liveLock, `${JSON.stringify({ pid: 11111, token: "stale", startedAt: "2026-11-29T00:00:00.000Z" })}\n`);
  const guardBody = `${JSON.stringify({ pid: 22222, token: "reclaimer", startedAt: "2026-11-29T16:45:00.000Z" })}\n`;
  writeFileSync(liveReclaim, guardBody);
  let reclaimWaits = 0;
  expect(await rejectMessage(acquireBatchLock(outReclaimLive, {
    pid: 33333,
    token: "contender",
    isPidAlive: (p) => p === 22222 || p === 33333,
    maxAttempts: 4,
    retryDelayMs: 1,
    wait: async () => {
      reclaimWaits++;
      expect(readFileSync(liveReclaim, "utf8")).toBe(guardBody);
      writeFileSync(liveLock, `${JSON.stringify({ pid: 22222, token: "winner", startedAt: "2026-11-29T16:45:01.000Z" })}\n`);
      unlinkSync(liveReclaim);
    },
  }))).toContain(`locked by live PID 22222 (${liveLock}`);
  expect(reclaimWaits).toBe(1);
  expect(JSON.parse(readFileSync(liveLock, "utf8"))).toMatchObject({ pid: 22222, token: "winner" });

  // 2. Wedged reclaim guard (persists across all attempts): refuses loudly naming the guard without deleting it.
  const outReclaimStuck = join(root, "reclaim-stuck");
  mkdirSync(outReclaimStuck, { recursive: true });
  const stuckLock = join(outReclaimStuck, BATCH_LOCK);
  const stuckReclaim = join(outReclaimStuck, BATCH_LOCK_RECLAIM);
  writeFileSync(stuckLock, `${JSON.stringify({ pid: 11111, token: "stale", startedAt: "2026-11-29T00:00:00.000Z" })}\n`);
  writeFileSync(stuckReclaim, "");
  let stuckWaits = 0;
  expect(await rejectMessage(acquireBatchLock(outReclaimStuck, {
    pid: 33333,
    token: "contender",
    isPidAlive: (p) => p === 33333,
    maxAttempts: 3,
    retryDelayMs: 1,
    wait: async () => { stuckWaits++; },
  }))).toContain(`batch lock reclaim guard ${stuckReclaim} after 3 attempts; verify no batch is running and remove it manually`);
  expect(stuckWaits).toBe(2);
  expect(existsSync(stuckReclaim)).toBe(true);
  expect(existsSync(stuckLock)).toBe(true);

  // 3. True multi-process stale-lock race: two Bun processes contend simultaneously via a GO barrier; the winner holds
  //    the lock until the parent observes the loser's refusal and closes stdin (no timing window).
  const outMulti = join(root, "multi-proc");
  mkdirSync(outMulti, { recursive: true });
  writeFileSync(join(outMulti, BATCH_LOCK), `${JSON.stringify({ pid: 99999999, token: "stale", startedAt: "2026-11-29T00:00:00.000Z" })}\n`);
  const driverPath = join(import.meta.dir, "ets-driver.ts");
  const script = `
import { createInterface } from "node:readline";
import { acquireBatchLock } from ${JSON.stringify(driverPath)};
const rl = createInterface({ input: process.stdin });
const lines = rl[Symbol.asyncIterator]();
console.log("READY");
await lines.next();
try {
  const lock = await acquireBatchLock(${JSON.stringify(outMulti)});
  console.log("WON " + process.pid);
  await lines.next();
  lock.release();
} catch (e) {
  console.log("REFUSED " + (e instanceof Error ? e.message : String(e)));
  process.exit(1);
} finally {
  rl.close();
}
`;
  const spawnContender = () => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    let settledReady = false;
    let resolveEvent!: (kind: "won" | "done") => void;
    let resolvedEvent = false;
    const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
    const event = new Promise<"won" | "done">((r) => { resolveEvent = r; });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (!settledReady && stdout.includes("READY\n")) { settledReady = true; resolveReady(); }
      if (!resolvedEvent && /WON \d+\n/.test(stdout)) { resolvedEvent = true; resolveEvent("won"); }
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => {
      if (!settledReady) { settledReady = true; rejectReady(err); }
    });
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      child.on("close", (code) => {
        if (!settledReady) {
          settledReady = true;
          rejectReady(new Error(`contender exited before READY (code ${code}): ${stderr || stdout}`));
        }
        if (!resolvedEvent) { resolvedEvent = true; resolveEvent("done"); }
        resolve({ code, stdout, stderr });
      });
    });
    return { child, ready, event, done };
  };
  const [p1, p2] = [spawnContender(), spawnContender()];
  try {
    await Promise.all([p1.ready, p2.ready]);
    p1.child.stdin.write("GO\n");
    p2.child.stdin.write("GO\n");
    const [e1, e2] = await Promise.all([p1.event, p2.event]);
    expect([e1, e2].sort()).toEqual(["done", "won"]);
    // Release the winner only after the loser has already exited with refusal.
    const winnerProc = e1 === "won" ? p1 : p2;
    winnerProc.child.stdin.end("RELEASE\n");
    const results = await Promise.all([p1.done, p2.done]);
    const won = results.filter((r) => r.code === 0);
    const refused = results.filter((r) => r.code === 1);
    expect(won.length).toBe(1);
    expect(refused.length).toBe(1);
    const winnerPid = won[0].stdout.match(/WON (\d+)/)?.[1];
    expect(winnerPid).toBeTruthy();
    expect(refused[0].stdout).toContain(`locked by live PID ${winnerPid}`);
    expect(readdirSync(outMulti).filter((f) => f.startsWith(BATCH_LOCK))).toEqual([]);
  } finally {
    p1.child.kill("SIGKILL");
    p2.child.kill("SIGKILL");
  }

  // 4. Empty/partial lockfile populated mid-retry by a live winner: contender waits, sees live PID, and does not delete it.
  const outPartial = join(root, "partial");
  mkdirSync(outPartial, { recursive: true });
  const partialLockPath = join(outPartial, BATCH_LOCK);
  writeFileSync(partialLockPath, "");
  let waitCount = 0;
  expect(await rejectMessage(acquireBatchLock(outPartial, {
    pid: 44444,
    token: "contender",
    isPidAlive: (p) => p === 55555,
    maxAttempts: 4,
    retryDelayMs: 1,
    wait: async () => {
      waitCount++;
      if (waitCount === 2) {
        writeFileSync(partialLockPath, `${JSON.stringify({ pid: 55555, token: "winner", startedAt: "2026-11-29T16:45:00.000Z" })}\n`);
      }
    },
  }))).toContain(`locked by live PID 55555 (${partialLockPath}`);
  expect(waitCount).toBe(2);
  expect(JSON.parse(readFileSync(partialLockPath, "utf8"))).toMatchObject({ pid: 55555, token: "winner" });

  // 5. Permanently unreadable lockfile refuses loudly after bounded retries without deleting the file.
  const outCorrupt = join(root, "corrupt");
  mkdirSync(outCorrupt, { recursive: true });
  const corruptLockPath = join(outCorrupt, BATCH_LOCK);
  writeFileSync(corruptLockPath, "{truncated");
  let corruptWaits = 0;
  expect(await rejectMessage(acquireBatchLock(outCorrupt, {
    maxAttempts: 3,
    retryDelayMs: 1,
    wait: async () => { corruptWaits++; },
  }))).toContain(`lock ${corruptLockPath} exists but contains unreadable metadata`);
  expect(corruptWaits).toBe(2);
  expect(readFileSync(corruptLockPath, "utf8")).toBe("{truncated");

  // 6. Fast-path swap race: if the previous owner exits and a newcomer replaces .batch.lock between re-read and
  //    isPidAlive(), the reclaimer must not unlink the newcomer's lock and instead refuses with the newcomer's PID.
  const outSwap = join(root, "swap-race");
  mkdirSync(outSwap, { recursive: true });
  const swapLockPath = join(outSwap, BATCH_LOCK);
  writeFileSync(swapLockPath, `${JSON.stringify({ pid: 11111, token: "exiting-owner", startedAt: "2026-11-29T16:40:00.000Z" })}\n`);
  const newcomerBody = `${JSON.stringify({ pid: 22222, token: "newcomer", startedAt: "2026-11-29T16:45:00.000Z" })}\n`;
  let deadChecks = 0;
  expect(await rejectMessage(acquireBatchLock(outSwap, {
    pid: 44444,
    token: "reclaimer",
    isPidAlive: (p) => {
      if (p === 11111) {
        deadChecks++;
        if (deadChecks === 2) writeFileSync(swapLockPath, newcomerBody);
        return false;
      }
      return p === 22222;
    },
    retryDelayMs: 1,
  }))).toContain(`locked by live PID 22222 (${swapLockPath}`);
  expect(deadChecks).toBe(2);
  expect(readFileSync(swapLockPath, "utf8")).toBe(newcomerBody);
  expect(existsSync(join(outSwap, BATCH_LOCK_RECLAIM))).toBe(false);

  // 7. Ownership check on release: never deletes a lockfile replaced by a different token or PID, and ignores ENOENT.
  const outOwn = join(root, "ownership");
  mkdirSync(outOwn, { recursive: true });
  const lockA = await acquireBatchLock(outOwn, { pid: 77777, token: "token-a" });
  const foreignBody = `${JSON.stringify({ pid: 77777, token: "token-b", startedAt: "2026-11-29T17:00:00.000Z" })}\n`;
  writeFileSync(lockA.path, foreignBody);
  expect(releaseBatchLock(lockA.path, { pid: 77777, token: "token-a" })).toBe(false);
  expect(lockA.release()).toBe(false);
  expect(readFileSync(lockA.path, "utf8")).toBe(foreignBody);
  expect(releaseBatchLock(lockA.path, { pid: 88888, token: "token-b" })).toBe(false);
  expect(readFileSync(lockA.path, "utf8")).toBe(foreignBody);
  expect(releaseBatchLock(lockA.path, { pid: 77777, token: "token-b" })).toBe(true);
  expect(existsSync(lockA.path)).toBe(false);
  expect(releaseBatchLock(lockA.path, { pid: 77777, token: "token-b" })).toBe(false);
});

test("runBatch signal handler releases .batch.lock before exiting on SIGTERM and SIGINT", async () => {
  const root = tempDir("ets-batch-lock-signal-");
  const listFile = writeSingleRowList(root);

  for (const [sig, expectedCode] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
    const out = join(root, sig.toLowerCase());
    const lockPath = join(out, BATCH_LOCK);
    const beforeListeners = process.listeners(sig).length;
    const exits: { code: number; lockPresentAtExit: boolean }[] = [];

    const returnCode = await runBatch(batchOptions([listFile, "--out", out]), {
      installSignals: true,
      checkAwake: async () => {},
      exit: (code) => {
        exits.push({ code, lockPresentAtExit: existsSync(lockPath) });
      },
      runOne: async () => {
        expect(existsSync(lockPath)).toBe(true);
        const listeners = process.listeners(sig);
        expect(listeners.length).toBe(beforeListeners + 1);
        const handler = listeners[listeners.length - 1] as () => void;
        handler();
        // A second signal while shutting down is ignored (no duplicate exit).
        handler();
        return { pause: { kind: "pause", reason: "host", why: "ignored because stopping" } };
      },
    });

    expect(returnCode).toBe(1);
    expect(exits).toEqual([{ code: expectedCode, lockPresentAtExit: false }]);
    expect(existsSync(lockPath)).toBe(false);
    expect(process.listeners(sig).length).toBe(beforeListeners);
    expect(readFileSync(join(out, BATCH_LOG), "utf8")).toContain(`stopped by ${sig} at row 1/1 ${LOCK_TEST_APP}`);
  }
});

corpusDescribe("offline donor pre-check for batch rows", () => {
  const row = (application: string, mask: string) => ({
    application, manufacturer: application.slice(0, 6), mask,
  });

  test("refuses a no-donor row (plain or gzipped), proceeds on qualifying and own-unit rows, and falls back when ProductStore data is missing or malformed", async () => {
    const store = tempDir("ets-precheck-store-");
    const put = (app: string, content: string | Buffer) => {
      const mfr = app.slice(0, 6);
      mkdirSync(join(store, mfr, app), { recursive: true });
      writeFileSync(join(store, mfr, app, "A"), content);
    };

    // 1. A no-donor catalogue row (plain and gzipped): returns the exact chooseDonor() refusal.
    const noDonorApp = "M-0008_A-10D7-11-FFFF";
    const noDonorXml = catalogueXml("M-0008_A-10D7-11-2783-O000A.xml.gz").replaceAll("M-0008_A-10D7-11-2783-O000A", noDonorApp);
    put(noDonorApp, noDonorXml);
    const r1 = await batchRowPrecheck(row(noDonorApp, "0705"), (m, a) => readProductStoreApp(m, a, store));
    expect("refused" in r1 && r1.refused).toContain("no donor for MV-0705");

    put(noDonorApp, gzipSync(Buffer.from(noDonorXml, "utf8")));
    const r1Gz = await batchRowPrecheck(row(noDonorApp, "0705"), (m, a) => readProductStoreApp(m, a, store));
    expect(r1Gz).toEqual(r1);

    // 2. A qualifying catalogue row proceeds to ETS with its chosen donor.
    const okApp = "M-0083_A-0137-20-7EB2";
    put(okApp, catalogueXml(`${okApp}.xml.gz`));
    expect(await batchRowPrecheck(row(okApp, "07B0"), (m, a) => readProductStoreApp(m, a, store))).toEqual({ proceed: true, donor: "gvs-amma" });

    // 3. An application with its own unit in SIM_UNITS (even one chooseDonor() would refuse, like Jung 400021SE)
    //    proceeds directly without consulting ProductStore.
    let called = false;
    const r3 = await batchRowPrecheck(row("M-0004_A-7072-21-99A7-O000A", "07B0"), () => { called = true; return { fallback: "should not be read" }; });
    expect(r3).toEqual({ proceed: true });
    expect(called).toBe(false);

    // 4. Missing, truncated, or mid-file corrupted ProductStore files fall back to ETS (never refuse).
    expect(await batchRowPrecheck(row("M-0008_A-10D7-11-FFFE", "0705"), (m, a) => readProductStoreApp(m, a, store)))
      .toMatchObject({ proceed: true, fallback: expect.stringContaining("missing in local ProductStore") });

    const brokenApp = "M-0008_A-10D7-11-FFFD";
    put(brokenApp, "<KNX><ManufacturerData><AP Id=\"M-0008_A-10D7-11-FFFD\" MaskVersion=\"MV-0705\">");
    expect(await batchRowPrecheck(row(brokenApp, "0705"), (m, a) => readProductStoreApp(m, a, store)))
      .toMatchObject({ proceed: true, fallback: expect.stringContaining("ProductStore XML is malformed") });

    const corruptMid = "M-0008_A-10D7-11-FFFC";
    put(corruptMid, noDonorXml.replaceAll(noDonorApp, corruptMid).replace("</ApplicationProgram>", "</Wrong>"));
    expect(await batchRowPrecheck(row(corruptMid, "0705"), (m, a) => readProductStoreApp(m, a, store)))
      .toMatchObject({ proceed: true, fallback: expect.stringContaining("ProductStore XML is malformed") });
  });

  test("refuses no-product-unit rows offline (LdCtrlCompareMem, choose, contradictory 0/78, malformed LdCtrlCompareProp)", async () => {
    const store = tempDir("ets-precheck-productunit-");
    const baseApp = "M-0083_A-0137-20-7EB2";
    const baseXml = catalogueXml(`${baseApp}.xml.gz`);
    const putVariant = (id: string, extraLoadStep: string) => {
      const mfr = id.slice(0, 6);
      mkdirSync(join(store, mfr, id), { recursive: true });
      const xml = baseXml.replaceAll(baseApp, id).replace("</LoadProcedure>", `${extraLoadStep}</LoadProcedure>`);
      writeFileSync(join(store, mfr, id, "A"), xml);
    };

    const memApp = "M-0083_A-0137-20-FFE1";
    putVariant(memApp, '<LdCtrlCompareMem Address="16384" InlineData="00" />');
    expect(await batchRowPrecheck(row(memApp, "07B0"), (m, a) => readProductStoreApp(m, a, store)))
      .toEqual({ refused: "no product unit: its load procedure holds LdCtrlCompareMem, whose expectation is not modelled" });

    const chooseApp = "M-0083_A-0137-20-FFE2";
    putVariant(chooseApp, '<choose ParamRefId="M-0083_A-0137-20-FFE2_P-1_R-1"><when test="0" /></choose>');
    expect(await batchRowPrecheck(row(chooseApp, "07B0"), (m, a) => readProductStoreApp(m, a, store)))
      .toEqual({ refused: "no product unit: its load procedure holds choose, whose expectation is not modelled" });

    const contraApp = "M-0083_A-0137-20-FFE3";
    putVariant(contraApp, '<LdCtrlCompareProp ObjIdx="0" PropId="78" InlineData="000102030405" /><LdCtrlCompareProp ObjIdx="0" PropId="78" InlineData="000102030406" />');
    expect(await batchRowPrecheck(row(contraApp, "07B0"), (m, a) => readProductStoreApp(m, a, store)))
      .toMatchObject({ refused: expect.stringContaining("no product unit: property 0/78: octet 5 is 05") });

    const malformedApp = "M-0083_A-0137-20-FFE4";
    putVariant(malformedApp, '<LdCtrlCompareProp ObjIdx="0" PropId="78" StartElement="2" InlineData="1234" />');
    expect(await batchRowPrecheck(row(malformedApp, "07B0"), (m, a) => readProductStoreApp(m, a, store)))
      .toMatchObject({ refused: expect.stringContaining("no product unit: LdCtrlCompareProp with malformed/missing inline data or element addressing") });
  });

  test("refuses catalogueUnit() donor-overlay failures offline (0/15 length mismatch, non-zero tail, masked unshown property) without touching ETS or mutating cached donors", async () => {
    const store = tempDir("ets-precheck-catalogueunit-");
    const baseApp = "M-0083_A-0137-20-7EB2";
    const baseXml = catalogueXml(`${baseApp}.xml.gz`);
    const shortOf = new Map([...PRODUCT_STORE_TAGS].map(([short, full]) => [full, short]));
    const toProductStore = (xml: string) =>
      `\uFEFF${xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<(\/?)([A-Za-z_][A-Za-z0-9_:-]*)(?=[\s/>])/g, (m, slash: string | undefined, tag: string | undefined) => {
        if (!tag) return m;
        const short = shortOf.get(tag);
        return short ? `<${slash ?? ""}${short}` : m;
      })}`;
    const putVariant = (id: string, extraLoadStep: string, shorten = false) => {
      const mfr = id.slice(0, 6);
      mkdirSync(join(store, mfr, id), { recursive: true });
      const xml = baseXml.replaceAll(baseApp, id).replace("</LoadProcedure>", `${extraLoadStep}</LoadProcedure>`);
      writeFileSync(join(store, mfr, id, "A"), shorten ? toProductStore(xml) : xml);
      return xml;
    };
    const catalogueUnitError = (id: string, xml: string): string => {
      const spec = catalogueUnitSpec(id, xml);
      if ("refused" in spec) throw new Error(`unexpected donor refusal: ${spec.refused}`);
      try { catalogueUnit(spec); } catch (e) { return (e as Error).message; }
      throw new Error(`expected catalogueUnit() to refuse ${id}`);
    };

    // 1. Shorter whole 0/15 compare (9 octets "BX-514-xx" vs donor's 10 octets, matching M-00A0_A-1036-10-68C0-O0107),
    //    stored in shortened ETS ProductStore XML tag form.
    const shortOrderApp = "M-00A0_A-1036-10-68C0-O0107";
    const shortOrderXml = putVariant(shortOrderApp, '<LdCtrlCompareProp ObjIdx="0" PropId="15" InlineData="42582d3531342d7878" />', true);
    const expectedShort = "no catalogue unit: 0/15: product: LdCtrlCompareProp 0/15 42582d3531342d7878 gives 9 octets 42582d3531342d7878, the donor answers 10; what the unit answers after them is not given";
    expect(catalogueUnitError(shortOrderApp, shortOrderXml)).toBe(expectedShort);
    expect(await batchRowPrecheck(row(shortOrderApp, "07B0"), (m, a) => readProductStoreApp(m, a, store)))
      .toEqual({ refused: expectedShort });

    // End-to-end through runBatch/batchRow: writes sim-refused.txt and batch-result.json (offline: true) without calling ETS.
    const batchOut = join(store, "batch-out");
    const listFile = join(store, "list.json");
    writeFileSync(listFile, JSON.stringify({
      format: CATALOGUE_LIST_FORMAT,
      rows: [{
        application: shortOrderApp,
        manufacturer: "M-00A0",
        manufacturerName: "Test",
        mask: "07B0",
        version: "1.0",
        name: "BX-514-xx",
        orderNumber: "BX-514-xx",
        orderNumbers: ["BX-514-xx"],
        catalogueEntries: 1,
      }],
    }));
    const exitCode = await runBatch(batchOptions([listFile, "--out", batchOut, "--product-store", store]), {
      checkAwake: async () => {},
      installSignals: false,
    });
    expect(exitCode).toBe(0);
    const outRowDir = rowDirOf(batchOut, shortOrderApp);
    expect(readdirSync(outRowDir).sort()).toEqual(["batch-result.json", "sim-refused.txt"]);
    expect(readFileSync(join(outRowDir, "sim-refused.txt"), "utf8")).toBe(`${expectedShort}\n`);
    expect(readResult(outRowDir)).toMatchObject({ kind: "sim-refused", why: expectedShort, offline: true });

    // 2. Longer 0/15 compare with non-zero byte past donor's 10 octets is refused verbatim.
    const longNonZeroApp = "M-0083_A-0137-20-FFE5";
    const longNonZeroXml = putVariant(longNonZeroApp, '<LdCtrlCompareProp ObjIdx="0" PropId="15" InlineData="42582d3531342d78780001" />');
    const expectedLong = "no catalogue unit: 0/15: product: LdCtrlCompareProp 0/15 42582d3531342d78780001 gives 11 octets 42582d3531342d78780001, past the donor's 10, and not zero there";
    expect(catalogueUnitError(longNonZeroApp, longNonZeroXml)).toBe(expectedLong);
    expect(await batchRowPrecheck(row(longNonZeroApp, "07B0"), (m, a) => readProductStoreApp(m, a, store)))
      .toEqual({ refused: expectedLong });

    // 3. Masked compare on a property the donor never showed is refused verbatim.
    const maskedUnshownApp = "M-0083_A-0137-20-FFE6";
    const maskedUnshownXml = putVariant(maskedUnshownApp, '<LdCtrlCompareProp ObjIdx="0" PropId="200" InlineData="01" Mask="01" />');
    const expectedMasked = "no catalogue unit: 0/200: product: LdCtrlCompareProp 0/200 01 mask 01 gives only the bits 01 of it, and donor gvs-amma never showed it";
    expect(catalogueUnitError(maskedUnshownApp, maskedUnshownXml)).toBe(expectedMasked);
    expect(await batchRowPrecheck(row(maskedUnshownApp, "07B0"), (m, a) => readProductStoreApp(m, a, store)))
      .toEqual({ refused: expectedMasked });

    // 4. Longer 0/15 compare with zero tail past donor's 10 octets passes cleanly, and mutating a built
    //    CatalogueUnit's objects cannot corrupt the cached donor model for subsequent rows.
    const longZeroApp = "M-0083_A-0137-20-FFE7";
    putVariant(longZeroApp, '<LdCtrlCompareProp ObjIdx="0" PropId="15" InlineData="42582d3531342d78780000" />');
    expect(await batchRowPrecheck(row(longZeroApp, "07B0"), (m, a) => readProductStoreApp(m, a, store)))
      .toEqual({ proceed: true, donor: "gvs-amma" });

    const cleanApp = "M-0083_A-0137-20-FFE8";
    const cleanXml = putVariant(cleanApp, "");
    const cleanSpec = catalogueUnitSpec(cleanApp, cleanXml);
    if ("refused" in cleanSpec) throw new Error(cleanSpec.refused);
    const built = catalogueUnit(cleanSpec);
    const p15 = built.objects.get(0)!.get(15)!;
    expect(p15.elements![0].toString("hex")).toBe("31414d4d415832324141");
    p15.elements![0] = Buffer.alloc(9);
    expect(await batchRowPrecheck(row(shortOrderApp, "07B0"), (m, a) => readProductStoreApp(m, a, store)))
      .toEqual({ refused: expectedShort });
    expect(catalogueUnit(cleanSpec).objects.get(0)!.get(15)!.elements![0].toString("hex")).toBe("31414d4d415832324141");
  });
});
