import { test, expect, setDefaultTimeout } from "bun:test";
import type { KnxDevice } from "@busforge/knx";
import { parseAppConfig, classify } from "../src/index.ts";

// Timeouts measured (docs/testing.md, "Timeouts of heavy tests"): tests here take under 0.1 s, so each gets the floor of
// 60 s.
setDefaultTimeout(60_000);

// A device never programmed from this project holds nothing the programmed baseline describes: the parameter flash
// judges an unencoded colour and a calculation against the application's defaults, as a full download does, and
// refuses an unencoded raw-data parameter in use (e.g. on System 7 absolute segments, while System B relative
// segments encode TypeRawData directly).
// System B application: P-1 (memory, shown) feeds a <ParameterCalculation> whose other side P-3 has memory; P-4 is raw
// data with memory, shown.
const A = "M-0005_A-0001-01-0001";
const xml = `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0005"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="Never programmed">
<Static>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType><ParameterType Id="${A}_PT-Raw" Name="Raw"><TypeRawData MaxSize="1"/></ParameterType></ParameterTypes>
<Parameters>
<Parameter Id="${A}_P-1" ParameterType="${A}_PT-8" Text="Input" Value="7"><Memory CodeSegment="${A}_RS-1" Offset="0" BitOffset="0"/></Parameter>
<Parameter Id="${A}_P-3" ParameterType="${A}_PT-8" Text="Result" Value="3"><Memory CodeSegment="${A}_RS-1" Offset="1" BitOffset="0"/></Parameter>
<Parameter Id="${A}_P-4" ParameterType="${A}_PT-Raw" Text="Raw" Value=""><Memory CodeSegment="${A}_RS-1" Offset="2" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${A}_P-1_R" RefId="${A}_P-1"/><ParameterRef Id="${A}_P-3_R" RefId="${A}_P-3"/><ParameterRef Id="${A}_P-4_R" RefId="${A}_P-4"/></ParameterRefs>
<Code><RelativeSegment Id="${A}_RS-1" LoadStateMachine="4" Size="8"><Data>AAAAAAAAAAA=</Data></RelativeSegment></Code>
<ParameterCalculations><ParameterCalculation Id="${A}_PC-1" Language="JavaScript" Name="calc"><LParameters><ParameterRefRef RefId="${A}_P-1_R" AliasName="a"/></LParameters><RParameters><ParameterRefRef RefId="${A}_P-3_R" AliasName="b"/></RParameters></ParameterCalculation></ParameterCalculations>
</Static>
<Dynamic><ParameterBlock Id="${A}_PB-1" Name="Main" Text="Main"><ParameterRefRef RefId="${A}_P-1_R"/><ParameterRefRef RefId="${A}_P-4_R"/></ParameterBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;
// The same application without the raw-data parameter in use.
const calcOnlyXml = xml.replace(`<ParameterRefRef RefId="${A}_P-4_R"/>`, "");
// System 7 (MV-0705, absolute segment) with a raw-data parameter in use, whose bytes no image writes.
const B = "M-0005_A-0002-01-0001";
const rawAbsXml = `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-0005"><ApplicationPrograms>
<ApplicationProgram Id="${B}" ApplicationNumber="2" ApplicationVersion="1" MaskVersion="MV-0705" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="Never programmed S7" LoadProcedureStyle="ProductProcedure">
<Static>
<ParameterTypes><ParameterType Id="${B}_PT-Raw" Name="Raw"><TypeRawData MaxSize="1"/></ParameterType></ParameterTypes>
<Parameters><Parameter Id="${B}_P-4" ParameterType="${B}_PT-Raw" Text="Raw" Value="AA=="><Memory CodeSegment="${B}_AS-1" Offset="0" BitOffset="0"/></Parameter></Parameters>
<ParameterRefs><ParameterRef Id="${B}_P-4_R" RefId="${B}_P-4"/></ParameterRefs>
<Code><AbsoluteSegment Id="${B}_AS-1" Address="16384" Size="8"><Data>AAAAAAAAAAA=</Data></AbsoluteSegment></Code>
<LoadProcedures><LoadProcedure><LdCtrlUnload LsmIdx="4"/><LdCtrlLoad LsmIdx="4"/><LdCtrlAbsSegment LsmIdx="4" Address="16384" Size="8" Access="51" MemType="0" SegFlags="0"/><LdCtrlWriteAbsMem Address="16384" Size="8" Verify="false"/><LdCtrlLoadCompleted LsmIdx="4"/></LoadProcedure></LoadProcedures>
</Static>
<Dynamic><ParameterBlock Id="${B}_PB-1" Name="Main" Text="Main"><ParameterRefRef RefId="${B}_P-4_R"/></ParameterBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`;
// The same application with an HSV colour (P-5, memory, shown), whose bytes no ETS download shows.
const colourXml = xml
  .replace("</ParameterTypes>", `<ParameterType Id="${A}_PT-HSV"><TypeColor Space="HSV"/></ParameterType></ParameterTypes>`)
  .replace("</Parameters>", `<Parameter Id="${A}_P-5" ParameterType="${A}_PT-HSV" Text="Colour" Value="#000000"><Memory CodeSegment="${A}_RS-1" Offset="0" BitOffset="0"/></Parameter></Parameters>`)
  .replace("</ParameterRefs>", `<ParameterRef Id="${A}_P-5_R" RefId="${A}_P-5"/></ParameterRefs>`)
  .replace(`<ParameterRefRef RefId="${A}_P-1_R"/><ParameterRefRef RefId="${A}_P-4_R"/>`, `<ParameterRefRef RefId="${A}_P-5_R"/>`);
// Every refusal runs before the first request: a device the flash would use answers with this error.
const untouched = new Proxy({}, { get: (_t, k) => () => { throw new Error(`the device was used: ${String(k)}`); } }) as unknown as KnxDevice;
const flash = (values: Map<string, string>, neverProgrammed: boolean, appXml = xml, mask = "MV-07B0") =>
  classify(parseAppConfig(appXml)).flashParameters(untouched, mask, { deviceId: "d", appXml, params: values, baseParams: values, moduleInstances: [], dryRun: false, persistBackups: () => "backup", neverProgrammed })
    .then(() => "flashed", (e: { code?: string; message?: string }) => e.code ?? e.message);

test("a calculation input away from its default: refused on a never-programmed device, passed at the same value as the baseline otherwise", async () => {
  const input = new Map([[`${A}_P-1_R`, "8"]]);
  expect(await flash(input, false, calcOnlyXml)).toBe("the device was used: tableAddr");
  expect(await flash(input, true, calcOnlyXml)).toBe("PARAM_CALCULATION_UNSUPPORTED");
  expect(await flash(new Map(), true, calcOnlyXml)).toBe("the device was used: tableAddr");
});

// System B relative segments encode TypeRawData directly; System 7 absolute segments do not, so a never-programmed
// System 7 flash refuses any raw-data parameter in use at any value.
test("a raw-data parameter in use: encoded on System B, refused on a never-programmed System 7 device at any value", async () => {
  const rawB = new Map([[`${A}_P-4_R`, "AQ=="]]);
  expect(await flash(rawB, false)).toBe("the device was used: tableAddr");
  expect(await flash(rawB, true)).toBe("the device was used: tableAddr");
  const raw7 = new Map([[`${B}_P-4_R`, "AQ=="]]);
  expect(await flash(raw7, false, rawAbsXml, "MV-0705")).toBe("the device was used: memRead");
  expect(await flash(raw7, true, rawAbsXml, "MV-0705")).toBe("PARAM_RAW_DATA_UNSUPPORTED");
  expect(await flash(new Map(), true, rawAbsXml, "MV-0705")).toBe("PARAM_RAW_DATA_UNSUPPORTED");
});

test("a colour in use whose bytes no download shows: refused on a never-programmed device, passed at the same value as the baseline otherwise", async () => {
  expect(await flash(new Map(), false, colourXml)).toBe("the device was used: tableAddr");
  expect(await flash(new Map(), true, colourXml)).toBe("PARAM_COLOR_UNSUPPORTED");
});
