import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseAppConfig } from "../src/appconfig.ts";
import { parseApplication, toAppModel } from "../src/application.ts";
import { buildParameterImage, decodeParameterImage } from "../src/image.ts";
import { buildRelativeSegmentTarget, buildAbsoluteSegmentTargets } from "../src/deviceimage.ts";

// One parser feeds both the UI (parseAppConfig) and the image (parseApplication is
// now a projection of it). These tests pin the contract that lets the second parser
// be deleted: the image projection drops module-def and union entries and reads the
// memory layout (segment <Data> child, param offsets) so it stays byte-identical to
// the standalone parser it replaced.
const xml = readFileSync(join(import.meta.dir, "fixtures", "sample-image-app.xml"), "utf8");

describe("unified parse -> image projection", () => {
  test("the UI model sees module-def and union params (tagged with provenance)", () => {
    const app = parseAppConfig(xml);
    expect(app.appNumber).toBe(4660);
    // Union param is present for the UI, tagged so the image side can drop it.
    expect(app.params.get("P-union")?.union).toBe(true);
    // Module-def static is merged in for the UI, tagged with the def id.
    const modParam = app.params.get("M-00FA_A-1234-01-ABCD_MD-1_P-1");
    expect(modParam?.moduleDefId).toBe("M-00FA_A-1234-01-ABCD_MD-1");
    // Memory + segment are parsed once, here.
    expect(app.params.get("P-u8")).toMatchObject({ offset: 1, bitOffset: 0, value: "100" });
    expect(app.segments).toHaveLength(1);
    expect(app.segments[0]).toMatchObject({ lsm: 4, size: 8 });
    expect(app.segments[0].data.length).toBe(8); // <Data> child decoded, not empty
  });

  test("the image projection excludes module-def and union entries", () => {
    const model = toAppModel(parseAppConfig(xml));
    expect(model.params.has("P-u8")).toBe(true);
    expect(model.params.has("P-union")).toBe(false); // union param dropped (not byte-placed)
    expect(model.params.has("M-00FA_A-1234-01-ABCD_MD-1_P-1")).toBe(false); // module-def param dropped
    // The top-level ref to the union param is kept (the legacy parser kept all
    // top-level ParameterRefs); since its param is gone, the image builder skips it.
    expect(model.refs.has("P-union_R-1")).toBe(true);
    expect(model.params.get("P-union")).toBeUndefined();
    // Refs/types defined inside the ModuleDef Static are dropped.
    expect(model.refs.has("M-00FA_A-1234-01-ABCD_MD-1_P-1_R-1")).toBe(false);
    expect(model.types.has("M-00FA_A-1234-01-ABCD_MD-1_T-1")).toBe(false);
    expect(model.manufacturer).toBe(0xfa);
  });

  test("builds the expected image from defaults (segment <Data> default preserved where unwritten)", () => {
    const model = parseApplication(xml);
    const img = buildParameterImage(model, 4, new Map());
    // byte0 enum=1 (2-bit, MSB-first big-endian bit order -> 1<<6 = 0x40), byte1 u8=100,
    // byte2-3 s16=-5, byte4-5 dpt9(21.5), byte6 union EXCLUDED -> stays segment default
    // 0x00, byte7 segment default 0xAB.
    expect(img.toString("hex")).toBe("4064fffb0c3300ab");
  });

  test("decode round-trips the placed numeric/float params, skips the excluded union ref", () => {
    const model = parseApplication(xml);
    const img = buildParameterImage(model, 4, new Map());
    const decoded = decodeParameterImage(model, 4, img);
    expect(decoded.get("P-enum_R-1")).toBe("1");
    expect(decoded.get("P-u8_R-1")).toBe("100");
    expect(decoded.get("P-s16_R-1")).toBe("-5");
    expect(decoded.get("P-float_R-1")).toBe("21.5");
    expect(decoded.has("P-union_R-1")).toBe(false);
  });

  test("an instance value overrides the default at its offset", () => {
    const model = parseApplication(xml);
    const img = buildParameterImage(model, 4, new Map([["P-u8_R-1", "5"]]));
    expect(img[1]).toBe(5); // was the default
  });

  test("unsigned TypeNumber is not misdetected as signed (read-back of high values)", () => {
    const app = parseAppConfig(xml);
    // "unsignedInt" must not match a naive includes("signed"); "signedInt" must.
    expect(app.types.get("T-u8")?.signed).toBe(false);
    expect(app.types.get("T-s16")?.signed).toBe(true);
    // A high unsigned value: encode is unchanged (byte 200), and decode now reads
    // it back as 200 rather than the signed -56 the substring bug produced.
    const model = parseApplication(xml);
    const img = buildParameterImage(model, 4, new Map([["P-u8_R-1", "200"]]));
    expect(img[1]).toBe(200);
    expect(decodeParameterImage(model, 4, img).get("P-u8_R-1")).toBe("200");
  });
});

// Union parameters whose memory lives on the <Union> element (the MV-0705 model):
// the parameter's own Offset/BitOffset are RELATIVE to the union's shared base. This
// pins the base+relative arithmetic and the includeUnions opt-in that the
// absolute-segment build (deviceimage) relies on.
const unionXml = `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0001"><ApplicationPrograms>
<ApplicationProgram Id="M-0001_A-0001-01-0001" ApplicationNumber="1" ApplicationVersion="1" MaskVersion="MV-0705" DefaultLanguage="en-US" Name="Union Test">
<Static>
<ParameterTypes><ParameterType Id="M-0001_A-0001-01-0001_PT-2"><TypeRestriction Base="Value" SizeInBit="2">
<Enumeration Text="A" Value="0" Id="M-0001_A-0001-01-0001_PT-2_EN-0" DisplayOrder="0"/>
<Enumeration Text="B" Value="3" Id="M-0001_A-0001-01-0001_PT-2_EN-3" DisplayOrder="1"/></TypeRestriction></ParameterType></ParameterTypes>
<Parameters><Union SizeInBit="2">
<Memory CodeSegment="M-0001_A-0001-01-0001_AS-1" Offset="2" BitOffset="3"/>
<Parameter Id="M-0001_A-0001-01-0001_UP-1" ParameterType="M-0001_A-0001-01-0001_PT-2" Text="U1" Value="0" DefaultUnionParameter="true"/>
<Parameter Id="M-0001_A-0001-01-0001_UP-2" ParameterType="M-0001_A-0001-01-0001_PT-2" Text="U2" Value="0" Offset="1" BitOffset="2"/>
</Union></Parameters>
<ParameterRefs>
<ParameterRef Id="M-0001_A-0001-01-0001_UP-1_R-1" RefId="M-0001_A-0001-01-0001_UP-1"/>
<ParameterRef Id="M-0001_A-0001-01-0001_UP-2_R-1" RefId="M-0001_A-0001-01-0001_UP-2"/></ParameterRefs>
<Code><AbsoluteSegment Id="M-0001_A-0001-01-0001_AS-1" Address="100" Size="4"><Data>AAAAAA==</Data></AbsoluteSegment></Code>
</Static></ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;

describe("union parameters with shared <Union> memory (MV-0705)", () => {
  const U1 = "M-0001_A-0001-01-0001_UP-1", U2 = "M-0001_A-0001-01-0001_UP-2";

  test("places union children at union-base + their relative offset/bit", () => {
    const app = parseAppConfig(unionXml);
    // UP-1: no own Offset/Bit -> sits at the union base (2, bit3).
    expect(app.params.get(U1)).toMatchObject({ union: true, offset: 2, bitOffset: 3, codeSegment: "M-0001_A-0001-01-0001_AS-1" });
    // UP-2: relative Offset 1 / BitOffset 2 add to the base -> (3, bit5).
    expect(app.params.get(U2)).toMatchObject({ union: true, offset: 3, bitOffset: 5 });
  });

  test("toAppModel drops union params by default, keeps them with includeUnions", () => {
    const app = parseAppConfig(unionXml);
    expect(toAppModel(app).params.has(U1)).toBe(false);
    const m = toAppModel(app, { includeUnions: true });
    expect(m.params.get(U1)).toMatchObject({ offset: 2, bitOffset: 3 });
    expect(m.params.get(U2)).toMatchObject({ offset: 3, bitOffset: 5 });
  });
});

// TypeTime (durations/periods) carries no float or enum semantics; ETS stores it in
// the parameter image as a plain unsigned integer. The config layer tags it "Time"
// (editable as an hh:mm:ss duration) but the image projection must encode it as Number.
// Hardware-verified on M-008E (a 16-bit TypeTime value 60 -> 0x003C matched).
const timeXml = `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0005"><ApplicationPrograms>
<ApplicationProgram Id="M-0005_A-0001-01-0001" ApplicationNumber="1" ApplicationVersion="1" MaskVersion="MV-0705" DefaultLanguage="en-US" Name="Time">
<Static>
<ParameterTypes><ParameterType Id="M-0005_A-0001-01-0001_PT-t"><TypeTime SizeInBit="16" Unit="s"/></ParameterType></ParameterTypes>
<Parameters><Parameter Id="M-0005_A-0001-01-0001_P-1" ParameterType="M-0005_A-0001-01-0001_PT-t" Text="Delay" Value="0"><Memory CodeSegment="M-0005_A-0001-01-0001_AS-1" Offset="0" BitOffset="0"/></Parameter></Parameters>
<ParameterRefs><ParameterRef Id="M-0005_A-0001-01-0001_P-1_R" RefId="M-0005_A-0001-01-0001_P-1" Value="60"/></ParameterRefs>
<Code><AbsoluteSegment Id="M-0005_A-0001-01-0001_AS-1" Address="100" Size="2"/></Code>
</Static></ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;

test("TypeTime projects to a Number base in the image model (config tags it Time)", () => {
  const app = parseAppConfig(timeXml);
  expect(app.types.get("M-0005_A-0001-01-0001_PT-t")?.base).toBe("Time"); // config: editable duration
  const model = toAppModel(app);
  expect(model.types.get("M-0005_A-0001-01-0001_PT-t")?.base).toBe("Number"); // image encodes as int
});

test("packed TypeTime projects to base Time with timeUnit, encodes proven layouts, and refuses unproven ones", () => {
  const relXml = (unitAttr: string, sizeInBit: number, value: string, opts: { le?: boolean; hidden?: boolean } = {}) => `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0005"><ApplicationPrograms>
<ApplicationProgram Id="M-0005_A-0002-01-0001" ApplicationNumber="2" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="PackedTime">
<Static>
<Code><RelativeSegment Id="M-0005_A-0002-01-0001_RS-4" LoadStateMachine="4" Size="8"/></Code>
<ParameterTypes><ParameterType Id="M-0005_A-0002-01-0001_PT-t"><TypeTime SizeInBit="${sizeInBit}"${unitAttr}/></ParameterType></ParameterTypes>
<Parameters><Parameter Id="M-0005_A-0002-01-0001_P-1" ParameterType="M-0005_A-0002-01-0001_PT-t" Text="Delay" Value="${value}"><Memory CodeSegment="M-0005_A-0002-01-0001_RS-4" Offset="0" BitOffset="0"/></Parameter></Parameters>
<ParameterRefs><ParameterRef Id="M-0005_A-0002-01-0001_P-1_R" RefId="M-0005_A-0002-01-0001_P-1"/></ParameterRefs>
${opts.le ? `<Options ParameterByteOrder="LittleEndian"/>` : ""}
</Static>
<Dynamic>${opts.hidden ? "" : `<ChannelIndependentBlock><ParameterBlock Id="PB-1" Name="B"><ParameterRefRef RefId="M-0005_A-0002-01-0001_P-1_R"/></ParameterBlock></ChannelIndependentBlock>`}</Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;

  // Plain TypeTime units and omitted Unit stay on base "Number" (no timeUnit).
  for (const attr of [` Unit="Seconds"`, ` Unit="Milliseconds"`, ""]) {
    const plain = toAppModel(parseAppConfig(relXml(attr, 16, "60")));
    expect(plain.types.get("M-0005_A-0002-01-0001_PT-t")).toMatchObject({ base: "Number", sizeInBit: 16 });
    expect(plain.types.get("M-0005_A-0002-01-0001_PT-t")?.timeUnit).toBeUndefined();
  }

  const app = parseAppConfig(relXml(` Unit="PackedDaysHoursMinutesAndSeconds"`, 24, "3661"));
  const model = toAppModel(app);
  expect(model.types.get("M-0005_A-0002-01-0001_PT-t")).toMatchObject({ base: "Time", sizeInBit: 24, timeUnit: "PackedDaysHoursMinutesAndSeconds" });
  const target = buildRelativeSegmentTarget(app, new Map(), 4)!;
  expect(target.bytes.subarray(0, 3).toString("hex")).toBe("010101");
  expect(target.refused.size).toBe(0);

  // Proven unit with unproven width (0-bit or > 48-bit) and unproven unit/value refuse loudly on write,
  // and record their ref in target.refused under read-back mode (textRefusals: "skip").
  for (const [unitAttr, bits, val] of [
    [` Unit="PackedDaysHoursMinutesAndSeconds"`, 64, "10"],
    [` Unit="PackedDaysHoursMinutesAndSeconds"`, 0, "10"],
    [` Unit="PackedSecondsAndMilliseconds"`, 24, "10"],
    [` Unit="PackedMinutesSecondsAndMilliseconds"`, 24, "800"],
  ] as const) {
    const bad = parseAppConfig(relXml(unitAttr, bits, val));
    expect(() => buildRelativeSegmentTarget(bad, new Map(), 4)).toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
    const rb = buildRelativeSegmentTarget(bad, new Map(), 4, { textRefusals: "skip" })!;
    expect(rb.owned.every((m) => m === 0)).toBe(true);
    expect(rb.refused.has("M-0005_A-0002-01-0001_P-1_R")).toBe(true);
  }

  // Little-endian and hidden packed TypeTime refuse on relative segments (including under DownloadInvisibleParameters="Background" with malformed SizeInBit).
  expect(() => buildRelativeSegmentTarget(parseAppConfig(relXml(` Unit="PackedDaysHoursMinutesAndSeconds"`, 24, "10", { le: true })), new Map(), 4))
    .toThrow(expect.objectContaining({ code: "PARAM_BYTE_ORDER_UNSUPPORTED" }));
  expect(() => buildRelativeSegmentTarget(parseAppConfig(relXml(` Unit="PackedDaysHoursMinutesAndSeconds"`, 24, "86400", { hidden: true })), new Map(), 4))
    .toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
  const bgMalformed = relXml(` Unit="PackedDaysHoursMinutesAndSeconds"`, 0, "10", { hidden: true })
    .replace('SizeInBit="0"', 'SizeInBit="abc"')
    .replace("</Static>", '<Options DownloadInvisibleParameters="Background"/></Static>');
  expect(() => buildRelativeSegmentTarget(parseAppConfig(bgMalformed), new Map(), 4))
    .toThrow(expect.objectContaining({ code: "PARAM_HIDDEN_UNSUPPORTED" }));

  // Absolute-segment path also refuses unproven packed TypeTime (active, hidden, 0-bit, 64-bit, LE) on write and skips/records on read-back.
  const absXml = (unit: string, bits: number, value: string, opts: { le?: boolean; hidden?: boolean } = {}) => `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0005"><ApplicationPrograms>
<ApplicationProgram Id="M-0005_A-0003-01-0001" ApplicationNumber="3" ApplicationVersion="1" MaskVersion="MV-0705" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="AbsPacked">
<Static>
<Code><AbsoluteSegment Id="M-0005_A-0003-01-0001_AS-1" Address="100" Size="8"/></Code>
<ParameterTypes><ParameterType Id="M-0005_A-0003-01-0001_PT-t"><TypeTime SizeInBit="${bits}" Unit="${unit}"/></ParameterType></ParameterTypes>
<Parameters><Parameter Id="M-0005_A-0003-01-0001_P-1" ParameterType="M-0005_A-0003-01-0001_PT-t" Text="Delay" Value="${value}"><Memory CodeSegment="M-0005_A-0003-01-0001_AS-1" Offset="0" BitOffset="0"/></Parameter></Parameters>
<ParameterRefs><ParameterRef Id="M-0005_A-0003-01-0001_P-1_R" RefId="M-0005_A-0003-01-0001_P-1"/></ParameterRefs>
${opts.le ? `<Options ParameterByteOrder="LittleEndian"/>` : ""}
</Static>
<Dynamic>${opts.hidden ? "" : `<ChannelIndependentBlock><ParameterBlock Id="PB-1" Name="B"><ParameterRefRef RefId="M-0005_A-0003-01-0001_P-1_R"/></ParameterBlock></ChannelIndependentBlock>`}</Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;
  for (const [unit, bits, val] of [
    ["PackedSecondsAndMilliseconds", 24, "10"],
    ["PackedDaysHoursMinutesAndSeconds", 0, "10"],
    ["PackedDaysHoursMinutesAndSeconds", 64, "10"],
  ] as const) {
    const absApp = parseAppConfig(absXml(unit, bits, val));
    expect(() => buildAbsoluteSegmentTargets(absApp, new Map())).toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
    const absReadback = buildAbsoluteSegmentTargets(absApp, new Map(), { textRefusals: "skip" });
    expect(absReadback[0].owned.every((m) => m === 0)).toBe(true);
    expect(absReadback[0].refused.has("M-0005_A-0003-01-0001_P-1_R")).toBe(true);
  }
  expect(() => buildAbsoluteSegmentTargets(parseAppConfig(absXml("PackedDaysHoursMinutesAndSeconds", 24, "10", { le: true })), new Map()))
    .toThrow(expect.objectContaining({ code: "PARAM_BYTE_ORDER_UNSUPPORTED" }));
  expect(() => buildAbsoluteSegmentTargets(parseAppConfig(absXml("PackedDaysHoursMinutesAndSeconds", 24, "86400", { hidden: true })), new Map()))
    .toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
});

test("TypeRawData: relative targets own exact 4 + payload.length bytes, refuse unproven forms, and keep hidden defaults guarded", () => {
  const relXml = (maxSizeAttr: string, value: string, opts: { le?: boolean; bit?: number; hidden?: boolean; access?: string; dataHex?: string; size?: number; downInv?: string } = {}) => {
    const size = opts.size ?? 16;
    const data = opts.dataHex ? `<Data>${Buffer.from(opts.dataHex, "hex").toString("base64")}</Data>` : "";
    const optionsAttrs = [
      opts.le ? `ParameterByteOrder="LittleEndian"` : "",
      opts.downInv ? `DownloadInvisibleParameters="${opts.downInv}"` : "",
    ].filter(Boolean).join(" ");
    return `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0005"><ApplicationPrograms>
<ApplicationProgram Id="M-0005_A-0004-01-0001" ApplicationNumber="4" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="RelRaw">
<Static>
<Code><RelativeSegment Id="M-0005_A-0004-01-0001_RS-4-0" Name="P" LoadStateMachine="4" Size="${size}">${data}</RelativeSegment></Code>
<ParameterTypes><ParameterType Id="M-0005_A-0004-01-0001_PT-r"><TypeRawData${maxSizeAttr}/></ParameterType></ParameterTypes>
<Parameters><Parameter Id="M-0005_A-0004-01-0001_P-1" ParameterType="M-0005_A-0004-01-0001_PT-r" ${opts.access ? `Access="${opts.access}" ` : ""}Text="Raw" Value="${value}"><Memory CodeSegment="M-0005_A-0004-01-0001_RS-4-0" Offset="2" BitOffset="${opts.bit ?? 0}"/></Parameter></Parameters>
<ParameterRefs><ParameterRef Id="M-0005_A-0004-01-0001_P-1_R" RefId="M-0005_A-0004-01-0001_P-1"/></ParameterRefs>
${optionsAttrs ? `<Options ${optionsAttrs}/>` : ""}
</Static>
<Dynamic>${opts.hidden ? "" : `<ChannelIndependentBlock><ParameterBlock Id="PB-1" Name="B"><ParameterRefRef RefId="M-0005_A-0004-01-0001_P-1_R"/></ParameterBlock></ChannelIndependentBlock>`}</Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;
  };

  // Active 3-byte payload in MaxSize=8: owns ONLY offsets 2..8 (7 bytes), leaves 9..13 unowned and untouched.
  const cfg = parseAppConfig(relXml(' MaxSize="8"', "AQID", { dataHex: "aa".repeat(16) }));
  const target = buildRelativeSegmentTarget(cfg, new Map(), 4)!;
  expect(target.bytes.toString("hex")).toBe("aaaa00000003010203aaaaaaaaaaaaaa");
  expect(target.owned).toEqual([0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0]);
  expect(target.verify).toEqual(target.owned);
  expect(target.refused.size).toBe(0);

  // Active Access="None" payload (> MAX_INT_BYTES = 6 B): owned (12 B = 4 + 8) but excluded from verify.
  const b8 = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString("base64");
  const accNone = buildRelativeSegmentTarget(parseAppConfig(relXml(' MaxSize="8"', b8, { access: "None" })), new Map(), 4)!;
  expect(accNone.bytes.subarray(2, 14).toString("hex")).toBe("000000080102030405060708");
  expect(accNone.owned.slice(2, 14).every((m) => m === 0xff)).toBe(true);
  expect(accNone.verify.every((m) => m === 0)).toBe(true);

  // Active empty payload "" (M-020D): owns ONLY 4 bytes (00 00 00 00).
  const emptyTarget = buildRelativeSegmentTarget(parseAppConfig(relXml(' MaxSize="8"', "", { dataHex: "bb".repeat(16) })), new Map(), 4)!;
  expect(emptyTarget.bytes.subarray(2, 6).toString("hex")).toBe("00000000");
  expect(emptyTarget.owned).toEqual([0, 0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

  // Refused active forms (bad base64, > MaxSize, LE, bit != 0, missing MaxSize) throw on write and record target.refused in read-back mode.
  for (const [xmlStr, code] of [
    [relXml(' MaxSize="8"', "not-base64"), "PARAM_VALUE_OUT_OF_RANGE"],
    [relXml(' MaxSize="2"', "AQID"), "PARAM_VALUE_OUT_OF_RANGE"],
    [relXml(' MaxSize="8"', "AQID", { le: true }), "PARAM_BYTE_ORDER_UNSUPPORTED"],
    [relXml(' MaxSize="8"', "AQID", { bit: 4 }), "PARAM_RAW_DATA_UNSUPPORTED"],
    [relXml("", "AQID"), "PARAM_RAW_DATA_UNSUPPORTED"],
  ] as const) {
    const bad = parseAppConfig(xmlStr);
    expect(() => buildRelativeSegmentTarget(bad, new Map(), 4)).toThrow(expect.objectContaining({ code }));
    const rb = buildRelativeSegmentTarget(bad, new Map(), 4, { textRefusals: "skip" })!;
    expect(rb.owned.every((m) => m === 0)).toBe(true);
    expect(rb.refused.has("M-0005_A-0004-01-0001_P-1_R")).toBe(true);
  }

  // Hidden TypeRawData under MinEtsVersion 5.0: non-zero default over zero template refuses (PARAM_HIDDEN_UNSUPPORTED);
  // empty default "" over zero template agrees with template and stays unowned; read-back records hiddenRefused.
  const hiddenDiff = parseAppConfig(relXml(' MaxSize="8"', "AQID", { hidden: true }));
  expect(() => buildRelativeSegmentTarget(hiddenDiff, new Map(), 4)).toThrow(expect.objectContaining({ code: "PARAM_HIDDEN_UNSUPPORTED" }));
  const hiddenRb = buildRelativeSegmentTarget(hiddenDiff, new Map(), 4, { textRefusals: "skip" })!;
  expect(hiddenRb.hiddenRefused.has("M-0005_A-0004-01-0001_P-1_R")).toBe(true);

  const hiddenSame = parseAppConfig(relXml(' MaxSize="8"', "", { hidden: true }));
  const sameTarget = buildRelativeSegmentTarget(hiddenSame, new Map(), 4)!;
  expect(sameTarget.owned.every((m) => m === 0)).toBe(true);

  // Relative segment outside System B LSM 4 (non-LSM-4 or non-System-B mask) refuses on write and skips in read-back.
  const lsm3Cfg = parseAppConfig(relXml(' MaxSize="8"', "AQID").replace('LoadStateMachine="4"', 'LoadStateMachine="3"'));
  expect(() => buildRelativeSegmentTarget(lsm3Cfg, new Map(), 3)).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
  const lsm3Rb = buildRelativeSegmentTarget(lsm3Cfg, new Map(), 3, { textRefusals: "skip" })!;
  expect(lsm3Rb.owned.every((m) => m === 0)).toBe(true);
  expect(lsm3Rb.refused.has("M-0005_A-0004-01-0001_P-1_R")).toBe(true);

  const s7RelCfg = parseAppConfig(relXml(' MaxSize="8"', "AQID").replace('MaskVersion="MV-07B0"', 'MaskVersion="MV-0705"'));
  expect(() => buildRelativeSegmentTarget(s7RelCfg, new Map(), 4)).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
  const s7RelRb = buildRelativeSegmentTarget(s7RelCfg, new Map(), 4, { textRefusals: "skip" })!;
  expect(s7RelRb.owned.every((m) => m === 0)).toBe(true);
  expect(s7RelRb.refused.has("M-0005_A-0004-01-0001_P-1_R")).toBe(true);

  // Idle-union TypeRawData with both a user-facing ref (matching zero template) and a sibling Access="None" ref
  // (holding a different value): skips the sibling Access="None" ref like non-RawData idle unions.
  const U = "M-0005_A-0005-01-0001";
  const idleUnionCfg = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0005"><ApplicationPrograms>
<ApplicationProgram Id="${U}" ApplicationNumber="5" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="IdleUnionRaw">
<Static>
<Code><RelativeSegment Id="${U}_RS-4" Name="P" LoadStateMachine="4" Size="16"/></Code>
<ParameterTypes>
  <ParameterType Id="${U}_PT-r"><TypeRawData MaxSize="8"/></ParameterType>
  <ParameterType Id="${U}_PT-s"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="1"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${U}_P-1" ParameterType="${U}_PT-s" Text="Sel" Value="0"><Memory CodeSegment="${U}_RS-4" Offset="0" BitOffset="0"/></Parameter>
  <Union SizeInBit="96"><Memory CodeSegment="${U}_RS-4" Offset="2" BitOffset="0"/>
    <Parameter Id="${U}_UP-1" ParameterType="${U}_PT-r" Text="Raw" Offset="0" BitOffset="0" Value="" DefaultUnionParameter="true"/>
  </Union>
</Parameters>
<ParameterRefs>
  <ParameterRef Id="${U}_P-1_R" RefId="${U}_P-1"/>
  <ParameterRef Id="${U}_UP-1_R-user" RefId="${U}_UP-1" Value=""/>
  <ParameterRef Id="${U}_UP-1_R-none" RefId="${U}_UP-1" Access="None" Value="AQID"/>
</ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="PB-1" Name="B">
  <ParameterRefRef RefId="${U}_P-1_R"/>
  <choose ParamRefId="${U}_P-1_R"><when test="1"><ParameterRefRef RefId="${U}_UP-1_R-user"/></when></choose>
</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
  const idleTarget = buildRelativeSegmentTarget(idleUnionCfg, new Map(), 4, { ownIdleUnionDefaults: true })!;
  expect(idleTarget.owned.slice(2).every((m) => m === 0)).toBe(true);
});
