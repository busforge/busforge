import { test, expect, describe } from "bun:test";
import { buildParameterImage, checkParamLayout, decodeParameterImage, imageValueForm, MAX_INT_BYTES, PROVEN_PACKED_TIME_BITS } from "../src/image.ts";
import type { AppModel, ParamType, Param, ParamRef, ParamBase } from "../src/application.ts";

// Exhaustive codec coverage for the image path: every integer width and sign, the
// bitfield placement (non-zero bit offsets), both KNX float encodings, the
// text parameters, the not-represented types (Other), and multi-segment routing. The real-catalogue
// suite pins manufacturer data; this pins the byte-level contract precisely with
// hand-built models, including paths real fixtures may not exercise.

const SEG = 64;
function mk(types: Record<string, Partial<ParamType>>, params: Record<string, { type: string; offset: number; bit?: number; value?: string }>, segs = [{ id: "S", lsm: 4, size: SEG, data: Buffer.alloc(SEG) }], mask = "MV-07B0"): AppModel {
  const t = new Map<string, ParamType>(Object.entries(types).map(([id, p]) => [id, { id, base: "Number" as ParamBase, sizeInBit: 8, signed: false, ...p }]));
  const p = new Map<string, Param>(Object.entries(params).map(([id, d]) => [id, { id, typeId: d.type, offset: d.offset, bitOffset: d.bit ?? 0, value: d.value }]));
  const r = new Map<string, ParamRef>([...p.keys()].map((id) => [`R-${id}`, { id: `R-${id}`, paramId: id }]));
  return { mask, manufacturer: 0, appNumber: 0, version: 0, types: t, params: p, refs: r, segments: segs };
}
const buildHex = (m: AppModel, vals: Record<string, string> = {}) =>
  buildParameterImage(m, 4, new Map(Object.entries(vals))).toString("hex");
const roundtrip = (m: AppModel, vals: Record<string, string>) => {
  const img = buildParameterImage(m, 4, new Map(Object.entries(vals)));
  return Object.fromEntries(decodeParameterImage(m, 4, img));
};

describe("integer widths and sign (big-endian)", () => {
  const m = mk(
    { Tu8: { sizeInBit: 8 }, Ts8: { sizeInBit: 8, signed: true }, Tu16: { sizeInBit: 16 }, Ts16: { sizeInBit: 16, signed: true },
      Tu24: { sizeInBit: 24 }, Ts24: { sizeInBit: 24, signed: true }, Tu32: { sizeInBit: 32 }, Tu40: { sizeInBit: 40 }, Tu48: { sizeInBit: 48 } },
    { Pu8: { type: "Tu8", offset: 0 }, Ps8: { type: "Ts8", offset: 1 }, Pu16: { type: "Tu16", offset: 2 }, Ps16: { type: "Ts16", offset: 4 },
      Pu24: { type: "Tu24", offset: 6 }, Ps24: { type: "Ts24", offset: 9 }, Pu32: { type: "Tu32", offset: 12 }, Pu40: { type: "Tu40", offset: 16 }, Pu48: { type: "Tu48", offset: 21 } },
  );

  test("exact big-endian byte layout", () => {
    expect(buildHex(m, { "R-Pu24": "66051" /*0x010203*/ }).slice(12, 18)).toBe("010203");
    expect(buildHex(m, { "R-Ps24": "-1" }).slice(18, 24)).toBe("ffffff");
    expect(buildHex(m, { "R-Pu32": "3735928559" /*0xDEADBEEF*/ }).slice(24, 32)).toBe("deadbeef");
    expect(buildHex(m, { "R-Pu40": "4328719365" /*0x0102030405*/ }).slice(32, 42)).toBe("0102030405");
  });

  test("round-trips every width and sign, incl. negatives and high-unsigned", () => {
    const vals = { "R-Pu8": "200", "R-Ps8": "-128", "R-Pu16": "65535", "R-Ps16": "-5", "R-Pu24": "16777215",
      "R-Ps24": "-8388608", "R-Pu32": "4294967295", "R-Pu40": "1099511627775", "R-Pu48": "281474976710655" };
    expect(roundtrip(m, vals)).toMatchObject(vals);
  });
});

describe("bitfields at non-zero bit offsets", () => {
  const m = mk(
    { Tb1: { base: "Value", sizeInBit: 1 }, Tb2: { base: "Value", sizeInBit: 2 }, Tb3: { base: "Value", sizeInBit: 3 }, Tb4: { base: "Value", sizeInBit: 4 } },
    { Pa: { type: "Tb1", offset: 0, bit: 0 }, Pb: { type: "Tb3", offset: 0, bit: 2 }, Pc: { type: "Tb1", offset: 0, bit: 7 }, Pd: { type: "Tb4", offset: 1, bit: 4 } },
  );
  test("packs multiple fields into the right bits of a byte", () => {
    // MSB-first (KNX big-endian bit order), shift = 8 - bitOffset - width:
    // Pa(1b@bit0)=1 -> 0x80, Pb(3b@bit2)=5 -> 0b101<<3 = 0x28, Pc(1b@bit7)=1 -> 0x01
    // -> 0x80|0x28|0x01 = 0xA9
    expect(buildHex(m, { "R-Pa": "1", "R-Pb": "5", "R-Pc": "1" }).slice(0, 2)).toBe("a9");
    // 4-bit field 0xD at bit4 (MSB-first) -> shift 0 -> low nibble -> 0x0D
    expect(buildHex(m, { "R-Pd": "13" }).slice(2, 4)).toBe("0d");
  });
  test("round-trips each field independently", () => {
    expect(roundtrip(m, { "R-Pa": "1", "R-Pb": "5", "R-Pc": "1", "R-Pd": "9" })).toMatchObject({ "R-Pa": "1", "R-Pb": "5", "R-Pc": "1", "R-Pd": "9" });
  });
});

describe("float encodings", () => {
  const m = mk(
    { T9: { base: "Float", sizeInBit: 16 }, T14: { base: "Float", sizeInBit: 32 } },
    { P9: { type: "T9", offset: 0 }, P14: { type: "T14", offset: 2 } },
  );
  test("DPT9 (2-byte) places and round-trips negatives and the max value", () => {
    expect(buildHex(m, { "R-P9": "21.5" }).slice(0, 4)).toBe("0c33");
    for (const v of ["0", "-0.01", "-5.12", "670433.28", "-671088.64"]) // the two ends of the range (exact)
      expect(roundtrip(m, { "R-P9": v })["R-P9"]).toBe(v);
  });
  test("DPT9 refuses a value beyond its range, 670760.96 included (its encoding 0x7FFF is invalid data)", () => {
    for (const v of ["1000000000", "-1000000000", "670760.96"]) {
      expect(() => buildHex(m, { "R-P9": v })).toThrow(expect.objectContaining({ code: "PARAM_VALUE_OUT_OF_RANGE" }));
    }
  });
  test("DPT14 (4-byte IEEE-754) places and round-trips", () => {
    expect(buildHex(m, { "R-P14": "1.5" }).slice(4, 12)).toBe("3fc00000");
    expect(Number(roundtrip(m, { "R-P14": "-273.15" })["R-P14"])).toBeCloseTo(-273.15, 2);
  });
  test("refuses non-zero bit offset and unsupported widths for Float on build, and skips them on decode/imageValueForm", () => {
    for (const [sizeInBit, bit] of [[16, 1], [16, 4], [32, 1], [32, 4], [64, 0], [24, 0], [8, 0], [0, 0], [Number.NaN, 0]] as const) {
      const bad = mk({ Tf: { base: "Float", sizeInBit } }, { Pf: { type: "Tf", offset: 0, bit } }, [{ id: "S", lsm: 4, size: 16, data: Buffer.alloc(16) }]);
      expect(() => buildHex(bad, { "R-Pf": "21" })).toThrow(expect.objectContaining({ code: "PARAM_FLOAT_UNSUPPORTED" }));
      expect(decodeParameterImage(bad, 4, Buffer.alloc(16, 0x14)).has("R-Pf")).toBe(false);
      expect(imageValueForm(bad, "R-Pf", "21")).toBeUndefined();
    }
  });
});

describe("types not represented in the image are neither written nor decoded", () => {
  const def = Buffer.alloc(SEG); def.fill(0xee, 0, 18); // recognizable default
  const m = mk(
    { Tother: { base: "Other", sizeInBit: 32 } },
    { Pother: { type: "Tother", offset: 14, value: "abc" } },
    [{ id: "S", lsm: 4, size: SEG, data: def }],
  );
  test("Other params leave their bytes at the segment default and are absent from decode", () => {
    const img = buildParameterImage(m, 4, new Map());
    expect(img.subarray(14, 18).toString("hex")).toBe("eeeeeeee"); // unwritten
    expect(decodeParameterImage(m, 4, img).has("R-Pother")).toBe(false);
  });
});

// A text parameter's field holds its characters and zero bytes to the end; a value as long as the field
// fills it without a closing zero; the segment's <Data> is overwritten. Evidence (private corpus captures/):
// ETS's image of the Theben DALI-Gateway KNX plus's full download, admin password "dali" in 8 bytes =
// 64 61 6c 69 00 00 00 00 (dali-ets6log-fulldownload-real.txt l. 581; on the wire dali-ets-fulldownload-real.log
// writes 64 61 6c 69 at 0x5C48); ETS's images of the MDT IP Interface/Router M-0083_A-0137 (mdt-router-ets6log-*.txt,
// RelMemory(4)). Every other expectation here is a refusal of what no capture shows.
describe("text parameters", () => {
  const m = () => mk(
    { Ttext: { base: "Text", sizeInBit: 64 }, Ttext240: { base: "Text", sizeInBit: 240 } },
    { Ptext: { type: "Ttext", offset: 0, value: "dali" }, Pempty: { type: "Ttext240", offset: 8, value: "" }, Pnum: { type: "Ttext240", offset: 38, value: "123" } },
    [{ id: "S", lsm: 4, size: 68, data: Buffer.alloc(68) }], // the fields start empty, as in the DALI capture
  );
  // The DALI capture's field: "dali" and four zero bytes. Its empty text field P-822 at +3136..3143 is
  // all zero in the same row (l. 581).
  test("the characters, then zero bytes to the end of the field; an empty value is all zero", () => {
    const img = buildParameterImage(m(), 4, new Map());
    expect(img.subarray(0, 8).toString("hex")).toBe("64616c6900000000");
    expect(img.subarray(8, 38).every((b) => b === 0)).toBe(true);
  });
  // Regression for the MDT IP-interface crash: a numeric-looking text value is text, never an integer
  // (the old encoder did Number("123") and tried to write a 30-byte integer). Same rule as above.
  test("a numeric-looking value is written as its characters", () => {
    const img = buildParameterImage(m(), 4, new Map());
    expect(img.subarray(38, 42).toString("hex")).toBe("31323300");
    expect(img.subarray(42, 68).every((b) => b === 0)).toBe(true);
  });
  test("decode returns what encode wrote", () => {
    expect(roundtrip(m(), { "R-Ptext": "admin", "R-Pempty": "x", "R-Pnum": "1.2.3" })).toMatchObject({ "R-Ptext": "admin", "R-Pempty": "x", "R-Pnum": "1.2.3" });
  });
  test("a field with a byte in 80-9F, or with bytes behind the zero, decodes to nothing", () => {
    const img = Buffer.alloc(68);
    img.write("ab\0xyz", 38, "latin1");
    img.write("K\x84che", 8, "latin1");
    const out = decodeParameterImage(m(), 4, img);
    expect(out.has("R-Pempty")).toBe(false);
    expect(out.has("R-Pnum")).toBe(false);
  });
  // MDT A-0137, P-162: "MDT IP Interface mit IPRouting" (30 characters) in its 30-byte field without a closing
  // zero, in the full download's image (mdt-router-ets6log-fulldownload.txt, RelMemory(4) +71..+100) and in the parameter
  // download that sets it back (mdt-router-ets6log-partial-name-revert.txt: MemoryExtended_Write 0x1535, 26 bytes
  // ending in "Routing", no zero).
  test("a value as long as its field fills it without a closing zero, and decodes back", () => {
    expect(buildParameterImage(m(), 4, new Map([["R-Ptext", "12345678"]])).subarray(0, 8).toString("latin1")).toBe("12345678");
    expect(roundtrip(m(), { "R-Ptext": "12345678" })["R-Ptext"]).toBe("12345678");
    expect(() => buildParameterImage(m(), 4, new Map([["R-Ptext", "123456789"]]))).toThrow(/field holds 8/);
  });
  // An application declaring <Options TextParameterZeroTerminate="true"> (GVS AMMA): no capture shows its
  // field-length value, so it is refused, and such a field without a zero decodes to nothing.
  test("where the application terminates its texts, a value as long as its field is refused", () => {
    const z = mk({ T: { base: "Text", sizeInBit: 64, zeroTerminate: true } }, { P: { type: "T", offset: 0, value: "" } }, [{ id: "S", lsm: 4, size: 8, data: Buffer.alloc(8) }]);
    expect(() => buildParameterImage(z, 4, new Map([["R-P", "1234567"]]))).not.toThrow();
    expect(() => buildParameterImage(z, 4, new Map([["R-P", "12345678"]]))).toThrow(/at most 7/);
    expect(decodeParameterImage(z, 4, Buffer.from("12345678", "latin1")).has("R-P")).toBe(false);
  });
  test("a zero character is refused", () => {
    expect(() => buildParameterImage(m(), 4, new Map([["R-Ptext", "a\0b"]]))).toThrow(/zero character/);
  });
  // No ETS image in the corpus shows a text value that begins or ends with a blank: the only such values of its
  // projects are of parameters without memory, and no catalogue default has one.
  test("a value beginning or ending with a blank is refused, and such a field decodes to nothing", () => {
    for (const v of ["dali ", " dali", "dali\t", "\tdali", "\u00a0dali"]) {
      expect(() => buildParameterImage(m(), 4, new Map([["R-Ptext", v]]))).toThrow(expect.objectContaining({ code: "PARAM_TEXT_EDGE_BLANK" }));
    }
    expect(roundtrip(m(), { "R-Ptext": "da li" })["R-Ptext"]).toBe("da li");
    const img = Buffer.alloc(68);
    img.write("dali ", 0, "latin1");
    img.write(" x", 8, "latin1");
    const out = decodeParameterImage(m(), 4, img);
    expect(out.has("R-Ptext")).toBe(false);
    expect(out.has("R-Pempty")).toBe(false);
  });
  // bussard's ETS 6.4.1 downloads of its synthetic products (private corpus captures/external/bussard-synthetic/;
  // tools/bussard-text.test.ts holds Busforge's images against them): an application declaring no
  // TextParameterEncoding gets "Störung" as 53 74 F6 72 75 6E 67 (syn-text-undeclared), one declaring "utf-8" its
  // text in UTF-8 (syn-text-initialvalue, "Süd" = 53 C3 BC 64). What no capture shows is refused.
  describe("a character beyond ASCII", () => {
    const enc = (textEncoding?: string) => mk({ T: { base: "Text", sizeInBit: 64, ...(textEncoding ? { textEncoding } : {}) } }, { P: { type: "T", offset: 0, value: "" } }, [{ id: "S", lsm: 4, size: 8, data: Buffer.alloc(8) }]);
    const bytes = (model: ReturnType<typeof enc>, v: string) => buildParameterImage(model, 4, new Map([["R-P", v]])).toString("hex");
    test("without a declared encoding: one byte per character as ISO 8859-1 has it, and decodes back", () => {
      expect(bytes(enc(), "Küche")).toBe("4bfc636865000000");
      expect(roundtrip(enc(), { "R-P": "Störung" })["R-P"]).toBe("Störung");
    });
    test("without a declared encoding: a character above FF, or where ISO 8859-1, Windows-1252 and ISO 8859-15 part, is refused", () => {
      expect(() => bytes(enc(), "5 €")).toThrow(/Windows-1252/);
      expect(() => bytes(enc(), "a\x85")).toThrow(/Windows-1252/);
      expect(() => bytes(enc(), "½ l")).toThrow(/ISO 8859-15/);
      expect(decodeParameterImage(enc(), 4, Buffer.from("bd206c0000000000", "hex")).has("R-P")).toBe(false);
    });
    test("declared utf-8: UTF-8, counted in bytes, and decodes back", () => {
      expect(bytes(enc("utf-8"), "Süd")).toBe("53c3bc6400000000");
      expect(roundtrip(enc("utf-8"), { "R-P": "Tür €" })["R-P"]).toBe("Tür €");
      expect(() => bytes(enc("utf-8"), "Küchetür")).toThrow(/takes 10 bytes, the field holds 8/);
      expect(decodeParameterImage(enc("utf-8"), 4, Buffer.from("4bfc636865000000", "hex")).has("R-P")).toBe(false);
    });
    // ETS 6's partial download of the MDT BE-GT2Tx.01 (M-0083_A-008A-22-33A1, "iso-8859-1") wrote "°" as B0 (issue #6).
    test("declared iso-8859-1: one byte per character from A0 to FF, and decodes back; C1 codes and above FF refused", () => {
      expect(bytes(enc("iso-8859-1"), "Temp. °K")).toBe("54656d702e20b04b");
      expect(bytes(enc("iso-8859-1"), "½ l")).toBe("bd206c0000000000");
      expect(roundtrip(enc("iso-8859-1"), { "R-P": "Küche" })["R-P"]).toBe("Küche");
      expect(() => bytes(enc("iso-8859-1"), "5 €")).toThrow(/iso-8859-1/);
      expect(() => bytes(enc("iso-8859-1"), "a\x85")).toThrow(/iso-8859-1/);
      expect(decodeParameterImage(enc("iso-8859-1"), 4, Buffer.from("6185000000000000", "hex")).has("R-P")).toBe(false);
    });
    test("another declared encoding is refused, while ASCII is written as ever", () => {
      expect(() => bytes(enc("iso-8859-15"), "Küche")).toThrow(/text encoding "iso-8859-15"/);
      expect(bytes(enc("iso-8859-15"), "Kueche")).toBe("4b75656368650000");
      expect(decodeParameterImage(enc("iso-8859-15"), 4, Buffer.from("4bfc636865000000", "hex")).has("R-P")).toBe(false);
    });
  });
  // MDT A-0137's <Data> holds "Statuselement00" where P-249's value is "", and "Bit Alarm 2" where P-82's is
  // "Bit Alarm 1"; ETS's image holds the values: 30 zero bytes at +1194, "Bit Alarm 1" and zeros at +338
  // (mdt-router-ets6log-fulldownload.txt, RelMemory(4)).
  test("the value is written over whatever the segment's <Data> holds in its field", () => {
    const filled = (data: string) => mk({ T: { base: "Text", sizeInBit: 64 } }, { P: { type: "T", offset: 0, value: "" } },
      [{ id: "S", lsm: 4, size: 8, data: Buffer.from(data, "hex") }]);
    expect(buildParameterImage(filled("5374617475730000"), 4, new Map()).toString("hex")).toBe("0000000000000000");
    expect(buildParameterImage(filled("5374617475730000"), 4, new Map([["R-P", "dali"]])).toString("hex")).toBe("64616c6900000000");
  });
  test("a field that is not whole bytes from bit 0 is refused", () => {
    const odd = mk({ T: { base: "Text", sizeInBit: 12 } }, { P: { type: "T", offset: 0, value: "a" } });
    expect(() => buildParameterImage(odd, 4, new Map())).toThrow(/no known byte layout/);
    const shifted = mk({ T: { base: "Text", sizeInBit: 16 } }, { P: { type: "T", offset: 0, bit: 4, value: "a" } });
    expect(() => buildParameterImage(shifted, 4, new Map())).toThrow(/no known byte layout/);
  });
});

describe("multi-segment routing", () => {
  const m = mk(
    { Tu8: { sizeInBit: 8 } },
    { Pa: { type: "Tu8", offset: 0 }, Pb: { type: "Tu8", offset: 0 } },
    [{ id: "S3", lsm: 3, size: 4, data: Buffer.alloc(4) }, { id: "S4", lsm: 4, size: 4, data: Buffer.alloc(4) }],
  );
  // route each param to a specific segment via codeSegment
  m.params.get("Pa")!.codeSegment = "S3";
  m.params.get("Pb")!.codeSegment = "S4";
  test("a param is only written into the segment its codeSegment names", () => {
    // Both refs set, but building LSM 4 places only Pb (codeSegment S4); Pa (S3) is skipped.
    const built4 = buildParameterImage(m, 4, new Map([["R-Pa", "170"], ["R-Pb", "187"]]));
    expect(built4[0]).toBe(187);
    const dec4 = decodeParameterImage(m, 4, built4);
    expect(dec4.has("R-Pb")).toBe(true);
    expect(dec4.has("R-Pa")).toBe(false);
  });
});

describe("malformed or unsupported layouts degrade safely (no silent corruption)", () => {
  const seg = (data = Buffer.alloc(4)) => [{ id: "S", lsm: 4, size: data.length, data }];
  test("a non-finite type size is skipped, leaving the bytes untouched", () => {
    const m = mk({ Tbad: { sizeInBit: NaN as unknown as number } }, { P: { type: "Tbad", offset: 0, value: "5" } }, seg(Buffer.alloc(4).fill(0xaa)));
    const img = buildParameterImage(m, 4, new Map());
    expect(img.toString("hex")).toBe("aaaaaaaa");
    expect(decodeParameterImage(m, 4, img).size).toBe(0);
  });
  test("a non-finite offset is skipped, not crashing", () => {
    const m = mk({ Tu8: { sizeInBit: 8 } }, { P: { type: "Tu8", offset: NaN as unknown as number, value: "5" } }, seg());
    expect(() => buildParameterImage(m, 4, new Map())).not.toThrow();
  });
  test("a malformed segment size is a clear error, not a cryptic Buffer crash", () => {
    const m = mk({ Tu8: { sizeInBit: 8 } }, { P: { type: "Tu8", offset: 0 } }, [{ id: "S", lsm: 4, size: NaN as unknown as number, data: Buffer.alloc(0) }]);
    expect(() => buildParameterImage(m, 4, new Map())).toThrow(/malformed segment size/);
  });
  // This used to assert a REFUSAL, on the premise that "ETS never allocates a sub-byte field
  // across a byte boundary". A real product database disproved it: OpenKNX packs fields exactly
  // that way (and the Theben 493B has 11-bit fields at BitOffset 5). The codec now places any
  // field MSB-first across the bytes it spans, so the straddling case is programmed correctly
  // instead of refused. See image.test.ts for the wide non-aligned cases.
  test("a straddling bit field is placed across the boundary, MSB-first", () => {
    const m = mk({ Tb3: { base: "Value", sizeInBit: 3 } }, { P: { type: "Tb3", offset: 0, bit: 6 } }, seg());
    const img = buildParameterImage(m, 4, new Map([["R-P", "5"]])); // 5 = 0b101 over bits 6..8
    expect(img[0] & 0x03).toBe(0b10); // the field's top 2 bits close out byte 0
    expect(img[1] & 0x80).toBe(0b1 << 7); // its last bit opens byte 1
    expect(decodeParameterImage(m, 4, img).get("R-P")).toBe("5");
  });
  test("an integer type wider than 48 bits is refused rather than emitting cryptic/truncated bytes", () => {
    const m = mk({ Tw: { base: "Number", sizeInBit: 64 } }, { P: { type: "Tw", offset: 0 } }, seg(Buffer.alloc(16)));
    expect(() => buildParameterImage(m, 4, new Map([["R-P", "1"]]))).toThrow(/wider than 48 bits/);
  });
});

describe("IPAddress codec (4-byte host address)", () => {
  const m = mk({ Tip: { base: "IPAddress", sizeInBit: 32 } }, { P: { type: "Tip", offset: 2 } }, [{ id: "S", lsm: 4, size: 8, data: Buffer.alloc(8) }]);
  test("encodes a dotted quad as 4 big-endian bytes at the offset", () => {
    expect(buildHex(m, { "R-P": "203.0.113.1" }).slice(4, 12)).toBe("cb007101");
    expect(buildHex(m, { "R-P": "255.255.255.0" }).slice(4, 12)).toBe("ffffff00");
  });
  test("round-trips dotted-quad values", () => {
    expect(roundtrip(m, { "R-P": "203.0.113.255" })).toEqual({ "R-P": "203.0.113.255" });
    expect(roundtrip(m, { "R-P": "0.0.0.0" })).toEqual({ "R-P": "0.0.0.0" });
  });
  test("a malformed address writes nothing (owns no bytes)", () => {
    // Octet out of range, wrong part count, and non-numeric all leave the segment blank.
    for (const bad of ["256.0.0.1", "1.2.3", "1.2.3.4.5", "a.b.c.d", ""]) {
      expect(buildHex(m, { "R-P": bad })).toBe("0000000000000000");
    }
  });
  test("refuses non-zero bit offset and unsupported widths for IPAddress on build, and skips them on decode/imageValueForm", () => {
    for (const [sizeInBit, bit] of [[32, 1], [32, 4], [16, 0], [64, 0], [128, 0], [0, 0], [Number.NaN, 0]] as const) {
      const bad = mk({ Tip: { base: "IPAddress", sizeInBit } }, { P: { type: "Tip", offset: 0, bit } }, [{ id: "S", lsm: 4, size: 16, data: Buffer.alloc(16) }]);
      expect(() => buildHex(bad, { "R-P": "203.0.113.1" })).toThrow(expect.objectContaining({ code: "PARAM_IP_ADDRESS_UNSUPPORTED" }));
      expect(decodeParameterImage(bad, 4, Buffer.alloc(16, 0x0a)).has("R-P")).toBe(false);
      expect(imageValueForm(bad, "R-P", "203.0.113.1")).toBeUndefined();
    }
    const le = mk({ Tip: { base: "IPAddress", sizeInBit: 32, littleEndian: true } }, { P: { type: "Tip", offset: 0 } }, [{ id: "S", lsm: 4, size: 8, data: Buffer.alloc(8) }]);
    expect(decodeParameterImage(le, 4, Buffer.from([192, 0, 2, 1, 0, 0, 0, 0])).has("R-P")).toBe(false);
  });
});

// ETS's parameter downloads onto the Jung 400021SE (private corpus captures/jung-400021se-ets6log-partial-colour-*.txt,
// RelMemory(4) 0FC4): K2's "Colour value when pressed" #123456 went out as 12 34 56, #A1B2C3 as A1 B2 C3.
describe("RGB colour codec (three bytes)", () => {
  const m = mk({ Tc: { base: "Color", sizeInBit: 24 } }, { P: { type: "Tc", offset: 2 } }, [{ id: "S", lsm: 4, size: 8, data: Buffer.alloc(8) }]);
  test("encodes #RRGGBB as its red, green and blue bytes at the offset", () => {
    expect(buildHex(m, { "R-P": "#123456" })).toBe("0000123456000000");
    expect(buildHex(m, { "R-P": "#a1b2c3" }).slice(4, 10)).toBe("a1b2c3");
  });
  test("reads back as ETS writes the value, upper case", () => {
    expect(roundtrip(m, { "R-P": "#a1b2c3" })).toEqual({ "R-P": "#A1B2C3" });
    expect(roundtrip(m, { "R-P": "#FFFFFF" })).toEqual({ "R-P": "#FFFFFF" });
  });
  test("a value that is no #RRGGBB, a colour off a byte, past the segment or in little-endian order is refused", () => {
    for (const bad of ["#FFF", "123456", "#12345G", ""]) expect(() => buildHex(m, { "R-P": bad })).toThrow(expect.objectContaining({ code: "PARAM_VALUE_OUT_OF_RANGE" }));
    expect(() => buildHex(mk({ Tc: { base: "Color", sizeInBit: 24 } }, { P: { type: "Tc", offset: 0, bit: 4 } }), { "R-P": "#123456" })).toThrow(expect.objectContaining({ code: "PARAM_COLOR_UNSUPPORTED" }));
    expect(() => buildHex(mk({ Tc: { base: "Color", sizeInBit: 24 } }, { P: { type: "Tc", offset: 6 } }, [{ id: "S", lsm: 4, size: 8, data: Buffer.alloc(8) }]), { "R-P": "#123456" })).toThrow(expect.objectContaining({ code: "PARAM_COLOR_UNSUPPORTED" }));
    expect(() => buildHex(mk({ Tc: { base: "Color", sizeInBit: 24, littleEndian: true } }, { P: { type: "Tc", offset: 0 } }), { "R-P": "#123456" })).toThrow(expect.objectContaining({ code: "PARAM_BYTE_ORDER_UNSUPPORTED" }));
  });
});

describe("multiple refs to one param", () => {
  const m = mk({ Tu8: { sizeInBit: 8 } }, { P: { type: "Tu8", offset: 0 } });
  m.refs.set("R-b", { id: "R-b", paramId: "P" }); // a second ref to the same param
  test("both refs decode to the value at the shared offset", () => {
    const img = buildParameterImage(m, 4, new Map([["R-P", "42"]]));
    const dec = decodeParameterImage(m, 4, img);
    expect(dec.get("R-P")).toBe("42");
    expect(dec.get("R-b")).toBe("42");
  });
});

// An application may declare <Options ParameterByteOrder="LittleEndian"> (the ABB US/U 4.2 does):
// ETS then writes a multi-byte parameter least significant byte first (its LED flash time 450 went
// out as c2 01 in an ETS partial download).
describe("little-endian parameter byte order", () => {
  const le = { littleEndian: true };
  const m = mk(
    { Tu16: { sizeInBit: 16, ...le }, Ts16: { sizeInBit: 16, signed: true, ...le }, Tu24: { sizeInBit: 24, ...le }, Tu8: { sizeInBit: 8, ...le }, Tb4: { sizeInBit: 4, ...le } },
    { Pu16: { type: "Tu16", offset: 0 }, Ps16: { type: "Ts16", offset: 2 }, Pu24: { type: "Tu24", offset: 4 }, Pu8: { type: "Tu8", offset: 7 }, Pb4: { type: "Tb4", offset: 8, bit: 4 } },
  );
  test("a byte-aligned multi-byte value is written least significant byte first", () => {
    expect(buildHex(m, { "R-Pu16": "450" }).slice(0, 4)).toBe("c201");
    expect(buildHex(m, { "R-Ps16": "-2" }).slice(4, 8)).toBe("feff");
    expect(buildHex(m, { "R-Pu24": "66051" }).slice(8, 14)).toBe("030201");
  });
  test("single-byte and in-byte fields are unaffected, and every value reads back", () => {
    expect(buildHex(m, { "R-Pu8": "171", "R-Pb4": "5" }).slice(14, 18)).toBe("ab05");
    expect(roundtrip(m, { "R-Pu16": "450", "R-Ps16": "-2", "R-Pu24": "66051", "R-Pu8": "171", "R-Pb4": "5" })).toMatchObject({ "R-Pu16": "450", "R-Ps16": "-2", "R-Pu24": "66051", "R-Pu8": "171", "R-Pb4": "5" });
  });
  test("a field that crosses a byte boundary without being byte-aligned is refused: its little-endian layout is unknown", () => {
    const x = mk({ Tu12: { sizeInBit: 12, ...le } }, { Pu12: { type: "Tu12", offset: 0, bit: 2 } });
    expect(() => buildHex(x, { "R-Pu12": "5" })).toThrow(/little-endian/);
  });
  test("a float or an IP address is refused: no capture shows how ETS orders its bytes", () => {
    const x = mk({ Tf: { base: "Float", sizeInBit: 16, ...le }, Tip: { base: "IPAddress", sizeInBit: 32, ...le } }, { Pf: { type: "Tf", offset: 0 }, Pip: { type: "Tip", offset: 4 } });
    expect(() => buildHex(x, { "R-Pf": "1.5" })).toThrow(/little-endian/);
    expect(() => buildHex(x, { "R-Pip": "203.0.113.11" })).toThrow(/little-endian/);
  });
});

// ETS 6.4.1 downloads (private corpus captures/ets-sweep/):
// - M-000C_A-1337-10-C0E0 and M-0019_A-000C-11-DE9F-O00FC encode 24-bit PackedDaysHoursMinutesAndSeconds
//   as [seconds, minutes, hours] (2->020000, 10->0a0000, 30->1e0000, 60->000100, 300->000500, 600->000a00,
//   900->000f00, 3600->000001, 14400->000004).
// - M-00C8_A-2104-30-BC42 active UP-62/2548/5034/7520 encode 24-bit PackedMinutesSecondsAndMilliseconds
//   (Value="65535") as plain 24-bit big-endian 00ffff (overwriting manufacturer <Data> 178501).
describe("packed TypeTime codec", () => {
  const seg8 = () => [{ id: "S", lsm: 4, size: 8, data: Buffer.alloc(8) }];

  describe("PackedDaysHoursMinutesAndSeconds (24-bit, BigEndian)", () => {
    const m = mk({ Tt: { base: "Time", sizeInBit: 24, timeUnit: "PackedDaysHoursMinutesAndSeconds" } }, { Pt: { type: "Tt", offset: 2 } }, seg8());

    test("encodes ETS-proven vectors as [seconds, minutes, hours] and round-trips", () => {
      const vectors: [string, string][] = [
        ["0", "000000"],
        ["2", "020000"],
        ["10", "0a0000"],
        ["30", "1e0000"],
        ["60", "000100"],
        ["300", "000500"],
        ["600", "000a00"],
        ["900", "000f00"],
        ["3600", "000001"],
        ["14400", "000004"],
        ["3661", "010101"],
        ["86399", "3b3b17"],
      ];
      for (const [val, hex] of vectors) {
        expect(buildHex(m, { "R-Pt": val }).slice(4, 10)).toBe(hex);
        expect(roundtrip(m, { "R-Pt": val })["R-Pt"]).toBe(val);
      }
      expect(buildHex(m, { "R-Pt": " 60 " }).slice(4, 10)).toBe("000100");
    });

    test("refuses >= 86400 s (days >= 1 unproven) and invalid/negative/unsafe values", () => {
      for (const hi of ["86400", "89940", "691199"]) {
        expect(() => buildHex(m, { "R-Pt": hi })).toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
      }
      for (const bad of ["-1", "1.5", "", "   ", "+10", "abc", "0x10", "1e2", "-0", "9007199254740992"]) {
        expect(() => buildHex(m, { "R-Pt": bad })).toThrow(expect.objectContaining({ code: "PARAM_VALUE_OUT_OF_RANGE" }));
      }
    });

    test("decode returns undefined for out-of-range packed components (>= 60 s, >= 60 m, >= 24 h)", () => {
      for (const badHex of ["3c0000", "003c00", "000018", "000020", "ffffff"]) {
        const img = Buffer.alloc(8);
        Buffer.from(badHex, "hex").copy(img, 2);
        expect(decodeParameterImage(m, 4, img).has("R-Pt")).toBe(false);
      }
    });
  });

  describe("PackedMinutesSecondsAndMilliseconds (24-bit, BigEndian)", () => {
    const m = mk({ Tt: { base: "Time", sizeInBit: 24, timeUnit: "PackedMinutesSecondsAndMilliseconds" } }, { Pt: { type: "Tt", offset: 2 } }, seg8());

    test("encodes and decodes only the ETS-proven 65535 ms -> 00 ff ff vector (M-00C8)", () => {
      expect(buildHex(m, { "R-Pt": "65535" }).slice(4, 10)).toBe("00ffff");
      expect(buildHex(m, { "R-Pt": " 65535 " }).slice(4, 10)).toBe("00ffff");
      expect(roundtrip(m, { "R-Pt": "65535" })["R-Pt"]).toBe("65535");
    });

    test("refuses unproven values on write and skips unproven byte patterns (incl. packed <Data> 17 85 01) on decode", () => {
      for (const unproven of ["0", "800", "5000", "65534", "65536", "16777215"]) {
        expect(() => buildHex(m, { "R-Pt": unproven })).toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
      }
      for (const bad of ["-1", "1.5", "", "   ", "+65535", "0xff", "9007199254740992"]) {
        expect(() => buildHex(m, { "R-Pt": bad })).toThrow(expect.objectContaining({ code: "PARAM_VALUE_OUT_OF_RANGE" }));
      }
      for (const rawHex of ["000000", "178501", "000320", "20c000", "ffffff"]) {
        const img = Buffer.alloc(8);
        Buffer.from(rawHex, "hex").copy(img, 2);
        expect(decodeParameterImage(m, 4, img).has("R-Pt")).toBe(false);
      }
    });
  });

  test("refuses unproven Packed* units, widths, bit offsets, invalid/past-segment offsets, and little-endian byte order", () => {
    for (const unit of ["PackedSecondsAndMilliseconds", "PackedHoursAndMinutes", undefined]) {
      const u = mk({ Tt: { base: "Time", sizeInBit: 24, timeUnit: unit } }, { Pt: { type: "Tt", offset: 0 } }, seg8());
      expect(() => buildHex(u, { "R-Pt": "10" })).toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
      expect(decodeParameterImage(u, 4, Buffer.alloc(8)).has("R-Pt")).toBe(false);
    }
    for (const width of [0, 8, 16, 32, 64, Number.NaN]) {
      for (const unit of ["PackedDaysHoursMinutesAndSeconds", "PackedMinutesSecondsAndMilliseconds"]) {
        const w = mk({ Tt: { base: "Time", sizeInBit: width, timeUnit: unit } }, { Pt: { type: "Tt", offset: 0 } }, [{ id: "S", lsm: 4, size: 16, data: Buffer.alloc(16) }]);
        expect(() => buildHex(w, { "R-Pt": "10" })).toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
        expect(decodeParameterImage(w, 4, Buffer.alloc(16)).has("R-Pt")).toBe(false);
      }
    }
    for (const bit of [4, 8]) {
      const shifted = mk({ Tt: { base: "Time", sizeInBit: 24, timeUnit: "PackedDaysHoursMinutesAndSeconds" } }, { Pt: { type: "Tt", offset: 0, bit } }, seg8());
      expect(() => buildHex(shifted, { "R-Pt": "10" })).toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
      expect(decodeParameterImage(shifted, 4, Buffer.alloc(8)).has("R-Pt")).toBe(false);
    }
    for (const offset of [-1, 0.5, 6, Number.NaN]) {
      const badOff = mk({ Tt: { base: "Time", sizeInBit: 24, timeUnit: "PackedDaysHoursMinutesAndSeconds" } }, { Pt: { type: "Tt", offset } }, seg8());
      expect(() => buildHex(badOff, { "R-Pt": "10" })).toThrow(expect.objectContaining({ code: "PARAM_TIME_UNSUPPORTED" }));
      expect(decodeParameterImage(badOff, 4, Buffer.alloc(8)).has("R-Pt")).toBe(false);
    }
    for (const unit of ["PackedDaysHoursMinutesAndSeconds", "PackedMinutesSecondsAndMilliseconds"]) {
      const le = mk({ Tt: { base: "Time", sizeInBit: 24, timeUnit: unit, littleEndian: true } }, { Pt: { type: "Tt", offset: 0 } }, seg8());
      expect(() => buildHex(le, { "R-Pt": "10" })).toThrow(expect.objectContaining({ code: "PARAM_BYTE_ORDER_UNSUPPORTED" }));
      expect(decodeParameterImage(le, 4, Buffer.alloc(8)).has("R-Pt")).toBe(false);
    }
  });
});

// ETS 6.4.1 full downloads on System B (private corpus captures/ets-sweep/):
// - M-0001_A-3031-22-F7F8-O000A (P-151, MaxSize="516", 512 B base64): writes 00 00 02 00 + 512 decoded bytes
//   (516 B total), leaving the remaining 4 bytes up to 4 + MaxSize untouched and unmasked in LoadedImage.
// - M-020D_A-030C-03-5E52 (P-2 MaxSize="30716", P-3/P-4 MaxSize="16380", Value=""): writes only 00 00 00 00
//   (4 B total), leaving the trailing bytes untouched on the wire.
describe("TypeRawData codec (4-byte BE length prefix + decoded payload)", () => {
  const seg16 = (fill = 0) => [{ id: "S", lsm: 4, size: 16, data: Buffer.alloc(16, fill) }];
  const m = (fill = 0) => mk(
    { Tr: { base: "RawData", sizeInBit: 0, maxSize: 8 } },
    { Pr: { type: "Tr", offset: 2 } },
    seg16(fill),
  );

  test("encodes 4-byte BE length + payload without padding trailing bytes and round-trips", () => {
    // 3-byte payload in MaxSize=8 slot over 0xAA template: only bytes 2..8 (4 + 3 = 7 B) are overwritten.
    const img = buildParameterImage(m(0xaa), 4, new Map([["R-Pr", "AQID"]]));
    expect(img.toString("hex")).toBe("aaaa00000003010203aaaaaaaaaaaaaa");
    expect(decodeParameterImage(m(), 4, img).get("R-Pr")).toBe("AQID");

    // Empty value "" writes only 00 00 00 00 (4 B), leaving trailing bytes untouched (M-020D).
    const emptyImg = buildParameterImage(m(0xbb), 4, new Map([["R-Pr", ""]]));
    expect(emptyImg.toString("hex")).toBe("bbbb00000000bbbbbbbbbbbbbbbbbbbb");
    expect(decodeParameterImage(m(), 4, emptyImg).get("R-Pr")).toBe("");

    // Full MaxSize (8 B) payload fits and round-trips.
    const fullB64 = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString("base64");
    expect(roundtrip(m(), { "R-Pr": fullB64 })["R-Pr"]).toBe(fullB64);
  });

  test("encodes a 512-byte payload (larger than MAX_INT_BYTES) as 00 00 02 00 + 512 bytes", () => {
    const payload = Buffer.from(Array.from({ length: 512 }, (_, i) => i & 0xff));
    const b64 = payload.toString("base64");
    const big = mk(
      { Tr: { base: "RawData", sizeInBit: 0, maxSize: 516 } },
      { Pr: { type: "Tr", offset: 4 } },
      [{ id: "S", lsm: 4, size: 530, data: Buffer.alloc(530, 0xee) }],
    );
    const img = buildParameterImage(big, 4, new Map([["R-Pr", b64]]));
    expect(img.subarray(4, 8).toString("hex")).toBe("00000200");
    expect(img.subarray(8, 520).equals(payload)).toBe(true);
    expect(img.subarray(520, 524).toString("hex")).toBe("eeeeeeee"); // trailing 4 bytes up to 4 + MaxSize untouched
    expect(decodeParameterImage(big, 4, img).get("R-Pr")).toBe(b64);
  });

  test("refuses malformed base64, non-canonical pad bits, whitespace, and payloads exceeding MaxSize", () => {
    for (const bad of ["00", "01", "0000000201", "A===", "AB==", "AA==AA==", "AQ-_", " AQ==", "   ", "not!b64!"]) {
      expect(() => buildHex(m(), { "R-Pr": bad })).toThrow(expect.objectContaining({ code: "PARAM_VALUE_OUT_OF_RANGE" }));
    }
    const tooLong = Buffer.alloc(9, 1).toString("base64"); // 9 B > MaxSize 8
    expect(() => buildHex(m(), { "R-Pr": tooLong })).toThrow(expect.objectContaining({ code: "PARAM_VALUE_OUT_OF_RANGE" }));
  });

  test("refuses missing/invalid MaxSize, non-zero bit offset, invalid/out-of-bounds offset, and little-endian byte order", () => {
    for (const maxSize of [undefined, 0, -1, 1.5, Number.NaN]) {
      const badMax = mk({ Tr: { base: "RawData", sizeInBit: 0, maxSize } }, { Pr: { type: "Tr", offset: 0 } }, seg16());
      expect(() => buildHex(badMax, { "R-Pr": "" })).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
      expect(decodeParameterImage(badMax, 4, Buffer.alloc(16)).has("R-Pr")).toBe(false);
    }
    for (const bit of [1, 4, 8]) {
      const shifted = mk({ Tr: { base: "RawData", sizeInBit: 0, maxSize: 8 } }, { Pr: { type: "Tr", offset: 0, bit } }, seg16());
      expect(() => buildHex(shifted, { "R-Pr": "AQ==" })).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
      expect(decodeParameterImage(shifted, 4, Buffer.alloc(16)).has("R-Pr")).toBe(false);
    }
    for (const offset of [-1, 0.5, 13, Number.NaN]) {
      const badOff = mk({ Tr: { base: "RawData", sizeInBit: 0, maxSize: 8 } }, { Pr: { type: "Tr", offset } }, seg16());
      expect(() => buildHex(badOff, { "R-Pr": "AQ==" })).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
      expect(decodeParameterImage(badOff, 4, Buffer.alloc(16)).has("R-Pr")).toBe(false);
    }
    const le = mk({ Tr: { base: "RawData", sizeInBit: 0, maxSize: 8, littleEndian: true } }, { Pr: { type: "Tr", offset: 0 } }, seg16());
    expect(() => buildHex(le, { "R-Pr": "AQ==" })).toThrow(expect.objectContaining({ code: "PARAM_BYTE_ORDER_UNSUPPORTED" }));
    expect(decodeParameterImage(le, 4, Buffer.alloc(16)).has("R-Pr")).toBe(false);
  });

  test("decode skips erased/corrupt length prefixes exceeding MaxSize or segment bounds", () => {
    const overMax = Buffer.alloc(16);
    overMax.writeUInt32BE(9, 2); // > MaxSize 8
    expect(decodeParameterImage(m(), 4, overMax).has("R-Pr")).toBe(false);

    const erased = Buffer.alloc(16, 0xff);
    expect(decodeParameterImage(m(), 4, erased).has("R-Pr")).toBe(false);

    const pastSeg = mk({ Tr: { base: "RawData", sizeInBit: 0, maxSize: 20 } }, { Pr: { type: "Tr", offset: 10 } }, seg16());
    const trunc = Buffer.alloc(16);
    trunc.writeUInt32BE(5, 10); // 10 + 4 + 5 = 19 > 16
    expect(decodeParameterImage(pastSeg, 4, trunc).has("R-Pr")).toBe(false);
  });

  test("refuses TypeRawData outside System B LSM 4 on build and skips it on decode", () => {
    const img = Buffer.alloc(16);
    img.writeUInt32BE(3, 0);
    img[4] = 1; img[5] = 2; img[6] = 3;
    const lsm3 = mk(
      { Tr: { base: "RawData", sizeInBit: 0, maxSize: 8 } },
      { Pr: { type: "Tr", offset: 0, value: "AQID" } },
      [{ id: "S3", lsm: 3, size: 16, data: Buffer.alloc(16) }],
    );
    expect(() => buildParameterImage(lsm3, 3, new Map())).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
    expect(decodeParameterImage(lsm3, 3, img).has("R-Pr")).toBe(false);

    const s7 = mk(
      { Tr: { base: "RawData", sizeInBit: 0, maxSize: 8 } },
      { Pr: { type: "Tr", offset: 0, value: "AQID" } },
      [{ id: "S4", lsm: 4, size: 16, data: Buffer.alloc(16) }],
      "MV-0705",
    );
    expect(() => buildParameterImage(s7, 4, new Map())).toThrow(expect.objectContaining({ code: "PARAM_RAW_DATA_UNSUPPORTED" }));
    expect(decodeParameterImage(s7, 4, img).has("R-Pr")).toBe(false);
  });
});

describe("shared parameter layout guard (checkParamLayout)", () => {
  test("accepts proven byte-oriented and integer layouts and returns exact spans", () => {
    expect(checkParamLayout("Float", 16, 0)).toEqual({ ok: true, firstByte: 0, span: 2 });
    expect(checkParamLayout("Float", 32, 0)).toEqual({ ok: true, firstByte: 0, span: 4 });
    expect(checkParamLayout("IPAddress", 32, 0)).toEqual({ ok: true, firstByte: 0, span: 4 });
    expect(checkParamLayout("Color", 24, 0)).toEqual({ ok: true, firstByte: 0, span: 3 });
    expect(checkParamLayout("Text", 64, 0)).toEqual({ ok: true, firstByte: 0, span: 8 });
    expect(checkParamLayout("BinaryValue", 168, 0)).toEqual({ ok: true, firstByte: 0, span: 21 });
    for (const [unit, bits] of Object.entries(PROVEN_PACKED_TIME_BITS)) {
      expect(checkParamLayout("Time", bits, 0, unit)).toEqual({ ok: true, firstByte: 0, span: bits / 8 });
    }
    expect(checkParamLayout("Number", 14, 2)).toEqual({ ok: true, firstByte: 0, span: 2 });
    expect(checkParamLayout("Value", 8, 8)).toEqual({ ok: true, firstByte: 1, span: 2 });
    expect(checkParamLayout("Number", MAX_INT_BYTES * 8, 0)).toEqual({ ok: true, firstByte: 0, span: MAX_INT_BYTES });
  });

  test("rejects unaligned byte-oriented layouts, unproven widths/packed units, and >6-byte integers", () => {
    expect(checkParamLayout("Float", 16, 1)).toMatchObject({ ok: false, kind: "unaligned" });
    expect(checkParamLayout("Float", 64, 0)).toMatchObject({ ok: false, kind: "float-width" });
    expect(checkParamLayout("IPAddress", 32, 1)).toMatchObject({ ok: false, kind: "unaligned" });
    expect(checkParamLayout("IPAddress", 128, 0)).toMatchObject({ ok: false, kind: "ip-width" });
    expect(checkParamLayout("Text", 12, 0)).toMatchObject({ ok: false, kind: "unaligned" });
    expect(checkParamLayout("Color", 24, 1)).toMatchObject({ ok: false, kind: "unaligned" });
    expect(checkParamLayout("Color", 16, 0)).toMatchObject({ ok: false, kind: "unaligned" });
    expect(checkParamLayout("Time", 16, 0, "PackedDaysHoursMinutesAndSeconds")).toMatchObject({ ok: false, kind: "packed-time" });
    expect(checkParamLayout("Time", 24, 1, "PackedDaysHoursMinutesAndSeconds")).toMatchObject({ ok: false, kind: "packed-time" });
    expect(checkParamLayout("Time", 16, 0, "PackedUnknown")).toMatchObject({ ok: false, kind: "packed-time" });
    expect(checkParamLayout("Number", (MAX_INT_BYTES + 1) * 8, 0)).toMatchObject({ ok: false, kind: "int-too-wide" });
    expect(checkParamLayout("Number", MAX_INT_BYTES * 8, 1)).toMatchObject({ ok: false, kind: "int-too-wide" });
    expect(checkParamLayout("Number", 8, -1)).toMatchObject({ ok: false, kind: "unaligned" });
    expect(checkParamLayout("Other", 8, 0)).toMatchObject({ ok: false, kind: "unknown-width" });
    expect(checkParamLayout("RawData", 0, 0)).toMatchObject({ ok: false, kind: "unknown-width" });
  });
});
