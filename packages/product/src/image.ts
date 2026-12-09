import type { AppModel, ParamBase, ParamType } from "./application.ts";
import { ProductError } from "./errors.ts";
import { maskInfo } from "./masks.ts";

// Build the parameter memory image for a load-state-machine segment from the
// default segment data plus the effective parameter values. Effective value =
// device instance value (if set) else parameter-ref value else parameter default.
export function buildParameterImage(model: AppModel, lsm: number, instanceValues: Map<string, string>): Buffer {
  const seg = model.segments.find((s) => s.lsm === lsm);
  if (!seg) throw new Error(`no segment for LSM ${lsm}`);
  if (!Number.isInteger(seg.size) || seg.size < 0) throw new Error(`malformed segment size for LSM ${lsm}: ${seg.size}`);
  const img = Buffer.alloc(seg.size);
  seg.data.copy(img); // start from manufacturer defaults

  for (const ref of model.refs.values()) {
    const param = model.params.get(ref.paramId);
    if (!param || param.offset === undefined) continue;
    if (param.codeSegment && model.segments.find((s) => s.id === param.codeSegment)?.lsm !== lsm) continue;
    // loaded image uses the device instance value if set, else the PARAMETER default;
    // ParameterRef.Value is a planning/UI-layer default, not the image source.
    const v = instanceValues.get(ref.id) ?? param.value;
    if (v === undefined) continue;
    const type = model.types.get(param.typeId);
    if (!type || (type.base !== "Time" && type.base !== "RawData" && type.base !== "Float" && type.base !== "IPAddress" && (!Number.isFinite(type.sizeInBit) || type.sizeInBit === 0))) continue;
    if (type.base === "RawData" && (lsm !== 4 || maskInfo(model.mask).family !== "system-b")) {
      throw new ProductError("PARAM_RAW_DATA_UNSUPPORTED", `TypeRawData parameter ${param.id} on ${maskInfo(model.mask).family} LSM ${lsm}: no ETS download shows TypeRawData outside System B LSM 4`);
    }
    encode(img, param.offset, param.bitOffset, type, v);
  }
  return img;
}

// Read the parameter values back out of a memory image. Inverse of
// buildParameterImage: same ref iteration and skip conditions, so the keys line
// up with what buildParameterImage would write. Types the codec does not represent
// (a colour outside the RGB space, other) or layouts encode() would refuse are
// skipped (left to the caller's existing value). Keyed by ParameterRef id.
export function decodeParameterImage(
  model: AppModel,
  lsm: number,
  img: Buffer,
  opts: { requireCodeSegment?: boolean } = {},
): Map<string, string> {
  const out = new Map<string, string>();
  for (const ref of model.refs.values()) {
    const param = model.params.get(ref.paramId);
    if (!param || param.offset === undefined) continue;
    if (opts.requireCodeSegment && !param.codeSegment) continue;
    if (param.codeSegment && model.segments.find((s) => s.id === param.codeSegment)?.lsm !== lsm) continue;
    const type = model.types.get(param.typeId);
    if (!type || (type.base !== "RawData" && (!Number.isFinite(type.sizeInBit) || type.sizeInBit === 0))) continue;
    if (type.base === "RawData" && (lsm !== 4 || maskInfo(model.mask).family !== "system-b")) continue;
    const v = decode(img, param.offset, param.bitOffset, type);
    if (v === undefined) continue; // not represented in the image, or a field encode would refuse
    out.set(ref.id, v);
  }
  return out;
}

// Decode parameter values from an MV-0705 absolute segment's image (the read-back
// counterpart of buildAbsoluteSegmentTargets). Same codec as decodeParameterImage but
// keyed off the absolute segment id (those params live in app.absoluteSegments, not the
// relative model.segments, so the lsm filter does not apply). The caller restricts the
// result to the visible/relevant refs for drift detection.
export function decodeAbsoluteImage(model: AppModel, segId: string, img: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (const ref of model.refs.values()) {
    const param = model.params.get(ref.paramId);
    if (!param || param.codeSegment !== segId || param.offset === undefined) continue;
    const type = model.types.get(param.typeId);
    if (!type || !Number.isFinite(type.sizeInBit) || type.sizeInBit === 0) continue;
    // No capture shows a colour or raw-data parameter on an absolute segment, and buildAbsoluteSegmentTargets encodes none.
    if (type.base === "Color" || type.base === "RawData") continue;
    const v = decode(img, param.offset, param.bitOffset, type);
    if (v === undefined) continue; // not represented in the image, or a field encode would refuse
    out.set(ref.id, v);
  }
  return out;
}

// A parameter value in the form the decoders above give it: encoded at its own bits and decoded again,
// so a value compares with a decoded device value by what the image holds ("21.0" and "21" alike).
// Undefined where the image holds none of it (a type the codec does not represent, a value encode
// writes nothing for or refuses); the read-back then records the device's value, and a write of the
// refused value still refuses on its own.
export function imageValueForm(model: AppModel, refId: string, value: string): string | undefined {
  const param = model.params.get(model.refs.get(refId)?.paramId ?? "");
  const type = param && model.types.get(param.typeId);
  if (!param || !type) return undefined;
  if (type.base === "RawData") {
    try {
      // rawDataBytes validates canonical RFC 4648 base64, MaxSize, bit offset, and byte order;
      // canonical input round-trips through decode() unchanged.
      rawDataBytes(type, 0, param.bitOffset, value);
      return value;
    } catch (e) {
      if (e instanceof ProductError) return undefined;
      throw e;
    }
  }
  if (!Number.isFinite(type.sizeInBit) || type.sizeInBit === 0) return undefined;
  const scratch = Buffer.alloc(byteWidth(type.sizeInBit, param.bitOffset));
  try {
    if (!encode(scratch, 0, param.bitOffset, type, value)) return undefined;
  } catch (e) {
    if (e instanceof ProductError) return undefined;
    throw e;
  }
  return decode(scratch, 0, param.bitOffset, type);
}

// KNX 2-byte float (DPT 9.xxx): bit15 sign, bits14-11 exponent, bits10-0 mantissa.
// value = 0.01 * mantissa * 2^exponent, the mantissa being an 11-bit two's
// complement combined with the sign bit. Encoded as ETS writes it: the smallest
// exponent whose rounded mantissa fits, the mantissa rounded once from the exact
// decimal value (the number's shortest decimal form, so 32.45 has the mantissa 3245 / 2^1
// at exponent 1, not the binary double just above it). Ties go to even, the magnitude rounded before the sign
// is applied, as ETS writes them up and down on both signs. Reference vectors: 0 -> 0x0000,
// 21.0 -> 0x0C1A, -0.01 -> 0x87FF, 1000 -> 0x361A, 20.51 -> 0x0C02, -20.53 -> 0x8BFE.
// The codes run from -671088.64 (0xF800, mantissa -2048) to 670433.28 (0x7FFE, mantissa 2046 at exponent 15):
// 0x7FFF is DPT 9's "invalid data", so the nominal maximum 670760.96 has no code, and a value beyond either
// end is refused, judged before it is rounded. It is never saturated, as a device would read a saturated
// 0x7FFF as invalid data, not as the largest value.
const DPT9_MIN = -671088.64;
const DPT9_MAX = 670433.28;
export function encodeDpt9(value: number): number {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
  if (!m) throw new RangeError(`DPT 9 cannot encode ${value}`);
  const [, minus, int, frac = "", e10 = "0"] = m;
  // |value| * 100 = digits * 10^pow10, an exact rational.
  const digits = BigInt(int + frac);
  const pow10 = 2 - frac.length + Number(e10);
  const num = pow10 >= 0 ? digits * 10n ** BigInt(pow10) : digits;
  const den = pow10 >= 0 ? 1n : 10n ** BigInt(-pow10);
  const limit = minus ? 2048n : 2047n;
  // |value| * 100 in hundredths against the largest code's magnitude (2046 or 2048, times 2^15).
  if (num > (minus ? 2048n : 2046n) * 32768n * den) {
    throw new ProductError("PARAM_VALUE_OUT_OF_RANGE", `${value} is outside the range of a DPT 9 float (${DPT9_MIN} to ${DPT9_MAX}; 0x7FFF means invalid data)`);
  }
  for (let exp = 0; ; exp++) {
    const d = den << BigInt(exp);
    let q = num / d;
    const twice = (num % d) * 2n;
    if (twice > d || (twice === d && q % 2n === 1n)) q++;
    if (q <= limit || exp === 15) { // exponent 15 always fits: the value is within the range
      const mant = minus ? -Number(q) : Number(q);
      return (mant < 0 ? 0x8000 : 0) | (exp << 11) | (mant & 0x07ff);
    }
  }
}

// Whether encodeDpt9 gives the finite number a code.
export function dpt9Encodable(value: number): boolean {
  try { encodeDpt9(value); return true; } catch (e) { if (e instanceof ProductError) return false; throw e; }
}

export function decodeDpt9(raw: number): number {
  const exp = (raw >> 11) & 0x0f;
  let mant = raw & 0x07ff;
  if (raw & 0x8000) mant -= 2048; // sign bit -> 11-bit two's complement
  return Math.round(mant * (1 << exp)) / 100; // 0.01 resolution, no fp noise
}

// Returns true iff bytes were actually written. The flash path relies on this to
// decide which bytes a parameter OWNS (may be written to the device): a type the
// image does not represent (color/other) or a malformed value writes
// nothing and must not claim any bytes. See deviceflash.ts.
// Parse a dotted-quad IPv4 string into its 4 octets, or undefined if malformed.
// Strict: exactly four 0-255 integers, no extra parts. Used by the IPAddress codec.
function parseIPv4(s: string): [number, number, number, number] | undefined {
  const parts = s.trim().split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return octets as [number, number, number, number];
}

// Integer-codec width limit and byte-span rule, shared by encode/decode here and the
// ownership mechanics in deviceimage.ts (which previously mirrored them by comment only).
// The integer codec caps at 6 bytes; a wider parameter is either a BinaryValue (its
// enumeration's bytes, binaryValueBytes) or not encodable (see deviceimage.ts).
export const MAX_INT_BYTES = 6;

// How many bytes a parameter field TOUCHES. A field is `sizeInBit` bits starting at bit
// `bitOffset`, counted MSB-first from the byte at its Offset, so it straddles byte boundaries
// whenever bitOffset + sizeInBit is not a multiple of 8, and it spans one byte more than its
// width alone suggests. This used to be `sizeInBit >> 3` (FLOOR, and blind to the bit offset),
// which under-counted every field that is not byte-aligned: a 14-bit field came out as 1 byte.
// Manufacturers pack memory exactly this way (OpenKNX PT-DelayTime = 14 bits at bit 2; Theben
// 493B = 11 bits at bit 5), so the width has to follow the field, not the type alone.
export const byteWidth = (sizeInBit: number, bitOffset = 0): number => Math.max(1, Math.ceil((bitOffset + sizeInBit) / 8));

// Packed TypeTime units whose byte width is proven in ETS captures/downloads (always byte-aligned
// from bit 0). Value encoding in packedTimeBytes() is proven for a subset of these; dataless image
// coverage in profiles.ts accepts all of them for declared byte spans.
export const PROVEN_PACKED_TIME_BITS: Readonly<Record<string, number>> = {
  PackedDaysHoursMinutesAndSeconds: 24,
  PackedMinutesSecondsAndMilliseconds: 24,
  PackedSecondsAndMilliseconds: 16,
};

// Proven bit widths for byte-oriented Float (16-bit DPT 9, 32-bit IEEE-754 Single) and IPAddress (32-bit IPv4).
export const PROVEN_FLOAT_BITS: ReadonlySet<number> = new Set([16, 32]);
export const PROVEN_IP_ADDRESS_BITS = 32;

export type ParamLayoutCheck =
  | { ok: true; firstByte: number; span: number }
  | { ok: false; kind: "unknown-width" | "packed-time" | "float-width" | "ip-width" | "unaligned" | "int-too-wide"; reason: string };

// Validate a parameter's proven memory layout (byte-oriented alignment, Float/IPAddress widths,
// PROVEN_PACKED_TIME_BITS, and MAX_INT_BYTES). Shared by encode()/decode() here and
// datalessImageCoverage() in profiles.ts so both enforce the exact same layout rules.
// Callers map plain TypeTime units to "Number" and packed TypeTime units to "Time" (with
// `timeUnit`), and handle TypeRawData separately via validRawMaxSize/rawDataBytes.
export function checkParamLayout(
  base: ParamBase,
  sizeInBit: number,
  bitOffset: number,
  timeUnit?: string,
): ParamLayoutCheck {
  if (!Number.isInteger(bitOffset) || bitOffset < 0) {
    return { ok: false, kind: "unaligned", reason: `invalid bit offset ${bitOffset}` };
  }
  if (base === "Time") {
    if (!Number.isInteger(sizeInBit) || sizeInBit <= 0) {
      return { ok: false, kind: "unknown-width", reason: `unknown width (${sizeInBit} bits)` };
    }
    if (bitOffset !== 0 || timeUnit === undefined || PROVEN_PACKED_TIME_BITS[timeUnit] !== sizeInBit) {
      return {
        ok: false,
        kind: "packed-time",
        reason: `${timeUnit ?? "unknown unit"}, ${sizeInBit} bits at bit offset ${bitOffset} has no ETS-proven packed time layout`,
      };
    }
    return { ok: true, firstByte: 0, span: sizeInBit / 8 };
  }
  if (base === "Other" || base === "RawData" || !Number.isInteger(sizeInBit) || sizeInBit <= 0) {
    return { ok: false, kind: "unknown-width", reason: `unknown width (${sizeInBit} bits)` };
  }
  if (base === "Float") {
    if (!PROVEN_FLOAT_BITS.has(sizeInBit)) {
      return { ok: false, kind: "float-width", reason: `unsupported float width ${sizeInBit} bits (only 16-bit DPT 9 and 32-bit IEEE-754 Single are proven)` };
    }
    if (bitOffset !== 0) {
      return { ok: false, kind: "unaligned", reason: `unaligned byte-oriented Float (${sizeInBit} bits at bit offset ${bitOffset})` };
    }
    return { ok: true, firstByte: 0, span: sizeInBit / 8 };
  }
  if (base === "IPAddress") {
    if (sizeInBit !== PROVEN_IP_ADDRESS_BITS) {
      return { ok: false, kind: "ip-width", reason: `unsupported IP address width ${sizeInBit} bits (only 32-bit IPv4 is proven)` };
    }
    if (bitOffset !== 0) {
      return { ok: false, kind: "unaligned", reason: `unaligned byte-oriented IPAddress (${sizeInBit} bits at bit offset ${bitOffset})` };
    }
    return { ok: true, firstByte: 0, span: 4 };
  }
  if (base === "Color") {
    if (bitOffset !== 0 || sizeInBit !== 24) {
      return { ok: false, kind: "unaligned", reason: `unaligned or unsupported colour layout (${sizeInBit} bits at bit offset ${bitOffset}; only 24-bit at bit 0 is proven)` };
    }
    return { ok: true, firstByte: 0, span: 3 };
  }
  if (base === "Text" || base === "BinaryValue") {
    if (bitOffset !== 0 || sizeInBit % 8 !== 0) {
      return { ok: false, kind: "unaligned", reason: `unaligned byte-oriented ${base} (${sizeInBit} bits at bit offset ${bitOffset})` };
    }
    return { ok: true, firstByte: 0, span: sizeInBit / 8 };
  }
  const firstByte = Math.floor(bitOffset / 8);
  const span = byteWidth(sizeInBit, bitOffset);
  if (span > MAX_INT_BYTES) {
    return { ok: false, kind: "int-too-wide", reason: `integer spanning ${span} bytes (> ${MAX_INT_BYTES})` };
  }
  return { ok: true, firstByte, span };
}

// The config-layer types encode() can represent in the parameter image. MUST stay in sync with
// encode() below: everything else (a colour outside the RGB space, Other) writes nothing
// and therefore is never programmed by a flash. Consumers use this to avoid claiming
// such a parameter as "programmed" (e.g. the post-flash baseline reset). For Color (RGB) and
// RawData, absolute-segment flashes write nothing and rely on refuseColorWrites /
// refuseRawDataWrites to refuse any unencoded write before baseline adoption runs.
export const IMAGE_WRITABLE_BASES: ReadonlySet<string> = new Set(["Value", "BinaryValue", "Number", "Float", "IPAddress", "Text", "Time", "RawData"]);
export const imageWritableType = (t: { base: string; colorSpace?: string }): boolean =>
  IMAGE_WRITABLE_BASES.has(t.base) || (t.base === "Color" && t.colorSpace === "RGB");

// A text parameter's field: the value's characters, then zero bytes to the end of the field; a
// value as long as the field fills it without a closing zero. The segment's <Data> does not enter: ETS
// writes the parameter's value over it. Shown by ETS's images (private corpus captures/):
//  - Theben DALI-Gateway KNX plus, full download: "dali" in an 8-byte field no <Data> covers as
//    64 61 6c 69 00 00 00 00 (dali-ets6log-fulldownload-real.txt l. 581, row 0C40 of RelMemory(4)).
//  - MDT IP Interface/Router (M-0083_A-0137), full download (mdt-router-ets6log-fulldownload.txt, RelMemory(4)):
//    every text field holds its value and zeros over a <Data> holding other texts ("" over
//    "Statuselement00" is 30 zero bytes, "Bit Alarm 1" over "Bit Alarm 2"), and the 30-character
//    "MDT IP Interface mit IPRouting" fills its 30-byte field. Its parameter downloads write
//    the name's 4 changed characters and 22 zeros (mdt-router-ets6log-partial-name.txt) and the 30 characters without a zero
//    (mdt-router-ets6log-partial-name-revert.txt) into that field.
// A character beyond ASCII takes the bytes of the application's <Options TextParameterEncoding>. Shown by
// ETS 6.4.1's downloads of bussard's synthetic products (private corpus captures/external/bussard-synthetic/,
// System B, parameter segment +3):
//  - syn-text-undeclared, no encoding declared: "Störung" as 53 74 F6 72 75 6E 67 and zeros to the 14-byte
//    field: one byte per character, "ö" as F6, as ISO 8859-1, Windows-1252 and ISO 8859-15 all write it. A
//    character where those three differ (80-9F, the eight of A4-BE that ISO 8859-15 replaces) or above FF has no
//    byte a capture shows, and is refused.
//  - syn-text-initialvalue, "utf-8": "Bussardhorst Süd" as 42 75 … 53 C3 BC 64 and zeros to the 20-byte field.
//  - ETS 6's partial download of the MDT BE-GT2Tx.01 (M-0083_A-008A-22-33A1, MV-0705), "iso-8859-1": two values
//    ending in "°K" with "°" as the single byte B0 and zeros to the 20-byte field (issue #6; private corpus
//    captures/mdt-be-gt2tx01-ets-partial.log). ISO 8859-1 gives every
//    character from A0 to FF one byte of its own value; 80-9F are its C1 control codes, which no capture shows.
// No capture shows another declared encoding (an OpenKNX application declares "iso-8859-15") with a
// character beyond ASCII, a zero character, a field that is not whole bytes from bit 0, or a field-length
// value in an application declaring TextParameterZeroTerminate: those are refused.
const LATIN_AMBIGUOUS = new Set([0xa4, 0xa6, 0xa8, 0xb4, 0xb8, 0xbc, 0xbd, 0xbe]);
const iso88591Shown = (c: number) => c <= 0x7f || (c >= 0xa0 && c <= 0xff);
const latinShown = (c: number) => iso88591Shown(c) && !LATIN_AMBIGUOUS.has(c);

// A value that begins or ends with a blank (what String.prototype.trim removes) is refused: the catalogue
// and the project keep those characters (parseAppConfig, the project's parse), and no ETS image shows
// whether ETS writes them or drops them.
const hasEdgeBlank = (s: string): boolean => s !== s.trim();

function textChars(type: ParamType, where: string, valStr: string): Buffer {
  const refuse = (why: string): never => { throw new ProductError("PARAM_TEXT_UNSUPPORTED", `a ${where}: "${valStr}" ${why}`); };
  if (hasEdgeBlank(valStr)) throw new ProductError("PARAM_TEXT_EDGE_BLANK", `a ${where}: "${valStr}" begins or ends with a blank, and no ETS image shows whether ETS writes it into the device`);
  if (valStr.includes("\0")) refuse("holds a zero character, whose bytes no ETS image shows");
  const codes = Array.from(valStr, (c) => c.codePointAt(0)!);
  if (codes.every((c) => c <= 0x7f)) return Buffer.from(valStr, "latin1");
  if (type.textEncoding === undefined) {
    if (!codes.every(latinShown)) refuse("holds a character above FF, or one where ISO 8859-1, Windows-1252 and ISO 8859-15 differ; no ETS image shows which an application declaring no encoding gets");
    return Buffer.from(valStr, "latin1");
  }
  if (type.textEncoding === "utf-8") {
    if (!valStr.isWellFormed()) refuse("holds a lone surrogate, which UTF-8 cannot encode");
    return Buffer.from(valStr, "utf8");
  }
  if (type.textEncoding === "iso-8859-1") {
    if (!codes.every(iso88591Shown)) refuse("holds a character above FF or a C1 control code (80-9F), whose bytes no ETS image shows under the application's text encoding \"iso-8859-1\"");
    return Buffer.from(valStr, "latin1");
  }
  return refuse(`holds a character beyond ASCII, and no ETS image shows the bytes of the application's text encoding "${type.textEncoding}"`);
}

// How many bytes a text value's characters take in its field (its closing zeros not counted); refuses as textChars.
export const textLength = (type: ParamType, valStr: string): number => textChars(type, `text parameter type ${type.id}`, valStr).length;

// The inverse of textChars: undefined where encode would not write these bytes.
function textOfChars(type: ParamType, chars: Buffer): string | undefined {
  const s = charsText(type, chars);
  return s === undefined || hasEdgeBlank(s) ? undefined : s;
}
function charsText(type: ParamType, chars: Buffer): string | undefined {
  if (chars.every((b) => b <= 0x7f)) return chars.toString("latin1");
  if (type.textEncoding === undefined) return chars.every(latinShown) ? chars.toString("latin1") : undefined;
  if (type.textEncoding === "iso-8859-1") return chars.every(iso88591Shown) ? chars.toString("latin1") : undefined;
  if (type.textEncoding !== "utf-8") return undefined;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(chars); } catch { return undefined; }
}

export function textBytes(type: ParamType, offset: number, bit: number, valStr: string): Buffer {
  const where = `text parameter type ${type.id} at offset ${offset}`;
  const layout = checkParamLayout("Text", type.sizeInBit, bit);
  if (!layout.ok) throw new ProductError("PARAM_TEXT_UNSUPPORTED", `a ${where}: a ${type.sizeInBit}-bit field at bit ${bit} has no known byte layout`);
  const chars = textChars(type, where, valStr);
  const size = layout.span;
  if (chars.length > size) throw new ProductError("PARAM_TEXT_TOO_LONG", `a ${where}: "${valStr}" takes ${chars.length} bytes, the field holds ${size}`);
  if (chars.length === size && type.zeroTerminate) throw new ProductError("PARAM_TEXT_TOO_LONG", `a ${where}: "${valStr}" fills the ${size}-byte field of an application that stores its texts with a closing zero; it holds at most ${size - 1} characters`);
  const field = Buffer.alloc(size);
  chars.copy(field);
  return field;
}

// A BinaryValue parameter's bytes: those of the enumeration its value names, as declared. This is the
// schema's definition of the type, not a behaviour read off one application's captures, so it holds
// for every application; the ETS captures of the Theben MIX 2 show ETS writing it (the only
// application of the corpus with a BinaryValue parameter in memory). The
// enumeration's bytes fill the type exactly and start on a byte (the Theben MIX 2 object-link
// tables, 21 to 116 bytes; the hardware-type restrictions, 6 bytes); any other shape, or a value no
// enumeration declares bytes for, has no byte layout ETS is known to write, and is refused.
// A colour in the RGB space ("#RRGGBB", as ETS stores the value): its red, green and blue bytes in that order,
// from bit 0. Shown by ETS's parameter downloads onto the Jung 400021SE (private corpus captures/
// jung-400021se-ets6log-partial-colour-*.txt): #123456 and then #A1B2C3 in K2's "Colour value when pressed"
// wrote 12 34 56 and A1 B2 C3 at the parameter's offset. No capture shows a colour that does not start at a
// byte, or one in an application with little-endian parameters: those are refused.
function colorBytes(type: ParamType, offset: number, bit: number, valStr: string): Buffer {
  if (type.littleEndian) throw new ProductError("PARAM_BYTE_ORDER_UNSUPPORTED", `a colour parameter in an application with little-endian parameters (offset ${offset}): its byte layout is not known`);
  const layout = checkParamLayout("Color", type.sizeInBit, bit);
  if (!layout.ok) throw new ProductError("PARAM_COLOR_UNSUPPORTED", `a colour parameter at bit ${bit} of offset ${offset}: ${layout.reason}`);
  const m = /^#([0-9A-Fa-f]{6})$/.exec(valStr);
  if (!m) throw new ProductError("PARAM_VALUE_OUT_OF_RANGE", `colour value "${valStr}" is not an RGB colour #RRGGBB`);
  return Buffer.from(m[1], "hex");
}

function binaryValueBytes(type: ParamType, offset: number, bit: number, valStr: string): Buffer {
  const where = `BinaryValue parameter type ${type.id} at offset ${offset}`;
  if (type.littleEndian) throw new ProductError("PARAM_BYTE_ORDER_UNSUPPORTED", `a ${where} in an application with little-endian parameters: its byte layout is not known`);
  const bytes = type.binaryValues?.get(Number(valStr));
  if (!bytes) throw new ProductError("PARAM_BINARY_VALUE_UNDECLARED", `${where}: no enumeration declares bytes for the value "${valStr}"`);
  const layout = checkParamLayout("BinaryValue", type.sizeInBit, bit);
  if (!layout.ok || layout.span !== bytes.length) {
    throw new ProductError("PARAM_BINARY_VALUE_UNDECLARED", `${where}: the enumeration's ${bytes.length} bytes do not fill the type's ${type.sizeInBit} bits from bit 0 (bit offset ${bit})`);
  }
  return bytes;
}

// Packed TypeTime units (KNX TypeTime@Unit starting with "Packed").
// Shown by ETS 6.4.1 full downloads and LoadedImage records (private corpus captures/ets-sweep/):
//  - PackedDaysHoursMinutesAndSeconds, 24-bit, bit 0, BigEndian, 0..86399 s (< 24 h):
//    three bytes [seconds, minutes, hours] (M-000C_A-1337-10-C0E0: 10->0a0000, 30->1e0000,
//    60->000100, 300->000500, 900->000f00; M-0019_A-000C-11-DE9F-O00FC: 2->020000, 60->000100,
//    600->000a00, 900->000f00, 3600->000001, 14400->000004). Values >= 86400 s (days >= 1) have no
//    ETS capture (M-00C8 declares maxInclusive="691199" = 7d 23h 59m 59s, which points to 3-bit
//    days + 5-bit hours in byte 2 rather than raw hours) and are refused.
//  - PackedMinutesSecondsAndMilliseconds, 24-bit, bit 0, BigEndian:
//    only 65535 ms -> 00 ff ff is shown (M-00C8_A-2104-30-BC42 active Access="None" union params
//    UP-62/2548/5034/7520: manufacturer <Data> holds 17 85 01, which is 1 min 5 s 535 ms packed,
//    yet ETS 6.4.1 overwrote it with 00 ff ff on the wire and in LoadedImage). Every other value
//    (including user-facing durations such as 800 or 5000 ms) has no ETS capture and is refused
//    rather than guessing plain big-endian over packed bytes.
// Every other Packed* unit (such as PackedSecondsAndMilliseconds), width, bit offset, non-integer
// or out-of-bounds offset, or little-endian byte order is refused rather than guessed.
function packedTimeBytes(type: ParamType, offset: number, bit: number, valStr: string): Buffer {
  const unit = type.timeUnit;
  const where = `packed TypeTime parameter type ${type.id} (${unit ?? "unknown unit"}) at offset ${offset}`;
  if (type.littleEndian) {
    throw new ProductError("PARAM_BYTE_ORDER_UNSUPPORTED", `a ${where} in an application with little-endian parameters: its byte layout is not known`);
  }
  if (unit !== "PackedDaysHoursMinutesAndSeconds" && unit !== "PackedMinutesSecondsAndMilliseconds") {
    throw new ProductError("PARAM_TIME_UNSUPPORTED", `a ${where}: no ETS download shows how unit "${unit ?? ""}" is encoded`);
  }
  const layout = checkParamLayout("Time", type.sizeInBit, bit, unit);
  if (!layout.ok) {
    throw new ProductError("PARAM_TIME_UNSUPPORTED", `a ${where}: a ${type.sizeInBit}-bit field at bit ${bit} has no ETS-proven byte layout (only ${PROVEN_PACKED_TIME_BITS[unit]}-bit at bit 0 is shown)`);
  }
  const trimmed = valStr.trim();
  const v = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(v) || v < 0) {
    throw new ProductError("PARAM_VALUE_OUT_OF_RANGE", `${where}: value "${valStr}" is not a non-negative integer`);
  }
  if (unit === "PackedDaysHoursMinutesAndSeconds") {
    if (v >= 86400) {
      throw new ProductError("PARAM_TIME_UNSUPPORTED", `a ${where}: value ${v} s (>= 24 h) has no ETS-proven byte layout in 24 bits (only 0..86399 s is shown)`);
    }
    return Buffer.from([v % 60, Math.floor(v / 60) % 60, Math.floor(v / 3600)]);
  }
  if (v !== 65535) {
    throw new ProductError("PARAM_TIME_UNSUPPORTED", `a ${where}: value ${v} ms has no ETS-proven byte layout (only 65535 ms as 00 ff ff is shown; manufacturer <Data> holds packed bytes)`);
  }
  return Buffer.from([0x00, 0xff, 0xff]);
}

// TypeRawData: 4-byte big-endian payload byte length followed immediately by the decoded raw payload bytes
// (4 + payload.length bytes written; trailing bytes up to 4 + MaxSize are NOT written or padded).
// Shown by ETS 6.4.1 full downloads and LoadedImage records on System B (private corpus captures/ets-sweep/):
//  - M-0001_A-3031-22-F7F8-O000A (P-151, MaxSize="516", 512 B base64): writes 00 00 02 00 + 512 decoded
//    bytes = 516 bytes at offsets 3123..3638, leaving 3639..3642 unmasked (0x00) in LoadedImage and unwritten.
//  - M-020D_A-030C-03-5E52 (P-2 MaxSize="30716", P-3/P-4 MaxSize="16380", Value=""): writes only 4 bytes
//    (00 00 00 00) at each offset and leaves the remaining MaxSize bytes untouched on the wire.
// Strict canonical RFC 4648 base64 (or empty string for 0 bytes): non-base64 characters, unpadded/mis-padded
// strings, whitespace, or non-zero trailing pad bits are refused rather than silently accepted by Buffer.from.
// Valid TypeRawData@MaxSize: a positive 32-bit unsigned integer (max payload bytes, excluding the 4-byte length prefix).
export const validRawMaxSize = (maxSize: number | undefined): maxSize is number =>
  maxSize !== undefined && Number.isSafeInteger(maxSize) && maxSize >= 1 && maxSize <= 0xffffffff;

function decodeStrictBase64(valStr: string): Buffer | undefined {
  if (valStr === "") return Buffer.alloc(0);
  if (valStr.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(valStr)) {
    return undefined;
  }
  const buf = Buffer.from(valStr, "base64");
  if (buf.toString("base64") !== valStr) return undefined;
  return buf;
}

export function rawDataBytes(type: ParamType, offset: number, bit: number, valStr: string): Buffer {
  const where = `TypeRawData parameter type ${type.id} at offset ${offset}`;
  if (!Number.isFinite(offset)) {
    throw new ProductError("PARAM_RAW_DATA_UNSUPPORTED", `TypeRawData parameter type ${type.id} has non-finite offset ${offset}`);
  }
  if (type.littleEndian) {
    throw new ProductError("PARAM_BYTE_ORDER_UNSUPPORTED", `a ${where} in an application with little-endian parameters: its byte layout is not known`);
  }
  if (bit !== 0) {
    throw new ProductError("PARAM_RAW_DATA_UNSUPPORTED", `a ${where}: bit offset ${bit} has no ETS-proven byte layout (only bit 0 is shown)`);
  }
  const maxSize = type.maxSize;
  if (!validRawMaxSize(maxSize)) {
    throw new ProductError("PARAM_RAW_DATA_UNSUPPORTED", `a ${where}: missing or invalid MaxSize (${String(maxSize)})`);
  }
  const payload = decodeStrictBase64(valStr);
  if (!payload) {
    throw new ProductError("PARAM_VALUE_OUT_OF_RANGE", `${where}: value is not valid canonical base64`);
  }
  if (payload.length > maxSize) {
    throw new ProductError("PARAM_VALUE_OUT_OF_RANGE", `${where}: decoded payload is ${payload.length} bytes, exceeding declared MaxSize ${maxSize}`);
  }
  const out = Buffer.alloc(4 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  payload.copy(out, 4);
  return out;
}

// Validate a TypeRawData value and check that its encoded bytes fit at `offset` within a segment of `segLength` bytes.
export function rawDataSegmentBytes(segLength: number, offset: number, bit: number, type: ParamType, valStr: string): Buffer {
  const bytes = rawDataBytes(type, offset, bit, valStr);
  if (!Number.isInteger(offset) || offset < 0 || offset + bytes.length > segLength) {
    throw new ProductError("PARAM_RAW_DATA_UNSUPPORTED", `TypeRawData parameter type ${type.id} at offset ${offset}: invalid offset for ${bytes.length} bytes in ${segLength}-byte segment`);
  }
  return bytes;
}

export function encode(img: Buffer, offset: number, bit: number, type: ParamType, valStr: string): boolean {
  if (type.base === "RawData") {
    const bytes = rawDataSegmentBytes(img.length, offset, bit, type, valStr);
    bytes.copy(img, offset);
    return true;
  }
  if (!Number.isFinite(offset)) {
    if (type.base === "Time") {
      throw new ProductError("PARAM_TIME_UNSUPPORTED", `packed TypeTime parameter type ${type.id} (${type.timeUnit ?? "unknown unit"}) has non-finite offset ${offset}`);
    }
    return false; // malformed memory (no/garbage Offset): no location to write
  }
  if (type.base === "IPAddress") {
    if (type.littleEndian) throw new ProductError("PARAM_BYTE_ORDER_UNSUPPORTED", `an IP address parameter in an application with little-endian parameters (offset ${offset}): its byte layout is not known`);
    const layout = checkParamLayout("IPAddress", type.sizeInBit, bit);
    if (!layout.ok) {
      throw new ProductError("PARAM_IP_ADDRESS_UNSUPPORTED", `IP address parameter type ${type.id} at offset ${offset}: ${layout.reason}`);
    }
    const octets = parseIPv4(valStr);
    if (!octets || !Number.isInteger(offset) || offset < 0 || offset + layout.span > img.length) return false; // malformed/short: own nothing
    for (let i = 0; i < 4; i++) img[offset + i] = octets[i]; // 4 bytes, big-endian (a.b.c.d)
    return true;
  }
  if (type.base === "Color") {
    const bytes = colorBytes(type, offset, bit, valStr);
    if (!Number.isInteger(offset) || offset < 0 || offset + bytes.length > img.length) throw new ProductError("PARAM_COLOR_UNSUPPORTED", `colour parameter type ${type.id} at offset ${offset}: its 3 bytes reach past the ${img.length}-byte segment`);
    bytes.copy(img, offset);
    return true;
  }
  if (type.base === "Text") {
    const bytes = textBytes(type, offset, bit, valStr);
    if (!Number.isInteger(offset) || offset < 0 || offset + bytes.length > img.length) throw new ProductError("PARAM_TEXT_UNSUPPORTED", `text parameter type ${type.id} at offset ${offset}: its ${bytes.length} bytes reach past the ${img.length}-byte segment`);
    bytes.copy(img, offset);
    return true;
  }
  if (type.base === "BinaryValue") {
    const bytes = binaryValueBytes(type, offset, bit, valStr);
    if (!Number.isInteger(offset) || offset < 0 || offset + bytes.length > img.length) throw new ProductError("PARAM_BINARY_VALUE_UNDECLARED", `BinaryValue parameter type ${type.id} at offset ${offset}: its ${bytes.length} bytes reach past the ${img.length}-byte segment`);
    bytes.copy(img, offset);
    return true;
  }
  if (type.base === "Time") {
    const bytes = packedTimeBytes(type, offset, bit, valStr);
    if (!Number.isInteger(offset) || offset < 0 || offset + bytes.length > img.length) {
      throw new ProductError("PARAM_TIME_UNSUPPORTED", `packed TypeTime parameter type ${type.id} (${type.timeUnit ?? "unknown unit"}) at offset ${offset}: invalid offset for ${bytes.length} bytes in ${img.length}-byte segment`);
    }
    bytes.copy(img, offset);
    return true;
  }
  if (type.base === "Float") {
    if (type.littleEndian) throw new ProductError("PARAM_BYTE_ORDER_UNSUPPORTED", `a float parameter in an application with little-endian parameters (offset ${offset}): its byte layout is not known`);
    const layout = checkParamLayout("Float", type.sizeInBit, bit);
    if (!layout.ok) {
      throw new ProductError("PARAM_FLOAT_UNSUPPORTED", `float parameter type ${type.id} at offset ${offset}: ${layout.reason}`);
    }
    const v = Number(valStr);
    if (!Number.isFinite(v) || !Number.isInteger(offset) || offset < 0 || offset + layout.span > img.length) return false;
    if (type.sizeInBit === 32) { img.writeFloatBE(v, offset); return true; } // DPT 14 (IEEE-754 Single)
    img.writeUInt16BE(encodeDpt9(v), offset); // DPT 9 (16-bit)
    return true;
  }
  // Only Value (enum/restriction) and Number (including plain-unit TypeTime) are integer-coded
  // into the image. Other types are NOT represented in the parameter image, so they must not be
  // written here. Keeping this symmetric with decode prevents bogus integer writes.
  if (type.base !== "Value" && type.base !== "Number") return false;
  const v = Number(valStr);
  if (!Number.isFinite(v)) return false;

  const { sizeInBit } = type;
  const layout = checkParamLayout(type.base, sizeInBit, bit);
  if (!layout.ok) {
    if (layout.kind === "int-too-wide") throw new Error(`integer parameter wider than 48 bits not supported (${sizeInBit} bits at offset ${offset})`);
    return false;
  }
  const { span } = layout;
  if (!Number.isInteger(offset) || offset < 0 || offset + span > img.length) return false;

  // A value outside its declared type is corrupt input. Masking it into the field would put
  // silently wrong bits on the device, so refuse; the old code got a RangeError out of the
  // byte writer here, which is the same refusal by accident and only for unsigned overflow.
  // Coded, so the HTTP layer surfaces an honest 400 instead of a raw 500 INTERNAL.
  const range = 2 ** sizeInBit;
  const [min, max] = type.signed ? [-(range / 2), range / 2 - 1] : [0, range - 1];
  if (v < min || v > max) {
    throw new ProductError("PARAM_VALUE_OUT_OF_RANGE",
      `parameter value ${v} does not fit its declared ${sizeInBit}-bit type (allowed ${min}..${max})`);
  }
  const field = v < 0 ? v + range : v; // two's complement WITHIN the field's width
  if (type.littleEndian && span > 1) {
    // Least significant byte first. Defined only for a field that fills whole bytes; how a
    // little-endian application packs a field across a byte boundary is not known.
    if (bit !== 0 || sizeInBit % 8 !== 0) throw new ProductError("PARAM_BYTE_ORDER_UNSUPPORTED", `a ${sizeInBit}-bit field at bit ${bit} (offset ${offset}) in an application with little-endian parameters: its byte layout is not known`);
    let rest = field;
    for (let i = 0; i < span; i++) { img[offset + i] = rest % 256; rest = Math.floor(rest / 256); }
    return true;
  }

  // Splice the field into the big-endian word it lives in. KNX numbers BitOffset from the MOST
  // significant bit (big-endian bit order), so a w-bit field at bit b inside a span of n bytes
  // sits shifted left by (n*8 - b - w). Hardware-verified MSB-first (M-0048/M-0081: LSB-first
  // only ever matched byte-aligned devices). Byte arithmetic rather than shifts because a span
  // reaches 48 bits, past what JS bitwise operators handle; every value here stays exact.
  const shift = 2 ** (span * 8 - bit - sizeInBit);
  let word = 0;
  for (let i = 0; i < span; i++) word = word * 256 + img[offset + i];
  word += (field - (Math.floor(word / shift) % range)) * shift; // replace ONLY this field's bits
  for (let i = span - 1; i >= 0; i--) { img[offset + i] = word % 256; word = Math.floor(word / 256); }
  return true;
}

// Inverse of encode. Returns the decoded value as a string, or undefined for
// anything not represented in the image (color/other, or a layout the encoder
// would refuse). Read-back is best-effort, so it skips rather than throws.
function decode(img: Buffer, offset: number, bit: number, type: ParamType): string | undefined {
  if (!Number.isInteger(offset) || offset < 0) return undefined;
  if (type.base === "IPAddress") {
    if (type.littleEndian) return undefined; // mirror encode's refusal
    const layout = checkParamLayout("IPAddress", type.sizeInBit, bit);
    if (!layout.ok || offset + layout.span > img.length) return undefined;
    return `${img[offset]}.${img[offset + 1]}.${img[offset + 2]}.${img[offset + 3]}`;
  }
  if (type.base === "Color") {
    const layout = checkParamLayout("Color", type.sizeInBit, bit);
    if (type.littleEndian || !layout.ok || offset + 3 > img.length) return undefined; // mirror encode's refusal
    return `#${img.subarray(offset, offset + 3).toString("hex").toUpperCase()}`;
  }
  if (type.base === "Text") {
    // The characters before the first zero byte, every byte after it zero, or a field of characters
    // without a zero where the application does not terminate its texts; any other field (bytes its
    // text encoding does not take, bytes behind the zero) decodes to nothing, as encode would not write it.
    const layout = checkParamLayout("Text", type.sizeInBit, bit);
    if (!layout.ok || offset + layout.span > img.length) return undefined;
    const size = layout.span;
    const field = img.subarray(offset, offset + size);
    const zero = field.indexOf(0);
    if (zero < 0 && type.zeroTerminate) return undefined;
    const end = zero < 0 ? size : zero;
    if (field.subarray(end).some((b) => b !== 0)) return undefined;
    return textOfChars(type, field.subarray(0, end));
  }
  if (type.base === "BinaryValue") {
    const layout = checkParamLayout("BinaryValue", type.sizeInBit, bit);
    if (type.littleEndian || !layout.ok) return undefined; // mirror encode's refusal
    for (const [v, bytes] of type.binaryValues ?? []) {
      if (layout.span === bytes.length && offset + bytes.length <= img.length && img.subarray(offset, offset + bytes.length).equals(bytes)) return String(v);
    }
    return undefined;
  }
  if (type.base === "Time") {
    const unit = type.timeUnit;
    const layout = checkParamLayout("Time", type.sizeInBit, bit, unit);
    if (type.littleEndian || !layout.ok || offset + layout.span > img.length) return undefined; // mirror encode's refusal
    if (unit === "PackedDaysHoursMinutesAndSeconds") {
      const sec = img[offset], min = img[offset + 1], hr = img[offset + 2];
      if (sec >= 60 || min >= 60 || hr >= 24) return undefined;
      return String(hr * 3600 + min * 60 + sec);
    }
    if (unit === "PackedMinutesSecondsAndMilliseconds") {
      return img[offset] === 0x00 && img[offset + 1] === 0xff && img[offset + 2] === 0xff ? "65535" : undefined;
    }
    return undefined;
  }
  if (type.base === "RawData") {
    const maxSize = type.maxSize;
    if (type.littleEndian || bit !== 0 || !validRawMaxSize(maxSize)) return undefined;
    if (offset + 4 > img.length) return undefined;
    const len = img.readUInt32BE(offset);
    if (len > maxSize || offset + 4 + len > img.length) return undefined;
    return img.subarray(offset + 4, offset + 4 + len).toString("base64");
  }
  if (type.base === "Float") {
    if (type.littleEndian) return undefined; // mirror encode's refusal
    const layout = checkParamLayout("Float", type.sizeInBit, bit);
    if (!layout.ok || offset + layout.span > img.length) return undefined;
    if (type.sizeInBit === 32) return String(img.readFloatBE(offset));
    return String(decodeDpt9(img.readUInt16BE(offset)));
  }
  if (type.base !== "Value" && type.base !== "Number") return undefined; // other
  const { sizeInBit } = type;
  const layout = checkParamLayout(type.base, sizeInBit, bit);
  if (!layout.ok || offset + layout.span > img.length) return undefined; // mirror encode's refusal
  const { span } = layout;
  const range = 2 ** sizeInBit;
  if (type.littleEndian && span > 1) {
    if (bit !== 0 || sizeInBit % 8 !== 0) return undefined; // mirror encode's refusal
    let word = 0;
    for (let i = span - 1; i >= 0; i--) word = word * 256 + img[offset + i];
    const v = type.signed && word >= range / 2 ? word - range : word;
    return String(v);
  }
  // Exact inverse of encode's splice: lift the field out of its big-endian word, MSB-first.
  const shift = 2 ** (span * 8 - bit - sizeInBit);
  let word = 0;
  for (let i = 0; i < span; i++) word = word * 256 + img[offset + i];
  let v = Math.floor(word / shift) % range;
  if (type.signed && v >= range / 2) v -= range; // two's complement within the field
  return String(v);
}
