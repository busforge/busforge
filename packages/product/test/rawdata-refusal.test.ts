import { test, expect, setDefaultTimeout } from "bun:test";
import { parseAppConfig, parseLoadProcedures, classify, buildDeviceConfig, refuseRawDataWrites } from "../src/index.ts";
import { catalogueXml } from "../../../tools/corpus.ts";
import { corpusDescribe } from "../../../tools/corpus-test.ts";

// Timeouts measured with the corpus (docs/testing.md, "Timeouts of heavy tests"): tests here take up to 0.5 s with the
// file alone; twenty times that, at least 60 s.
setDefaultTimeout(60_000);

// ETS writes a TypeRawData parameter on System B relative segments (LSM 4) as a 4-byte big-endian payload length
// followed by the decoded payload bytes (M-0001_A-3031-22-F7F8-O000A P-151: 512 B; M-020D_A-030C-03-5E52 P-2..P-4: 0 B).
// On every other memory model (System 7 absolute segments, System 1, non-LSM-4 segments) no capture shows it, so no
// image writes one and refuseRawDataWrites refuses any operation that would have to write it.
corpusDescribe("a TypeRawData parameter on a System B application", () => {
  const A = "M-0085_A-0072-30-69AA";
  const original = parseAppConfig(catalogueXml(`${A}.xml.gz`));
  const [ref, param] = [...buildDeviceConfig(original, new Map()).imageValues.keys()].flatMap((r) => {
    const p = original.params.get(original.refs.get(r)?.paramId ?? "");
    const t = p && original.types.get(p.typeId);
    return p && t && p.offset !== undefined && !p.union && !p.codeSegment?.includes("_AS-") && t.base === "Value" && t.sizeInBit === 8 && p.bitOffset === 0 ? [[r, p] as const] : [];
  })[0];
  const segSize = original.segments.find((s) => s.lsm === 4)!.size;
  const used = new Set<number>();
  for (const p of original.params.values()) if (p.offset !== undefined && !p.codeSegment?.includes("_AS-")) {
    const t = original.types.get(p.typeId);
    const bytes = Math.max(1, Math.ceil(((p.bitOffset ?? 0) + (t?.sizeInBit || 8)) / 8));
    for (let i = 0; i < bytes; i++) used.add(p.offset + i);
  }
  let rawOffset = -1;
  for (let o = 0; o + 10 <= segSize; o++) {
    if (Array.from({ length: 10 }, (_, i) => o + i).every((k) => !used.has(k))) { rawOffset = o; break; }
  }
  const xml = catalogueXml(`${A}.xml.gz`)
    .replace("<ParameterTypes>", `<ParameterTypes><ParameterType Id="${A}_PT-RawTest" Name="RawTest"><TypeRawData MaxSize="5" /></ParameterType>`)
    .replace(new RegExp(`(<Parameter Id="${param.id}" [^>]*ParameterType=")[^"]+"`), `$1${A}_PT-RawTest"`)
    .replace(new RegExp(`(<Parameter Id="${param.id}" [^>]*Value=")[^"]+"`), `$1AQ=="`)
    .replace(new RegExp(`(<Parameter Id="${param.id}"[\\s\\S]*?<Memory [^>]*\\bOffset=")[^"]+"`), `$1${rawOffset}"`);
  const cfg = parseAppConfig(xml);
  const proc = parseLoadProcedures(xml);
  const plan = (params: Map<string, string>) => classify(cfg).planFullDownload(cfg.mask, { ia: "1.1.1", params, links: [], proc });
  const changed = new Map([[ref, "AQID"]]);

  test("the re-declared parameter is raw data, at its default in the defaults", () => {
    const t = cfg.types.get(cfg.params.get(param.id)!.typeId);
    expect(t?.kind).toBe("TypeRawData");
    expect(t?.base).toBe("RawData");
    expect(t?.maxSize).toBe(5);
    expect(rawOffset).toBeGreaterThanOrEqual(0);
    expect(buildDeviceConfig(cfg, new Map()).imageValues.get(ref)).toBe("AQ==");
  });

  test("full download encodes the 4-byte BE length prefix + decoded payload bytes (at default and override)", () => {
    const segDef = plan(new Map()).segments.find((s) => s.lsm === 4)!;
    expect(segDef.image.subarray(rawOffset, rawOffset + 5).toString("hex")).toBe("0000000101");
    const segChg = plan(changed).segments.find((s) => s.lsm === 4)!;
    expect(segChg.image.subarray(rawOffset, rawOffset + 7).toString("hex")).toBe("00000003010203");
    const segEmpty = plan(new Map([[ref, ""]])).segments.find((s) => s.lsm === 4)!;
    expect(segEmpty.image.subarray(rawOffset, rawOffset + 4).toString("hex")).toBe("00000000");
  });

  test("malformed base64 or payloads exceeding MaxSize refuse loudly", () => {
    expect(() => plan(new Map([[ref, "0000000201"]]))).toThrow(expect.objectContaining({ code: "PARAM_VALUE_OUT_OF_RANGE" }));
    expect(() => plan(new Map([[ref, "AQIDBAUG"]]))).toThrow(expect.objectContaining({ code: "PARAM_VALUE_OUT_OF_RANGE" })); // 6 B > MaxSize 5
  });

  test("refuseRawDataWrites passes LSM-4 raw data when relativeWritten=true, and still refuses on paths that do not write it", () => {
    expect(() => refuseRawDataWrites(cfg, changed, [], true, { values: new Map(), instances: [] })).not.toThrow();
    expect(() => refuseRawDataWrites(cfg, changed, [], true)).not.toThrow();
    expect(() => refuseRawDataWrites(cfg, new Map(), [], true, "unknown")).not.toThrow();
    expect(() => refuseRawDataWrites(cfg, changed, [], false, { values: new Map(), instances: [] })).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
    expect(() => refuseRawDataWrites(cfg, new Map(), [], false, { values: changed, instances: [] })).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
    expect(() => refuseRawDataWrites(cfg, new Map(), [], false, "unknown")).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
    expect(() => refuseRawDataWrites(cfg, changed, [], false, { values: changed, instances: [] })).not.toThrow();
    expect(() => refuseRawDataWrites(cfg, new Map(), [], false, { values: new Map(), instances: [] })).not.toThrow();
  });
});

// On System 7 (MV-0705, absolute segments): no ETS capture shows TypeRawData, so the MDT BE-02001.02's full download
// keeps <Data> at the default and refuses any other value with PARAM_RAW_DATA_UNSUPPORTED.
corpusDescribe("a TypeRawData parameter on a System 7 application", () => {
  const A = "M-0083_A-00B6-32-9642";
  const original = parseAppConfig(catalogueXml(`${A}.xml.gz`));
  const [ref, param] = [...buildDeviceConfig(original, new Map()).imageValues.keys()].flatMap((r) => {
    const p = original.params.get(original.refs.get(r)?.paramId ?? "");
    const t = p && original.types.get(p.typeId);
    return p && t && p.offset !== undefined && !p.union && t.base === "Value" && t.sizeInBit === 8 && p.bitOffset === 0 ? [[r, p] as const] : [];
  })[0];
  const xml = catalogueXml(`${A}.xml.gz`)
    .replace("<ParameterTypes>", `<ParameterTypes><ParameterType Id="${A}_PT-RawTest" Name="RawTest"><TypeRawData MaxSize="5" /></ParameterType>`)
    .replace(new RegExp(`(<Parameter Id="${param.id}" [^>]*ParameterType=")[^"]+"`), `$1${A}_PT-RawTest"`);
  const cfg = parseAppConfig(xml);
  const proc = parseLoadProcedures(xml);
  const plan = (params: Map<string, string>) => classify(cfg).planFullDownload(cfg.mask, { ia: "1.1.1", params, links: [], proc });

  test("the full download at the default is built, and another value refuses it", () => {
    expect(cfg.mask).toBe("MV-0705");
    expect(cfg.types.get(cfg.params.get(param.id)!.typeId)?.kind).toBe("TypeRawData");
    expect(() => plan(new Map())).not.toThrow();
    expect(() => plan(new Map([[ref, "AQID"]]))).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
  });
});

// One raw-data parameter behind two ParameterRefs a selector switches between: on a path that does not write raw data,
// the refusal compares the parameter's value whichever ref places it, so switching to the other ref at its own default is a change too.
test("a raw-data parameter placed by another ParameterRef than in the configuration the device holds is compared by parameter", () => {
  const A = "M-TEST_A-48";
  const cfg = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-TEST"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="48" ApplicationVersion="1" MaskVersion="MV-07B0" DefaultLanguage="en-US" Name="Raw refs">
<Static>
<ParameterTypes>
  <ParameterType Id="${A}_PT-Raw" Name="Raw"><TypeRawData MaxSize="5" /></ParameterType>
  <ParameterType Id="${A}_PT-Sel" Name="Sel"><TypeRestriction Base="Value" SizeInBit="8"><Enumeration Text="A" Value="0" Id="${A}_PT-Sel_EN-0" /><Enumeration Text="B" Value="1" Id="${A}_PT-Sel_EN-1" /></TypeRestriction></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${A}_P-1" Name="Sel" ParameterType="${A}_PT-Sel" Text="Sel" Value="0"><Memory CodeSegment="${A}_RS-1" Offset="0" BitOffset="0" /></Parameter>
  <Parameter Id="${A}_P-2" Name="Raw" ParameterType="${A}_PT-Raw" Text="Raw" Value="AA=="><Memory CodeSegment="${A}_RS-1" Offset="1" BitOffset="0" /></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${A}_P-1_R-1" RefId="${A}_P-1" /><ParameterRef Id="${A}_P-2_R-2" RefId="${A}_P-2" /><ParameterRef Id="${A}_P-2_R-3" RefId="${A}_P-2" /></ParameterRefs>
<Code><RelativeSegment Id="${A}_RS-1" Offset="0" Size="16" LoadStateMachine="4" /></Code>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="B" Text="B"><ParameterRefRef RefId="${A}_P-1_R-1" />
  <choose ParamRefId="${A}_P-1_R-1"><when test="0"><ParameterRefRef RefId="${A}_P-2_R-2" /></when><when test="1"><ParameterRefRef RefId="${A}_P-2_R-3" /></when></choose>
</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
  const held = new Map([[`${A}_P-2_R-2`, "AQ=="]]);
  expect(() => refuseRawDataWrites(cfg, new Map([[`${A}_P-1_R-1`, "1"]]), [], false, { values: held, instances: [] })).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
  expect(() => refuseRawDataWrites(cfg, new Map([[`${A}_P-1_R-1`, "1"], [`${A}_P-2_R-3`, "AQ=="]]), [], false, { values: held, instances: [] })).not.toThrow();
});

// A CustomerAdjustable="true" TypeRawData parameter (e.g. DIVUS scheduler.fkp / scenary.fkp) is written on a full
// download (shown by ETS 6.4.1 on M-020D), but refused on a parameter or structural flash (even when unchanged in the
// project) so a partial flash never wipes customer-adjusted data held on the device.
test("CustomerAdjustable TypeRawData refuses parameter/structural flashes even on System B LSM 4, while full download passes", () => {
  const A = "M-TEST_A-49";
  const cfg = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-TEST"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="49" ApplicationVersion="1" MaskVersion="MV-07B0" DefaultLanguage="en-US" Name="CustAdjRaw">
<Static>
<ParameterTypes><ParameterType Id="${A}_PT-Raw" Name="Raw"><TypeRawData MaxSize="16" /></ParameterType></ParameterTypes>
<Parameters><Parameter Id="${A}_P-1" Name="Sched" ParameterType="${A}_PT-Raw" Text="Sched" Access="None" Value="" CustomerAdjustable="true"><Memory CodeSegment="${A}_RS-1" Offset="0" BitOffset="0" /></Parameter></Parameters>
<ParameterRefs><ParameterRef Id="${A}_P-1_R-1" RefId="${A}_P-1" /></ParameterRefs>
<Code><RelativeSegment Id="${A}_RS-1" Offset="0" Size="24" LoadStateMachine="4" /></Code>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="B" Text="B"><ParameterRefRef RefId="${A}_P-1_R-1" /></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
  expect(() => refuseRawDataWrites(cfg, new Map(), [], true)).not.toThrow(); // full download
  expect(() => refuseRawDataWrites(cfg, new Map(), [], true, { values: new Map(), instances: [] })).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
  expect(() => refuseRawDataWrites(cfg, new Map(), [], true, "unknown")).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));

  // CustomerAdjustable="true" declared only on ParameterRef is guarded identically.
  const cfgRef = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-TEST"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="49" ApplicationVersion="1" MaskVersion="MV-07B0" DefaultLanguage="en-US" Name="CustAdjRawRef">
<Static>
<ParameterTypes><ParameterType Id="${A}_PT-Raw" Name="Raw"><TypeRawData MaxSize="16" /></ParameterType></ParameterTypes>
<Parameters><Parameter Id="${A}_P-1" Name="Sched" ParameterType="${A}_PT-Raw" Text="Sched" Access="None" Value=""><Memory CodeSegment="${A}_RS-1" Offset="0" BitOffset="0" /></Parameter></Parameters>
<ParameterRefs><ParameterRef Id="${A}_P-1_R-1" RefId="${A}_P-1" CustomerAdjustable="true" /></ParameterRefs>
<Code><RelativeSegment Id="${A}_RS-1" Offset="0" Size="24" LoadStateMachine="4" /></Code>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="B" Text="B"><ParameterRefRef RefId="${A}_P-1_R-1" /></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
  expect(() => refuseRawDataWrites(cfgRef, new Map(), [], true)).not.toThrow();
  expect(() => refuseRawDataWrites(cfgRef, new Map(), [], true, { values: new Map(), instances: [] })).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
  expect(() => refuseRawDataWrites(cfgRef, new Map(), [], true, "unknown")).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
});
