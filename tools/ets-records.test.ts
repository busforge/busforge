import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { decodeCheckSums, decodeLoadedImage, loadKnxproj, etsLoadedCompletely, etsNotDownloaded } from "../packages/project/src/index.ts";
import { parseAppConfig, parseLoadProcedures, type AppConfig, type LoadProcedures } from "../packages/product/src/index.ts";
import { crc16Ccitt, crc16CcittFalse } from "../packages/knx/src/flash.ts";
import { iaToNum } from "../packages/knx/src/index.ts";
import { corpusPath, captureText } from "./corpus.ts";
import { corpusDescribe } from "./corpus-test.ts";
import { parseCapture, memoryImage, etsAllocations, reportedTableReferences, deviceConfiguration, deviceRows } from "./etsdiff.ts";
import { sha256 } from "./evidence.ts";
import { gunzipSync } from "node:zlib";
import { storeZip } from "../packages/project/test/ziputil.ts";
import { corpusProjects, counted, countedMismatches, countMismatches, loadedImageComparison, readEtsRecords, recordDevice, recordedAppXml, recordsToStartFrom, tally, type DeviceRecord, type EtsRecords, type PinnedCount } from "./ets-records.ts";

// ETS's own record of its last download of a device, kept in every project it saves
// (docs/verification.md, "ETS's download record"), held against Busforge's images offline: for every
// device of every corpus project that carries one, each byte ETS's record marks as its own equals the
// byte Busforge builds for the configuration the project stores. The projects are read through
// captures/ets-download-records.json.gz (tools/ets-records.ts), because most of them are
// password-protected. The lists below name devices by application and count projects, so no
// installation's addresses or files are named here.

// Generous: parsing the Jung and the OpenKNX applications alone takes seconds, and the comparison builds
// every distinct device configuration of the corpus projects.
const TIMEOUT = 300_000;

// Compact expansion helpers for multi-byte Busforge deviations pinned below, each sorted in canonical counted() order
// so KNOWN_DEVIATIONS itself stays un-sorted and the canonical-order check still catches mis-ordered entries.
const named = (k: string) => k.slice(k.indexOf(": ") + 2);
const byNamed = (a: string, b: string) => (named(a) < named(b) ? -1 : named(a) > named(b) ? 1 : 0);
const byteDeviations = (name: string, app: string, obj: number, bytes: readonly (readonly [number, string, string])[]): string[] =>
  bytes.map(([off, bf, ets]) => `${name}: ${app} object ${obj} at ${off}: Busforge ${bf}, ETS ${ets} (1 project)`).sort(byNamed);
const rawZeroDeviations = (name: string, app: string, obj: number, start: number, etsHex: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < etsHex.length; i += 2) {
    const b = etsHex.slice(i, i + 2);
    if (b !== "00") out.push(`${name}: ${app} object ${obj} at ${start + i / 2}: Busforge 00, ETS ${b} (1 project)`);
  }
  return out.sort(byNamed);
};

// Active TypeRawData parameter P-151 (Y_DA1_Kennlinien, 512 B base64 at offset 3123, Access="None") is skipped because
// parseAppConfig leaves TypeRawData sizeInBit=0; ETS writes 4-byte BE length (00000200) + 512 bytes (516 B total).
const SIEMENS_3031_P151_HEX =
  "00000200000000100020003000400050006000700080009100a100b100c100d100e100f1010101110121013101410151016101710181019101a201b201c201d2" +
  "01e201f2020202120222023202420252026202720282029202a302b302c302d302e302f3030303130323033303430353036303730383039303a303b403c403d4" +
  "03e403f4040404140424043404440454046404740484049404a404b504c504d504e504f5050505150525053505450555056505750585059505a505b505c605d6" +
  "05e605f6060606160626063606460656066606760686069606a606b606c606d706e706f7070707170727073707470757076707770787079707a707b707c707d7" +
  "07e807f8080808180828083808480858086808780888089808a808b808c808d808e908f9090909190929093909490959096909790989099909a909b909c909d9" +
  "09e909fa0a0a0a1a0a2a0a3a0a4a0a5a0a6a0a7a0a8a0a9a0aaa0aba0aca0ada0aea0afb0b0b0b1b0b2b0b3b0b4b0b5b0b6b0b7b0b8b0b9b0bab0bbb0bcb0bdb" +
  "0beb0bfb0c0c0c1c0c2c0c3c0c4c0c5c0c6c0c7c0c8c0c9c0cac0cbc0ccc0cdc0cec0cfc0d0c0d1d0d2d0d3d0d4d0d5d0d6d0d7d0d8d0d9d0dad0dbd0dcd0ddd" +
  "0ded0dfd0e0d0e1d0e2e0e3e0e4e0e5e0e6e0e7e0e8e0e9e0eae0ebe0ece0ede0eee0efe0f0e0f1e0f2f0f3f0f4f0f5f0f6f0f7f0f8f0f9f0faf0fbf0fcf0fdf" +
  "0fef0fff";

// Where ETS's record differs from Busforge's image. Each is named and explained in the corpus,
// internal/ets-download-record-deviations.md; a difference not listed here fails, and so does a listed
// one that is gone.
const KNOWN_DEVIATIONS = [
  ...rawZeroDeviations("siemens-3031-type-raw-data-unencoded", "M-0001_A-3031-22-F7F8-O000A", 4, 3123, SIEMENS_3031_P151_HEX),
  // 24-bit TypeTime Unit="PackedDaysHoursMinutesAndSeconds" encoded as big-endian integer instead of packed [s, m, h].
  ...byteDeviations("merten-1337-type-time-packed-units", "M-000C_A-1337-10-C0E0", 4, [
    [37, "00", "01"], [38, "3c", "00"], [46, "00", "1e"], [48, "1e", "00"], [50, "00", "0a"], [52, "0a", "00"], [54, "00", "1e"], [56, "1e", "00"],
    [61, "00", "0a"], [63, "0a", "00"], [65, "00", "1e"], [67, "1e", "00"], [78, "00", "1e"], [80, "1e", "00"], [84, "01", "05"], [85, "2c", "00"],
    [103, "03", "0f"], [104, "84", "00"], [119, "01", "05"], [120, "2c", "00"], [123, "03", "0f"], [124, "84", "00"], [137, "00", "1e"], [139, "1e", "00"],
    [143, "01", "05"], [144, "2c", "00"], [162, "03", "0f"], [163, "84", "00"], [178, "01", "05"], [179, "2c", "00"], [182, "03", "0f"], [183, "84", "00"],
    [190, "01", "05"], [191, "2c", "00"], [193, "03", "0f"], [194, "84", "00"], [220, "01", "05"], [221, "2c", "00"], [250, "03", "0f"], [251, "84", "00"],
    [256, "01", "05"], [257, "2c", "00"], [267, "03", "0f"], [268, "84", "00"],
  ]),
  // Unplaced Access="None" memory-backed parameter P-51_R-51 evaluated in <choose><when test="!=255"> activates CO #4.
  "gewiss-000c-choose-unplaced-access-none-memory-param: M-0019_A-000C-11-DE9F-O00FC object 3 at 8: Busforge 4b, ETS 00 (1 project)",
  // 24-bit TypeTime Unit="PackedDaysHoursMinutesAndSeconds" encoded as raw big-endian integer instead of packed [s, m, h].
  ...byteDeviations("gewiss-000c-type-time-packed-units", "M-0019_A-000C-11-DE9F-O00FC", 4, [
    [336, "00", "01"], [337, "3c", "00"], [340, "00", "02"], [342, "02", "00"], [371, "00", "01"], [372, "3c", "00"], [380, "00", "01"], [381, "3c", "00"],
    [393, "0e", "00"], [394, "10", "01"], [405, "0e", "00"], [406, "10", "01"], [427, "00", "01"], [428, "3c", "00"], [436, "03", "0f"], [437, "84", "00"],
    [445, "00", "01"], [446, "3c", "00"], [456, "00", "01"], [457, "3c", "00"], [552, "00", "01"], [553, "3c", "00"], [560, "00", "01"], [561, "3c", "00"],
    [571, "0e", "00"], [572, "10", "01"], [581, "0e", "00"], [582, "10", "01"], [599, "00", "01"], [600, "3c", "00"], [606, "03", "0f"], [607, "84", "00"],
    [615, "00", "01"], [616, "3c", "00"], [625, "00", "01"], [626, "3c", "00"], [702, "00", "01"], [703, "3c", "00"], [733, "00", "01"], [734, "3c", "00"],
    [744, "00", "01"], [745, "3c", "00"], [761, "0e", "00"], [762, "10", "01"], [777, "0e", "00"], [778, "10", "01"], [809, "00", "01"], [810, "3c", "00"],
    [820, "00", "01"], [821, "3c", "00"], [837, "0e", "00"], [838, "10", "01"], [853, "0e", "00"], [854, "10", "01"], [906, "00", "01"], [907, "3c", "00"],
    [928, "00", "01"], [929, "3c", "00"], [934, "03", "0f"], [935, "84", "00"], [945, "03", "0f"], [946, "84", "00"], [954, "00", "01"], [955, "3c", "00"],
    [967, "00", "01"], [968, "3c", "00"], [985, "03", "0f"], [986, "84", "00"], [996, "03", "0f"], [997, "84", "00"], [1005, "00", "01"], [1006, "3c", "00"],
    [1018, "00", "01"], [1019, "3c", "00"], [1036, "03", "0f"], [1037, "84", "00"], [1047, "38", "00"], [1048, "40", "04"], [1056, "00", "01"], [1057, "3c", "00"],
    [1069, "00", "01"], [1070, "3c", "00"], [1087, "03", "0f"], [1088, "84", "00"], [1098, "38", "00"], [1099, "40", "04"], [1107, "00", "01"], [1108, "3c", "00"],
    [1120, "00", "01"], [1121, "3c", "00"], [1139, "00", "01"], [1140, "3c", "00"], [1165, "0e", "00"], [1166, "10", "01"], [1219, "00", "01"], [1220, "3c", "00"],
    [1241, "00", "01"], [1242, "3c", "00"], [1247, "03", "0f"], [1248, "84", "00"], [1258, "03", "0f"], [1259, "84", "00"], [1267, "00", "01"], [1268, "3c", "00"],
    [1280, "00", "01"], [1281, "3c", "00"], [1298, "03", "0f"], [1299, "84", "00"], [1309, "03", "0f"], [1310, "84", "00"], [1318, "00", "01"], [1319, "3c", "00"],
    [1331, "00", "01"], [1332, "3c", "00"], [1349, "03", "0f"], [1350, "84", "00"], [1360, "38", "00"], [1361, "40", "04"], [1369, "00", "01"], [1370, "3c", "00"],
    [1382, "00", "01"], [1383, "3c", "00"], [1400, "03", "0f"], [1401, "84", "00"], [1411, "38", "00"], [1412, "40", "04"], [1420, "00", "01"], [1421, "3c", "00"],
    [1433, "00", "01"], [1434, "3c", "00"], [1452, "00", "01"], [1453, "3c", "00"], [1478, "0e", "00"], [1479, "10", "01"], [1490, "00", "01"], [1491, "3c", "00"],
    [1507, "0e", "00"], [1508, "10", "01"], [1518, "00", "01"], [1519, "3c", "00"], [1534, "0e", "00"], [1535, "10", "01"], [1544, "00", "01"], [1545, "3c", "00"],
    [1550, "00", "01"], [1551, "3c", "00"], [1583, "00", "01"], [1584, "3c", "00"], [1598, "00", "01"], [1599, "3c", "00"], [1610, "00", "01"], [1611, "3c", "00"],
    [1622, "00", "01"], [1623, "3c", "00"], [1634, "00", "01"], [1635, "3c", "00"], [1669, "00", "01"], [1670, "3c", "00"], [1709, "00", "01"], [1710, "3c", "00"],
    [1749, "00", "01"], [1750, "3c", "00"], [1767, "00", "01"], [1768, "3c", "00"], [1781, "00", "01"], [1782, "3c", "00"], [2126, "00", "01"], [2127, "3c", "00"],
    [2147, "00", "01"], [2148, "3c", "00"], [2176, "00", "01"], [2177, "3c", "00"], [2205, "00", "01"], [2206, "3c", "00"], [2250, "00", "01"], [2251, "3c", "00"],
    [2262, "00", "01"], [2263, "3c", "00"], [2274, "00", "01"], [2275, "3c", "00"], [2286, "00", "01"], [2287, "3c", "00"], [2297, "00", "01"], [2298, "3c", "00"],
    [2310, "00", "01"], [2311, "3c", "00"], [2322, "00", "01"], [2323, "3c", "00"], [2334, "00", "01"], [2335, "3c", "00"], [2346, "00", "01"], [2347, "3c", "00"],
    [2357, "00", "01"], [2358, "3c", "00"], [2363, "02", "0a"], [2364, "58", "00"], [2388, "02", "0a"], [2389, "58", "00"], [2598, "00", "01"], [2599, "3c", "00"],
    [2789, "00", "01"], [2790, "3c", "00"],
  ]),
  // Inactive Access="None" parameter P-23 (Value="100" = 0x0064) skipped under MinEtsVersion="5.0" (no DownloadInvisibleParameters).
  "arcus-002c-hidden-access-none-default: M-0076_A-002C-01-0748 object 4 at 7: Busforge 00, ETS 64 (1 project)",
  // ETS's record of the com-object table dates from a download when object 3 had no link, and was not
  // written again after the project linked it; ETS's own later download writes 0x4f for the linked object.
  "gvs-amma-object-3-record-older-than-its-link: M-0085_A-0072-30-69AA object 3 at 6: Busforge 4f, ETS 4b (1 project)",
  // Inactive Access="None" parameters (P-1401..P-1694, Value="0") skipped under MinEtsVersion="5.0" (no DownloadInvisibleParameters).
  ...byteDeviations("m018a-0002-hidden-access-none-default", "M-018A_A-0002-11-CB24", 4, [
    [46, "01", "00"], [49, "10", "00"], [78, "02", "00"], [81, "28", "00"], [110, "03", "00"], [113, "30", "00"], [142, "04", "00"], [145, "30", "00"],
    [174, "ff", "00"], [175, "ff", "00"], [177, "30", "00"], [209, "10", "00"], [241, "10", "00"], [273, "10", "00"], [305, "10", "00"], [337, "10", "00"],
  ]),
];

// The devices with a record that are not compared, each with why: ETS marks a part of the device as
// changed since that download, so the record no longer shows the project's configuration, or Busforge
// refuses the device's full download.
const NOT_COMPARED = [
  "M-0004_A-1111-12-8CCD-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0004_A-7072-21-99A7-O000A not loaded: links (1 project)",
  "M-0004_A-7072-21-99A7-O000A not loaded: parameters (2 projects)",
  "M-0006_A-C016-10-A81B-O00C5 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0006_A-C017-11-8BA5-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0009_A-20D0-11-5704-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0022_A-20D3-11-4134-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0022_A-20D4-11-FFF7-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0072_A-F150-10-FA59 refused: COM_OBJECT_TABLE_EMPTY (1 project)",
  "M-0073_A-204C-14-8903 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0073_A-204D-10-5809 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0083_A-0004-32-A137 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0083_A-0005-32-5189 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0085_A-002B-21-4744 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0085_A-0072-30-69AA not loaded: links (13 projects)",
  "M-0088_A-1087-10-2458-O00C9 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-00A7_A-2101-10-A85C refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-00A7_A-2103-10-DB2A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-00BE_A-1036-11-8ECA-O00C9 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0107_A-014B-10-63A7 refused: PARAM_BYTE_ORDER_UNSUPPORTED (1 project)",
  "M-011E_A-2151-10-2E64-O0072 refused: COM_OBJECT_TABLE_EMPTY (1 project)",
  "M-0148_A-0001-20-A670-O0148 refused: LOAD_PROCEDURE_SIZE_MISMATCH (1 project)",
  "M-015A_A-A020-16-2D40-O00F4 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-018D_A-204C-11-0367-O0073 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0196_A-0094-10-C108 refused: PARAM_BYTE_ORDER_UNSUPPORTED (1 project)",
  "M-01C8_A-0020-17-FFBF refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
  "M-01E6_A-2330-10-A436-O0073 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0216_A-0001-01-9381 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-024A_A-0001-10-AFD5 refused: COM_OBJECT_TABLE_EMPTY (1 project)",
  "M-028D_A-0033-10-E3EE-O0085 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-02D2_A-0001-11-F9F9 refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
  "M-02EB_A-0043-10-3C13-O0085 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-035D_A-2002-10-DC1B refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
];

// A moved count fails naming the corpus projects whose devices make it up (tools/ets-records.ts).
function expectNoMismatch(messages: string[]): void {
  if (messages.length) throw new Error(`\n${messages.join("\n\n")}`);
}

// A device of hardware with a PEI program (synthetic ids in the form ETS writes them: the Hardware2Program's id
// carries both programs' numbers): its record keys the application the product data name, never the id read as one.
test("a device's record names the application its product data name, on hardware with a PEI program too", () => {
  const H2P = "M-0083_H-PEI.2F1-0-O0007_HP-4201-13-6B9E-O0007-4201-23-00B3-O0007";
  const APP = "M-0083_A-4201-13-6B9E-O0007", PEI = "M-0083_A-4201-23-00B3-O0007";
  // The application declares LdCtrlLoadImageProp, the PEI program nothing: the record's flag shows which was read.
  const program = (id: string, type: string, procedures: string) => `<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0083"><ApplicationPrograms><ApplicationProgram Id="${id}" ProgramType="${type}" ApplicationNumber="1" ApplicationVersion="1" MaskVersion="MV-07B0" Name="${id}" LoadProcedureStyle="MergedProcedure"><Static>${procedures}</Static></ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;
  const appXml = program(APP, "ApplicationProgram", `<LoadProcedures><LoadProcedure MergeId="7"><LdCtrlLoadImageProp ObjIdx="4" PropId="27" /></LoadProcedure></LoadProcedures>`);
  const bytes = storeZip({
    "M-0083/Hardware.xml": `<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0083"><Hardware><Hardware Id="M-0083_H-PEI.2F1-0-O0007"><Hardware2Programs><Hardware2Program Id="${H2P}" MediumTypes="MT-0"><ApplicationProgramRef RefId="${APP}"/><ApplicationProgramRef RefId="${PEI}"/></Hardware2Program></Hardware2Programs></Hardware></Hardware></Manufacturer></ManufacturerData></KNX>`,
    [`M-0083/${APP}.xml`]: appXml, [`M-0083/${PEI}.xml`]: program(PEI, "PeiProgram", ""),
  });
  const loaded = { individualAddress: true, mediumConfig: true, application: true, parameters: true, communication: true };
  // As the project's Device has it: the application its Hardware2Program names (Device.appProgramId).
  const device = { id: "P-0001-0_DI-1", ia: "1.1.1", appRef: H2P, appProgramId: APP, etsLoaded: loaded, etsLoadedImage: "AAECAw==", etsCheckSums: "0102:abcd" };
  const rows = { values: [], instances: [], links: [], overrides: [] };
  const context = () => ({ path: "p.knxproj", bytes, catalogue: new Set<string>(), declares: new Map<string, boolean | null>(), apps: {} as Record<string, string>, rows: () => rows });
  const ctx = context();
  const rec = recordDevice(device, ctx);
  expect([rec.appRef, rec.application, rec.declaresLoadImageProp]).toEqual([H2P, APP, true]);
  expect(rec.config).toBe(rows);
  expect(Object.keys(ctx.apps)).toEqual([APP]);
  expect(gunzipSync(Buffer.from(ctx.apps[APP], "base64")).toString("utf8")).toBe(appXml);
  // Where the product data name no one application, a device with a download record is refused, and one without is
  // recorded with none, its load procedure not read.
  expect(() => recordDevice({ ...device, appProgramId: "" }, context())).toThrow(`has a download record, but the product data name no one application of its Hardware2Program ${H2P}`);
  expect(recordDevice({ ...device, appProgramId: "", etsLoadedImage: undefined, etsCheckSums: undefined }, context())).toMatchObject({ application: "", declaresLoadImageProp: null });
});

test("a records file of an earlier format is replaced only by a run over the whole corpus, one of a format the tool does not know never", () => {
  const empty = { format: "busforge-ets-records/2" as const, projects: [], apps: {} };
  expect(recordsToStartFrom({ format: "busforge-ets-records/1" }, true, [])).toEqual(empty);
  expect(recordsToStartFrom({ format: "busforge-ets-records/1" }, true, ["."])).toEqual(empty);
  expect(() => recordsToStartFrom({ format: "busforge-ets-records/1" }, true, ["captures"])).toThrow("record the whole corpus again with --missing");
  expect(() => recordsToStartFrom({ format: "busforge-ets-records/1" }, false, ["a.knxproj"])).toThrow("record the whole corpus again with --missing");
  for (const format of ["busforge-ets-records/3", undefined]) expect(() => recordsToStartFrom({ format }, true, [])).toThrow("which this tool does not know");
  const current = { format: "busforge-ets-records/2" as const, projects: [{ path: "p.knxproj", sha256: "x", devices: [] }], apps: {} };
  expect(recordsToStartFrom(current, false, ["p.knxproj"])).toBe(current);
});

const UNPROTECTED = "captures/bench-ets-project-params-edited-after-download.knxproj";

corpusDescribe("ETS's download record in the corpus projects", () => {
  const records: EtsRecords = readEtsRecords();
  const all = records.projects.flatMap((p) => p.devices.map((d) => ({ project: p.path, d })));
  const withRecord = all.filter(({ d }) => d.loadedImage);

  test("every corpus project is recorded as it is now, and nothing else", () => {
    const onDisk = corpusProjects();
    expect(records.projects.map((p) => p.path)).toEqual(onDisk);
    for (const p of records.projects) expect([p.path, p.sha256]).toEqual([p.path, sha256(readFileSync(corpusPath(p.path)))]);
  }, TIMEOUT);

  // The tool keeps what deviceRows reads from a project; the one project the check can open shows it.
  test("the configuration recorded for a device is what the project stores for it", () => {
    const project = loadKnxproj(readFileSync(corpusPath(UNPROTECTED)), undefined, "bench");
    const recorded = records.projects.find((p) => p.path === UNPROTECTED)!.devices.filter((d) => d.config);
    expect(recorded.length).toBe(2);
    for (const d of recorded) expect(d.config).toEqual(deviceRows(project, project.devices.find((x) => x.ia === d.ia)!.id));
  });

  // ETS keeps the record for an application whose load procedure names LdCtrlLoadImageProp, once it
  // has downloaded it, and for no other: the MV-0705 applications without it (MDT, Theben, Auro,
  // Steinel), the MV-0701 ones (ABB, Theben) and the MV-0012 one carry none, also after a download.
  test("a device carries a record exactly where its application names LdCtrlLoadImageProp and ETS downloaded it", () => {
    const off = all.filter(({ d }) => !!d.loadedImage !== (d.declaresLoadImageProp === true && d.etsLoaded.application));
    expect(off.map(({ project, d }) => `${project} ${d.ia}`)).toEqual([]);
    expectNoMismatch(countMismatches([{ what: "devices with ETS's download record", found: withRecord.length, pinned: 611, byProject: tally(withRecord.map((w) => w.project)) }]));
    expect(all.filter(({ d }) => !d.loadedImage && d.etsLoaded.application).length).toBeGreaterThan(100);
  });

  // Where the relative records of an object cover its memory-control-block regions one for one, from its
  // start and with every byte ETS's, the CheckSums value of each region is the CRC over the record, in the
  // convention of the device's firmware. Not covered: the Gira's first region, of which the record holds
  // the com-object table only, and an object whose record ETS cut to what a partial download wrote.
  test("CheckSums holds the CRC over each memory-control-block region, in the device's convention", () => {
    const conventions = new Map<string, Set<string>>();
    let regions = 0;
    for (const { d } of withRecord) {
      const recs = decodeLoadedImage(d.loadedImage!);
      for (const o of decodeCheckSums(d.checkSums!)) {
        const mine = recs.filter((r) => r.location === "relative" && r.object === o.object).sort((a, b) => a.start - b.start);
        let at = 0;
        const whole = mine.length === o.regions.length && mine.every((r) => { const ok = r.start === at && r.mask.every((m) => m === 0xff); at += r.data.length; return ok; });
        if (!whole) continue;
        mine.forEach((r, i) => {
          const crc = o.regions[i].crc;
          const by = crc === crc16CcittFalse(r.data) ? "CCITT-FALSE" : crc === crc16Ccitt(r.data) ? "CCITT" : "neither";
          const app = d.application;
          conventions.set(app, (conventions.get(app) ?? new Set()).add(by));
          regions++;
        });
      }
    }
    expect(Object.fromEntries([...conventions].map(([app, by]) => [app, [...by]]))).toEqual({
      "M-0001_A-20DE-22-6369-O000A": ["CCITT-FALSE"],
      "M-0001_A-20DF-22-4073-O000A": ["CCITT-FALSE"],
      "M-0001_A-3031-22-F7F8-O000A": ["CCITT-FALSE"],
      "M-0004_A-7072-21-99A7-O000A": ["CCITT"],
      "M-0009_A-20D0-11-5704-O000A": ["CCITT"],
      "M-000C_A-1337-10-C0E0": ["CCITT"],
      "M-0019_A-000C-11-DE9F-O00FC": ["CCITT-FALSE"],
      "M-002C_A-05E2-10-FC64": ["CCITT-FALSE"],
      "M-0048_A-0103-11-72A2": ["CCITT-FALSE"],
      "M-0048_A-493B-21-B471": ["CCITT"],
      "M-0052_A-FF40-13-5AED": ["CCITT"],
      "M-0059_A-7010-10-C902": ["CCITT-FALSE"],
      "M-006E_A-FFE8-10-F4FD-O006B": ["CCITT"],
      "M-0072_A-1500-12-ACA6": ["CCITT-FALSE"],
      "M-0072_A-F150-10-FA59": ["CCITT"],
      "M-0073_A-204C-14-8903": ["CCITT"],
      "M-0073_A-204D-10-5809": ["CCITT"],
      "M-0076_A-002C-01-0748": ["CCITT"],
      "M-0083_A-0004-32-A137": ["CCITT"],
      "M-0083_A-0005-32-5189": ["CCITT"],
      "M-0083_A-0137-20-7EB2": ["CCITT"],
      "M-0085_A-001E-31-59BB": ["CCITT"],
      "M-0085_A-002B-21-4744": ["CCITT"],
      "M-0085_A-0033-22-81DC": ["CCITT"],
      "M-0085_A-0072-30-69AA": ["CCITT-FALSE"],
      "M-0087_A-1101-10-4BCB": ["CCITT-FALSE"],
      "M-0087_A-1151-10-0D12": ["CCITT-FALSE"],
      "M-008B_A-000C-20-166E-O0085": ["CCITT-FALSE"],
      "M-008B_A-010A-10-BA9A": ["CCITT"],
      "M-00A0_A-20DE-12-560D-O000A": ["CCITT"],
      "M-00A0_A-20DF-12-AEEA-O000A": ["CCITT"],
      "M-00A2_A-1500-12-FCC8-O0072": ["CCITT-FALSE"],
      "M-00A7_A-2101-10-A85C": ["CCITT"],
      "M-00A7_A-2103-10-DB2A": ["CCITT"],
      "M-00B0_A-0004-12-7999": ["CCITT"],
      "M-00B6_A-0001-01-894C-O0153": ["CCITT"],
      "M-00B6_A-0001-01-9BAE-O0184": ["CCITT"],
      "M-00C5_A-0366-11-7FCE": ["CCITT"],
      "M-00C5_A-0367-10-EBAF": ["CCITT"],
      "M-00C8_A-2104-30-BC42": ["CCITT-FALSE"],
      "M-00FC_A-0001-20-6216": ["CCITT"],
      "M-0107_A-014B-10-63A7": ["CCITT-FALSE"],
      "M-010B_A-0101-10-D3C0": ["CCITT"],
      "M-0119_A-0001-02-07BC": ["CCITT"],
      "M-011B_A-0001-02-9761-O0119": ["CCITT"],
      "M-011E_A-2151-10-2E64-O0072": ["CCITT"],
      "M-0159_A-3130-10-6C3B-O00C5": ["CCITT"],
      "M-015A_A-A020-16-2D40-O00F4": ["CCITT"],
      "M-0162_A-0004-11-F245": ["CCITT"],
      "M-017D_A-1000-20-BBE8": ["CCITT"],
      "M-018A_A-0002-11-CB24": ["CCITT"],
      "M-018D_A-204C-11-0367-O0073": ["CCITT"],
      "M-01A7_A-0000-01-05CB": ["CCITT"],
      "M-01C8_A-0020-17-FFBF": ["CCITT"],
      "M-01DF_A-0101-20-61B4": ["CCITT"],
      "M-01E6_A-2330-10-A436-O0073": ["CCITT"],
      "M-01E7_A-0001-01-5AEA": ["CCITT"],
      "M-01F9_A-0001-01-D793": ["CCITT"],
      "M-021E_A-0016-11-6EC4": ["CCITT"],
      "M-021E_A-0016-12-1F35": ["CCITT"],
      "M-0233_A-0001-01-F10C": ["CCITT"],
      "M-024A_A-0001-10-AFD5": ["CCITT"],
      "M-0260_A-0005-11-2154": ["CCITT"],
      "M-0270_A-0001-04-4EF8-O01E7": ["CCITT"],
      "M-027D_A-061A-10-92E9-O00C5": ["CCITT"],
      "M-028D_A-0033-10-E3EE-O0085": ["CCITT"],
      "M-02A8_A-A050-21-627E-O000A": ["CCITT-FALSE"],
      "M-02AA_A-0081-10-72A7-O0085": ["CCITT-FALSE"],
      "M-02CF_A-0101-10-3D4E": ["CCITT"],
      "M-02D2_A-0001-11-F9F9": ["CCITT-FALSE"],
      "M-02EB_A-0043-10-3C13-O0085": ["CCITT"],
      "M-02F5_A-0001-10-406C": ["CCITT"],
      "M-030A_A-C050-03-1A3B-O00A0": ["CCITT"],
      "M-035D_A-2002-10-DC1B": ["CCITT"],
    });
    expect(regions).toBeGreaterThan(50);
  });

  test("Busforge's images equal every byte ETS's record holds, but for the named deviations", () => {
    const apps = new Map<string, { cfg: AppConfig; proc: LoadProcedures }>();
    const app = (id: string) => {
      let a = apps.get(id);
      if (!a) { const xml = recordedAppXml(records, id); a = { cfg: parseAppConfig(xml), proc: parseLoadProcedures(xml) }; apps.set(id, a); }
      return a;
    };
    // One comparison per distinct device state: the house projects repeat most devices unchanged.
    const outcomes = new Map<string, ReturnType<typeof compare>>();
    const compare = (d: DeviceRecord) => {
      const { cfg, proc } = app(d.application);
      return loadedImageComparison(cfg, proc, d.ia, deviceConfiguration(cfg, d.config!), d.loadedImage!);
    };

    const found: { what: string; project: string }[] = [], notCompared: { what: string; project: string }[] = [];
    const comparedIn: string[] = [], distinctIn: string[] = [], bytesIn = new Map<string, number>();
    for (const { project, d } of withRecord) {
      const id = d.application;
      if (!etsLoadedCompletely(d)) { notCompared.push({ what: `${id} not loaded: ${etsNotDownloaded(d)!.join(", ")}`, project }); continue; }
      const key = JSON.stringify([d.ia, d.appRef, d.application, d.loadedImage, d.config]);
      let o = outcomes.get(key);
      if (!o) {
        o = compare(d);
        outcomes.set(key, o);
        // A distinct device state counts for the first project that shows it.
        if (!("refused" in o)) { distinctIn.push(project); bytesIn.set(project, (bytesIn.get(project) ?? 0) + o.bytes); }
      }
      if ("refused" in o) { notCompared.push({ what: `${id} refused: ${o.refused}`, project }); continue; }
      comparedIn.push(project);
      // One entry per project and byte: a byte two projects show counts twice.
      for (const m of o.mismatches) found.push({ what: `${id} ${m}`, project });
    }
    const pinnedDeviations = KNOWN_DEVIATIONS.map(named);
    expectNoMismatch(countedMismatches(found, pinnedDeviations));
    expectNoMismatch(countedMismatches(notCompared, NOT_COMPARED));
    // The named lists are held to the canonical form too: sorted, one line per entry, the plural right.
    expect(counted(found.map((f) => f.what))).toEqual(pinnedDeviations);
    expect(counted(notCompared.map((f) => f.what))).toEqual(NOT_COMPARED);
    // 565 compared records of 102 distinct device states (212435 bytes) across 611 records in all corpus projects
    // (611 = 565 compared + 46 not compared: 16 not loaded, 30 refused).
    const pinned: PinnedCount[] = [
      { what: "compared records", found: comparedIn.length, pinned: 565, byProject: tally(comparedIn) },
      { what: "distinct device states, each counted for the first project that shows it", found: distinctIn.length, pinned: 102, byProject: tally(distinctIn) },
      { what: "bytes ETS marks as its own, over the distinct device states", found: [...bytesIn.values()].reduce((n, b) => n + b, 0), pinned: 212435, byProject: bytesIn },
    ];
    expectNoMismatch(countMismatches(pinned));
  }, TIMEOUT);

  // The decoder held against a download whose bytes tools/etsdiff.test.ts pins ("System B full download":
  // the GVS AMMA): the unprotected bench project was saved after it, and the record of the AMMA is that
  // download. Every byte the record holds is the byte ETS wrote, or the allocation's fill where ETS wrote
  // none, and CheckSums holds the CRC the unit reported for each object at the end of it.
  test("the GVS AMMA's record is ETS's captured full download, and its CheckSums the CRCs the unit reported", () => {
    const project = loadKnxproj(readFileSync(corpusPath(UNPROTECTED)), undefined, "bench");
    const amma = project.devices.find((d) => d.appProgramId === "M-0085_A-0072-30-69AA")!;
    const cap = parseCapture(captureText("gvs-amma-ets-fulldownload-defaults.log"), iaToNum(amma.ia));
    const mem = memoryImage(cap.writes), alloc = etsAllocations(cap), refs = reportedTableReferences(cap);
    const recs = decodeLoadedImage(amma.etsLoadedImage!);
    expect(recs.map((r) => [r.location, r.object, r.start, r.data.length])).toEqual([["relative", 3, 0, 1066], ["relative", 4, 0, 2816]]);
    for (const r of recs) {
      const base = refs.get(r.object)!, fill = alloc.get(r.object)!.fill;
      expect(r.mask.every((m) => m === 0xff)).toBe(true);
      const ets: (number | null)[] = [...r.data].map((_, i) => mem.get(base + r.start + i) ?? fill);
      expect([...r.data]).toEqual(ets as number[]);
    }
    const reported = (obj: number) => cap.propResponses.filter((p) => p.obj === obj && p.pid === 27).at(-1)!.data.readUInt16BE(6);
    expect(decodeCheckSums(amma.etsCheckSums!)).toEqual([3, 4].map((object) => ({ object, regions: [{ flag: 1, crc: reported(object) }] })));
    // The AMMA reports CRC-16/CCITT-FALSE (flash.ts crc16CcittFalse), over the bytes the record holds.
    expect(recs.map((r) => crc16CcittFalse(r.data))).toEqual([reported(3), reported(4)]);
    expect(recs.map((r) => crc16Ccitt(r.data))).not.toEqual([reported(3), reported(4)]);
  });
});
