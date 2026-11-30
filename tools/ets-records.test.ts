import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { decodeCheckSums, decodeLoadedImage, loadKnxproj, etsLoadedCompletely, etsNotDownloaded, readZip } from "../packages/project/src/index.ts";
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
// completely downloaded device of every corpus project carrying a record whose full download
// Busforge supports, each byte ETS's record marks as its own equals the byte Busforge builds for
// the configuration the project stores (not-loaded and Busforge-refused records are listed explicitly
// below). The projects are read through captures/ets-download-records.json.gz (tools/ets-records.ts),
// because most of them are password-protected. The lists below name devices by application and count
// projects, so no installation's addresses or files are named here.

// Generous: parsing the Jung and the OpenKNX applications alone takes seconds, and the comparison builds
// every distinct device configuration of the corpus projects.
const TIMEOUT = 300_000;

const named = (k: string) => k.slice(k.indexOf(": ") + 2);

// Where ETS's record differs from Busforge's image. Each is named and explained in the corpus,
// internal/ets-download-record-deviations.md; a difference not listed here fails, and so does a listed
// one that is gone.
const KNOWN_DEVIATIONS = [
  // ETS's record of the com-object table dates from a download when object 3 had no link, and was not
  // written again after the project linked it; ETS's own later download writes 0x4f for the linked object.
  "gvs-amma-object-3-record-older-than-its-link: M-0085_A-0072-30-69AA object 3 at 6: Busforge 4f, ETS 4b (1 project)",
];

// The devices with a record that are not compared, each with why: ETS marks a part of the device as
// changed since its download, ETS never downloaded the application (keeping a catalogue factory image
// from Hardware2Program/@LoadedImage seeded on insert), or Busforge refuses the device's full download.
const NOT_COMPARED = [
  "M-0004_A-1111-12-8CCD-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0004_A-1151-22-3144-O000A refused: LOAD_PROCEDURE_SIZE_MISMATCH (1 project)",
  "M-0004_A-7072-21-99A7-O000A not loaded: links (1 project)",
  "M-0004_A-7072-21-99A7-O000A not loaded: parameters (2 projects)",
  "M-0006_A-C016-10-A81B-O00C5 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0006_A-C017-11-8BA5-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0006_A-C017-12-4894-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0006_A-C017-13-2D41-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0006_A-C020-11-7AE2-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0009_A-20D0-11-5704-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0009_A-2148-20-A35F-O0073 refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
  "M-000C_A-1841-10-5CEF-O0064 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0022_A-20D3-11-4134-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0022_A-20D4-11-FFF7-O000A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0022_A-2101-10-E951-O00A7 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0048_A-0150-11-6055 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-006B_A-106C-30-08E8-O00C9 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0071_A-46A1-11-F304 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0072_A-F150-10-FA59 refused: COM_OBJECT_TABLE_EMPTY (1 project)",
  "M-0073_A-204C-14-8903 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0073_A-204D-10-5809 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0073_A-204E-10-1232 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0073_A-205D-11-81F8 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0073_A-205E-12-E734 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0083_A-0004-32-A137 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0083_A-0005-32-5189 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0085_A-002B-21-4744 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0085_A-003F-11-70F8 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0085_A-0072-30-69AA not loaded: links (13 projects)",
  "M-0088_A-1087-10-2458-O00C9 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-008B_A-2151-11-5B8A-O0072 refused: COM_OBJECT_TABLE_EMPTY (1 project)",
  "M-008F_A-0002-01-4BA3 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-00A7_A-2101-10-A85C refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-00A7_A-2103-10-DB2A refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-00A7_A-2105-10-02A4 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-00A7_A-2151-10-1954 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-00BE_A-1036-11-8ECA-O00C9 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-00EF_A-AC12-12-C529 not loaded: application (1 project)",
  "M-00EF_A-AC13-11-8E39 not loaded: application (1 project)",
  "M-0107_A-014A-10-D9A4 refused: PARAM_BYTE_ORDER_UNSUPPORTED (1 project)",
  "M-0107_A-014B-10-63A7 refused: PARAM_BYTE_ORDER_UNSUPPORTED (1 project)",
  "M-011E_A-2151-10-2E64-O0072 refused: COM_OBJECT_TABLE_EMPTY (1 project)",
  "M-011E_A-BCC1-10-3D23 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-011E_A-BCC2-10-A0A3 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-011F_A-0694-10-F07A-O0083 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0148_A-0001-20-A670-O0148 refused: LOAD_PROCEDURE_SIZE_MISMATCH (1 project)",
  "M-0148_A-0001-30-2E6A-O0148 refused: LOAD_PROCEDURE_SIZE_MISMATCH (1 project)",
  "M-015A_A-A020-16-2D40-O00F4 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-015A_A-A021-16-0A26-O00F4 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0160_A-022B-10-BCA2-O0085 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-018D_A-204C-11-0367-O0073 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-018D_A-2175-11-4D89-O0073 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-018D_A-21A4-11-91C5-O0073 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-018D_A-2224-11-6992-O0073 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0191_A-0001-20-D3CF refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0196_A-0094-10-C108 refused: PARAM_BYTE_ORDER_UNSUPPORTED (1 project)",
  "M-01B9_A-004A-10-6D2B-O0085 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-01C6_A-0120-11-6BC4 refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
  "M-01C6_A-0208-10-D341 refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
  "M-01C6_A-0911-10-7950-O0072 refused: COM_OBJECT_TABLE_EMPTY (1 project)",
  "M-01C8_A-0020-17-FFBF refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
  "M-01C8_A-0021-13-5743 refused: LOAD_PROCEDURE_SIZE_MISMATCH (1 project)",
  "M-01C8_A-0022-13-0603 refused: LOAD_PROCEDURE_SIZE_MISMATCH (1 project)",
  "M-01E6_A-2330-10-A436-O0073 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-01F9_A-0001-01-E827 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-0216_A-0001-01-9381 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-024A_A-0001-10-AFD5 refused: COM_OBJECT_TABLE_EMPTY (1 project)",
  "M-0263_A-1050-10-BC0D-O0072 refused: COM_OBJECT_TABLE_EMPTY (1 project)",
  "M-028D_A-0033-10-E3EE-O0085 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-028D_A-0043-10-2472-O0085 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-028D_A-0055-10-2043-O0085 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-02C0_A-0001-11-ADD1 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-02D2_A-0001-11-F9F9 refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
  "M-02D2_A-0021-13-13E9-O01C8 refused: LOAD_PROCEDURE_SIZE_MISMATCH (1 project)",
  "M-02EB_A-0043-10-3C13-O0085 refused: PARAM_HIDDEN_UNSUPPORTED (1 project)",
  "M-02F5_A-0001-11-B584 refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
  "M-02F5_A-0002-10-01DF refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
  "M-02F5_A-0002-11-57D2 refused: FULL_DOWNLOAD_SEGMENT_UNKNOWN (1 project)",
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
  const apps = new Map<string, { cfg: AppConfig; proc: LoadProcedures }>();
  const app = (id: string) => {
    let a = apps.get(id);
    if (!a) { const xml = recordedAppXml(records, id); a = { cfg: parseAppConfig(xml), proc: parseLoadProcedures(xml) }; apps.set(id, a); }
    return a;
  };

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

  // ETS keeps the record for every application whose load procedure names LdCtrlLoadImageProp once it
  // has downloaded it, and also seeds DeviceInstance/@LoadedImage from Hardware2Program/@LoadedImage
  // on insert for catalogue products that ship a factory image (before etsLoaded.application is set).
  // Applications without LdCtrlLoadImageProp (MDT, Theben, Auro, Steinel MV-0705; ABB, Theben MV-0701;
  // MV-0012) carry none, also after a download.
  test("a device carries a record where its application names LdCtrlLoadImageProp and ETS downloaded it (or seeded a factory image)", () => {
    const missing = all.filter(({ d }) => !d.loadedImage && d.declaresLoadImageProp === true && d.etsLoaded.application);
    const withoutProp = all.filter(({ d }) => !!d.loadedImage && d.declaresLoadImageProp !== true);
    const beforeDownload = all.filter(({ d }) => !!d.loadedImage && !d.etsLoaded.application);
    expect(missing.map(({ project, d }) => `${project} ${d.ia}`)).toEqual([]);
    expect(withoutProp.map(({ project, d }) => `${project} ${d.ia}`)).toEqual([]);
    const pinnedBeforeDownload = [
      "M-00EF_A-AC12-12-C529 (1 project)",
      "M-00EF_A-AC13-11-8E39 (1 project)",
    ];
    expectNoMismatch(countedMismatches(beforeDownload.map(({ project, d }) => ({ what: d.application, project })), pinnedBeforeDownload));
    expect(counted(beforeDownload.map(({ d }) => d.application))).toEqual(pinnedBeforeDownload);
    // Every pre-download record must equal the product's catalogue factory image (Hardware2Program) verbatim.
    for (const { project, d } of beforeDownload) {
      const mfr = d.application.slice(0, d.application.indexOf("_"));
      const hwXml = readZip(readFileSync(corpusPath(project))).get(`${mfr}/Hardware.xml`)?.toString("utf8");
      const tag = hwXml?.match(/<Hardware2Program\b[^>]*>/g)?.find((t) => t.match(/\bId="([^"]+)"/)?.[1] === d.appRef);
      if (!tag) throw new Error(`${project} ${d.ia}: missing Hardware2Program ${d.appRef} in ${mfr}/Hardware.xml`);
      expect(d.loadedImage).toBe(tag.match(/\bLoadedImage="([^"]+)"/)?.[1]);
      expect(d.checkSums).toBe(tag.match(/\bCheckSums="([^"]+)"/)?.[1]);
    }
    expectNoMismatch(countMismatches([{ what: "devices with ETS's download record", found: withRecord.length, pinned: 781, byProject: tally(withRecord.map((w) => w.project)) }]));
    expect(all.filter(({ d }) => !d.loadedImage && d.etsLoaded.application).length).toBeGreaterThan(100);
  });

  // Where the relative records of an object cover its memory-control-block regions one for one, from its
  // start and with every byte ETS's (and for object 4, across the full declared segment size), the CheckSums
  // value of each region is the CRC over the record, in the convention of the device's firmware (whether
  // reported by the device after a download or seeded from a catalogue factory image in
  // Hardware2Program/@CheckSums). Not covered:
  // the Gira's first region (record holds the com-object table only), an object whose record ETS cut to what
  // a partial download wrote, and an object-4 record shorter than its declared segment (e.g. a segment whose
  // <Data> is shorter than its allocated size, where CheckSums hashes the fill-padded allocation).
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
        if (o.object === 4) {
          const declaredSize = app(d.application).cfg.segments.find((s) => s.lsm === 4)?.size ?? null;
          if (declaredSize !== null && at !== declaredSize) continue;
        }
        mine.forEach((r, i) => {
          const crc = o.regions[i].crc;
          const by = crc === crc16CcittFalse(r.data) ? "CCITT-FALSE" : crc === crc16Ccitt(r.data) ? "CCITT" : "neither";
          const appId = d.application;
          conventions.set(appId, (conventions.get(appId) ?? new Set()).add(by));
          regions++;
        });
      }
    }
    expect(Object.fromEntries([...conventions].map(([app, by]) => [app, [...by]]))).toEqual({
      "M-0001_A-20DE-22-6369-O000A": ["CCITT-FALSE"],
      "M-0001_A-20DF-22-4073-O000A": ["CCITT-FALSE"],
      "M-0001_A-3031-22-F7F8-O000A": ["CCITT-FALSE"],
      "M-0004_A-1151-22-3144-O000A": ["CCITT-FALSE"],
      "M-0004_A-7072-21-99A7-O000A": ["CCITT"],
      "M-0005_A-0AB2-14-B686": ["CCITT"],
      "M-0008_A-1192-21-8CE3-O000A": ["CCITT-FALSE"],
      "M-0008_A-1194-21-00D8-O000A": ["CCITT-FALSE"],
      "M-0009_A-20D0-11-5704-O000A": ["CCITT"],
      "M-0009_A-2148-20-A35F-O0073": ["CCITT"],
      "M-000A_A-20DE-23-4D59": ["CCITT-FALSE"],
      "M-000A_A-20DF-23-30E6": ["CCITT-FALSE"],
      "M-000A_A-3030-24-E2B7": ["CCITT-FALSE"],
      "M-000A_A-3031-23-89A2": ["CCITT-FALSE"],
      "M-000A_A-C02B-21-34BE": ["CCITT-FALSE"],
      "M-000C_A-1337-10-C0E0": ["CCITT"],
      "M-000C_A-1337-11-B300-O008E": ["CCITT"],
      "M-000C_A-1841-10-5CEF-O0064": ["CCITT"],
      "M-000C_A-1842-10-CF8E-O0064": ["CCITT-FALSE"],
      "M-0019_A-000C-11-DE9F-O00FC": ["CCITT-FALSE"],
      "M-0019_A-512A-10-B52E": ["CCITT-FALSE"],
      "M-0019_A-530A-10-A3A0": ["CCITT-FALSE"],
      "M-0022_A-2101-10-E951-O00A7": ["CCITT"],
      "M-002C_A-05E2-10-FC64": ["CCITT-FALSE"],
      "M-002C_A-05F7-13-A3A1-O0085": ["CCITT-FALSE"],
      "M-002C_A-05F9-13-3274-O0085": ["CCITT-FALSE"],
      "M-0048_A-0103-11-72A2": ["CCITT-FALSE"],
      "M-0048_A-0150-11-6055": ["CCITT-FALSE"],
      "M-0048_A-0232-11-FEC8": ["CCITT-FALSE"],
      "M-0048_A-0238-11-0D62": ["CCITT-FALSE"],
      "M-0048_A-493B-21-B471": ["CCITT"],
      "M-004E_A-9000-10-2B9B": ["CCITT"],
      "M-004E_A-9000-20-92EE": ["CCITT"],
      "M-0052_A-FF40-13-5AED": ["CCITT"],
      "M-0052_A-FF50-13-F655": ["CCITT"],
      "M-0059_A-7010-10-C902": ["CCITT-FALSE"],
      "M-0064_A-3020-10-D25F-O000A": ["CCITT-FALSE"],
      "M-0064_A-3300-10-B242": ["CCITT"],
      "M-006B_A-FFDD-10-C619": ["CCITT-FALSE"],
      "M-006B_A-FFEA-10-9CFF": ["CCITT"],
      "M-006E_A-FFE8-10-F4FD-O006B": ["CCITT"],
      "M-0072_A-1500-12-ACA6": ["CCITT-FALSE"],
      "M-0072_A-F150-10-FA59": ["CCITT"],
      "M-0073_A-204C-14-8903": ["CCITT"],
      "M-0073_A-204D-10-5809": ["CCITT"],
      "M-0073_A-204E-10-1232": ["CCITT"],
      "M-0073_A-205D-11-81F8": ["CCITT"],
      "M-0073_A-205E-12-E734": ["CCITT"],
      "M-0076_A-002C-01-0748": ["CCITT"],
      "M-007C_A-0009-11-7A87": ["CCITT"],
      "M-0083_A-0004-32-A137": ["CCITT"],
      "M-0083_A-0005-32-5189": ["CCITT"],
      "M-0083_A-0007-23-78E9": ["CCITT"],
      "M-0083_A-0137-20-7EB2": ["CCITT"],
      "M-0085_A-001E-31-59BB": ["CCITT"],
      "M-0085_A-002B-21-4744": ["CCITT"],
      "M-0085_A-0033-22-81DC": ["CCITT"],
      "M-0085_A-003F-11-70F8": ["CCITT"],
      "M-0085_A-0072-30-69AA": ["CCITT-FALSE"],
      "M-0085_A-00BC-11-7187": ["CCITT-FALSE"],
      "M-0085_A-00BC-12-78B4": ["CCITT-FALSE"],
      "M-0087_A-1101-10-4BCB": ["CCITT-FALSE"],
      "M-0087_A-1151-10-0D12": ["CCITT-FALSE"],
      "M-0087_A-1201-10-5C35": ["CCITT-FALSE"],
      "M-0087_A-1251-10-49AE": ["CCITT-FALSE"],
      "M-0087_A-6131-10-61CC": ["CCITT"],
      "M-0088_A-7315-11-401D-O0048": ["CCITT-FALSE"],
      "M-008B_A-000C-20-166E-O0085": ["CCITT-FALSE"],
      "M-008B_A-0043-13-ADE4-O0085": ["CCITT"],
      "M-008B_A-010A-10-BA9A": ["CCITT"],
      "M-008B_A-010B-10-50DD": ["CCITT"],
      "M-008B_A-1312-10-66F6": ["CCITT"],
      "M-008B_A-1315-10-61D8": ["CCITT"],
      "M-008B_A-2151-11-5B8A-O0072": ["CCITT"],
      "M-008E_A-5739-35-85D7": ["CCITT"],
      "M-008E_A-6400-31-55CE": ["CCITT"],
      "M-00A0_A-20DE-12-560D-O000A": ["CCITT"],
      "M-00A0_A-20DE-22-1FAB-O000A": ["CCITT-FALSE"],
      "M-00A0_A-20DF-12-AEEA-O000A": ["CCITT"],
      "M-00A0_A-20DF-22-A4A5-O000A": ["CCITT-FALSE"],
      "M-00A2_A-1500-12-FCC8-O0072": ["CCITT-FALSE"],
      "M-00A7_A-2101-10-A85C": ["CCITT"],
      "M-00A7_A-2103-10-DB2A": ["CCITT"],
      "M-00A7_A-2105-10-02A4": ["CCITT"],
      "M-00A7_A-2151-10-1954": ["CCITT"],
      "M-00B0_A-0004-12-7999": ["CCITT"],
      "M-00B6_A-0001-01-894C-O0153": ["CCITT"],
      "M-00B6_A-0001-01-9BAE-O0184": ["CCITT"],
      "M-00B6_A-0001-01-CE00-O0153": ["CCITT"],
      "M-00B6_A-0004-03-1AFE-O0153": ["CCITT"],
      "M-00B6_A-0008-01-8804-O0153": ["CCITT"],
      "M-00C5_A-0366-11-7FCE": ["CCITT"],
      "M-00C5_A-0367-10-EBAF": ["CCITT"],
      "M-00C5_A-051A-10-CE50": ["CCITT-FALSE"],
      "M-00C5_A-051B-10-1482": ["CCITT-FALSE"],
      "M-00C8_A-2104-30-BC42": ["CCITT-FALSE"],
      "M-00C8_A-2720-71-89E1": ["CCITT-FALSE"],
      "M-00C8_A-2721-71-BE7F": ["CCITT-FALSE"],
      "M-00C8_A-2722-71-9D31": ["CCITT-FALSE"],
      "M-00EF_A-AC12-12-C529": ["CCITT"],
      "M-00EF_A-AC13-11-8E39": ["CCITT"],
      "M-00FC_A-0001-20-6216": ["CCITT"],
      "M-00FC_A-0004-10-D456": ["CCITT"],
      "M-00FC_A-0005-11-30ED": ["CCITT-FALSE"],
      "M-00FC_A-000A-11-5E09": ["CCITT-FALSE"],
      "M-0106_A-5020-42-7EAE": ["CCITT"],
      "M-0107_A-014A-10-D9A4": ["CCITT"],
      "M-0107_A-014B-10-63A7": ["CCITT-FALSE"],
      "M-010B_A-0101-10-D3C0": ["CCITT"],
      "M-0119_A-0001-02-07BC": ["CCITT"],
      "M-0119_A-0001-02-35A6": ["CCITT"],
      "M-011B_A-0001-02-9761-O0119": ["CCITT"],
      "M-011B_A-0002-02-ED1E-O0119": ["CCITT"],
      "M-011E_A-2151-10-2E64-O0072": ["CCITT"],
      "M-011E_A-BCC1-10-3D23": ["CCITT-FALSE"],
      "M-011E_A-BCC2-10-A0A3": ["CCITT-FALSE"],
      "M-011F_A-0694-10-F07A-O0083": ["CCITT-FALSE"],
      "M-0159_A-3130-10-6C3B-O00C5": ["CCITT"],
      "M-0159_A-3130-12-9E88-O00C5": ["CCITT"],
      "M-0159_A-3230-10-02E1-O00C5": ["CCITT"],
      "M-0159_A-FF41-11-57C3": ["CCITT"],
      "M-0159_A-FF42-30-170B": ["CCITT"],
      "M-015A_A-A020-16-2D40-O00F4": ["CCITT"],
      "M-015A_A-A021-16-0A26-O00F4": ["CCITT"],
      "M-0160_A-022B-10-BCA2-O0085": ["CCITT"],
      "M-0160_A-035D-10-5B90-O0085": ["CCITT-FALSE"],
      "M-0162_A-0003-11-02FF": ["CCITT"],
      "M-0162_A-0004-11-F245": ["CCITT"],
      "M-0162_A-0005-20-DE24": ["CCITT"],
      "M-0162_A-0005-21-E059": ["CCITT"],
      "M-017D_A-1000-20-BBE8": ["CCITT"],
      "M-017D_A-1000-30-1C00": ["CCITT"],
      "M-017D_A-1001-20-5DF5": ["CCITT"],
      "M-017D_A-1001-30-ABA3": ["CCITT"],
      "M-018A_A-0002-11-CB24": ["CCITT"],
      "M-018D_A-204C-11-0367-O0073": ["CCITT"],
      "M-018D_A-2175-11-4D89-O0073": ["CCITT"],
      "M-018D_A-21A4-11-91C5-O0073": ["CCITT"],
      "M-018D_A-2224-11-6992-O0073": ["CCITT"],
      "M-01A7_A-0000-01-05CB": ["CCITT"],
      "M-01A7_A-0001-01-E5AD": ["CCITT"],
      "M-01A7_A-0002-01-1E28": ["CCITT"],
      "M-01A7_A-0003-01-098C": ["CCITT"],
      "M-01B9_A-004A-10-6D2B-O0085": ["CCITT"],
      "M-01B9_A-0080-10-2171-O0085": ["CCITT-FALSE"],
      "M-01B9_A-0085-10-1B68-O0085": ["CCITT-FALSE"],
      "M-01C6_A-0911-10-7950-O0072": ["CCITT"],
      "M-01C8_A-0020-17-FFBF": ["CCITT"],
      "M-01DF_A-0101-20-61B4": ["CCITT"],
      "M-01E6_A-2330-10-A436-O0073": ["CCITT"],
      "M-01E7_A-0001-01-5AEA": ["CCITT"],
      "M-01E7_A-0001-01-BA57": ["CCITT"],
      "M-01E7_A-0001-04-748F": ["CCITT"],
      "M-01E7_A-0001-04-F67C": ["CCITT"],
      "M-01F9_A-0001-01-D793": ["CCITT"],
      "M-01F9_A-0001-01-E827": ["CCITT"],
      "M-01FC_A-0001-01-86BD": ["CCITT"],
      "M-01FC_A-0001-02-905E": ["CCITT"],
      "M-021B_A-20DE-23-54C8-O000A": ["CCITT-FALSE"],
      "M-021B_A-20DF-23-2C0E-O000A": ["CCITT-FALSE"],
      "M-021E_A-0016-11-6EC4": ["CCITT"],
      "M-021E_A-0016-12-1F35": ["CCITT"],
      "M-021E_A-0017-10-3752": ["CCITT"],
      "M-021E_A-0017-11-57D9": ["CCITT"],
      "M-021E_A-0017-12-F514": ["CCITT"],
      "M-021E_A-0018-11-03AF": ["CCITT"],
      "M-021E_A-0018-12-4719": ["CCITT"],
      "M-0228_A-07D0-03-27D5": ["CCITT"],
      "M-0228_A-177A-14-995D": ["CCITT"],
      "M-0228_A-2000-15-63CC": ["CCITT"],
      "M-0233_A-0001-01-F10C": ["CCITT"],
      "M-0234_A-6700-10-1BB3-O023E": ["CCITT"],
      "M-023E_A-AC01-10-9B00": ["CCITT"],
      "M-0246_A-01F5-10-A2E5-O0107": ["CCITT"],
      "M-024A_A-0001-10-AFD5": ["CCITT"],
      "M-0260_A-0005-11-2154": ["CCITT"],
      "M-0263_A-1050-10-BC0D-O0072": ["CCITT"],
      "M-0270_A-0001-04-4EF8-O01E7": ["CCITT"],
      "M-0270_A-0001-04-64E9-O01E7": ["CCITT"],
      "M-027D_A-061A-10-92E9-O00C5": ["CCITT"],
      "M-027D_A-1204-10-B438-O0085": ["CCITT-FALSE"],
      "M-027D_A-1206-10-99CC-O0085": ["CCITT-FALSE"],
      "M-027D_A-1208-10-ABF4-O0085": ["CCITT-FALSE"],
      "M-028D_A-0033-10-E3EE-O0085": ["CCITT"],
      "M-028D_A-0043-10-2472-O0085": ["CCITT"],
      "M-028D_A-004F-10-9C97-O0085": ["CCITT"],
      "M-028D_A-0055-10-2043-O0085": ["CCITT"],
      "M-02A8_A-A050-21-627E-O000A": ["CCITT-FALSE"],
      "M-02A8_A-A050-22-712F-O000A": ["CCITT-FALSE"],
      "M-02AA_A-0081-10-72A7-O0085": ["CCITT-FALSE"],
      "M-02AA_A-3001-10-C11D-O0085": ["CCITT"],
      "M-02C0_A-0001-11-ADD1": ["CCITT-FALSE"],
      "M-02CF_A-0101-10-3D4E": ["CCITT"],
      "M-02D2_A-0001-11-F9F9": ["CCITT-FALSE"],
      "M-02D2_A-001D-10-4696-O0085": ["CCITT-FALSE"],
      "M-02DC_A-001A-10-9F5A-O0085": ["CCITT-FALSE"],
      "M-02DC_A-002A-10-75CD-O0085": ["CCITT-FALSE"],
      "M-02EB_A-0043-10-3C13-O0085": ["CCITT"],
      "M-02EB_A-004B-10-0165-O0085": ["CCITT"],
      "M-02EB_A-0094-10-FB92-O0085": ["CCITT-FALSE"],
      "M-02F5_A-0001-10-406C": ["CCITT"],
      "M-030A_A-C050-03-1A3B-O00A0": ["CCITT"],
      "M-030A_A-C053-04-D6C0-O00A0": ["CCITT"],
      "M-030A_A-C056-04-FFC4-O00A0": ["CCITT"],
      "M-0338_A-005E-10-5FB0-O0085": ["CCITT"],
      "M-0338_A-0075-10-CFEC-O0085": ["CCITT-FALSE"],
      "M-0338_A-0081-10-3D90-O0085": ["CCITT-FALSE"],
      "M-035D_A-2002-10-DC1B": ["CCITT"],
    });
    expect(regions).toBeGreaterThan(50);
  }, TIMEOUT);

  test("Busforge's images equal every byte ETS's record holds, but for the named deviations", () => {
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
      if (!etsLoadedCompletely(d)) { notCompared.push({ what: `${id} not loaded: ${(etsNotDownloaded(d) ?? ["application"]).join(", ")}`, project }); continue; }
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
    // 689 compared records of 226 distinct device states (629105 bytes) across 781 records in all corpus projects
    // (781 = 689 compared + 92 not compared: 18 not loaded, 74 refused).
    const pinned: PinnedCount[] = [
      { what: "compared records", found: comparedIn.length, pinned: 689, byProject: tally(comparedIn) },
      { what: "distinct device states, each counted for the first project that shows it", found: distinctIn.length, pinned: 226, byProject: tally(distinctIn) },
      { what: "bytes ETS marks as its own, over the distinct device states", found: [...bytesIn.values()].reduce((n, b) => n + b, 0), pinned: 629105, byProject: bytesIn },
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
