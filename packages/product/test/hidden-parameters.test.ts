import { test, expect, describe } from "bun:test";
import { parseAppConfig, refuseHiddenTemplate, buildAbsoluteSegmentTargets, buildRelativeSegmentTarget, hiddenParameterRule, type AppConfig, type ModuleInstance } from "../src/index.ts";

// What Busforge writes for a parameter the configuration does not show (docs/load-procedures.md, R14): the
// application's <Options DownloadInvisibleParameters> and its MinEtsVersion decide, where an ETS download shows
// the combination (the captures each rule cites are held in tools/bussard-synthetic.test.ts, tools/etsdiff.test.ts
// and tools/ets-records.test.ts); every other combination refuses where the default and the template differ.

const A = "M-00FA_A-0601-01-0000";
const P = (n: number) => `${A}_P-${n}`;
const R = (n: number) => `${A}_P-${n}_R`;

// P-1 shown (default 1); P-2 in no block; P-3 only in the branch `when test="2"` of a choose on P-1, which the
// defaults reject; P-4 LegacyPatchAlways in no block. Four bytes of template, all zero.
function app(opts: { mask: "MV-07B0" | "MV-0705"; minEts?: string; option?: string; hidden?: number; branch?: number; patch?: number; secondRef?: boolean; colour?: boolean; overlap?: number; accessNone?: boolean; refAccessNone?: boolean; dataB64?: string; preferPartial?: boolean }): AppConfig {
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
${opts.option || opts.preferPartial ? `<Options${opts.option ? ` DownloadInvisibleParameters="${opts.option}"` : ""}${opts.preferPartial ? ' PreferPartialDownloadIfApplicationLoaded="true"' : ""}/>` : ""}
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main">
<ParameterRefRef RefId="${R(1)}"/>
<choose ParamRefId="${R(1)}"><when test="2"><ParameterRefRef RefId="${R(3)}"/></when></choose>
</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
}

const relative = (cfg: AppConfig, skip = false, fullFill?: number) =>
  buildRelativeSegmentTarget(cfg, new Map(), 4, { ownIdleUnionDefaults: true, ...(skip ? { textRefusals: "skip" as const } : {}), ...(fullFill !== undefined ? { fullFill } : {}) })!;
const fullForm = (cfg: AppConfig, values: [string, string][] = []) => buildRelativeSegmentTarget(cfg, new Map(values), 4, { ownIdleUnionDefaults: true, form: "full" })!;
const changes = (cfg: AppConfig, values: [string, string][] = []) => buildRelativeSegmentTarget(cfg, new Map(values), 4, { ownIdleUnionDefaults: true, form: "changes" })!;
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

  // Module-instance (…_MI-…) non-union hidden-parameter rule table.
  const modRule = (mask: "MV-07B0" | "MV-0705", option: string | undefined, minEts: string | undefined, rejected: boolean, untaken: boolean, patchAlways: boolean, accessNone: boolean) => {
    const r = hiddenParameterRule(app({ mask, option, minEts }), { rejected, untaken, patchAlways, accessNone, moduleInstance: true });
    return typeof r === "string" ? r : "refuse";
  };
  const modRows: [mask: "MV-07B0" | "MV-0705", option: string | undefined, minEts: string | undefined, rejected: boolean, untaken: boolean, patchAlways: boolean, accessNone: boolean, expected: string][] = [
    ["MV-07B0", undefined, "5.0", true, true, false, false, "default"],
    ["MV-07B0", undefined, "6.0", false, false, false, false, "default"],
    ["MV-07B0", undefined, "5.0", true, true, false, true, "refuse"],
    ["MV-07B0", undefined, "5.0", false, false, true, false, "refuse"],
    ["MV-07B0", undefined, "4.0", true, true, false, false, "refuse"],
    ["MV-07B0", undefined, undefined, true, true, false, false, "refuse"],
    ["MV-07B0", "None", "5.0", true, true, false, false, "template"],
    ["MV-07B0", "None", "5.0", true, true, false, true, "template"],
    ["MV-07B0", "None", "5.0", false, true, false, false, "template"],
    ["MV-07B0", "None", "5.0", false, true, false, true, "template"],
    ["MV-07B0", "None", "5.0", false, false, false, false, "refuse"],
    ["MV-07B0", "None", "5.0", true, true, true, false, "refuse"],
    ["MV-07B0", "Background", "5.0", true, true, false, false, "template"],
    ["MV-07B0", "Background", "5.0", true, true, false, true, "template"],
    ["MV-07B0", "Background", "5.0", false, true, false, false, "refuse"],
    ["MV-07B0", "Background", "5.0", false, false, false, false, "refuse"],
    ["MV-07B0", "Background", "5.0", true, true, true, false, "refuse"],
    ["MV-07B0", "All", "5.0", true, true, false, false, "refuse"],
    ["MV-0705", "Background", "5.0", true, true, false, false, "template"],
    ["MV-0705", "Background", "5.0", false, false, false, true, "template"],
    ["MV-0705", "Background", "5.0", true, true, true, false, "refuse"],
    ["MV-0705", undefined, "5.0", true, true, false, false, "refuse"],
    ["MV-0705", undefined, "4.0", true, true, false, false, "refuse"],
    ["MV-0705", "None", "5.0", true, true, false, false, "refuse"],
  ];
  expect(modRows.map((r) => [...r.slice(0, 7), modRule(...(r.slice(0, 7) as [never, never, never, never, never, never, never]))])).toEqual(modRows.map((r) => [...r.slice(0, 7), r[7]]));
});

test('System B "Background": the template as far as ETS downloads of the form show it, refused beyond', () => {
  type Hidden = "rejected" | "skipped" | "unplaced";
  const rule = (minEts: string | undefined, hidden: Hidden, accessNone: boolean, over: { form?: "full" | "changes" | "other"; patchAlways?: boolean; preferPartial?: boolean; mask?: "MV-0705"; option?: string } = {}) => {
    const cfg = app({ mask: over.mask ?? "MV-07B0", option: over.option ?? "Background", minEts, preferPartial: over.preferPartial });
    const r = hiddenParameterRule(cfg, { rejected: hidden === "rejected", untaken: hidden !== "unplaced", patchAlways: over.patchAlways ?? false, accessNone, form: over.form === "other" ? undefined : over.form ?? "full" });
    return typeof r === "string" ? r : "refuse";
  };
  const versions = [undefined, "2.0", "3.0d", "3.0f", "4.0", "5.0", "5.7.2", "6.0", "0.0"];
  const table = (hidden: Hidden, accessNone: boolean) => versions.filter((v) => rule(v, hidden, accessNone) === "template");
  expect(table("rejected", false)).toEqual([undefined, "3.0d", "3.0f", "4.0", "5.0", "5.7.2"]);
  expect(table("rejected", true)).toEqual(["3.0d", "3.0f", "4.0", "5.0", "5.7.2"]);
  expect(table("skipped", false)).toEqual(["4.0", "5.0", "5.7.2"]);
  expect(table("skipped", true)).toEqual(["5.0", "5.7.2"]);
  expect(table("unplaced", false)).toEqual(["5.0", "5.7.2"]);
  expect(table("unplaced", true)).toEqual(["5.0", "5.7.2"]);
  // Every other version refuses; none is ever written at the default.
  for (const hidden of ["rejected", "skipped", "unplaced"] as const) for (const none of [false, true]) for (const v of versions) expect(rule(v, hidden, none)).not.toBe("default");
  for (const v of versions) for (const hidden of ["rejected", "skipped", "unplaced"] as const) {
    expect(rule(v, hidden, false, { form: "other" })).toBe("refuse");
    // A download of changes: shown with MinEtsVersion 4, in a branch not taken.
    for (const none of [false, true]) expect([v, hidden, none, rule(v, hidden, none, { form: "changes" })]).toEqual([v, hidden, none, v === "4.0" && (hidden === "rejected" || (hidden === "skipped" && !none)) ? "template" : "refuse"]);
    expect(rule(v, hidden, false, { form: "changes", preferPartial: true })).toBe("refuse");
    expect(rule(v, hidden, false, { preferPartial: true })).toBe("refuse");
    expect(rule(v, hidden, false, { option: "All" })).toBe("refuse");
  }
  // LegacyPatchAlways keeps its own rule.
  expect(rule("5.0", "unplaced", false, { patchAlways: true })).toBe("default");
  expect(rule("5.0", "rejected", false, { patchAlways: true })).toBe("refuse");
});

describe("System B: the relative segment", () => {
  // A template unlike both the default and the fill, so that leaving the byte is not mistaken for writing 00.
  const DATA = "AFVVAA==";

  test('"Background": the full form leaves a hidden parameter at the template, not owned', () => {
    const cfg = app({ mask: "MV-07B0", minEts: "5.0", option: "Background", dataB64: DATA });
    const t = fullForm(cfg);
    expect(hex(t)).toBe("01555504");
    expect(t.owned).toEqual([0xff, 0, 0, 0xff]);
    expect(() => relative(cfg)).toThrow(refused(/a full download is not refused for this; refusing to write only the changes$/));
    expect(() => fullForm(app({ mask: "MV-07B0", minEts: "5.0", option: "Background", preferPartial: true }))).toThrow(refused(/PreferPartialDownloadIfApplicationLoaded.*factory image/));
    // MinEtsVersion 4 shows the parameter in a branch not taken (P-3), not the one in no block (P-2).
    expect(hex(fullForm(app({ mask: "MV-07B0", minEts: "4.0", option: "Background", hidden: 0 })))).toBe("01000004");
    expect(() => fullForm(app({ mask: "MV-07B0", minEts: "4.0", option: "Background" }))).toThrow(refused(new RegExp(`${R(2)} at offset 1 .*"Background"`)));
    // A read-back takes neither for shown.
    expect(relative(cfg, true).hiddenRefused).toEqual(new Set([R(2), R(3)]));
  });

  test('"Background": a value stored for a hidden parameter, left out with MinEtsVersion 4, refused with another where a default is left out', () => {
    const five = app({ mask: "MV-07B0", minEts: "5.0", option: "Background", dataB64: DATA });
    expect(() => fullForm(five, [[R(2), "77"]])).toThrow(refused(new RegExp(`the project stores 77 for parameter ${R(2)} at offset 1`)));
    // The default (also spelled otherwise) and the template's own value are no other value.
    for (const v of ["9", "09", "85"]) expect(hex(fullForm(five, [[R(2), v]]))).toBe("01555504");
    // Every default is the template's byte: nothing was refused before, and a stored value decides nothing.
    expect(hex(fullForm(app({ mask: "MV-07B0", minEts: "5.0", option: "Background", hidden: 0, branch: 0 }), [[R(2), "77"]]))).toBe("01000004");
    // P-2's default is the template's, P-3's is not: P-3 is what the rule leaves out, P-2's value is unshown all the same.
    expect(() => fullForm(app({ mask: "MV-07B0", minEts: "5.0", option: "Background", hidden: 0 }), [[R(2), "77"]])).toThrow(refused(/the project stores 77/));
    const four = app({ mask: "MV-07B0", minEts: "4.0", option: "Background", hidden: 0 });
    expect(hex(fullForm(four, [[R(3), "77"]]))).toBe("01000004");
    expect(hex(changes(four, [[R(3), "77"]]))).toBe("01000004");
  });

  test('"Background": a download of changes writes the template where the configuration hides a parameter', () => {
    const cfg = app({ mask: "MV-07B0", minEts: "4.0", option: "Background", hidden: 0x55, dataB64: DATA });
    const t = changes(cfg);
    // P-3 rejected: written. P-2 in no block, its default the template's: its rule refuses, so its byte is left alone.
    expect(hex(t)).toBe("01555504");
    expect([t.owned, t.verify, t.hidden]).toEqual([[0xff, 0, 0xff, 0xff], [0xff, 0, 0xff, 0xff], [0, 0, 0xff, 0]]);
    // Shown, it is a parameter like any other.
    const shown = changes(cfg, [[R(1), "2"]]);
    expect([hex(shown), shown.owned, shown.hidden]).toEqual(["02550304", [0xff, 0, 0xff, 0xff], [0, 0, 0, 0]]);
    // Parameter/@Access="None" is written and not asserted.
    const none = changes(app({ mask: "MV-07B0", minEts: "4.0", option: "Background", hidden: 0x55, dataB64: DATA, accessNone: true, patch: 0 }));
    expect([none.owned[2], none.verify[2], none.hidden![2]]).toEqual([0xff, 0, 0xff]);
    // Every other way to build the image leaves the byte alone or refuses.
    expect(fullForm(cfg).owned).toEqual([0xff, 0, 0, 0xff]);
    expect(() => relative(cfg)).toThrow(refused(new RegExp(R(3))));
    for (const minEts of ["3.0d", "5.0", undefined]) expect(() => changes(app({ mask: "MV-07B0", minEts, option: "Background", hidden: 0x55, dataB64: DATA }))).toThrow(refused(/no capture shows what its download of changes writes there|no ETS download shows/));
    expect(() => changes(app({ mask: "MV-07B0", minEts: "4.0", option: "Background", hidden: 0x55, dataB64: "AFVV" }))).toThrow(refused(new RegExp(R(3))));
    expect(changes(app({ mask: "MV-07B0", minEts: "5.0", option: "None", hidden: 0 })).owned).toEqual([0xff, 0, 0, 0xff]);
    // The flash's guard: a unit holding the template there passes, whatever its other bytes; another value is refused.
    refuseHiddenTemplate(t, 0x4000, Buffer.from("77775577", "hex"));
    expect(() => refuseHiddenTemplate(t, 0x4000, Buffer.from("01555404", "hex"))).toThrow(expect.objectContaining({ code: "PARAM_HIDDEN_BYTES_UNKNOWN", message: expect.stringMatching(/at 0x4002,/) }));
  });

  test('"Background": a download of changes writes the hidden bits of a byte an active parameter shares, and no others', () => {
    // One byte of template 0xff: P-1 active in the high three bits, P-2 hidden in the next three, the last two no parameter's.
    const cfgOf = (hiddenBit: number) => {
      const at = (n: number, bit: number, value: number) => `<Parameter Id="${P(n)}" Name="p${n}" ParameterType="${A}_PT-3" Text="p${n}" Value="${value}"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="${bit}"/></Parameter>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="4.0" DefaultLanguage="en-US" Name="Bits">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="1" Offset="0"><Data>/w==</Data></RelativeSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-3"><TypeNumber SizeInBit="3" Type="unsignedInt" minInclusive="0" maxInclusive="7"/></ParameterType></ParameterTypes>
<Parameters>${at(1, 0, 1)}${at(2, hiddenBit, 2)}</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/></ParameterRefs>
<Options DownloadInvisibleParameters="Background"/></Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/><choose ParamRefId="${R(1)}"><when test="2"><ParameterRefRef RefId="${R(2)}"/></when></choose></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    const cfg = cfgOf(3), t = changes(cfg);
    expect([hex(t), t.owned, t.verify, t.hidden]).toEqual(["3f", [0b11111100], [0b11111100], [0b00011100]]);
    expect(changes(cfg, [[R(1), "2"]]).hidden).toEqual([0]);
    // Overlapping the active one by a bit, the hidden parameter has the other two: a changed active bit is no hidden one.
    const over = changes(cfgOf(2));
    expect([hex(over), over.owned, over.hidden]).toEqual(["3f", [0b11111000], [0b00011000]]);
  });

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
    const mk = (opts: { option?: string; minEts?: string; rejected?: boolean; secondUnrejectedRef?: boolean; patchAlways?: boolean; val?: number; bits?: 4 | 8; raw?: boolean; dataless?: boolean; accessNone?: boolean; sibling?: number; noDefault?: boolean }) => {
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
    <Parameter Id="${P(2)}" Name="u1" ParameterType="${typeRef}"${opts.patchAlways ? ' LegacyPatchAlways="true"' : ""} Text="u1" Value="${val}" Offset="0" BitOffset="0"${opts.noDefault ? "" : ' DefaultUnionParameter="true"'}/>
    ${opts.sibling !== undefined ? `<Parameter Id="${P(3)}" Name="u2" ParameterType="${typeRef}" Text="u2" Value="${opts.sibling}" Offset="0" BitOffset="0"/>` : ""}
  </Union>
</Parameters>
<ParameterRefs>
  ${opts.sibling !== undefined ? `<ParameterRef Id="${R(3)}" RefId="${P(3)}"/>` : ""}
  <ParameterRef Id="${R(1)}" RefId="${P(1)}"/>
  <ParameterRef Id="${R(2)}" RefId="${P(2)}"${opts.accessNone ? ' Access="None"' : ""}/>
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
    // "Background" in the full form: the template for a user-facing default in a rejected branch, nothing else.
    const background = fullForm(mk({ option: "Background", minEts: "5.0", rejected: true }));
    expect([hex(background), background.owned]).toEqual(["0100", [0xff, 0]]);
    for (const minEts of ["3.0d", "4.0", "5.0"]) expect(() => fullForm(mk({ option: "Background", minEts, rejected: true, accessNone: true }))).toThrow(refused(/hidden Access="None" union default/));
    expect(() => fullForm(mk({ option: "Background", minEts: "5.0", rejected: false }))).toThrow(refused(/hidden union default.*"Background"/));
    expect(() => fullForm(mk({ option: "Background", minEts: "5.0", rejected: true, secondUnrejectedRef: true }))).toThrow(refused(/hidden union default.*"Background"/));
    expect(() => fullForm(mk({ option: "Background", minEts: "5.0", rejected: true, patchAlways: true }))).toThrow(refused(/LegacyPatchAlways union default/));
    // A value stored on any member, whatever its own default. A union without a DefaultUnionParameter writes none, so it
    // refuses nothing by itself.
    for (const sibling of [0, 3]) for (const noDefault of [false, true]) {
      const union = (minEts: string, option = "Background") => mk({ option, minEts, rejected: true, sibling, noDefault });
      expect(hex(fullForm(union("5.0")))).toBe("0100");
      if (!noDefault) expect(() => fullForm(union("5.0"), [[R(3), "7"]])).toThrow(refused(new RegExp(`the project stores 7 for parameter ${R(3)}`)));
      for (const v of ["0", String(sibling)]) expect(hex(fullForm(union("5.0"), [[R(3), v]]))).toBe("0100");
      expect(hex(fullForm(union("4.0"), [[R(3), "7"]]))).toBe("0100");
      const t = changes(union("4.0"), [[R(3), "7"]]);
      expect([hex(t), t.owned, t.hidden]).toEqual(["0100", [0xff, 0xff], [0, 0xff]]);
      expect(hex(fullForm(union("5.0", "None"), [[R(3), "7"]]))).toBe("0100");
    }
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

describe("Modular applications: disjoint allocators and hidden module-instance parameters", () => {
  test("disjoint BaseOffset allocators and fixed-offset module params do not swallow static parameters in gaps between them; partial module-region overlap refuses when uncovered bytes differ", () => {
    // Module MD-1 has two disjoint BaseOffset allocators (A-1 at 0..3, A-2 at 16..19).
    // Static P-10 sits in the gap at offset 8 -> must be written at its default (0x41) under MinEtsVersion 5.0.
    // Static P-11 sits wholly inside A-1's span at offset 2 -> displaced channel variant, must stay unowned (0x00).
    // Static P-12 is 16-bit at offset 15..16 (straddling into A-2's span at 16): refuses if byte 15 != template, passes if 0x00xx.
    const mkDisjoint = (straddleVal: number) => parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="DisjointAlloc">
<Static>
<Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="24" Offset="0"><Data>${Buffer.alloc(24).toString("base64")}</Data></RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
  <ParameterType Id="${A}_PT-16"><TypeNumber SizeInBit="16" Type="unsignedInt" minInclusive="0" maxInclusive="65535"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="en" ParameterType="${A}_PT-8" Text="en" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="23" BitOffset="0"/></Parameter>
  <Parameter Id="${P(10)}" Name="gap" ParameterType="${A}_PT-8" Text="gap" Value="65"><Memory CodeSegment="${A}_RS-04-00000" Offset="8" BitOffset="0"/></Parameter>
  <Parameter Id="${P(11)}" Name="displaced" ParameterType="${A}_PT-8" Text="displaced" Value="99"><Memory CodeSegment="${A}_RS-04-00000" Offset="2" BitOffset="0"/></Parameter>
  <Parameter Id="${P(12)}" Name="straddle" ParameterType="${A}_PT-16" Text="straddle" Value="${straddleVal}"><Memory CodeSegment="${A}_RS-04-00000" Offset="15" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs>
  <ParameterRef Id="${R(1)}" RefId="${P(1)}"/>
  <ParameterRef Id="${R(10)}" RefId="${P(10)}"/>
  <ParameterRef Id="${R(11)}" RefId="${P(11)}"/>
  <ParameterRef Id="${R(12)}" RefId="${P(12)}"/>
</ParameterRefs>
<Allocators>
  <Allocator Id="${A}_A-1" Name="low" Start="0" maxInclusive="7"/>
  <Allocator Id="${A}_A-2" Name="high" Start="16" maxInclusive="22"/>
</Allocators>
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="M">
    <Arguments>
      <Argument Id="${A}_MD-1_A-1" Name="low" Allocates="4"/>
      <Argument Id="${A}_MD-1_A-2" Name="high" Allocates="4"/>
    </Arguments>
    <Static>
      <Parameters>
        <Parameter Id="${A}_MD-1_P-1" Name="lo0" ParameterType="${A}_PT-8" Text="lo0" Value="11"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
        <Parameter Id="${A}_MD-1_P-2" Name="lo3" ParameterType="${A}_PT-8" Text="lo3" Value="12"><Memory CodeSegment="${A}_RS-04-00000" Offset="3" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
        <Parameter Id="${A}_MD-1_P-3" Name="hi0" ParameterType="${A}_PT-8" Text="hi0" Value="13"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0" BaseOffset="${A}_MD-1_A-2"/></Parameter>
        <Parameter Id="${A}_MD-1_P-4" Name="hi3" ParameterType="${A}_PT-8" Text="hi3" Value="14"><Memory CodeSegment="${A}_RS-04-00000" Offset="3" BitOffset="0" BaseOffset="${A}_MD-1_A-2"/></Parameter>
      </Parameters>
      <ParameterRefs>
        <ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1"/>
        <ParameterRef Id="${A}_MD-1_P-2_R" RefId="${A}_MD-1_P-2"/>
        <ParameterRef Id="${A}_MD-1_P-3_R" RefId="${A}_MD-1_P-3"/>
        <ParameterRef Id="${A}_MD-1_P-4_R" RefId="${A}_MD-1_P-4"/>
      </ParameterRefs>
    </Static>
    <Dynamic><ParameterBlock Id="${A}_MD-1_PB-1" Name="b" Text="B">
      <ParameterRefRef RefId="${A}_MD-1_P-1_R"/><ParameterRefRef RefId="${A}_MD-1_P-2_R"/>
      <ParameterRefRef RefId="${A}_MD-1_P-3_R"/><ParameterRefRef RefId="${A}_MD-1_P-4_R"/>
    </ParameterBlock></Dynamic>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock>
  <ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock>
  <Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1">
    <NumericArg RefId="${A}_MD-1_A-1" AllocatorRefId="${A}_A-1"/>
    <NumericArg RefId="${A}_MD-1_A-2" AllocatorRefId="${A}_A-2"/>
  </Module>
</ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    // P-12 = 0x1234 -> byte 15 (outside module region) is 0x12 != template 0x00 -> refuses loudly; read-back records hiddenRefused.
    expect(() => relative(mkDisjoint(0x1234))).toThrow(refused(new RegExp(`${R(12)} .*partially overlaps a module region`)));
    expect(relative(mkDisjoint(0x1234), true).hiddenRefused.has(R(12))).toBe(true);
    // P-12 = 0x0034 -> byte 15 (outside module region) matches template 0x00 -> accepted, gap P-10 written, displaced P-11 suppressed.
    const t = relative(mkDisjoint(0x0034));
    expect(t.bytes[8]).toBe(65); // gap static parameter written
    expect(t.owned[8]).toBe(0xff);
    expect(t.bytes[2]).toBe(0); // displaced channel variant inside A-1 [0..3] suppressed
    expect(t.owned[2]).toBe(0);
    expect(t.bytes[15]).toBe(0);
    expect(t.owned[15]).toBe(0);

    // Fixed-offset module params (no BaseOffset) contribute only their own bytes, never a bounding box across gaps.
    const fixed = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="FixedMod">
<Static>
<Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="12" Offset="0"><Data>${Buffer.alloc(12).toString("base64")}</Data></RelativeSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="gap" ParameterType="${A}_PT-8" Text="gap" Value="77"><Memory CodeSegment="${A}_RS-04-00000" Offset="5" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="exact" ParameterType="${A}_PT-8" Text="exact" Value="88"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/></ParameterRefs>
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="M">
    <Static>
      <Parameters>
        <Parameter Id="${A}_MD-1_P-1" Name="f0" ParameterType="${A}_PT-8" Text="f0" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
        <Parameter Id="${A}_MD-1_P-2" Name="f10" ParameterType="${A}_PT-8" Text="f10" Value="2"><Memory CodeSegment="${A}_RS-04-00000" Offset="10" BitOffset="0"/></Parameter>
      </Parameters>
      <ParameterRefs>
        <ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1"/>
        <ParameterRef Id="${A}_MD-1_P-2_R" RefId="${A}_MD-1_P-2"/>
      </ParameterRefs>
    </Static>
    <Dynamic><ParameterBlock Id="${A}_MD-1_PB-1" Name="b" Text="B"><ParameterRefRef RefId="${A}_MD-1_P-1_R"/><ParameterRefRef RefId="${A}_MD-1_P-2_R"/></ParameterBlock></Dynamic>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock><Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1"/></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    const tf = relative(fixed);
    expect(tf.bytes[5]).toBe(77); // between fixed offsets 0 and 10 -> not swallowed
    expect(tf.owned[5]).toBe(0xff);
    expect(tf.bytes[0]).toBe(1); // exact module byte keeps module's active value
  });

  test("inactive non-union module-instance defaults: written under System B MinEtsVersion 5.0 (with BaseValue), kept under None/Background, refused when unproven", () => {
    const mkMod = (opts: {
      option?: string; minEts?: string; placement?: "rejected" | "skipped" | "unplaced";
      accessNone?: boolean; refAccessNone?: boolean; patchAlways?: boolean;
      baseValue?: boolean; val?: number; color?: string; raw?: string;
      dataless?: boolean; unionDefault?: boolean; secondInstSameOffset?: number;
    } = {}) => {
      const placement = opts.placement ?? "rejected";
      const segSize = opts.raw !== undefined ? 16 : 12;
      const dataXml = opts.dataless ? "" : `<Data>${Buffer.alloc(segSize).toString("base64")}</Data>`;
      const typeId = opts.color !== undefined ? `${A}_PT-C` : opts.raw !== undefined ? `${A}_PT-RAW` : `${A}_PT-8`;
      const valStr = opts.color ?? opts.raw ?? String(opts.val ?? 7);
      const hiddenAttr = `${opts.accessNone ? ' Access="None"' : ""}${opts.patchAlways ? ' LegacyPatchAlways="true"' : ""}${opts.baseValue ? ` BaseValue="${A}_MD-1_A-2"` : ""}`;
      const hiddenParamXml = opts.unionDefault
        ? `<Union SizeInBit="8"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/><Parameter Id="${A}_MD-1_P-2" Name="hid" ParameterType="${typeId}" Text="hid" Value="${valStr}" Offset="0" BitOffset="0" DefaultUnionParameter="true"${hiddenAttr}/></Union>`
        : `<Parameter Id="${A}_MD-1_P-2" Name="hid" ParameterType="${typeId}" Text="hid" Value="${valStr}"${hiddenAttr}><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>`;
      const hiddenPlaceXml = placement === "rejected"
        ? `<choose ParamRefId="${A}_MD-1_P-1_R"><when test="2"><ParameterRefRef RefId="${A}_MD-1_P-2_R"/></when></choose>`
        : placement === "skipped"
          ? `<choose ParamRefId="${A}_MD-1_P-M_R"><when test="1"><ParameterRefRef RefId="${A}_MD-1_P-2_R"/></when></choose>`
          : "";
      const mod2Xml = opts.secondInstSameOffset !== undefined
        ? `<Module Id="${A}_MD-1_M-2" RefId="${A}_MD-1" Name="m2"><NumericArg RefId="${A}_MD-1_A-1" Value="0"/><NumericArg RefId="${A}_MD-1_A-2" Value="${opts.secondInstSameOffset}"/></Module>`
        : `<Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1b"><NumericArg RefId="${A}_MD-1_A-1" Value="4"/><NumericArg RefId="${A}_MD-1_A-2" Value="20"/></Module>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0"${opts.minEts === "" ? "" : ` MinEtsVersion="${opts.minEts ?? "5.0"}"`} DefaultLanguage="en-US" Name="ModHidden">
<Static>
<Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="${segSize}" Offset="0">${dataXml}</RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
  <ParameterType Id="${A}_PT-C"><TypeColor Space="RGB"/></ParameterType>
  <ParameterType Id="${A}_PT-RAW"><TypeRawData MaxSize="4"/></ParameterType>
</ParameterTypes>
<Parameters/><ParameterRefs/>
${opts.option ? `<Options DownloadInvisibleParameters="${opts.option}"/>` : ""}
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="M">
    <Arguments>
      <Argument Id="${A}_MD-1_A-1" Name="base"/>
      <Argument Id="${A}_MD-1_A-2" Name="bv"/>
    </Arguments>
    <Static>
      <Parameters>
        <Parameter Id="${A}_MD-1_P-1" Name="mode" ParameterType="${A}_PT-8" Text="mode" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
        <Parameter Id="${A}_MD-1_P-M" Name="merker" ParameterType="${A}_PT-8" Text="merker" Access="None" Value="1"/>
        ${hiddenParamXml}
      </Parameters>
      <ParameterRefs>
        <ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1"/>
        <ParameterRef Id="${A}_MD-1_P-M_R" RefId="${A}_MD-1_P-M"/>
        <ParameterRef Id="${A}_MD-1_P-2_R" RefId="${A}_MD-1_P-2"${opts.refAccessNone ? ' Access="None"' : ""}/>
      </ParameterRefs>
    </Static>
    <Dynamic><ParameterBlock Id="${A}_MD-1_PB-1" Name="b" Text="B">
      <ParameterRefRef RefId="${A}_MD-1_P-1_R"/>
      ${hiddenPlaceXml}
    </ParameterBlock></Dynamic>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock>
  <Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1"><NumericArg RefId="${A}_MD-1_A-1" Value="0"/><NumericArg RefId="${A}_MD-1_A-2" Value="10"/></Module>
  ${mod2Xml}
</ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };

    // 1) System B no option MinEtsVersion 5.0: inactive non-union _MI- defaults written & owned across both instances.
    const written = relative(mkMod());
    expect(written.bytes[0]).toBe(1);
    expect(written.bytes[1]).toBe(7);
    expect(written.bytes[4]).toBe(1);
    expect(written.bytes[5]).toBe(7);
    expect(written.owned[1]).toBe(0xff);
    expect(written.owned[5]).toBe(0xff);
    // Stored value on inactive _MI- ref is ignored in favour of its default and recorded in `defaulted`.
    const mi1HiddenRef = `${A}_MD-1_M-1_MI-1_P-2_R`;
    const withStale = buildRelativeSegmentTarget(mkMod(), new Map([[mi1HiddenRef, "99"]]), 4, { ownIdleUnionDefaults: true })!;
    expect(withStale.bytes[1]).toBe(7);
    expect(withStale.defaulted.has(mi1HiddenRef)).toBe(true);

    // 2) BaseValue on inactive _MI- parameter resolves static Value + per-instance argument (7+10=17, 7+20=27).
    const bv = relative(mkMod({ baseValue: true }));
    expect(bv.bytes[1]).toBe(17);
    expect(bv.bytes[5]).toBe(27);
    expect(bv.owned[1]).toBe(0xff);
    expect(bv.owned[5]).toBe(0xff);

    // 3) Overlapping inactive _MI- parameters from two instances on the same offset:
    // agreeing defaults (7+10 == 7+10) write cleanly; disagreeing defaults (7+10 != 7+20) refuse (read-back records hiddenRefused).
    expect(relative(mkMod({ baseValue: true, secondInstSameOffset: 10 })).bytes[1]).toBe(17);
    expect(() => relative(mkMod({ baseValue: true, secondInstSameOffset: 20 }))).toThrow(refused(/another hidden parameter's default on the same bits differs/));
    expect(relative(mkMod({ baseValue: true, secondInstSameOffset: 20 }), true).hiddenRefused.has(`${A}_MD-1_M-2_MI-1_P-2_R`)).toBe(true);

    // 4) Module-instance idle union stays unowned (not written by non-union hidden path).
    const modUnion = relative(mkMod({ unionDefault: true }));
    expect(modUnion.bytes[1]).toBe(0);
    expect(modUnion.owned[1]).toBe(0);

    // 5) Proven template rules:
    // - "None" in rejected choose or skipped choose (user-facing and Access="None"): keeps template unowned.
    for (const placement of ["rejected", "skipped"] as const) {
      for (const accessNone of [false, true]) {
        const kept = relative(mkMod({ option: "None", placement, accessNone }));
        expect(kept.bytes[1]).toBe(0);
        expect(kept.owned[1]).toBe(0);
      }
    }
    // - "Background" in rejected choose (user-facing and Access="None"): keeps template unowned.
    for (const accessNone of [false, true]) {
      const kept = relative(mkMod({ option: "Background", placement: "rejected", accessNone }));
      expect(kept.bytes[1]).toBe(0);
      expect(kept.owned[1]).toBe(0);
    }

    // 6) Unproven combinations refuse loudly when default != template, and pass when default == template:
    expect(() => relative(mkMod({ accessNone: true }))).toThrow(refused(/Access="None" module-instance/));
    expect(() => relative(mkMod({ refAccessNone: true }))).toThrow(refused(/Access="None" module-instance/));
    expect(relative(mkMod({ accessNone: true, val: 0 })).owned[1]).toBe(0);
    expect(() => relative(mkMod({ patchAlways: true }))).toThrow(refused(/module-instance LegacyPatchAlways/));
    expect(() => relative(mkMod({ minEts: "4.0" }))).toThrow(refused(/module-instance.*MinEtsVersion "4\.0"/));
    expect(() => relative(mkMod({ minEts: "" }))).toThrow(refused(/module-instance.*MinEtsVersion not declared/));
    expect(() => relative(mkMod({ option: "None", placement: "unplaced" }))).toThrow(refused(/module-instance.*"None"/));
    expect(() => relative(mkMod({ option: "Background", placement: "skipped" }))).toThrow(refused(/module-instance.*"Background"/));
    // No capture shows a download of changes of an application with modules: nothing hidden is written in one.
    expect(buildRelativeSegmentTarget(mkMod({ option: "Background", minEts: "4.0", placement: "rejected" }), new Map(), 4, { ownIdleUnionDefaults: true, form: "changes" })!.hidden!.every((h) => h === 0)).toBe(true);
    expect(() => relative(mkMod({ option: "Background", placement: "unplaced" }))).toThrow(refused(/module-instance.*"Background"/));
    // Dataless fullFill=0xFF refuses unplaced default 0 under "None" (0x00 != 0xFF).
    expect(() => relative(mkMod({ option: "None", placement: "unplaced", val: 0, dataless: true }), false, 0xff)).toThrow(refused(/module-instance/));
    expect(relative(mkMod({ option: "None", placement: "unplaced", val: 0, dataless: true })).owned[1]).toBe(0);
    // Inactive module-instance TypeColor / TypeRawData under MinEtsVersion 5.0:
    // #000000 / "" match zero template; non-zero refuses.
    expect(relative(mkMod({ color: "#000000" })).owned[1]).toBe(0);
    expect(() => relative(mkMod({ color: "#112233" }))).toThrow(refused(/module-instance colour/));
    expect(relative(mkMod({ raw: "" })).owned[1]).toBe(0);
    expect(() => relative(mkMod({ raw: "AQID" }))).toThrow(refused(/raw-data/));
    // Read-back skips unproven module-instance hidden params into hiddenRefused.
    const rb = relative(mkMod({ accessNone: true }), true);
    expect(rb.owned[1]).toBe(0);
    expect(rb.hiddenRefused.has(mi1HiddenRef)).toBe(true);
  });

  test("active parameter (static or module-instance) always wins over overlapping inactive module-instance default", () => {
    const mkOverlap = (bits: 4 | 8, hiddenVal: number) => parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="ModActiveOverlap">
<Static>
<Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="4" Offset="0"><Data>AAAAAA==</Data></RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-4"><TypeNumber SizeInBit="4" Type="unsignedInt" minInclusive="0" maxInclusive="15"/></ParameterType>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="act" ParameterType="${A}_PT-${bits}" Text="act" Value="5"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/></ParameterRefs>
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="M">
    <Arguments><Argument Id="${A}_MD-1_A-1" Name="base"/></Arguments>
    <Static>
      <Parameters>
        <Parameter Id="${A}_MD-1_P-1" Name="mode" ParameterType="${A}_PT-8" Text="mode" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
        <Parameter Id="${A}_MD-1_P-2" Name="hid" ParameterType="${A}_PT-8" Text="hid" Value="${hiddenVal}"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
      </Parameters>
      <ParameterRefs>
        <ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1"/>
        <ParameterRef Id="${A}_MD-1_P-2_R" RefId="${A}_MD-1_P-2"/>
      </ParameterRefs>
    </Static>
    <Dynamic><ParameterBlock Id="${A}_MD-1_PB-1" Name="b" Text="B">
      <ParameterRefRef RefId="${A}_MD-1_P-1_R"/>
      <choose ParamRefId="${A}_MD-1_P-1_R"><when test="2"><ParameterRefRef RefId="${A}_MD-1_P-2_R"/></when></choose>
    </ParameterBlock></Dynamic>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock>
  <ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock>
  <Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1"><NumericArg RefId="${A}_MD-1_A-1" Value="0"/></Module>
</ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    // Full overlap: active byte 0x05 wins over inactive _MI- default 0x99.
    const full = relative(mkOverlap(8, 0x99));
    expect(full.bytes[1]).toBe(5);
    expect(full.owned[1]).toBe(0xff);
    // Partial overlap: active upper nibble 0x50 + inactive 8-bit _MI- default 0xab (lower nibble 0x0b != template 0x00) refuses.
    expect(() => relative(mkOverlap(4, 0xab))).toThrow(refused(/partially overlaps an active parameter/));
    // Partial overlap where uncovered lower nibble agrees with template (0xa0 -> 0x00): keeps 0x50.
    const partialOk = relative(mkOverlap(4, 0xa0));
    expect(partialOk.bytes[1]).toBe(0x50);
    expect(partialOk.owned[1]).toBe(0xf0);
  });

  test("unreached imported module instances stay unowned and never write into reached channel memory", () => {
    const cfg = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="UnreachedInst">
<Static>
<Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="4" Offset="0"><Data>AAAAAA==</Data></RelativeSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="sel" ParameterType="${A}_PT-8" Text="sel" Value="2"><Memory CodeSegment="${A}_RS-04-00000" Offset="3" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/></ParameterRefs>
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="M1">
    <Arguments><Argument Id="${A}_MD-1_A-1" Name="base"/></Arguments>
    <Static>
      <Parameters><Parameter Id="${A}_MD-1_P-1" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="5"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter></Parameters>
      <ParameterRefs><ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1"/></ParameterRefs>
    </Static>
    <Dynamic><ParameterBlock Id="${A}_MD-1_PB-1" Name="b" Text="B"><ParameterRefRef RefId="${A}_MD-1_P-1_R"/></ParameterBlock></Dynamic>
  </ModuleDef>
  <ModuleDef Id="${A}_MD-2" Name="M2">
    <Arguments><Argument Id="${A}_MD-2_A-1" Name="base"/></Arguments>
    <Static>
      <Parameters><Parameter Id="${A}_MD-2_P-1" Name="p2" ParameterType="${A}_PT-8" Text="p2" Value="9"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0" BaseOffset="${A}_MD-2_A-1"/></Parameter></Parameters>
      <ParameterRefs><ParameterRef Id="${A}_MD-2_P-1_R" RefId="${A}_MD-2_P-1"/></ParameterRefs>
    </Static>
    <Dynamic><ParameterBlock Id="${A}_MD-2_PB-1" Name="b" Text="B"><ParameterRefRef RefId="${A}_MD-2_P-1_R"/></ParameterBlock></Dynamic>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock>
  <ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock>
  <choose ParamRefId="${R(1)}">
    <when test="1"><Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1"><NumericArg RefId="${A}_MD-1_A-1" Value="0"/></Module></when>
    <when test="2"><Module Id="${A}_MD-2_M-1" RefId="${A}_MD-2" Name="m2"><NumericArg RefId="${A}_MD-2_A-1" Value="0"/></Module></when>
  </choose>
</ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    // Both instances passed (as an ETS project can carry): selector picks MD-2, so unreached MD-1 stays unowned.
    const t = buildRelativeSegmentTarget(cfg, new Map(), 4, {
      ownIdleUnionDefaults: true,
      moduleInstances: [
        { id: "MD-1_M-1_MI-1", refId: "MD-1_M-1", args: [{ refId: "MD-1_A-1", value: "0" }] },
        { id: "MD-2_M-1_MI-1", refId: "MD-2_M-1", args: [{ refId: "MD-2_A-1", value: "0" }] },
      ],
    })!;
    expect(t.bytes[0]).toBe(0);
    expect(t.owned[0]).toBe(0);
    expect(t.bytes[1]).toBe(9);
    expect(t.owned[1]).toBe(0xff);
  });

  test("active HSV colour reserves activeBits, shadowed inactive HSV colour skips cleanly, and active editable module param stays verified", () => {
    const cfg = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="HsvAndVerify">
<Static>
<Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="8" Offset="0"><Data>${Buffer.from([0x11, 0x22, 0x33, 0, 0, 0, 0, 0]).toString("base64")}</Data></RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
  <ParameterType Id="${A}_PT-HSV"><TypeColor Space="HSV"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="hsv" ParameterType="${A}_PT-HSV" Text="hsv" Value="#112233"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="cov0" ParameterType="${A}_PT-8" Text="cov0" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="4" BitOffset="0"/></Parameter>
  <Parameter Id="${P(3)}" Name="cov1" ParameterType="${A}_PT-8" Text="cov1" Value="2"><Memory CodeSegment="${A}_RS-04-00000" Offset="5" BitOffset="0"/></Parameter>
  <Parameter Id="${P(4)}" Name="cov2" ParameterType="${A}_PT-8" Text="cov2" Value="3"><Memory CodeSegment="${A}_RS-04-00000" Offset="6" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs>
  <ParameterRef Id="${R(1)}" RefId="${P(1)}"/>
  <ParameterRef Id="${R(2)}" RefId="${P(2)}"/>
  <ParameterRef Id="${R(3)}" RefId="${P(3)}"/>
  <ParameterRef Id="${R(4)}" RefId="${P(4)}"/>
</ParameterRefs>
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="M">
    <Arguments><Argument Id="${A}_MD-1_A-1" Name="base"/></Arguments>
    <Static>
      <Parameters>
        <Parameter Id="${A}_MD-1_P-1" Name="vis" ParameterType="${A}_PT-8" Access="None" LegacyPatchAlways="true" Text="vis" Value="4"><Memory CodeSegment="${A}_RS-04-00000" Offset="3" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
        <Parameter Id="${A}_MD-1_P-2" Name="overHsv" ParameterType="${A}_PT-8" Text="overHsv" Value="7"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
        <Parameter Id="${A}_MD-1_P-3" Name="shadowHsv" ParameterType="${A}_PT-HSV" Text="shadowHsv" Value="#abcdef"><Memory CodeSegment="${A}_RS-04-00000" Offset="4" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
      </Parameters>
      <ParameterRefs>
        <ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1" Access="ReadWrite"/>
        <ParameterRef Id="${A}_MD-1_P-2_R" RefId="${A}_MD-1_P-2"/>
        <ParameterRef Id="${A}_MD-1_P-3_R" RefId="${A}_MD-1_P-3"/>
      </ParameterRefs>
    </Static>
    <Dynamic><ParameterBlock Id="${A}_MD-1_PB-1" Name="b" Text="B">
      <ParameterRefRef RefId="${A}_MD-1_P-1_R"/>
      <choose ParamRefId="${A}_MD-1_P-1_R"><when test="9"><ParameterRefRef RefId="${A}_MD-1_P-2_R"/><ParameterRefRef RefId="${A}_MD-1_P-3_R"/></when></choose>
    </ParameterBlock></Dynamic>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock>
  <ParameterBlock Id="${A}_PB-1" Name="main" Text="Main">
    <ParameterRefRef RefId="${R(1)}"/><ParameterRefRef RefId="${R(2)}"/><ParameterRefRef RefId="${R(3)}"/><ParameterRefRef RefId="${R(4)}"/>
  </ParameterBlock>
  <Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1"><NumericArg RefId="${A}_MD-1_A-1" Value="0"/></Module>
</ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    const t = relative(cfg);
    // Active HSV colour at bytes 0..2 is NOT clobbered by inactive MD-1_P-2 at offset 1.
    expect(t.bytes.subarray(0, 3).toString("hex")).toBe("112233");
    expect(t.owned[1]).toBe(0);
    // Completely shadowed inactive HSV colour at offsets 4..6 is skipped cleanly without false refusal.
    expect(t.bytes.subarray(4, 7).toString("hex")).toBe("010203");
    // Active module param with Parameter/@Access="None" + ParameterRef/@Access="ReadWrite" stays verified and not a marker.
    expect(t.bytes[3]).toBe(4);
    expect(t.owned[3]).toBe(0xff);
    expect(t.verify[3]).toBe(0xff);
    expect(t.markers[3]).toBe(0);
  });

  test("overlapping inactive defaults are order-independent, read-back strips contested bits, sub-byte fullFill checks only its bits, and BaseValue uses Parameter/@Value", () => {
    // 1) Order-independent partial overlap of hidden defaults (nibble 0xA + byte 0xAB agreeing on upper nibble; and disagreeing 0xA + 0xBB).
    const mkHiddenOv = (nibbleFirst: boolean, byteVal: number) => {
      const refs = nibbleFirst
        ? `<ParameterRef Id="${R(2)}" RefId="${P(2)}"/><ParameterRef Id="${R(3)}" RefId="${P(3)}"/>`
        : `<ParameterRef Id="${R(3)}" RefId="${P(3)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="HiddenOv">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-4"><TypeNumber SizeInBit="4" Type="unsignedInt" minInclusive="0" maxInclusive="15"/></ParameterType>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="nib" ParameterType="${A}_PT-4" Text="nib" Value="10"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/></Parameter>
  <Parameter Id="${P(3)}" Name="byt" ParameterType="${A}_PT-8" Text="byt" Value="${byteVal}"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/>${refs}</ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    for (const nibbleFirst of [true, false]) {
      // Agreeing upper nibble (0xA vs 0xAB): produces 0xAB in BOTH ref orders.
      const ok = relative(mkHiddenOv(nibbleFirst, 0xab));
      expect(hex(ok)).toBe("01ab");
      expect(ok.owned).toEqual([0xff, 0xff]);
      // Disagreeing upper nibble (0xA vs 0xBB): refuses in BOTH orders; read-back records BOTH refs and strips contested bits.
      expect(() => relative(mkHiddenOv(nibbleFirst, 0xbb))).toThrow(refused(/another hidden parameter's default on the same bits differs/));
      const rb = relative(mkHiddenOv(nibbleFirst, 0xbb), true);
      expect(rb.hiddenRefused.has(R(2))).toBe(true);
      expect(rb.hiddenRefused.has(R(3))).toBe(true);
      expect(rb.owned[1]).toBe(0);
      expect(rb.verify[1]).toBe(0);
    }
    // 3-way overlap: ref order never changes owned, verify, or hiddenRefused.
    const mkHiddenOv3 = (order: [number, number, number], lowNibVal: number) => {
      const refXml = (n: number) => `<ParameterRef Id="${R(n)}" RefId="${P(n)}"/>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="HiddenOv3">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"><Data>AAA=</Data></RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-4"><TypeNumber SizeInBit="4" Type="unsignedInt" minInclusive="0" maxInclusive="15"/></ParameterType>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="hi" ParameterType="${A}_PT-4" Text="hi" Value="10"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/></Parameter>
  <Parameter Id="${P(3)}" Name="byt" ParameterType="${A}_PT-8" Text="byt" Value="187"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/></Parameter>
  <Parameter Id="${P(4)}" Name="lo" ParameterType="${A}_PT-4" Text="lo" Value="${lowNibVal}"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="4"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/>${order.map(refXml).join("")}</ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    const perms: [number, number, number][] = [[2, 3, 4], [2, 4, 3], [3, 2, 4], [3, 4, 2], [4, 2, 3], [4, 3, 2]];
    for (const order of perms) {
      // hi=0xA vs byt=0xBB vs lo=0xC: all three conflict, all 6 orders match.
      const rbAll = relative(mkHiddenOv3(order, 0xc), true);
      expect([...rbAll.hiddenRefused].sort()).toEqual([R(2), R(3), R(4)].sort());
      expect(rbAll.owned[1]).toBe(0);
      expect(rbAll.verify[1]).toBe(0);
      // hi=0xA vs byt=0xBB, while lo=0xB agrees with byt on bits 4..7: only hi & byt refused, lo owns 0x0f in all 6 orders.
      const rbTwo = relative(mkHiddenOv3(order, 0xb), true);
      expect([...rbTwo.hiddenRefused].sort()).toEqual([R(2), R(3)].sort());
      expect(rbTwo.owned[1]).toBe(0x0f);
      expect(rbTwo.verify[1]).toBe(0x0f);
      expect(rbTwo.bytes[1] & 0x0f).toBe(0x0b);
    }
    // Partial-active overlap + non-overlapping hidden default: order-independent in both write and read-back.
    const mkPartialActiveOrder = (partialFirst: boolean, freeVal: 0 | 1) => {
      const refs = partialFirst
        ? `<ParameterRef Id="${R(2)}" RefId="${P(2)}"/><ParameterRef Id="${R(3)}" RefId="${P(3)}"/>`
        : `<ParameterRef Id="${R(3)}" RefId="${P(3)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/>`;
      return parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="PartialActOrd">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="1" Offset="0"><Data>AA==</Data></RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-1"><TypeNumber SizeInBit="1" Type="unsignedInt" minInclusive="0" maxInclusive="1"/></ParameterType>
  <ParameterType Id="${A}_PT-2"><TypeNumber SizeInBit="2" Type="unsignedInt" minInclusive="0" maxInclusive="3"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="act" ParameterType="${A}_PT-1" Text="act" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="part" ParameterType="${A}_PT-2" Text="part" Value="3"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(3)}" Name="free" ParameterType="${A}_PT-1" Text="free" Value="${freeVal}"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="1"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/>${refs}</ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    };
    for (const partialFirst of [true, false]) {
      expect(hex(relative(mkPartialActiveOrder(partialFirst, 1)))).toBe("c0");
      expect(() => relative(mkPartialActiveOrder(partialFirst, 0))).toThrow(refused(/partially overlaps an active parameter/));
      expect(relative(mkPartialActiveOrder(partialFirst, 0), true).hiddenRefused.has(R(2))).toBe(true);
    }

    // 2) Dataless segment with fullFill=0xFF: on an unowned byte, even a 1-bit default=1 would flip
    // bits 1..7 from 0xFF to 0x00 (0x80 != 0xFF) so it must refuse, whereas an 8-bit default=0xFF matches;
    // on a byte already partially owned by an active parameter, only the uncovered bit is compared against 0.
    const mkBitFullFill = (bitVal: number, width: 1 | 8, activeLow = false) => parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="BitFullFill">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"/></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-1"><TypeNumber SizeInBit="1" Type="unsignedInt" minInclusive="0" maxInclusive="1"/></ParameterType>
  <ParameterType Id="${A}_PT-7"><TypeNumber SizeInBit="7" Type="unsignedInt" minInclusive="0" maxInclusive="127"/></ParameterType>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="p1" ParameterType="${A}_PT-8" Text="p1" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/></Parameter>
  <Parameter Id="${P(2)}" Name="b1" ParameterType="${A}_PT-${width}" Text="b1" Value="${bitVal}"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/></Parameter>
  ${activeLow ? `<Parameter Id="${P(3)}" Name="lo" ParameterType="${A}_PT-7" Text="lo" Value="5"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="1"/></Parameter>` : ""}
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/>${activeLow ? `<ParameterRef Id="${R(3)}" RefId="${P(3)}"/>` : ""}</ParameterRefs>
<Options DownloadInvisibleParameters="None"/>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/>${activeLow ? `<ParameterRefRef RefId="${R(3)}"/>` : ""}</ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    expect(hex(relative(mkBitFullFill(0xff, 8), false, 0xff))).toBe("0100");
    expect(() => relative(mkBitFullFill(1, 1), false, 0xff)).toThrow(refused(new RegExp(`${R(2)} at offset 1`)));
    expect(hex(relative(mkBitFullFill(0, 1, true), false, 0xff))).toBe("0105");
    expect(() => relative(mkBitFullFill(1, 1, true), false, 0xff)).toThrow(refused(new RegExp(`${R(2)} at offset 1`)));
    // Cross-byte partial active overlap under fullFill=0xFF: bit 7 of byte 0 is active, bit 0 of unowned
    // byte 1 has default=1 -> writing would turn byte 1 from 0xFF into 0x80, so it must refuse.
    const crossByteFullFill = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="CrossByteFill">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="2" Offset="0"/></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-1"><TypeNumber SizeInBit="1" Type="unsignedInt" minInclusive="0" maxInclusive="1"/></ParameterType>
  <ParameterType Id="${A}_PT-2"><TypeNumber SizeInBit="2" Type="unsignedInt" minInclusive="0" maxInclusive="3"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="act" ParameterType="${A}_PT-1" Text="act" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="7"/></Parameter>
  <Parameter Id="${P(2)}" Name="strad" ParameterType="${A}_PT-2" Text="strad" Value="3"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="7"/></Parameter>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/><ParameterRef Id="${R(2)}" RefId="${P(2)}"/></ParameterRefs>
</Static>
<Dynamic><ChannelIndependentBlock><ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock></ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    expect(() => relative(crossByteFullFill, false, 0xff)).toThrow(refused(/partially overlaps an active parameter/));

    // 3) Multi-ref BaseValue inactive module param uses Parameter/@Value + BaseValue (never ParameterRef/@Value);
    // missing BaseValue arg records hiddenRefused in read-back under BOTH unproven and proven "default" rules,
    // and never throws when an active parameter completely covers the field.
    const mkMultiBv = (option?: string, provideBvArg = true, activeCover = false) => parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="MultiBv">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="4" Offset="0"><Data>AAAAAA==</Data></RelativeSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  ${activeCover ? `<Parameter Id="${P(9)}" Name="cov" ParameterType="${A}_PT-8" Text="cov" Value="77"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0"/></Parameter>` : ""}
</Parameters>
<ParameterRefs>${activeCover ? `<ParameterRef Id="${R(9)}" RefId="${P(9)}"/>` : ""}</ParameterRefs>
${option ? `<Options DownloadInvisibleParameters="${option}"/>` : ""}
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="M">
    <Arguments><Argument Id="${A}_MD-1_A-1" Name="base"/><Argument Id="${A}_MD-1_A-2" Name="bv"/></Arguments>
    <Static>
      <Parameters>
        <Parameter Id="${A}_MD-1_P-1" Name="mode" ParameterType="${A}_PT-8" Text="mode" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
        <Parameter Id="${A}_MD-1_P-2" Name="hid" ParameterType="${A}_PT-8" Text="hid" Value="3" BaseValue="${A}_MD-1_A-2"><Memory CodeSegment="${A}_RS-04-00000" Offset="1" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
      </Parameters>
      <ParameterRefs>
        <ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1"/>
        <ParameterRef Id="${A}_MD-1_P-2_R1" RefId="${A}_MD-1_P-2"/>
        <ParameterRef Id="${A}_MD-1_P-2_R2" RefId="${A}_MD-1_P-2" Value="99"/>
      </ParameterRefs>
    </Static>
    <Dynamic><ParameterBlock Id="${A}_MD-1_PB-1" Name="b" Text="B"><ParameterRefRef RefId="${A}_MD-1_P-1_R"/></ParameterBlock></Dynamic>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock>
  <Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1"><NumericArg RefId="${A}_MD-1_A-1" Value="0"/>${provideBvArg ? `<NumericArg RefId="${A}_MD-1_A-2" Value="10"/>` : ""}</Module>
  ${activeCover ? `<ParameterBlock Id="${A}_PB-9" Name="cov" Text="Cov"><ParameterRefRef RefId="${R(9)}"/></ParameterBlock>` : ""}
</ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    // Both R1 and R2 resolve to Parameter/@Value (3) + BaseValue (10) = 13 without self-conflict.
    const multiBv = relative(mkMultiBv());
    expect(multiBv.bytes[1]).toBe(13);
    expect(multiBv.owned[1]).toBe(0xff);
    // Missing BaseValue arg under BOTH unproven ("None") and proven ("default") rules: write throws MODULE_ARG_UNRESOLVED, read-back records hiddenRefused.
    for (const opt of ["None", undefined] as const) {
      expect(() => relative(mkMultiBv(opt, false))).toThrow(expect.objectContaining({ code: "MODULE_ARG_UNRESOLVED" }));
      const rbMissing = relative(mkMultiBv(opt, false), true);
      expect(rbMissing.hiddenRefused.has(`${A}_MD-1_M-1_MI-1_P-2_R1`)).toBe(true);
      expect(rbMissing.hiddenRefused.has(`${A}_MD-1_M-1_MI-1_P-2_R2`)).toBe(true);
    }
    // Completely covered by an active parameter (declared after the module ref in model.refs): neither write nor read-back throws.
    for (const opt of ["None", undefined] as const) {
      const covered = relative(mkMultiBv(opt, false, true));
      expect(covered.bytes[1]).toBe(77);
      expect(covered.owned[1]).toBe(0xff);
      expect(relative(mkMultiBv(opt, false, true), true).hiddenRefused.size).toBe(0);
    }
  });

  test("unsettled choose gating an imported module refuses, partial idle union checks stored value, and absolute builder ignores unreached instances", () => {
    // 1) Unsettled choose default branch reaching an imported module instance with only unplaced memory params
    // must keep otherReading and refuse with CHOOSE_DEFAULT_UNSETTLED instead of writing its default.
    const unsettledModXml = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="UnsettledMod">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="4" Offset="0"><Data>AAAAAA==</Data></RelativeSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="gate" ParameterType="${A}_PT-8" Text="gate" Value="0" Access="None"/>
</Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/></ParameterRefs>
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="M">
    <Arguments><Argument Id="${A}_MD-1_A-1" Name="base"/></Arguments>
    <Static>
      <Parameters>
        <Parameter Id="${A}_MD-1_P-1" Name="hid" ParameterType="${A}_PT-8" Text="hid" Value="77"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter>
      </Parameters>
      <ParameterRefs><ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1"/></ParameterRefs>
    </Static>
    <Dynamic/>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock>
  <choose ParamRefId="${R(1)}"><when default="true"><Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1"><NumericArg RefId="${A}_MD-1_A-1" Value="0"/></Module></when></choose>
</ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    const instUnsettled: ModuleInstance[] = [{ id: "MD-1_M-1_MI-1", refId: "MD-1_M-1", args: [{ refId: "MD-1_A-1", value: "0" }] }];
    expect(() => buildRelativeSegmentTarget(unsettledModXml, new Map(), 4, { moduleInstances: instUnsettled, ownIdleUnionDefaults: true }))
      .toThrow(expect.objectContaining({ code: "CHOOSE_DEFAULT_UNSETTLED" }));

    // 2) Partially overlapping idle DefaultUnionParameter: XML default 0x0000 matches template,
    // but stored value 0x1234 differs on byte 0 outside module region -> must refuse (and record hiddenRefused on read-back).
    const partialUnionXml = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-07B0" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="PartialUnion">
<Static><Code><RelativeSegment Id="${A}_RS-04-00000" Name="main" LoadStateMachine="4" Size="4" Offset="0"><Data>AAAAAA==</Data></RelativeSegment></Code>
<ParameterTypes>
  <ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType>
  <ParameterType Id="${A}_PT-16"><TypeNumber SizeInBit="16" Type="unsignedInt" minInclusive="0" maxInclusive="65535"/></ParameterType>
</ParameterTypes>
<Parameters>
  <Parameter Id="${P(1)}" Name="en" ParameterType="${A}_PT-8" Text="en" Value="0"><Memory CodeSegment="${A}_RS-04-00000" Offset="3" BitOffset="0"/></Parameter>
  <Union SizeInBit="16">
    <Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0"/>
    <Parameter Id="${P(2)}" Name="u" ParameterType="${A}_PT-16" Text="u" Value="0" Offset="0" BitOffset="0" DefaultUnionParameter="true"/>
  </Union>
</Parameters>
<ParameterRefs>
  <ParameterRef Id="${R(1)}" RefId="${P(1)}"/>
  <ParameterRef Id="${R(2)}" RefId="${P(2)}"/>
</ParameterRefs>
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="M">
    <Arguments><Argument Id="${A}_MD-1_A-1" Name="base"/></Arguments>
    <Static>
      <Parameters><Parameter Id="${A}_MD-1_P-1" Name="m" ParameterType="${A}_PT-8" Text="m" Value="1"><Memory CodeSegment="${A}_RS-04-00000" Offset="0" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter></Parameters>
      <ParameterRefs><ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1"/></ParameterRefs>
    </Static>
    <Dynamic><ParameterBlock Id="${A}_MD-1_PB-1" Name="b" Text="B"><ParameterRefRef RefId="${A}_MD-1_P-1_R"/></ParameterBlock></Dynamic>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock>
  <ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock>
  <choose ParamRefId="${R(1)}"><when test="1"><ParameterBlock Id="${A}_PB-2" Name="u" Text="U"><ParameterRefRef RefId="${R(2)}"/></ParameterBlock></when></choose>
  <Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="m1"><NumericArg RefId="${A}_MD-1_A-1" Value="1"/></Module>
</ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    // Stored value 0x1234 on idle union P(2) (bytes 0..1, module covers byte 1): byte 0 is 0x12 != 0x00 -> refuses!
    const storedUnionVals = new Map([[R(2), String(0x1234)]]);
    expect(() => buildRelativeSegmentTarget(partialUnionXml, storedUnionVals, 4, { ownIdleUnionDefaults: true }))
      .toThrow(refused(/partially overlaps a module region/));
    expect(buildRelativeSegmentTarget(partialUnionXml, storedUnionVals, 4, { textRefusals: "skip" })!.hiddenRefused.has(R(2))).toBe(true);
    // Stored value 0x0034 matches template 0x00 on byte 0 -> passes cleanly.
    expect(buildRelativeSegmentTarget(partialUnionXml, new Map([[R(2), String(0x0034)]]), 4, { ownIdleUnionDefaults: true })!.bytes[0]).toBe(0);

    // 3) Absolute segment (System 7): unreached imported module instance with non-template default
    // must neither throw PARAM_HIDDEN_UNSUPPORTED nor taint hiddenRefused on read-back.
    const absUnreachedXml = parseAppConfig(`<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/20"><ManufacturerData><Manufacturer RefId="M-00FA"><ApplicationPrograms>
<ApplicationProgram Id="${A}" ApplicationNumber="1537" ApplicationVersion="1" MaskVersion="MV-0705" MinEtsVersion="5.0" DefaultLanguage="en-US" Name="AbsUnreached">
<Static><Code><AbsoluteSegment Id="${A}_AS-4000" Address="16384" Size="4"><Data>AAAAAA==</Data></AbsoluteSegment></Code>
<ParameterTypes><ParameterType Id="${A}_PT-8"><TypeNumber SizeInBit="8" Type="unsignedInt" minInclusive="0" maxInclusive="255"/></ParameterType></ParameterTypes>
<Parameters><Parameter Id="${P(1)}" Name="sel" ParameterType="${A}_PT-8" Text="sel" Value="2"><Memory CodeSegment="${A}_AS-4000" Offset="3" BitOffset="0"/></Parameter></Parameters>
<ParameterRefs><ParameterRef Id="${R(1)}" RefId="${P(1)}"/></ParameterRefs>
</Static>
<ModuleDefs>
  <ModuleDef Id="${A}_MD-1" Name="V1">
    <Arguments><Argument Id="${A}_MD-1_A-1" Name="base"/></Arguments>
    <Static>
      <Parameters><Parameter Id="${A}_MD-1_P-1" Name="hid" ParameterType="${A}_PT-8" Text="hid" Value="5"><Memory CodeSegment="${A}_AS-4000" Offset="0" BitOffset="0" BaseOffset="${A}_MD-1_A-1"/></Parameter></Parameters>
      <ParameterRefs><ParameterRef Id="${A}_MD-1_P-1_R" RefId="${A}_MD-1_P-1"/></ParameterRefs>
    </Static>
    <Dynamic/>
  </ModuleDef>
</ModuleDefs>
<Dynamic><ChannelIndependentBlock>
  <ParameterBlock Id="${A}_PB-1" Name="main" Text="Main"><ParameterRefRef RefId="${R(1)}"/></ParameterBlock>
  <choose ParamRefId="${R(1)}"><when test="1"><Module Id="${A}_MD-1_M-1" RefId="${A}_MD-1" Name="v1"><NumericArg RefId="${A}_MD-1_A-1" Value="0"/></Module></when></choose>
</ChannelIndependentBlock></Dynamic>
</ApplicationProgram></ApplicationPrograms></Manufacturer></ManufacturerData></KNX>`);
    const absInsts: ModuleInstance[] = [{ id: "MD-1_M-1_MI-1", refId: "MD-1_M-1", args: [{ refId: "MD-1_A-1", value: "0" }] }];
    const absTarget = buildAbsoluteSegmentTargets(absUnreachedXml, new Map(), { moduleInstances: absInsts })[0];
    expect(absTarget.bytes[0]).toBe(0);
    expect(absTarget.hidden[0]).toBe(0);
    const absRb = buildAbsoluteSegmentTargets(absUnreachedXml, new Map(), { moduleInstances: absInsts, textRefusals: "skip" })[0];
    expect(absRb.hiddenRefused.size).toBe(0);
  });
});
