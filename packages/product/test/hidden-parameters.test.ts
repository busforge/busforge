import { test, expect, describe } from "bun:test";
import { parseAppConfig, buildAbsoluteSegmentTargets, buildRelativeSegmentTarget, hiddenParameterRule, type AppConfig } from "../src/index.ts";

// What Busforge writes for a parameter the configuration does not show (docs/load-procedures.md, R14): the
// application's <Options DownloadInvisibleParameters> and its MinEtsVersion decide, where an ETS download shows
// the combination (the captures each rule cites are held in tools/bussard-synthetic.test.ts, tools/etsdiff.test.ts
// and tools/ets-records.test.ts); every other combination refuses where the default and the template differ.

const A = "M-00FA_A-0601-01-0000";
const P = (n: number) => `${A}_P-${n}`;
const R = (n: number) => `${A}_P-${n}_R`;

// P-1 shown (default 1); P-2 in no block; P-3 only in the branch `when test="2"` of a choose on P-1, which the
// defaults reject; P-4 LegacyPatchAlways in no block. Four bytes of template, all zero.
function app(opts: { mask: "MV-07B0" | "MV-0705"; minEts?: string; option?: string; hidden?: number; branch?: number; patch?: number; secondRef?: boolean; colour?: boolean; overlap?: number; accessNone?: boolean; refAccessNone?: boolean; dataB64?: string }): AppConfig {
  const seg = opts.mask === "MV-07B0" ? `${A}_RS-04-00000` : `${A}_AS-0100`;
  const mem = (offset: number) => `<Memory CodeSegment="${seg}" Offset="${offset}" BitOffset="0"/>`;
  const pAcc = opts.accessNone ? ' Access="None"' : "";
  const rAcc = opts.refAccessNone ? ' Access="None"' : "";
  const param = (n: number, value: number, extra = "") => `<Parameter Id="${P(n)}" Name="p${n}" ParameterType="${A}_PT-8" Text="p${n}" Value="${value}"${extra}>${mem(n - 1)}</Parameter>`;
  const data = opts.dataB64 ?? "AAAAAA==";
  const code = opts.mask === "MV-07B0"
    ? `<RelativeSegment Id="${seg}" Name="main" LoadStateMachine="4" Size="4" Offset="0"><Data>${data}</Data></RelativeSegment>`
    : `<AbsoluteSegment Id="${seg}" Address="256" Size="4"><Data>${data}</Data></AbsoluteSegment>`;
  return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="${opts.mask}"${opts.minEts ? ` MinEtsVersion="${opts.minEts}"` : ""} DefaultLanguage="en-US" Name="Hidden">
<Static>
<Code>${code}</Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType><ParameterType Id="${A}_PT-C"><TypeColor ColorSpace="RGB"/></ParameterType></ParameterTypes>
<Parameters>${param(1, 1)}${param(2, opts.hidden ?? 9, pAcc)}${param(3, opts.branch ?? 3, pAcc)}${param(4, opts.patch ?? 4, `${pAcc} LegacyPatchAlways="true"`)}${opts.overlap !== undefined ? `<Parameter Id="${P(6)}" Name="p6" ParameterType="${A}_PT-8" Text="p6" Value="${opts.overlap}">${mem(1)}</Parameter>` : ""}${opts.colour ? `<Parameter Id="${P(5)}" Name="p5" ParameterType="${A}_PT-C" Text="p5" Value="#000000"><Memory CodeSegment="${seg}" Offset="1" BitOffset="0"/></Parameter>` : ""}</Parameters>
<ParameterRefs>${[1, 2, 3, 4, ...(opts.colour ? [5] : []), ...(opts.overlap !== undefined ? [6] : [])].map((n) => `<ParameterRef Id="${R(n)}" RefId="${P(n)}"${n > 1 && n <= 4 ? rAcc : ""}/>`).join("")}${opts.secondRef ? `<ParameterRef Id="${R(3)}2" RefId="${P(3)}"/>` : ""}</ParameterRefs>
${opts.option ? `<Options DownloadInvisibleParameters="${opts.option}"/>` : ""}
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main">
<ParameterRefRef RefId="${R(1)}"/>
<choose ParamRefId="${R(1)}"><when test="2"><ParameterRefRef RefId="${R(3)}"/></when></choose>
</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
}

const relative = (cfg: AppConfig, skip = false, fullFill?: number) =>
  buildRelativeSegmentTarget(cfg, new Map(), 4, { ownIdleUnionDefaults: true, ...(skip ? { textRefusals: "skip" as const } : {}), ...(fullFill !== undefined ? { fullFill } : {}) })!;
const absolute = (cfg: AppConfig, skip = false) => buildAbsoluteSegmentTargets(cfg, new Map(), skip ? { textRefusals: "skip" } : {})[0];
const hex = (t: { bytes: Buffer }) => t.bytes.toString("hex");
const refused = (what: RegExp) => expect.objectContaining({ code: "PARAM_HIDDEN_UNSUPPORTED", message: expect.stringMatching(what) });

test("the rule: the combinations an ETS download shows, and a refusal for every other", () => {
  const rule = (mask: "MV-07B0" | "MV-0705", option: string | undefined, minEts: string | undefined, rejected: boolean, patchAlways: boolean, accessNone = false) => {
    const r = hiddenParameterRule(app({ mask, option, minEts }), { rejected, patchAlways, accessNone });
    return typeof r === "string" ? r : "refuse";
  };
  const rows: [mask: "MV-07B0" | "MV-0705", option: string | undefined, minEts: string | undefined, rejected: boolean, patchAlways: boolean, accessNone: boolean, expected: string][] = [
    ["MV-07B0", undefined, "5.0", false, false, false, "default"],
    ["MV-07B0", undefined, "6.0", true, false, false, "default"],
    ["MV-07B0", undefined, "5.0", false, true, false, "default"],
    ["MV-07B0", undefined, "4.0", false, false, false, "template"],
    ["MV-07B0", undefined, "4.0", false, true, false, "refuse"],
    ["MV-07B0", undefined, "3.0d", false, false, false, "refuse"],
    ["MV-07B0", undefined, undefined, false, false, false, "refuse"],
    ["MV-07B0", "None", "5.0", true, false, false, "template"],
    ["MV-07B0", "None", "5.0", false, false, false, "refuse"],
    ["MV-07B0", "None", "5.0", false, true, false, "default"],
    ["MV-07B0", "None", "5.0", true, true, false, "refuse"],
    ["MV-07B0", "Background", "6.0", false, true, false, "default"],
    ["MV-07B0", "Background", "6.0", false, false, false, "refuse"],
    ["MV-07B0", "Background", "6.0", true, false, false, "refuse"],
    ["MV-07B0", "All", "5.0", false, false, false, "refuse"],
    ["MV-0705", "Background", undefined, true, false, false, "template"],
    ["MV-0705", "Background", "3.0d", false, false, false, "template"],
    ["MV-0705", "Background", "5.0", false, true, false, "refuse"],
    ["MV-0705", undefined, "6.0", false, false, false, "default"],
    ["MV-0705", undefined, "5.0", true, false, false, "default"],
    ["MV-0705", undefined, "4.0", false, false, false, "template"],
    ["MV-0705", undefined, "3.0f", false, false, false, "refuse"],
    ["MV-0705", undefined, undefined, false, false, false, "refuse"],
    ["MV-0705", "None", "5.0", true, false, false, "refuse"],
    // Access="None" hidden parameters: only ETS-proven combinations are allowed; every unproven one refuses.
    ["MV-07B0", undefined, "5.0", true, false, true, "default"],
    ["MV-07B0", undefined, "5.0", false, false, true, "default"],
    ["MV-07B0", undefined, "5.0", false, true, true, "refuse"],
    ["MV-07B0", undefined, "4.0", true, false, true, "refuse"],
    ["MV-07B0", "None", "5.0", true, false, true, "template"],
    ["MV-07B0", "None", "5.0", false, false, true, "refuse"],
    ["MV-07B0", "None", "5.0", false, true, true, "refuse"],
    ["MV-07B0", "Background", "5.0", true, false, true, "refuse"],
    ["MV-07B0", "Background", "5.0", false, true, true, "refuse"],
    ["MV-0705", "Background", "3.0d", true, false, true, "template"],
    ["MV-0705", "Background", "5.0", true, false, true, "template"],
    ["MV-0705", "Background", "5.0", false, true, true, "refuse"],
    ["MV-0705", undefined, "5.0", true, false, true, "refuse"],
    ["MV-0705", undefined, "4.0", true, false, true, "refuse"],
    ["MV-0705", "None", "5.0", true, false, true, "refuse"],
  ];
  expect(rows.map((r) => [...r.slice(0, 6), rule(...(r.slice(0, 6) as [never, never, never, never, never, never]))])).toEqual(rows.map((r) => [...r.slice(0, 6), r[6]]));
});

describe("System B: the relative segment", () => {
  test("no option, MinEtsVersion 5: every hidden parameter at its default, owned", () => {
    const t = relative(app({ mask: "MV-07B0", minEts: "5.0" }));
    expect(hex(t)).toBe("01090304");
    expect(t.owned).toEqual([0xff, 0xff, 0xff, 0xff]);
  });

  test("no option, MinEtsVersion 4: the template, not owned", () => {
    const t = relative(app({ mask: "MV-07B0", minEts: "4.0", patch: 0 }));
    expect(hex(t)).toBe("01000000");
    expect(t.owned).toEqual([0xff, 0, 0, 0]);
  });

  test('"None": the rejected parameter at the template, the LegacyPatchAlways one outside a rejected branch at its default', () => {
    const t = relative(app({ mask: "MV-07B0", minEts: "5.0", option: "None", hidden: 0 }));
    expect(hex(t)).toBe("01000004");
    expect(t.owned).toEqual([0xff, 0, 0, 0xff]);
  });

  test("a combination no ETS download shows is refused where the default differs from the template, and only there", () => {
    expect(() => relative(app({ mask: "MV-07B0", minEts: "5.0", option: "None" }))).toThrow(refused(new RegExp(`${R(2)} at offset 1 .*"None"`)));
    expect(() => relative(app({ mask: "MV-07B0", minEts: "6.0", option: "Background" }))).toThrow(refused(/"Background"/));
    expect(() => relative(app({ mask: "MV-07B0" }))).toThrow(refused(/MinEtsVersion not declared/));
    expect(() => relative(app({ mask: "MV-07B0", minEts: "4.0" }))).toThrow(refused(new RegExp(`${R(4)} .*LegacyPatchAlways`)));
    // Where the default is the template's byte, both answers are the same byte.
    expect(hex(relative(app({ mask: "MV-07B0", minEts: "6.0", option: "Background", hidden: 0, branch: 0 })))).toBe("01000004");
  });

  test("a parameter whose refs are hidden in ways ETS writes differently is refused", () => {
    // P-3's first ref lies in the rejected branch (the template under "None"), its second in no block (refused).
    expect(() => relative(app({ mask: "MV-07B0", minEts: "5.0", option: "None", hidden: 0, secondRef: true }))).toThrow(refused(new RegExp(`${R(3)}`)));
    expect(hex(relative(app({ mask: "MV-07B0", minEts: "5.0", option: "None", hidden: 0 })))).toBe("01000004");
  });

  test("two hidden parameters on the same bits: one default where they agree, refused where they differ", () => {
    // P-6 lies on P-2's byte, in no block.
    expect(hex(relative(app({ mask: "MV-07B0", minEts: "5.0", overlap: 9 })))).toBe("01090304");
    expect(() => relative(app({ mask: "MV-07B0", minEts: "5.0", overlap: 7 }))).toThrow(refused(/another hidden parameter's default on the same bits differs/));
  });

  test("the read-back leaves such a parameter unowned instead of refusing", () => {
    const t = relative(app({ mask: "MV-07B0" }), true);
    expect(hex(t)).toBe("01000000");
    expect(t.owned).toEqual([0xff, 0, 0, 0]);
  });

  test("dataless RelativeSegment with fullFill=255 refuses an unknown hidden rule whose default differs from 0xFF on an unowned byte, without affecting partial/par builds", () => {
    const dataless = (hiddenVal: number, opts: { shareByte?: boolean; hsvColor?: boolean } = {}) => parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" LoadProcedureStyle="MergedProcedure" Name="DatalessHidden">
<Static>
<Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="4" Offset="0"/></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-1"><TypeNumber SizeInBit="1" Type="unsignedInt" minInclusive="0" maxInclusive="1"/></ParameterType>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
  <ParameterType Id="${A}_PT-HSV"><TypeColor ColorSpace="HSV"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${opts.shareByte ? `${A}_PT-1` : `${A}_PT-8`}" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="p2" ParameterType="${opts.hsvColor ? `${A}_PT-HSV` : opts.shareByte ? `${A}_PT-1` : `${A}_PT-8`}" Text="p2" Value="${opts.hsvColor ? "#000000" : hiddenVal}"><Memory CodeSegment="${A}_RS-04-00000" Offset="${opts.shareByte ? 0 : 1}" BitOffset="${opts.shareByte ? 1 : 0}"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/></ParameterRefs>
<LoadProcedures><LoadProcedure MergeId="2"><LdCtrlRelSegment AppliesTo="full" LsmIdx="4" Size="4" Mode="1" Fill="255"/></LoadProcedure></LoadProcedures>
<Options DownloadInvisibleParameters="None"/>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    // Full download (fullFill=0xFF): unowned byte holds 0xFF, so hidden default 0 refuses and 255 agrees.
    expect(() => relative(dataless(0), false, 0xff)).toThrow(refused(new RegExp(`${R(2)} at offset 1`)));
    expect(hex(relative(dataless(255), false, 0xff))).toBe("01000000");
    // Partial/par build (no fullFill): keeps 0x00 template comparison (0 agrees, 255 refuses).
    expect(hex(relative(dataless(0)))).toBe("01000000");
    expect(() => relative(dataless(255))).toThrow(refused(new RegExp(`${R(2)} at offset 1`)));
    // Byte 0 is already owned by active p1 (bit 0 -> 0x80), so its unowned bits are 0: hidden bit 1 = 0 agrees, 1 refuses.
    expect(hex(relative(dataless(0, { shareByte: true }), false, 0xff))).toBe("80000000");
    expect(() => relative(dataless(1, { shareByte: true }), false, 0xff)).toThrow(refused(new RegExp(`${R(2)} at offset 0`)));
    // A zero-width unencodable memory type (HSV TypeColor) with an unknown hidden rule is still refused, never skipped.
    expect(() => relative(dataless(0, { hsvColor: true }), false, 0xff)).toThrow(refused(new RegExp(`${R(2)} at offset 1`)));
    expect(() => relative(dataless(0, { hsvColor: true }))).toThrow(refused(new RegExp(`${R(2)} at offset 1`)));
  });
  test("Access=\"None\" inactive defaults under System B MinEtsVersion 5.0 (no option): owned, excluded from verify; zero default overwrites non-zero <Data>; unproven combinations refuse", () => {
    // Non-zero defaults over zero <Data> (Parameter/@Access="None", LegacyPatchAlways default matches <Data> 0).
    const t = relative(app({ mask: "MV-07B0", minEts: "5.0", accessNone: true, patch: 0 }));
    expect(hex(t)).toBe("01090300");
    expect(t.owned).toEqual([0xff, 0xff, 0xff, 0]);
    expect(t.verify).toEqual([0xff, 0, 0, 0]);
    expect(t.markers).toEqual([0, 0, 0, 0]);

    // Zero defaults overwrite non-zero <Data> (00 ff ff 00 -> 01 00 00 00), like M-018A_A-0002-11-CB24.
    const zeroOverNonZero = relative(app({ mask: "MV-07B0", minEts: "5.0", accessNone: true, hidden: 0, branch: 0, patch: 0, dataB64: Buffer.from([0x00, 0xff, 0xff, 0x00]).toString("base64") }));
    expect(hex(zeroOverNonZero)).toBe("01000000");
    expect(zeroOverNonZero.owned).toEqual([0xff, 0xff, 0xff, 0]);
    expect(zeroOverNonZero.verify).toEqual([0xff, 0, 0, 0]);

    // ParameterRef/@Access="None" on a user-facing Parameter also writes defaults and stays verifiable.
    const refNone = relative(app({ mask: "MV-07B0", minEts: "5.0", refAccessNone: true, patch: 0 }));
    expect(hex(refNone)).toBe("01090300");
    expect(refNone.owned).toEqual([0xff, 0xff, 0xff, 0]);
    expect(refNone.verify).toEqual([0xff, 0xff, 0xff, 0]);

    // DownloadInvisibleParameters="None" + rejected Access="None": keeps template (Theben MIX 2).
    const kept = relative(app({ mask: "MV-07B0", minEts: "5.0", option: "None", accessNone: true, hidden: 0, patch: 0 }));
    expect(hex(kept)).toBe("01000000");
    expect(kept.owned).toEqual([0xff, 0, 0, 0]);

    // Unproven combinations refuse loudly when default != template (and read-back skips).
    expect(() => relative(app({ mask: "MV-07B0", minEts: "5.0", accessNone: true }))).toThrow(refused(new RegExp(`${R(4)} .*Access="None" LegacyPatchAlways`)));
    expect(() => relative(app({ mask: "MV-07B0", minEts: "4.0", accessNone: true, patch: 0 }))).toThrow(refused(new RegExp(`${R(2)} .*Access="None"`)));
    expect(() => relative(app({ mask: "MV-07B0", minEts: "5.0", option: "None", accessNone: true, patch: 0 }))).toThrow(refused(new RegExp(`${R(2)} .*"None"`)));
    expect(() => relative(app({ mask: "MV-07B0", minEts: "5.0", option: "Background", accessNone: true, patch: 0 }))).toThrow(refused(new RegExp(`${R(2)} .*"Background"`)));
    const rb = relative(app({ mask: "MV-07B0", minEts: "4.0", accessNone: true, patch: 0 }), true);
    expect(hex(rb)).toBe("01000000");
    expect(rb.owned).toEqual([0xff, 0, 0, 0]);
  });
});

describe("System 7: the absolute segment", () => {
  test("no option, MinEtsVersion 5 or later: every hidden parameter at its default, unowned like the <Data> around it", () => {
    const t = absolute(app({ mask: "MV-0705", minEts: "6.0", patch: 0 }));
    expect(hex(t)).toBe("01090300");
    expect(t.owned).toEqual([0xff, 0, 0, 0]);
    // The image's bits a parameter flash writes where no active parameter lies, and guards on a project not known
    // to hold the parameters without memory (refuseHiddenBytes).
    expect(t.dataBits).toEqual([0, 0xff, 0xff, 0xff]);
    // Still hidden bits for the read-back's comparison: the configuration does not show them.
    expect(t.hidden).toEqual([0, 0xff, 0xff, 0xff]);
  });

  test('"Background", or no option at MinEtsVersion 4: the template, not owned', () => {
    for (const cfg of [app({ mask: "MV-0705", option: "Background", patch: 0 }), app({ mask: "MV-0705", minEts: "4.0", patch: 0 })]) {
      const t = absolute(cfg);
      expect(hex(t)).toBe("01000000");
      expect(t.owned).toEqual([0xff, 0, 0, 0]);
    }
  });

  test("a combination no ETS download shows is refused where the default differs from the template; the read-back skips it", () => {
    expect(() => absolute(app({ mask: "MV-0705", minEts: "5.0", option: "None", patch: 0 }))).toThrow(refused(new RegExp(`${R(2)} at offset 1 of ${A}_AS-0100`)));
    expect(() => absolute(app({ mask: "MV-0705", patch: 0 }))).toThrow(refused(/MinEtsVersion not declared/));
    expect(() => absolute(app({ mask: "MV-0705", option: "Background" }))).toThrow(refused(new RegExp(`${R(4)} .*LegacyPatchAlways`)));
    // Two hidden parameters on the same bits (P-6 on P-2's byte) whose defaults differ.
    expect(hex(absolute(app({ mask: "MV-0705", minEts: "6.0", patch: 0, overlap: 9 })))).toBe("01090300");
    expect(() => absolute(app({ mask: "MV-0705", minEts: "6.0", patch: 0, overlap: 7 }))).toThrow(refused(/another hidden parameter's default on the same bits differs/));
    // A colour hidden on the bits of no active parameter: no ETS download shows it at its default.
    expect(() => absolute(app({ mask: "MV-0705", minEts: "6.0", patch: 0, colour: true }))).toThrow(refused(new RegExp(`${R(5)} .*colour`)));
    const t = absolute(app({ mask: "MV-0705" }), true);
    expect(hex(t)).toBe("01000000");
    expect(t.owned).toEqual([0xff, 0, 0, 0]);
  });

  test("Access=\"None\" inactive parameters: template under \"Background\", refused under unproven combinations (read-back skips)", () => {
    // "Background" keeps <Data> template for both Parameter/@Access="None" and ParameterRef/@Access="None".
    for (const cfg of [
      app({ mask: "MV-0705", minEts: "5.0", option: "Background", accessNone: true, patch: 0 }),
      app({ mask: "MV-0705", minEts: "5.0", option: "Background", refAccessNone: true, patch: 0 }),
    ]) {
      const t = absolute(cfg);
      expect(hex(t)).toBe("01000000");
      expect(t.owned).toEqual([0xff, 0, 0, 0]);
    }
    // No option at MinEtsVersion 5.0 or 4.0: unproven for Access="None", so refuse when default != <Data>.
    expect(() => absolute(app({ mask: "MV-0705", minEts: "5.0", accessNone: true, patch: 0 }))).toThrow(refused(new RegExp(`${R(2)} .*Access="None"`)));
    expect(() => absolute(app({ mask: "MV-0705", minEts: "5.0", refAccessNone: true, patch: 0 }))).toThrow(refused(new RegExp(`${R(2)} .*Access="None"`)));
    expect(() => absolute(app({ mask: "MV-0705", minEts: "4.0", accessNone: true, patch: 0 }))).toThrow(refused(new RegExp(`${R(2)} .*Access="None"`)));
    // Read-back skips instead of throwing and marks hiddenRefused + skippedHidden so readState does not report drift.
    const rb = absolute(app({ mask: "MV-0705", minEts: "5.0", accessNone: true, patch: 0 }), true);
    expect(hex(rb)).toBe("01000000");
    expect(rb.owned).toEqual([0xff, 0, 0, 0]);
    expect(rb.refused.size).toBe(0);
    expect(rb.hiddenRefused.has(R(2))).toBe(true);
    expect(rb.hiddenRefused.has(R(3))).toBe(true);
    expect(rb.hidden).toEqual([0, 0, 0, 0xff]);
  });
});

describe("Access=\"None\" edge cases across System B and System 7", () => {
  test("when both an Access=\"None\" and a user-facing hidden parameter refuse, the user-facing ref is named first (Parameter or ParameterRef Access=\"None\")", () => {
    // P-2 (Access="None" on Parameter or ParameterRef) precedes P-3 (user-facing) in ParameterRefs.
    const mk = (mask: "MV-07B0" | "MV-0705", extra: string, refLevel = false) => {
      const seg = mask === "MV-07B0" ? `${A}_RS-04-00000` : `${A}_AS-0100`;
      const code = mask === "MV-07B0"
        ? `<RelativeSegment Id="${seg}" Name="main" LoadStateMachine="4" Size="4" Offset="0"><Data>AAAAAA==</Data></RelativeSegment>`
        : `<AbsoluteSegment Id="${seg}" Address="256" Size="4"><Data>AAAAAA==</Data></AbsoluteSegment>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="${mask}" ${extra} DefaultLanguage="en-US" Name="Order">
<Static><Code>${code}</Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${seg}" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="p2" ParameterType="${A}_PT-8" Text="p2"${refLevel ? "" : ' Access="None"'} Value="9"><Memory CodeSegment="${seg}" Offset="1" BitOffset="0"/></Parameter>
  <Parameter Id="${P(3)}" Name="p3" ParameterType="${A}_PT-8" Text="p3" Value="3"><Memory CodeSegment="${seg}" Offset="2" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"${refLevel ? ' Access="None"' : ""}/><ParameterRef Id="${R(3)}" RefId="${P(3)}"/></ParameterRefs>
${mask === "MV-07B0" ? '<Options DownloadInvisibleParameters="Background"/>' : ""}
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    for (const refLevel of [false, true]) {
      expect(() => relative(mk("MV-07B0", 'MinEtsVersion="5.0"', refLevel))).toThrow(refused(new RegExp(`${R(3)} at offset 2`)));
      expect(() => absolute(mk("MV-0705", 'MinEtsVersion="3.0f"', refLevel))).toThrow(refused(new RegExp(`${R(3)} at offset 2`)));
    }
  });

  test("inactive Access=\"None\" default never clobbers an active parameter on overlapping bits in either ref order", () => {
    const mk = (hiddenAfterActive: boolean) => {
      const refs = hiddenAfterActive
        ? `<ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/>`
        : `<ParameterRef Id="${R(2)}" RefId="${P(2)}"/><ParameterRef Id="${R(1)}" RefId="${P(1)}"/>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="OverlapActive">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="p2" ParameterType="${A}_PT-8" Access="None" Text="p2" Value="9"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs>${refs}</ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    for (const hiddenAfterActive of [false, true]) {
      const t = relative(mk(hiddenAfterActive));
      expect(hex(t)).toBe("0100");
      expect(t.owned).toEqual([0xff, 0]);
      expect(t.verify).toEqual([0xff, 0]);
    }

    // Partial bit overlap on the same byte: active upper nibble 0x5 (0x50) + inactive 8-bit hidden default.
    const mkPartial = (hiddenVal: number, hiddenBits = 8, hiddenBitOff = 0) => parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="PartialOverlap">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-4"><TypeNumber SizeInBit="4" Type="unsignedInt" minInclusive="0" maxInclusive="15"/></ParameterType>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-4" Text="p1" Value="5"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="p2" ParameterType="${A}_PT-${hiddenBits}" Access="None" Text="p2" Value="${hiddenVal}"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="${hiddenBitOff}"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/></ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    // Uncovered lower nibble 0x0b differs from template 0x00 -> refuses loudly rather than silently dropping it.
    expect(() => relative(mkPartial(0xab))).toThrow(refused(/partially overlaps an active parameter/));
    // Uncovered lower nibble 0x00 agrees with template 0x00 -> keeps active upper nibble 0x50.
    const sameFree = relative(mkPartial(0xa0));
    expect(hex(sameFree)).toBe("5000");
    expect(sameFree.owned).toEqual([0xf0, 0]);
    // Disjoint nibbles on the same byte (upper 0x5 active, lower 0xb hidden Access="None") -> writes 0x5b.
    const disjoint = relative(mkPartial(0x0b, 4, 4));
    expect(hex(disjoint)).toBe("5b00");
    expect(disjoint.owned).toEqual([0xff, 0]);
    expect(disjoint.verify).toEqual([0xf0, 0]);
    // Unproven hidden rules (System B MinEtsVersion 4.0 and System 7 MinEtsVersion 3.0f) also refuse partial overlap
    // when uncovered bits differ from template, and record hiddenRefused under read-back (textRefusals="skip").
    const mkPartialUnproven = (mask: "MV-07B0" | "MV-0705", minEts: string) => {
      const seg = mask === "MV-07B0" ? `${A}_RS-04-00000` : `${A}_AS-0100`;
      const code = mask === "MV-07B0"
        ? `<RelativeSegment Id="${seg}" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment>`
        : `<AbsoluteSegment Id="${seg}" Address="256" Size="2"><Data>AAA=</Data></AbsoluteSegment>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="${mask}" MinEtsVersion="${minEts}" DefaultLanguage="en-US" Name="PartialUnproven">
<Static><Code>${code}</Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-4"><TypeNumber SizeInBit="4" Type="unsignedInt" minInclusive="0" maxInclusive="15"/></ParameterType>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-4" Text="p1" Value="5"><Memory CodeSegment="${seg}" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="p2" ParameterType="${A}_PT-8" Access="None" Text="p2" Value="171"><Memory CodeSegment="${seg}" Offset="0" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/></ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    expect(() => relative(mkPartialUnproven("MV-07B0", "4.0"))).toThrow(refused(new RegExp(`${R(2)} .*Access="None"`)));
    expect(relative(mkPartialUnproven("MV-07B0", "4.0"), true).hiddenRefused.has(R(2))).toBe(true);
    expect(() => absolute(mkPartialUnproven("MV-0705", "3.0f"))).toThrow(refused(new RegExp(`${R(2)} at offset 0`)));
    expect(absolute(mkPartialUnproven("MV-0705", "3.0f"), true).hiddenRefused.has(R(2))).toBe(true);
    // Dataless RelativeSegment with fullFill=0xFF: 16-bit hidden default 0xa000 partially overlapping active upper
    // nibble 0x5 in byte 0 refuses because unowned byte 1 holds 0xFF under fullFill (0x00 != 0xFF).
    const dataless16 = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="PartialFullFill">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"/></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-4"><TypeNumber SizeInBit="4" Type="unsignedInt" minInclusive="0" maxInclusive="15"/></ParameterType>
  <ParameterType Id="${A}_PT-16"><TypeNumber SizeInBit="16" Type="unsignedInt" minInclusive="0" maxInclusive="65535"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-4" Text="p1" Value="5"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="p2" ParameterType="${A}_PT-16" Access="None" Text="p2" Value="40960"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/></ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    expect(() => relative(dataless16, false, 0xff)).toThrow(refused(/partially overlaps an active parameter/));
    expect(hex(relative(dataless16))).toBe("5000");
  });

  test("idle Access=\"None\" DefaultUnionParameter keeps template under System B \"None\" (rejected branch) and refuses otherwise where default != template", () => {
    const mk = (opts: { option?: string; paramAccessNone?: boolean; extraRwRef?: boolean; val?: number; rejected?: boolean }) => parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="IdleUnionAccessNone">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Union SizeInBit="8"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/>
    <Parameter Id="${P(2)}" Name="u1" ParameterType="${A}_PT-8"${opts.paramAccessNone ? ' Access="None"' : ""} Text="u1" Value="${opts.val ?? 9}" Offset="0" BitOffset="0" DefaultUnionParameter="true"/>
  </Union>
</Parameters>
<ParameterRefs>
  <ParameterRef Id="${R(1)}" RefId="${P(1)}"/>
  <ParameterRef Id="${R(2)}" RefId="${P(2)}"${opts.paramAccessNone ? "" : ' Access="None"'}/>
  ${opts.extraRwRef ? `<ParameterRef Id="${R(2)}2" RefId="${P(2)}" Access="ReadWrite"/>` : ""}
</ParameterRefs>
${opts.option ? `<Options DownloadInvisibleParameters="${opts.option}"/>` : ""}
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/>${opts.rejected ? `<choose ParamRefId="${R(1)}"><when test="2"><ParameterRefRef RefId="${R(2)}"/>${opts.extraRwRef ? `<ParameterRefRef RefId="${R(2)}2"/>` : ""}</when></choose>` : ""}</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    // Proven: System B "None" with every ref in a rejected branch keeps template unowned.
    const kept = relative(mk({ option: "None", paramAccessNone: true, rejected: true }));
    expect(hex(kept)).toBe("0100");
    expect(kept.owned).toEqual([0xff, 0]);
    // Unproven: System B "None" with an unrejected (in no block) Access="None" union default refuses.
    expect(() => relative(mk({ option: "None", paramAccessNone: true, rejected: false }))).toThrow(refused(/Access="None" union default outside a rejected branch/));
    // Unproven: System B MinEtsVersion 5.0 no option with Parameter/@Access="None" (even with a ReadWrite ref) or all-Access="None" refs refuses.
    expect(() => relative(mk({ paramAccessNone: true }))).toThrow(refused(/Access="None" union default/));
    expect(() => relative(mk({ paramAccessNone: true, extraRwRef: true }))).toThrow(refused(/Access="None" union default/));
    expect(() => relative(mk({ paramAccessNone: false }))).toThrow(refused(/Access="None" union default/));
    // Agreeing default (0 == <Data> 00) does not refuse.
    expect(hex(relative(mk({ paramAccessNone: true, val: 0 })))).toBe("0100");
    // Read-back skips and records the ref in hiddenRefused (not codec refused).
    const rb = relative(mk({ paramAccessNone: true }), true);
    expect(hex(rb)).toBe("0100");
    expect(rb.refused.size).toBe(0);
    expect(rb.hiddenRefused.has(R(2))).toBe(true);
    // Proven M-0085_A-0033-22-81DC pattern: user-facing Parameter with both an Access="None" ref and a ReadWrite ref writes default.
    const mixedUser = relative(mk({ paramAccessNone: false, extraRwRef: true }));
    expect(hex(mixedUser)).toBe("0109");
    expect(mixedUser.owned).toEqual([0xff, 0xff]);
  });

  test("idle user-facing DefaultUnionParameter respects DownloadInvisibleParameters=\"None\" (rejected) and refuses unproven combinations", () => {
    const mk = (opts: { option?: string; minEts?: string; rejected?: boolean; secondUnrejectedRef?: boolean; patchAlways?: boolean; val?: number; bits?: 4 | 8; raw?: boolean; dataless?: boolean }) => {
      const bits = opts.bits ?? 8;
      const typeRef = opts.raw ? `${A}_PT-RAW` : `${A}_PT-${bits}`;
      const val = opts.raw ? (opts.val === 0 ? "" : "AQID") : String(opts.val ?? (bits === 4 ? 10 : 9));
      const segSize = opts.raw ? 12 : 2;
      const dataXml = opts.dataless ? "" : `<Data>${Buffer.alloc(segSize).toString("base64")}</Data>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0"${opts.minEts ? ` MinEtsVersion="${opts.minEts}"` : ""} DefaultLanguage="en-US" Name="IdleUnionUserFacing">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="${segSize}" Offset="0">${dataXml}</RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-4"><TypeNumber SizeInBit="4" Type="unsignedInt" minInclusive="0" maxInclusive="15"/></ParameterType>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
  <ParameterType Id="${A}_PT-RAW"><TypeRawData MaxSize="4"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Union SizeInBit="${opts.raw ? 64 : 8}"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/>
    <Parameter Id="${P(2)}" Name="u1" ParameterType="${typeRef}"${opts.patchAlways ? ' LegacyPatchAlways="true"' : ""} Text="u1" Value="${val}" Offset="0" BitOffset="0" DefaultUnionParameter="true"/>
  </Union>
</Parameters>
<ParameterRefs>
  <ParameterRef Id="${R(1)}" RefId="${P(1)}"/>
  <ParameterRef Id="${R(2)}" RefId="${P(2)}"/>
  ${opts.secondUnrejectedRef ? `<ParameterRef Id="${R(2)}2" RefId="${P(2)}"/>` : ""}
</ParameterRefs>
${opts.option ? `<Options DownloadInvisibleParameters="${opts.option}"/>` : ""}
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/>${opts.rejected ? `<choose ParamRefId="${R(1)}"><when test="2"><ParameterRefRef RefId="${R(2)}"/></when></choose>` : ""}</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    // Proven: System B "None" + rejected branch keeps <Data> template unowned (Alre M-0088_A-7315-11-401D-O0048 UP-60/UP-62).
    const kept4 = relative(mk({ option: "None", minEts: "5.0", rejected: true, bits: 4, val: 10 }));
    expect(hex(kept4)).toBe("0100");
    expect(kept4.owned).toEqual([0xff, 0]);
    // Proven: System B no option + MinEtsVersion 5.0 writes and owns the default (GVS AMMA).
    const written = relative(mk({ minEts: "5.0", rejected: true, bits: 4, val: 10 }));
    expect(hex(written)).toBe("01a0");
    expect(written.owned).toEqual([0xff, 0xf0]);
    // Unproven: System B "None" with unrejected ref (in no block) or mixed rejected + unrejected refs refuses.
    expect(() => relative(mk({ option: "None", minEts: "5.0", rejected: false }))).toThrow(refused(new RegExp(`${R(2)} .*"None"`)));
    expect(() => relative(mk({ option: "None", minEts: "5.0", rejected: true, secondUnrejectedRef: true }))).toThrow(refused(new RegExp(`${R(2)} .*"None"`)));
    // Unproven: System B "Background", MinEtsVersion 4.0 / 3.0f / unset, or LegacyPatchAlways refuse where default != template.
    expect(() => relative(mk({ option: "Background", minEts: "5.0", rejected: true }))).toThrow(refused(/"Background"/));
    expect(() => relative(mk({ minEts: "4.0", rejected: true }))).toThrow(refused(/hidden union default.*MinEtsVersion "4\.0"/));
    expect(() => relative(mk({ minEts: "3.0f", rejected: true }))).toThrow(refused(/MinEtsVersion "3\.0f"/));
    expect(() => relative(mk({ rejected: true }))).toThrow(refused(/MinEtsVersion not declared/));
    expect(() => relative(mk({ minEts: "5.0", rejected: true, patchAlways: true }))).toThrow(refused(/LegacyPatchAlways union default/));
    expect(() => relative(mk({ option: "None", minEts: "5.0", rejected: false, patchAlways: true }))).toThrow(refused(/LegacyPatchAlways union default/));
    // Agreeing default (0 == <Data> 00) does not refuse.
    expect(hex(relative(mk({ option: "Background", minEts: "5.0", rejected: true, val: 0 })))).toBe("0100");
    expect(hex(relative(mk({ minEts: "4.0", rejected: true, val: 0 })))).toBe("0100");
    // Dataless segment with fullFill=0xFF refuses unrejected default 0 under "None" (0x00 != 0xFF), passes without fullFill.
    expect(() => relative(mk({ option: "None", minEts: "5.0", rejected: false, val: 0, dataless: true }), false, 0xff)).toThrow(refused(new RegExp(`${R(2)} at offset 1`)));
    expect(hex(relative(mk({ option: "None", minEts: "5.0", rejected: false, val: 0, dataless: true })))).toBe("0100");
    // TypeRawData idle union default: kept at template under "None" rejected, refused otherwise.
    expect(relative(mk({ option: "None", minEts: "5.0", rejected: true, raw: true })).owned.slice(1)).toEqual(new Array(11).fill(0));
    expect(() => relative(mk({ minEts: "5.0", rejected: true, raw: true }))).toThrow(refused(/raw-data union default/));
    expect(() => relative(mk({ option: "None", minEts: "5.0", rejected: false, raw: true }))).toThrow(refused(/raw-data union default/));
    // Read-back skips unproven idle user-facing union default in hiddenRefused (not codec refused),
    // both with ownIdleUnionDefaults and in readDevice's ownIdleUnionDefaults=false mode.
    const rb = relative(mk({ option: "None", minEts: "5.0", rejected: false }), true);
    expect(hex(rb)).toBe("0100");
    expect(rb.owned).toEqual([0xff, 0]);
    expect(rb.refused.size).toBe(0);
    expect(rb.hiddenRefused.has(R(2))).toBe(true);
    const rbReadDevice = buildRelativeSegmentTarget(mk({ option: "None", minEts: "5.0", rejected: false }), new Map(), 4, { textRefusals: "skip" })!;
    expect(hex(rbReadDevice)).toBe("0100");
    expect(rbReadDevice.owned).toEqual([0xff, 0]);
    expect(rbReadDevice.hiddenRefused.has(R(2))).toBe(true);
    // And readDevice's ownIdleUnionDefaults=false mode still leaves proven idle unions unowned.
    const rbProven = buildRelativeSegmentTarget(mk({ minEts: "5.0", rejected: true, bits: 4, val: 10 }), new Map(), 4, { textRefusals: "skip" })!;
    expect(hex(rbProven)).toBe("0100");
    expect(rbProven.owned).toEqual([0xff, 0]);
    expect(rbProven.hiddenRefused.size).toBe(0);

    // Stale stored project values on an inactive idle union ref never bypass or trigger unproven refusals:
    // the check compares the declared default against the segment template.
    expect(() => buildRelativeSegmentTarget(mk({ option: "Background", minEts: "5.0", rejected: true, val: 9 }), new Map([[R(2), "0"]]), 4, { ownIdleUnionDefaults: true }))
      .toThrow(refused(/"Background"/));
    expect(hex(buildRelativeSegmentTarget(mk({ option: "Background", minEts: "5.0", rejected: true, val: 0 }), new Map([[R(2), "5"]]), 4, { ownIdleUnionDefaults: true })!)).toBe("0100");

    // Mixed-access user-facing idle union under "None" where the rejected ReadWrite ref matches template (0)
    // and an unplaced Access="None" sibling ref holds a differing default (9): still refuses.
    const mixedAccessDiff = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="MixedIdleNone">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Union SizeInBit="8"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/>
    <Parameter Id="${P(2)}" Name="u1" ParameterType="${A}_PT-8" Text="u1" Value="9" Offset="0" BitOffset="0" DefaultUnionParameter="true"/>
  </Union>
</Parameters>
<ParameterRefs>
  <ParameterRef Id="${R(1)}" RefId="${P(1)}"/>
  <ParameterRef Id="${R(2)}" RefId="${P(2)}" Value="0"/>
  <ParameterRef Id="${R(2)}none" RefId="${P(2)}" Access="None"/>
</ParameterRefs>
<Options DownloadInvisibleParameters="None"/>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/><choose ParamRefId="${R(1)}"><when test="2"><ParameterRefRef RefId="${R(2)}"/></when></choose></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    expect(() => relative(mixedAccessDiff)).toThrow(refused(new RegExp(`${R(2)}none .*"None"`)));
    expect(relative(mixedAccessDiff, true).hiddenRefused.has(`${R(2)}none`)).toBe(true);

    // An overlapping inactive LegacyPatchAlways plain default (0x02) must not mask an unproven unrejected
    // idle union default (0x09) on the same byte under "None".
    const overlapLegacy = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="OverlapLegacy">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(3)}" Name="lpa" ParameterType="${A}_PT-8" Text="lpa" Value="2" LegacyPatchAlways="true"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/></Parameter>
  <Union SizeInBit="8"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/>
    <Parameter Id="${P(2)}" Name="u1" ParameterType="${A}_PT-8" Text="u1" Value="9" Offset="0" BitOffset="0" DefaultUnionParameter="true"/>
  </Union>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/><ParameterRef Id="${R(3)}" RefId="${P(3)}"/></ParameterRefs>
<Options DownloadInvisibleParameters="None"/>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    expect(() => relative(overlapLegacy)).toThrow(refused(new RegExp(`${R(2)} at offset 1 .*"None"`)));
  });

  test("System 7 (AbsoluteSegment) idle DefaultUnionParameter keeps template under \"Background\" and refuses under unproven rules", () => {
    const mkAbs = (option?: string, minEts = "5.0", val = 9) => parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-0705" MinEtsVersion="${minEts}" DefaultLanguage="en-US" Name="AbsIdleUnion">
<Static><Code><AbsoluteSegment Id="${A}_AS-0100" Address="256" Size="2"><Data>AAA=</Data></AbsoluteSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_AS-0100" Offset="0" BitOffset="0"/></Parameter>
  <Union SizeInBit="8"><Memory CodeSegment="${A}_AS-0100" Offset="1" BitOffset="0"/>
    <Parameter Id="${P(2)}" Name="u1" ParameterType="${A}_PT-8" Text="u1" Value="${val}" Offset="0" BitOffset="0" DefaultUnionParameter="true"/>
  </Union>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/></ParameterRefs>
${option ? `<Options DownloadInvisibleParameters="${option}"/>` : ""}
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/><choose ParamRefId="${R(1)}"><when test="2"><ParameterRefRef RefId="${R(2)}"/></when></choose></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    // Proven System 7 "Background": keeps <Data>.
    const kept = absolute(mkAbs("Background"));
    expect(hex(kept)).toBe("0100");
    expect(kept.owned).toEqual([0xff, 0]);
    // Unproven System 7 no option MinEtsVersion 5.0 or "None": refuses where default != <Data>.
    expect(() => absolute(mkAbs(undefined, "5.0"))).toThrow(refused(/hidden union member/));
    expect(() => absolute(mkAbs("None", "5.0"))).toThrow(refused(/"None"/));
    expect(hex(absolute(mkAbs(undefined, "5.0", 0)))).toBe("0100");
    // Read-back skips and records hiddenRefused.
    const rb = absolute(mkAbs(undefined, "5.0"), true);
    expect(hex(rb)).toBe("0100");
    expect(rb.hiddenRefused.has(R(2))).toBe(true);
  });

  test("mixed Parameter/@Access=\"None\" + ParameterRef/@Access=\"ReadWrite\" and mixed-access multi-ref parameters refuse conservatively on unproven combinations", () => {
    const mk = (mask: "MV-07B0" | "MV-0705", minEts: string, refsXml: string, patchAlways = false, option?: string) => {
      const seg = mask === "MV-07B0" ? `${A}_RS-04-00000` : `${A}_AS-0100`;
      const code = mask === "MV-07B0"
        ? `<RelativeSegment Id="${seg}" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment>`
        : `<AbsoluteSegment Id="${seg}" Address="256" Size="2"><Data>AAA=</Data></AbsoluteSegment>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="${mask}" MinEtsVersion="${minEts}" DefaultLanguage="en-US" Name="MixedAccess">
<Static><Code>${code}</Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${seg}" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="p2" ParameterType="${A}_PT-8" Text="p2" Access="None"${patchAlways ? ' LegacyPatchAlways="true"' : ""} Value="9"><Memory CodeSegment="${seg}" Offset="1" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/>${refsXml}</ParameterRefs>
${option ? `<Options DownloadInvisibleParameters="${option}"/>` : ""}
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    const rwRef = `<ParameterRef Id="${R(2)}" RefId="${P(2)}" Access="ReadWrite"/>`;
    // System B LegacyPatchAlways + Parameter/@Access="None" + Ref/@Access="ReadWrite": refuses (and never leaks into markers).
    expect(() => relative(mk("MV-07B0", "5.0", rwRef, true))).toThrow(refused(/Access="None" LegacyPatchAlways/));
    // System B MinEtsVersion 4.0 + Parameter/@Access="None" + Ref/@Access="ReadWrite": refuses.
    expect(() => relative(mk("MV-07B0", "4.0", rwRef, false))).toThrow(refused(/Access="None"/));
    // System 7 no option MinEtsVersion 5.0 + Parameter/@Access="None" + Ref/@Access="ReadWrite": refuses.
    expect(() => absolute(mk("MV-0705", "5.0", rwRef, false))).toThrow(refused(/Access="None"/));
    // User-facing Parameter with one Access="None" ref and one ReadWrite ref refuses symmetrically in both ref orders on System 7 5.0 and System B 4.0.
    const mkUserMulti = (mask: "MV-07B0" | "MV-0705", minEts: string, noneFirst: boolean) => {
      const seg = mask === "MV-07B0" ? `${A}_RS-04-00000` : `${A}_AS-0100`;
      const code = mask === "MV-07B0"
        ? `<RelativeSegment Id="${seg}" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment>`
        : `<AbsoluteSegment Id="${seg}" Address="256" Size="2"><Data>AAA=</Data></AbsoluteSegment>`;
      const rNone = `<ParameterRef Id="${R(2)}a" RefId="${P(2)}" Access="None"/>`;
      const rRw = `<ParameterRef Id="${R(2)}b" RefId="${P(2)}" Access="ReadWrite"/>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="${mask}" MinEtsVersion="${minEts}" DefaultLanguage="en-US" Name="MultiRef">
<Static><Code>${code}</Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${seg}" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="p2" ParameterType="${A}_PT-8" Text="p2" Value="9"><Memory CodeSegment="${seg}" Offset="1" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/>${noneFirst ? rNone + rRw : rRw + rNone}</ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    for (const noneFirst of [false, true]) {
      expect(() => absolute(mkUserMulti("MV-0705", "5.0", noneFirst))).toThrow(refused(/Access="None"/));
      expect(() => relative(mkUserMulti("MV-07B0", "4.0", noneFirst))).toThrow(refused(/Access="None"/));
    }
    // Dataless System B segment with fullFill=0xFF and unproven Access="None" hidden default 0 refuses (0 != 0xFF).
    const dataless4 = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="4.0" DefaultLanguage="en-US" Name="Dataless4">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"/></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="p2" ParameterType="${A}_PT-8" Access="None" Text="p2" Value="0"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/></ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    expect(() => relative(dataless4, false, 0xff)).toThrow(refused(new RegExp(`${R(2)} .*Access="None"`)));
    expect(hex(relative(dataless4))).toBe("0100");
  });
});
