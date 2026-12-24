import { isSubModuleInstance, moduleInstanceArgLookup, moduleInstanceForRef, resolveParamDefault, resolveParamRef, sameParamValue, type AppConfig, type CfgParam, type CfgParamRef, type DynNode, type ModuleInstance } from "./appconfig.ts";
import { toAppModel, type Param, type ParamType } from "./application.ts";
import { buildDeviceConfig, decodeTextEntities, isSkippedRepeat, readingsOf, refuseUnreachedInstances, unsettledDefaultRefusal, type DeviceConfigBuild } from "./config.ts";
import { resolveModuleInstances } from "./modules.ts";
import { byteWidth, checkParamLayout, MAX_INT_BYTES, encode, rawDataSegmentBytes, textLength, validRawMaxSize } from "./image.ts";
import { ProductError } from "./errors.ts";
import { maskInfo } from "./masks.ts";
import { applyCalculations, instanceMarker, paramKey, steeringParamIds, type CalculationRun } from "./calculations.ts";

// `textRefusals: "skip"`: a text, packed-time, float, or IP-address parameter the codec refuses
// (and, on the relative segment, a colour or raw-data parameter) is left unowned instead of failing
// the build, and so are the bits two active members of one union contest (noteUnionWrite). Only for
// the read-back, which compares what it can and does not write; every path that writes keeps the refusal.
type TextRefusals = "refuse" | "skip";
const isTextRefusal = (e: unknown): boolean => e instanceof ProductError && e.code.startsWith("PARAM_TEXT_");
const CODEC_REFUSABLE_BASES: ReadonlySet<ParamType["base"]> = new Set(["Time", "Float", "IPAddress"]);
const UNSIZED_CODEC_BASES: ReadonlySet<ParamType["base"]> = new Set(["Time", "RawData", "Float", "IPAddress"]);

// Whether the codec can never decode this parameter's memory (unproven/unaligned layout,
// unsupported packed-time unit, or little-endian byte order on a big-endian-only type),
// so read-back excludes it unconditionally (`refused`) rather than only when inactive on
// the device (`hiddenRefused`).
function isUnrepresentableLayout(type: ParamType, bitOffset: number): boolean {
  if (type.base === "RawData") return !!type.littleEndian || bitOffset !== 0 || !validRawMaxSize(type.maxSize);
  if (type.base === "Other") return true;
  if (type.littleEndian && (type.base === "Color" || type.base === "Time" || type.base === "Float" || type.base === "IPAddress" || type.base === "BinaryValue")) {
    return true;
  }
  const layout = checkParamLayout(type.base, type.sizeInBit, bitOffset, type.timeUnit);
  if (!layout.ok) return true;
  if (type.base === "Time" && type.timeUnit !== "PackedDaysHoursMinutesAndSeconds" && type.timeUnit !== "PackedMinutesSecondsAndMilliseconds") {
    return true;
  }
  return false;
}

// Build the parameter memory image for the MV-0705 (absolute-segment) device model.
//
// Unlike the RelativeSegment path (buildParameterImage), these devices store
// parameters in one or more AbsoluteSegments at fixed addresses, and the correct
// image is the manufacturer <Data> default overlaid with the VISIBLE/ACTIVE parameters'
// effective values. A parameter hidden by the app's dynamic structure (choose/when) keeps
// the <Data> byte or takes its default as hiddenParameterRule says.
//
// The visible set and each parameter's effective value come from buildDeviceConfig
// (the same resolver the UI uses); the byte placement reuses the proven encode
// codec. This is hardware byte-verified on the M-0081 devices (see
// docs/device-memory-model.md). Union members and module-instance parameters ARE
// placed: per-instance offsets are resolved and a union byte is owned only for the
// actively-placed branch. Both are hardware byte-verified (docs/device-memory-model.md).

// Mark a parameter's bits as under flash authority. `owned` and `verify` hold one bit mask per
// byte (0x80 is KNX bit offset 0), because a sub-byte parameter shares its byte with others: the
// flash may change only its own bits and must carry the rest over from the device (a GVS AMMA
// parameter flash that wrote the <Data> template's bits beside a 2-bit parameter set idle union
// bits the firmware then read as a configured channel). `verify` additionally records the
// user-facing subset (Access="None" device-internal markers are written but excluded from the
// post-flash comparison; the device re-stamps them on download).
function markOwned(owned: number[], verify: number[], offset: number, bitOffset: number, sizeInBit: number, size: number, verifiable: boolean): void {
  for (let g = bitOffset; g < bitOffset + sizeInBit; g++) {
    const at = offset + (g >> 3);
    if (at >= size) break;
    const m = 0x80 >> (g & 7);
    owned[at] |= m;
    if (verifiable) verify[at] |= m;
  }
}

// The Access="None" parameters whose value no configuration of the application changes, by their
// Parameter id with that value: every ParameterRef carries the same value, no <Assign> targets one,
// no <ParameterCalculation> reads or sets one, and one of them is placed outside every choose and
// module, so the parameter is active whatever the configuration. A dynamic tree holding an element
// Busforge does not parse (an `unsupported` node, which may hide an <Assign>) or a <Button>, whose
// script may set parameters, has none. Their bits in an image are therefore the same for every project of the
// application, and a unit that holds other bits there holds them by its own doing: the download
// markers ETS writes in every download and the unit clears once it has seen one (Theben TheLuxa P300
// and Meteodata 140 S P-2228 $AA, Theben MIX 2 P-199, Jung 400021SE P-1). A difference in such bits
// alone is no change of the configuration (ETS compares against its record of what it wrote, which
// holds the value); with any other change they are written, as ETS writes them in every download.
const constantCache = new WeakMap<AppConfig, Map<string, string>>();
export function constantParams(app: AppConfig): Map<string, string> {
  const hit = constantCache.get(app);
  if (hit) return hit;
  const assigned = new Set<string>();
  const placed = new Set<string>();
  let opaque = false;
  const walk = (nodes: DynNode[], unconditional: boolean) => {
    for (const n of nodes) {
      if (n.kind === "unsupported" || n.kind === "button") opaque = true;
      else if (n.kind === "assign") assigned.add(n.target);
      else if (n.kind === "paramRef" && unconditional) placed.add(n.refId);
      else if (n.kind === "block") walk(n.children, unconditional);
      else if (n.kind === "container") { if (!isSkippedRepeat(n)) walk(n.children, unconditional); }
      else if (n.kind === "choose") for (const w of n.whens) walk(w.children, false);
    }
  };
  walk(app.dynamic, true);
  for (const d of app.moduleDefs.values()) walk(d.dynamic, false);
  const refsOf = new Map<string, CfgParamRef[]>();
  for (const r of app.refs.values()) refsOf.set(r.paramId, [...(refsOf.get(r.paramId) ?? []), r]);
  const out = new Map<string, string>();
  for (const p of opaque ? [] : app.params.values()) {
    if (p.access !== "None" || !p.hasMemory || p.onProperty || p.union || p.moduleDefId) continue;
    const refs = refsOf.get(p.id) ?? [];
    const values = new Set(refs.map((r) => r.value ?? p.value));
    if (values.size !== 1 || refs.some((r) => assigned.has(r.id) || app.calculationRefs.has(r.id) || (r.access !== undefined && r.access !== "None"))) continue;
    if (!refs.some((r) => placed.has(r.id))) continue;
    const [value] = values;
    if (value !== undefined) out.set(p.id, value);
  }
  constantCache.set(app, out);
  return out;
}

// The constant parameters (constantParams) of one segment that hold their bits alone: no other
// parameter placed there (a union member, a module instance's parameter) shares one of them. A colour
// in the RGB or HSV space holds three bytes (colorBits) and a TypeRawData with valid MaxSize reserves
// 4 + MaxSize bytes (rawBits); a segment that holds a parameter of any other unknown width has none,
// since that parameter's bits cannot be told.
function constantsAlone(app: AppConfig, params: { typeId: string; offset?: number; bitOffset?: number; id: string }[], types: Map<string, { sizeInBit: number }>, size: number): Set<string> {
  const constants = constantParams(app);
  const users = new Array<number>(size * 8).fill(0);
  const span = (p: (typeof params)[number]) => {
    if (p.offset === undefined) return null;
    const declared = types.get(p.typeId)?.sizeInBit;
    const width = declared && Number.isFinite(declared) ? declared : colorBits(app, p.typeId) ?? rawBits(app, p.typeId);
    if (!width) return "unknown" as const;
    const from = p.offset * 8 + (p.bitOffset ?? 0);
    return { from, to: Math.min(from + width, size * 8) };
  };
  const all = params.map(span);
  if (all.includes("unknown")) return new Set();
  const spans = all.filter((s) => s !== "unknown");
  for (const s of spans) if (s) for (let b = s.from; b < s.to; b++) users[b]++;
  const out = new Set<string>();
  for (const [k, p] of params.entries()) {
    const s = constants.has(p.id) ? spans[k] : null;
    if (!s || s.to <= s.from) continue;
    let alone = true;
    for (let b = s.from; b < s.to; b++) if (users[b] !== 1) alone = false;
    if (alone) out.add(p.id);
  }
  return out;
}

// Two active members of one <Union> placed on the same bits: ETS writes the member that comes later, where
// the order of the ParameterRefs and the document order of the configuration's tree agree. The OpenKNX
// RaumController's 1-Wire device id (a text) and family code share their first byte, both active; ETS logs
// the overlap and its full download holds the family code's 00 there, the member later in both orders
// (private corpus captures/openknx-ets6log-fulldownload.txt, RelMemory(4) $0145). Where the two orders
// disagree, no capture shows which member ETS writes: a member that changes bits another active member of
// its union wrote is refused there, or, for a read-back (`contested` given), those bits are recorded in
// `contested` and the caller leaves them unowned. Members that agree on their shared bits build either way.
// The image builds encode refs in ParameterRef order, so the member encoded later wins by that order where
// it comes later in the tree than every other member that wrote those bits. A ref the tree places more than
// once has no single place in it, so where it takes part in such a contest the orders count as disagreeing.
// Two refs of one member are one member.
// `writes`: per bit of the segment (byte * 8 + KNX bit offset), every union member that wrote it (its union,
// parameter and ref). `tree`: each active ref's place in the configuration's tree (the image values'
// order), and the refs the tree places more than once. `before`: the image bytes of the member's field
// before it was encoded.
type UnionWrites = Map<number, { union: string; param: string; ref: string }[]>;
interface TreeOrder { place: Map<string, number>; repeated: Set<string> }
function noteUnionWrite(writes: UnionWrites, tree: TreeOrder, contested: number[] | null, app: AppConfig, refId: string, paramId: string, before: Buffer, img: Buffer, offset: number, bitOffset: number, sizeInBit: number, segId: string): void {
  const instance = paramId.match(/_M-\d+_MI-\d+/)?.[0] ?? "";
  const unionId = app.params.get(paramId.replace(instance, ""))?.unionId;
  if (unionId === undefined) return;
  const union = unionId + instance;
  const once = (ref: string) => !tree.repeated.has(ref.replace(/_M-\d+_MI-\d+/, ""));
  const later = (ref: string) => once(ref) && once(refId) && (tree.place.get(refId) ?? -1) > (tree.place.get(ref) ?? Infinity);
  for (let g = bitOffset; g < bitOffset + sizeInBit; g++) {
    const at = offset + (g >> 3);
    if (at >= img.length) break;
    const bit = at * 8 + (g & 7), m = 0x80 >> (g & 7);
    const prior = writes.get(bit) ?? [];
    const other = prior.find((w) => w.union === union && w.param !== paramId && !later(w.ref));
    if (other && ((before[at - offset] ^ img[at]) & m)) {
      if (!contested) {
        throw new ProductError("PARAM_UNION_OVERLAP",
          `${other.ref} and ${refId} are active members of one <Union> placed on the same bits at offset ${at} of ${segId}, with different values, and ${refId} comes later among the ParameterRefs but not in the configuration's tree; no ETS capture shows which member ETS writes there, so refusing rather than writing either`);
      }
      contested[at] |= m;
    }
    writes.set(bit, [...prior, { union, param: paramId, ref: refId }]);
  }
}
// The place of each active ref in the configuration's tree (the image values' order), and the refs the
// application's trees place more than once.
function treeOrderOf(app: AppConfig, active: Map<string, string>): TreeOrder {
  const seen = new Set<string>(), repeated = new Set<string>();
  const walk = (nodes: DynNode[]) => {
    for (const n of nodes) {
      if (n.kind === "paramRef") { if (seen.has(n.refId)) repeated.add(n.refId); seen.add(n.refId); }
      else if (n.kind === "block") walk(n.children);
      else if (n.kind === "container") { if (!isSkippedRepeat(n)) walk(n.children); }
      else if (n.kind === "choose") for (const w of n.whens) walk(w.children);
    }
  };
  walk(app.dynamic);
  for (const d of app.moduleDefs.values()) walk(d.dynamic);
  return { place: new Map([...active.keys()].map((k, i) => [k, i])), repeated };
}

// A byte built from `want` where `mask` owns bits and from `have` everywhere else.
export function mergeOwnedBits(have: number, want: number, mask: number): number {
  return (have & ~mask) | (want & mask);
}

export interface DeviceSegmentImage { id: string; address: number; size: number; bytes: Buffer; }

// Like DeviceSegmentImage, but also reports which bytes the image OWNS, i.e. bytes
// whose value was positively derived from an active (visible/resolved) parameter.
// The remaining bytes are modelled (manufacturer <Data> default, the zero-init of a
// Data-less segment's parameter regions, or erased-EEPROM gaps) so the whole image
// can be COMPARED against a device read-back, but the model is not authoritative for
// them: a Data-less segment cannot reconstruct ETS's precomputed non-zero defaults
// (see the M-008E 4-byte residual in docs/device-memory-model.md). The flash path
// must only WRITE owned bytes; see planAbsoluteSegmentFlash.
//
// `verify` is the subset of owned bytes a post-flash read-back may assert. It EXCLUDES
// bytes owned only by Access="None" device-internal parameters (download-recognition
// markers / counters the device computes for itself on download, e.g. M-008E's P-223 at
// AS-4B00[0:2], default 0xFFFF; the MV-0701 P-2228 "Downloaderkennung" is the same class).
// We still WRITE those bytes (they are part of the correct image), but the device overwrites
// them on download, so checking them in verify would report every successful flash as failed.
// User-facing parameters (Access != None) stay in `verify`, so a real mis-write still fails.
// `constant` is the subset of owned bits that hold a constant parameter's value (constantParams): a
// unit differing from the image only there holds the configuration. `constants` names whose they are.
// `hidden`: the bits of the parameters the configuration does not place, where none it places lies: the
// image holds the segment's <Data> there (FF past the end of its <Data>, zero in a segment without
// <Data>), or the parameter's default where hiddenParameterRule has ETS write it, and a write that places
// such a parameter writes its value there (a structural flash, which writes the image's bits back
// once it hides the parameter again).
// `refused`: ParameterRefs skipped in read-back mode (`textRefusals: "skip"`) because the codec
// refused them; read-back excludes them from device comparison so `<Data>` never launders a refused
// project value as in sync.
// `hiddenRefused`: ParameterRefs skipped in read-back mode because their hidden-parameter rule
// refused; read-back excludes them only when they are also inactive on the device (or without
// `configFor`), so a parameter that is active on the device is never dropped.
export interface DeviceSegmentTarget extends DeviceSegmentImage { owned: number[]; verify: number[]; constant: number[]; constants: ConstantPlacement[]; hidden: number[]; dataBits?: number[]; refused: Set<string>; hiddenRefused: Set<string> }

// A constant parameter placed in a segment: its ParameterRef and the bits it holds there.
export interface ConstantPlacement { paramRefId: string; paramId: string; offset: number; bitOffset: number; sizeInBit: number }
// A constant parameter the unit holds other bits in than the configuration writes: a download marker
// the unit cleared, or a value another tool or application left. Reported by an `unchanged` flash, so
// the difference is seen although it is no change. `label`: the text of its ParameterRef, else of its
// Parameter, in the application's default language (entities decoded, on one line), else its name, else
// its id.
export interface ConstantDifference { paramRefId: string; label: string }

// The constants of `placements` whose bits differ between the unit (`current`) and the image, each
// parameter once.
export function differingConstants(app: AppConfig, placements: ConstantPlacement[], current: Buffer, image: Buffer): ConstantDifference[] {
  const seen = new Set<string>();
  return placements.filter((c) => {
    if (seen.has(c.paramId)) return false;
    for (let g = c.bitOffset; g < c.bitOffset + c.sizeInBit; g++) {
      const at = c.offset + (g >> 3), m = 0x80 >> (g & 7);
      if (((current[at] ^ image[at]) & m) !== 0) { seen.add(c.paramId); return true; }
    }
    return false;
  }).map((c) => {
    const p = app.params.get(c.paramId);
    const text = decodeTextEntities(app.refs.get(c.paramRefId)?.text || p?.text || "").replace(/\s+/g, " ").trim();
    return { paramRefId: c.paramRefId, label: text || p?.name || c.paramId };
  });
}

export function buildAbsoluteSegmentImages(
  app: AppConfig,
  values: Map<string, string>,
  opts: { lang?: string; moduleInstances?: ModuleInstance[]; textRefusals?: TextRefusals } = {},
): DeviceSegmentImage[] {
  return buildAbsoluteSegmentTargets(app, values, opts).map(({ id, address, size, bytes }) => ({ id, address, size, bytes }));
}

const refuseSubModules = (instances: ModuleInstance[]): void => {
  const sub = instances.find(isSubModuleInstance);
  if (sub) {
    throw new ProductError("SUBMODULE_UNSUPPORTED",
      `module instance ${sub.id} belongs to a nested <SubModuleDefs> definition, which Busforge does not parse or place yet; refusing to build an incomplete parameter image`);
  }
};

// The module instances an absolute build places parameters for: the project's set when given, else the
// allocators' for a from-scratch device.
export const absoluteBuildInstances = (app: AppConfig, values: Map<string, string>, moduleInstances?: ModuleInstance[]): ModuleInstance[] =>
  moduleInstances?.length ? moduleInstances : (app.hasModules ? resolveModuleInstances(app, values) : []);

// Where a configuration has two readings (buildDeviceConfig), a segment is built from each, and refused unless
// both write the same bytes the same way. A calculation runs on the first reading's values only, so an application
// that declares one is refused outright there.
// `prior`: the configuration's build from the first pass, which the second reads its other reading from.
type Reading = { prior?: undefined } | { prior: DeviceConfigBuild };
const sameWrites = <T>(a: T, b: T, fields: (keyof T)[]): boolean => fields.every((f) => JSON.stringify(a[f]) === JSON.stringify(b[f]));

export function buildAbsoluteSegmentTargets(
  app: AppConfig,
  values: Map<string, string>,
  opts: { lang?: string; moduleInstances?: ModuleInstance[]; textRefusals?: TextRefusals } = {},
): DeviceSegmentTarget[] {
  const { out, taken } = absoluteSegmentTargets(app, values, opts, {});
  if (!taken.otherReading) return out;
  const other = absoluteSegmentTargets(app, values, opts, { prior: taken }).out;
  if (other.length !== out.length || out.some((t, i) => !sameWrites(t, other[i], ["address", "bytes", "owned", "verify", "constant", "hidden", "dataBits"]))) throw unsettledDefaultRefusal(taken.unsettledChooses);
  return out;
}

function absoluteSegmentTargets(
  app: AppConfig,
  values: Map<string, string>,
  opts: { lang?: string; moduleInstances?: ModuleInstance[]; textRefusals?: TextRefusals },
  reading: Reading,
): { out: DeviceSegmentTarget[]; taken: DeviceConfigBuild } {
  // Module instances: the imported project's set when given, else re-run the allocators
  // for a from-scratch device so its channel parameters are placed at the same offsets
  // ETS would compute. Threaded into BOTH the image model (to materialise the per-instance
  // params) and the config view (to resolve which of them are active).
  const instances = absoluteBuildInstances(app, values, opts.moduleInstances);
  refuseSubModules(instances);
  const model = toAppModel(app, { includeUnions: true, instances });
  // The results of the <ParameterCalculation>s Busforge runs, stored on their parameters as ETS stores them.
  const calc = applyCalculations(app, values, instances);
  const calculated = calc.values;
  // Effective value of every parameter reached in the active dynamic tree, keyed by
  // ParameterRef id. This includes Access="None" internal parameters that ETS writes
  // to memory but hides from the UI, so it is the right source for the image (the
  // visible blocks alone would miss them).
  // The calculations ran on the first reading's values; which of them the other reading would run is not known.
  if (reading.prior && app.calculations.length) throw unsettledDefaultRefusal(reading.prior.unsettledChooses);
  const taken = reading.prior ?? buildDeviceConfig(app, calculated, opts.lang, instances);
  if (!opts.moduleInstances?.length) refuseUnreachedInstances(app, taken, instances);
  const view = reading.prior ? reading.prior.otherReading! : taken;
  const active = view.imageValues;
  const treeOrder = treeOrderOf(app, active);
  // The parameters an active ref places: another ref of theirs is not a hidden parameter.
  const shown = new Set([...active.keys()].map((r) => model.refs.get(r)?.paramId));
  const hiddenRules = hiddenRulesOf(app, model.refs.values(), view.rejectedRefs, view.untakenRefs, shown);

  // Only module instances whose <Module> node the configuration actually reaches participate in
  // hidden-parameter checks: an unreached imported instance must neither refuse nor taint read-back.
  const reachedInstIds = new Set(instances.filter((mi) => view.modulesReached.has(`${app.id}_${mi.refId}`)).map((mi) => mi.id));

  // Which absolute segments do <Memory> parameters target?
  const bySeg = new Map(app.absoluteSegments.map((s) => [s.id, s]));
  const targeted = new Set<string>();
  for (const p of model.params.values()) if (p.codeSegment && bySeg.has(p.codeSegment)) targeted.add(p.codeSegment);

  const out: DeviceSegmentTarget[] = [];
  for (const segId of targeted) {
    const seg = bySeg.get(segId)!;
    // Initialise to the EEPROM blank state (0xFF). A segment that ships a <Data>
    // default image lays that over the blank (it usually covers the whole segment).
    // A segment WITHOUT <Data> (e.g. Steinel M-008E) has no precomputed default
    // image; there ETS clears the parameter memory before downloading, so every
    // PARAMETER-owned byte starts at 0 (a disabled feature's params read back as 0)
    // while the gaps between parameters stay at the erased 0xFF. We then overlay the
    // active parameter values. Hardware-verified on M-008E: a 1024-byte Data-less
    // segment went from 339 byte diffs to 4 with this model.
    const img = Buffer.alloc(seg.size, 0xff);
    if (seg.data.length) {
      seg.data.copy(img); // manufacturer default image (covers [0, data.length))
    } else {
      for (const p of model.params.values()) {
        if (p.codeSegment !== seg.id || p.offset === undefined) continue;
        const t = model.types.get(p.typeId);
        const bytes = t ? byteWidth(t.sizeInBit, p.bitOffset) : 1;
        for (let b = 0; b < bytes && p.offset + b < seg.size; b++) img[p.offset + b] = 0;
      }
    }
    const owned = new Array<number>(seg.size).fill(0);
    const verify = new Array<number>(seg.size).fill(0);
    const constant = new Array<number>(seg.size).fill(0);
    const placements: ConstantPlacement[] = [];
    const constants = constantsAlone(app, [...model.params.values()].filter((p) => p.codeSegment === segId), model.types, seg.size);
    const hidden = new Array<number>(seg.size).fill(0), placed = new Array<number>(seg.size).fill(0);
    const activeBits = new Array<number>(seg.size).fill(0);
    const refused = new Set<string>();
    const hiddenRefused = new Set<string>();
    const unionWrites: UnionWrites = new Map();
    const contested = opts.textRefusals === "skip" ? new Array<number>(seg.size).fill(0) : null;
    // The parameters the configuration does not show, decided once every active one is written.
    const unshown: { refId: string; param: Param; cfgParam: CfgParam; type: ParamType; bits: number; plain: boolean; accessNone: boolean }[] = [];
    for (const ref of model.refs.values()) {
      const param = model.params.get(ref.paramId);
      if (!param || param.codeSegment !== segId || param.offset === undefined) continue;
      const v = active.get(ref.id);
      const isModule = INSTANCE.test(ref.id);
      const refInst = isModule ? moduleInstanceForRef(app, ref.id, instances) : undefined;
      const isReachedModule = isModule && !!refInst && reachedInstIds.has(refInst.id);
      if (isModule && !isReachedModule && v === undefined) continue;
      const type = model.types.get(param.typeId);
      const sized = !!type && Number.isFinite(type.sizeInBit) && type.sizeInBit > 0;
      if (sized) markOwned(v === undefined ? hidden : placed, [], param.offset, param.bitOffset, type!.sizeInBit, seg.size, false);
      const bits = type && type.base !== "Color" && type.base !== "RawData" && sized ? type.sizeInBit : colorBits(app, param.typeId) ?? rawBits(app, param.typeId) ?? 8;
      // A module instance's parameter and ref are the ModuleDef's, with the instance in their ids.
      const cfgParam = app.params.get(ref.paramId.replace(INSTANCE, "")), cfgRef = app.refs.get(ref.id.replace(INSTANCE, ""));
      if (v === undefined && type && cfgParam && !shown.has(ref.paramId)) {
        const plain = (sized || CODEC_REFUSABLE_BASES.has(type.base)) && type.base !== "Color" && type.base !== "Text" && type.base !== "RawData" && !cfgParam.union && !isModule;
        unshown.push({ refId: ref.id, param, cfgParam, type, bits, plain, accessNone: isAccessNone(cfgParam, cfgRef) });
      }
      // An active parameter's bits, and those of one a <ParameterCalculation> sets (ETS computes it, Busforge
      // does not), are not the image's <Data> to write.
      // A module instance's ref is the ModuleDef's, as <ParameterCalculation> names it, with the instance in its id.
      if (v !== undefined || app.calculationRefs.has(ref.id) || app.calculationRefs.has(ref.id.replace(/_M-\d+_MI-\d+/, ""))) markOwned(activeBits, [], param.offset, param.bitOffset, bits, seg.size, false);
      if (v === undefined) continue; // not visible / not active: decided below (`unshown`)
      if (!type || (!sized && !UNSIZED_CODEC_BASES.has(type.base))) continue;
      // A colour or raw-data parameter on these segments: no ETS capture of a product with absolute segments shows
      // one, so the bytes stay unowned and refuseColorWrites / refuseRawDataWrites refuse an operation that would
      // have to write one.
      if (type.base === "Color" || type.base === "RawData") continue;
      // An active text parameter on System 7 takes the codec's layout, its characters and a closing zero:
      // ETS's partial download activating the Theben Meteodata 140 S's threshold channel C14 (MV-0701)
      // wrote "20,0" into a 5-byte field as 32 30 2c 30 00 and "1,0" into a 4-byte field as 31 2c 30 00,
      // characters over <Data> bytes 32 and 19 (private corpus captures/meteodata-140s-ets6log-partial-c14-on.txt
      // l. 183, row 09F0 of Memory[$4000-$5FFF]). ETS's partial download of the MDT BE-GT2Tx.01 (M-0083_A-008A-22-33A1,
      // MV-0705) wrote the 5-character value of a 15-byte field at +1555 of AS-4620 as its characters and ten zeros
      // over <Data> "Auswahl" (41 75 73 77 61 68 6c 00 …), a zero over the non-zero <Data> byte 68 at +1560 among
      // them, and its neighbouring fields in the same 52-byte memory write alike (issue #6; private corpus
      // captures/mdt-be-gt2tx01-ets-partial.log). So the codec's zeros take the rest of the field whatever <Data>
      // holds there, as on System B. No capture of a System 7 product shows a value filling its field, nor any
      // text on System 1: those are refused.
      let textRefusal: ProductError | undefined;
      if (type.base === "Text") {
        const size = type.sizeInBit / 8;
        if (maskInfo(app.mask).family !== "system-7") {
          textRefusal = new ProductError("PARAM_TEXT_UNSUPPORTED", `text parameter ${param.id} at offset ${param.offset} of ${segId}: no ETS capture shows a text parameter on this memory model`);
        } else {
          // The characters' bytes in the application's text encoding; the codec's zeros take the rest of the field.
          let n: number | undefined;
          try { n = textLength(type, v); } catch (e) { if (!isTextRefusal(e)) throw e; textRefusal = e as ProductError; }
          if (n === size) {
            textRefusal = new ProductError("PARAM_TEXT_TOO_LONG", `text parameter ${param.id} at offset ${param.offset} of ${segId}: "${v}" takes ${n} bytes and fills its ${size}-byte field, which no ETS capture of a System 7 product shows; it holds at most ${size - 1} bytes`);
          }
        }
      }
      // Only mark bytes owned if encode ACTUALLY wrote them. A type the codec does not
      // represent (or a malformed value) writes nothing, so it must not claim authority over
      // its bytes: the flash path would otherwise push the segment's init/default value
      // over device memory the parameter never derived. Gating on the real write keeps
      // ownership exactly symmetric with the image, with no duplicated type gate.
      let wrote: boolean;
      const span = sized ? byteWidth(type.sizeInBit, param.bitOffset) : 0;
      const before = Number.isInteger(param.offset) && param.offset >= 0
        ? Buffer.from(img.subarray(param.offset, param.offset + span))
        : Buffer.alloc(0);
      try {
        if (textRefusal) throw textRefusal;
        wrote = encode(img, param.offset, param.bitOffset, type, v);
      } catch (e) {
        if (opts.textRefusals === "skip" && (isTextRefusal(e) || (CODEC_REFUSABLE_BASES.has(type.base) && e instanceof ProductError))) {
          refused.add(ref.id);
          continue;
        }
        throw e;
      }
      if (!wrote) continue;
      noteUnionWrite(unionWrites, treeOrder, contested, app, ref.id, ref.paramId, before, img, param.offset, param.bitOffset ?? 0, type.sizeInBit, segId);
      // This parameter's value is authoritative: mark its byte(s) owned so the flash
      // path may write them. A sub-byte parameter owns the single byte it shares.
      // Access="None" params are device-internal (download markers/counters the device
      // re-stamps); they stay owned/written but are excluded from `verify` (see the type).
      const verifiable = app.params.get(ref.paramId)?.access !== "None";
      markOwned(owned, verify, param.offset, param.bitOffset, type.sizeInBit, seg.size, verifiable);
      if (constants.has(param.id) && constantParams(app).get(param.id) === v) {
        markOwned(constant, [], param.offset, param.bitOffset, type.sizeInBit, seg.size, false);
        placements.push({ paramRefId: ref.id, paramId: param.id, offset: param.offset, bitOffset: param.bitOffset ?? 0, sizeInBit: type.sizeInBit });
      }
    }
    // A parameter the configuration does not show, where no active one holds its bits: as hiddenParameterRule says.
    // One written at its default stays unowned, like the <Data> bits around it: the image holds the value ETS
    // writes there, and `dataBits` takes it (refuseHiddenBytes guards it as it guards <Data>). A union member, a
    // module instance's parameter, a text, a colour and a raw-data parameter are written at their default by no ETS download Busforge has.
    // Two such defaults on the same bits that disagree are refused: which one ETS writes is not shown.
    const defaulted = new Array<number>(seg.size).fill(0);
    const skippedHidden = new Array<number>(seg.size).fill(0);
    // Check user-facing hidden parameters before Access="None" ones so refusal messages stay on user-facing refs first.
    const orderedUnshown = [...unshown.filter((u) => !u.accessNone), ...unshown.filter((u) => u.accessNone)];
    for (const u of orderedUnshown) {
      const rule = hiddenRules.get(u.param.id)!;
      const ov = bitOverlap(activeBits, u.param, u.bits);
      if (ov.kind === "full") continue;
      const unrepresentable = CODEC_REFUSABLE_BASES.has(u.type.base) && isUnrepresentableLayout(u.type, u.param.bitOffset);
      if (opts.textRefusals === "skip" && unrepresentable) {
        refused.add(u.refId);
        if (u.param.offset !== undefined && Number.isFinite(u.bits) && u.bits > 0) {
          for (let i = 0; i < seg.size; i++) skippedHidden[i] |= ov.mine[i] & ~activeBits[i];
        }
        continue;
      }
      if (rule === "template") continue;
      let uValue: string | undefined;
      try {
        uValue = hiddenParamDefault(app, u.refId, u.param, u.cfgParam, instances);
      } catch (e) {
        if (opts.textRefusals === "skip" && e instanceof ProductError && e.code === "MODULE_ARG_UNRESOLVED") {
          hiddenRefused.add(u.refId);
          if (u.param.offset !== undefined && Number.isFinite(u.bits) && u.bits > 0) {
            for (let i = 0; i < seg.size; i++) skippedHidden[i] |= ov.mine[i] & ~activeBits[i];
          }
          continue;
        }
        throw e;
      }
      let written: Buffer | null;
      if (rule === "default" && u.plain && CODEC_REFUSABLE_BASES.has(u.type.base) && u.param.offset !== undefined && uValue !== undefined) {
        const trial = Buffer.from(img);
        try {
          written = encode(trial, u.param.offset, u.param.bitOffset ?? 0, u.type, uValue) ? trial : null;
        } catch (e) {
          if (opts.textRefusals === "skip" && e instanceof ProductError) {
            if (unrepresentable) refused.add(u.refId);
            else hiddenRefused.add(u.refId);
            if (u.param.offset !== undefined && Number.isFinite(u.bits) && u.bits > 0) {
              for (let i = 0; i < seg.size; i++) skippedHidden[i] |= ov.mine[i] & ~activeBits[i];
            }
            continue;
          }
          throw e;
        }
      } else {
        written = u.type.base === "Color" || u.type.base === "RawData" ? null : withValue(img, u.param, u.type, uValue);
      }
      if (ov.kind === "none" && rule === "default" && u.plain && written && !holdsBits(defaulted, u.param, u.bits)) {
        written.copy(img);
        markOwned(defaulted, [], u.param.offset!, u.param.bitOffset, u.bits, seg.size, false);
        continue;
      }
      if (ov.kind === "none" && rule === "default" && u.plain && written?.equals(img)) continue;
      const differs = !written || (ov.kind === "partial"
        ? ov.mine.some((m, i) => { const free = m & ~activeBits[i]; return free !== 0 && ((written[i] ^ img[i]) & free) !== 0; })
        : !written.equals(img));
      if (differs) {
        if (opts.textRefusals === "skip") {
          if (unrepresentable) refused.add(u.refId);
          else hiddenRefused.add(u.refId);
          if (u.param.offset !== undefined && Number.isFinite(u.bits) && u.bits > 0) {
            for (let i = 0; i < seg.size; i++) skippedHidden[i] |= ov.mine[i] & ~activeBits[i];
          }
          continue;
        }
        throw hiddenRefusal(u.refId, `offset ${u.param.offset} of ${segId}`, rule !== "default" ? rule.refuse
          : ov.kind === "partial" ? "it partially overlaps an active parameter on the same byte, and no ETS download shows whether ETS writes its uncovered bits at its default"
          : u.plain && written ? "another hidden parameter's default on the same bits differs, and no ETS download shows which of them ETS writes"
          : u.type.base === "RawData" ? "no ETS download shows whether ETS writes a hidden raw-data parameter at its default"
          : "no ETS download shows whether ETS writes a hidden union member, module parameter, text or colour at its default");
      }
    }
    // The bits of ETS's image where no active parameter lies: a hidden parameter's (at <Data>, or at its
    // default as above), and those no parameter uses (at <Data>). Without <Data> (or past it) none: no capture shows what
    // ETS's partial download writes there, so a write keeps the unit's bits.
    const dataBits = activeBits.map((a, i) => (i < seg.data.length ? ~a & 0xff : 0));
    if (contested) for (const [i, c] of contested.entries()) { owned[i] &= ~c; verify[i] &= ~c; constant[i] &= ~c; }
    out.push({ id: segId, address: seg.address, size: seg.size, bytes: img, owned, verify, constant, constants: placements, hidden: hidden.map((h, i) => h & ~placed[i] & ~skippedHidden[i] & 0xff), dataBits, refused, hiddenRefused });
  }
  return { out: out.sort((a, b) => a.address - b.address), taken };
}

// The RelativeSegment (System B) parameter image as a SURGICAL target: the bytes plus
// an `owned` mask of which bytes we may write. Unlike buildParameterImage (which writes
// every memory-backed ref over the <Data> default and is used unchanged for the proven
// full-image semantics), this gates ownership so the flash path can preserve bytes ETS
// computes that we cannot reproduce.
//
// Ownership rule, hardware-derived (see docs/device-memory-model.md):
//  - A plain top-level memory parameter: OWNED, value = effective value when active; when
//    inactive, its parameter default where hiddenParameterRule has ETS write it (PSU M-0162
//    read-back: full-image byte-match only with the default fallback; gating it off
//    regressed 51 bytes), else not owned.
//  - A <Union> member: OWNED only when ACTIVE (or top-level idle DefaultUnionParameter where
//    ETS captures prove it). Union members overlap one region, so only the selected branch may be
//    written; an inactive branch must keep the device byte. The Theben MIX 2 "Objektlink" unions
//    are Access="None" BinaryValue members, one per module type, chosen in a hidden parameter block
//    by the slot's module type: the active one is owned and writes its enumeration's bytes, as
//    ETS's image holds them (ETS captures of all three MIX 2 products).
//  - A non-union module-instance (…_MI-…) parameter: OWNED at its effective value when ACTIVE;
//    when inactive (in a reached module instance), follows hiddenParameterRule (owned at its
//    parameter/BaseValue default under System B without DownloadInvisibleParameters from
//    MinEtsVersion 5 for user-facing parameters; kept at the template unowned under System B
//    "None" in untaken choose branches, System B "Background" in rejected branches, and System 7
//    "Background"; refused where unproven and default differs from template). Parameters of
//    unreached module instances stay unowned.
//  - LegacyPatchAlways params: owned like any other. ETS writes their value over the <Data> byte
//    (MDT BE-02001.02 captures; Theben MIX devices programmed by ETS hold the values, not <Data>).
//  - A plain top-level param that is INACTIVE and whose memory falls inside an active
//    module instance's allocator region (per (instance, BaseOffset) span, or exact fixed-offset
//    module parameter bytes): NOT owned. That byte belongs to the channel the module
//    placed there; the top-level param is the displaced channel variant (e.g. the relay
//    "Sammelrueckmeldung" params overlapping a channel configured as a JME blind module).
//    ETS writes the module's value, not the inactive variant's default; owning it would
//    push that default into the channel memory. Hardware-mapped on HMG 6T (offsets 617,
//    1129 are the inactive "Zeit fuer zykl. Senden" param sitting in MD-12/MD-6 regions).
//    Static parameters sitting in the gap between two disjoint BaseOffset allocators of one
//    module instance are outside every allocator span and follow hiddenParameterRule normally.
// Ownership is gated on encode() ACTUALLY writing, exactly like the absolute path, so a
// type the codec does not represent (or a malformed value) claims no bytes.
// `verify` mirrors DeviceSegmentTarget.verify: owned bytes minus Access="None" device-internal
// markers, so a post-flash read-back asserts only user-facing bytes.
// What ETS writes for a parameter the configuration does not show (docs/load-procedures.md, R14): its default,
// or nothing, so its bytes keep the segment's template (<Data>, zeros where the segment has none; in a filled
// System B full download with a non-zero Fill, unowned bytes of a dataless segment stay at that allocation fill,
// fullDownloadParamImage). The
// application's <Options DownloadInvisibleParameters> and its MinEtsVersion decide, and only where an ETS
// download shows the combination; the others refuse, and the builders refuse them only where the two answers
// differ in a byte. `rejected`: every placement of the parameter lies in a branch of a choose ETS evaluated and
// did not take. Shown:
//  - System B, no option, MinEtsVersion 5 or later: the default (including Access="None" parameters without
//    LegacyPatchAlways: Arcus-eds M-0076_A-002C-01-0748 P-23, M-018A_A-0002-11-CB24 P-1401..P-1694,
//    M-014B/M-0160 dataless segments, and ParameterRef/@Access="None" on M-023F/M-0048/M-0085). GVS AMMA,
//    MDT IP Interface/Router, MEAN WELL PSU (ETS captures and ETS's download records, private corpus);
//    a parameter in no block (bussard's synthetic `syn-hidden-default`, 6.0).
//  - System B, no option, MinEtsVersion 4: the template for user-facing parameters (`syn-relseg-dataless-hidden`,
//    4.0: 00 00 on a segment without <Data>, neither the default nor the fill); Access="None" refuses.
//  - System B, "None": the template for a rejected parameter (including Access="None": Theben MIX 2).
//    Theben MIX 2 (a JMG 4 T with its second extension slot empty: offset 1129, P-63, left at 00 in the full
//    download; offset 1201, P-36, absent from its parameter download; captures/mix2-jmg4t-ets6log-fulldownload.txt
//    and -partial-params.txt) and Jung 400021SE (captures and download records).
//  - System B, LegacyPatchAlways (non-Access="None") under "None" or "Background", outside a branch ETS evaluated
//    and did not take: the default. The MIX 2's P-202, gated by a choose on an unset Merker;
//    `syn-legacy-patch-always` and `syn-param-calculation` under "Background", in no block.
//  - System B, "Background", without LegacyPatchAlways: the template, whatever value the project stores for the
//    parameter. By the form of the write (`form`), as far as the ETS downloads go (backgroundTemplateShown):
//    - "full", the full form of a full download, which writes the whole segment: a rejected parameter, user-facing
//      from MinEtsVersion 3 to 5 or undeclared and Access="None" from 3 to 5; one in a skipped branch, user-facing at
//      4 and 5, Access="None" at 5; one in no block at 5. A stored value unlike the default is shown at 4 only
//      (refuseStoredHidden);
//    - "changes", ETS's partial download, which writes the template over what the unit holds: a rejected or skipped
//      parameter at 4, the bits a partly active union leaves over included (Merten MEG6185,
//      M-000C_A-1841-10-5CEF-O0064, by a parameter change and by one that alters the com-object table; Access="None" in
//      the partial form of a full download, M-0004_A-1111-12-8CCD-O000A, M-0022_A-20D3-11-4134-O000A);
//    A rejected DefaultUnionParameter of an idle union follows it, user-facing only. An application that declares
//    PreferPartialDownloadIfApplicationLoaded is refused: every captured product with a factory image
//    (Hardware2Program/@LoadedImage) declares it, ETS leaves the communication flag of unlinked objects set there
//    (M-00A7_A-2103-10-DB2A), and the write path knows no factory image.
//  - System 7, "Background": the template (including Access="None"). Every System 7 application in the corpus
//    (ETS captures).
//  - System 7, no option: for user-facing parameters, the default from MinEtsVersion 5 (`syn-s7-hidden-default`,
//    6.0) and the template at 4 (`syn-s7-hidden-default-ets4`, `-p11`, 4.0); Access="None" refuses.
//  - Module-instance (…_MI-…) non-union parameters:
//    - System B, no option, MinEtsVersion 5 or later, user-facing (non-Access="None", non-LegacyPatchAlways):
//      the default (M-0233_A-0002-01-F1F8: 98 inactive module-instance defaults across MI-1 and MI-2).
//    - System B, "None", non-LegacyPatchAlways, every placement in an untaken choose branch (evaluated or skipped,
//      user-facing or Access="None"): the template (Theben MIX 2 including skipped Merker chooses, Jung 400021SE,
//      Siemens/ABB 20DE/20DF/3031 including skipped unplaced-ref chooses).
//    - System B, "Background", non-LegacyPatchAlways, every placement in a rejected branch (user-facing or Access="None"):
//      the template (VIMAR 01506 M-002C_A-05E2-10-FC64, MDT M-0083_A-0007-23-78E9, M-0083_A-0004-32-A137, M-02C0_A-0001-11-ADD1).
//    - System 7, "Background", non-LegacyPatchAlways (user-facing or Access="None"): the template (MDT M-0083_A-0006/0008/00B4/00B6).
//    - Every other module-instance combination (Access="None" without option, LegacyPatchAlways, unplaced under "None",
//      unrejected under "Background", MinEtsVersion below 5 or unset, System 7 without "Background"): refused.
// Conservative Access="None" check for hidden-parameter rules: either Parameter/@Access="None" or
// ParameterRef/@Access="None" marks the ref as Access="None", so mixed Parameter/@Access="None" +
// ParameterRef/@Access="ReadWrite" stays refused on unproven combinations.
const isAccessNone = (param?: { access?: string }, ref?: { access?: string }): boolean =>
  param?.access === "None" || ref?.access === "None";
// Major ETS version parsed from ApplicationProgram/@MinEtsVersion (e.g. "3.0f" -> 3, "5.7.2" -> 5).
// Malformed strings (such as "0.0" or "3bogus") return undefined rather than matching a leading digit.
export function minEtsMajor(app: Pick<AppConfig, "minEtsVersion">): number | undefined {
  const m = /^\s*([1-9]\d*)(?:(?:\.\d+)+[a-z]?)?\s*$/i.exec(app.minEtsVersion ?? "");
  return m ? Number(m[1]) : undefined;
}
export function declaredHiddenOptions(app: Pick<AppConfig, "downloadInvisibleParameters" | "minEtsVersion">): string {
  const option = app.downloadInvisibleParameters;
  return `DownloadInvisibleParameters ${option === undefined ? "not declared" : `"${option}"`}, MinEtsVersion ${app.minEtsVersion === undefined ? "not declared" : `"${app.minEtsVersion}"`}`;
}

export type HiddenWrite = "default" | "template" | { refuse: string };
// The write an image is built for, where it decides what Busforge writes for a hidden parameter (hiddenParameterRule):
// "full" the full form of a full download, "changes" a parameter or structural flash.
export type WriteForm = "full" | "changes";
export function hiddenParameterRule(
  app: AppConfig,
  p: { rejected: boolean; patchAlways: boolean; accessNone: boolean; moduleInstance?: boolean; untaken?: boolean; form?: WriteForm },
): HiddenWrite {
  const family = maskInfo(app.mask).family;
  const option = app.downloadInvisibleParameters;
  const major = minEtsMajor(app);
  const declared = declaredHiddenOptions(app);
  const refuse = (what: string): HiddenWrite => ({ refuse: `no ETS download shows whether ETS writes ${what} at its default on ${family} with ${declared}` });
  if (p.moduleInstance) {
    if (family === "system-b") {
      if (p.patchAlways) return refuse('a hidden module-instance LegacyPatchAlways parameter');
      if (option === undefined) {
        if (major !== undefined && major >= 5) return p.accessNone ? refuse('a hidden Access="None" module-instance parameter') : "default";
        return refuse("a hidden module-instance parameter");
      }
      if (option === "None" && (p.rejected || p.untaken)) return "template";
      if (option === "Background" && p.rejected) return "template";
      return refuse("a hidden module-instance parameter");
    }
    if (family === "system-7") {
      if (p.patchAlways) return refuse('a hidden module-instance LegacyPatchAlways parameter');
      if (option === "Background") return "template";
      return refuse("a hidden module-instance parameter");
    }
    return refuse("a hidden module-instance parameter");
  }
  if (family === "system-b") {
    if (p.patchAlways) {
      if (p.accessNone) return refuse('a hidden Access="None" LegacyPatchAlways parameter');
      if (option === undefined) return major !== undefined && major >= 5 ? "default" : refuse("a hidden LegacyPatchAlways parameter");
      return (option === "None" || option === "Background") && !p.rejected ? "default" : refuse(`a hidden LegacyPatchAlways parameter${p.rejected ? " in a branch it evaluated and did not take" : ""}`);
    }
    if (option === undefined) {
      if (major !== undefined && major >= 5) return "default";
      if (major === 4) return p.accessNone ? refuse('a hidden Access="None" parameter') : "template";
      return refuse("a parameter the configuration does not show");
    }
    if (option === "None" && p.rejected) return "template";
    if (option === "Background" && backgroundTemplateShown(app, p)) {
      const shown = `ETS's full downloads leave it at the template on ${family} with ${declared}`;
      if (app.loadProcedures.preferPartialIfLoaded) return { refuse: `${shown}, but the application declares PreferPartialDownloadIfApplicationLoaded, as products with a factory image do, whose com-object table ETS writes otherwise than Busforge; refusing to write the device otherwise than ETS does` };
      if (p.form === "full" || (p.form === "changes" && major === 4 && (p.rejected || p.untaken))) return "template";
      return { refuse: `${shown}, and no capture shows what its download of changes writes there for such an application; a full download is not refused for this; refusing to write only the changes` };
    }
    return refuse("a parameter the configuration does not show");
  }
  if (family === "system-7") {
    if (p.patchAlways) return refuse(p.accessNone ? 'a hidden Access="None" LegacyPatchAlways parameter' : "a hidden LegacyPatchAlways parameter");
    if (option === "Background") return "template";
    if (option === undefined) {
      if (major !== undefined && major >= 5) return p.accessNone ? refuse('a hidden Access="None" parameter') : "default";
      if (major === 4) return p.accessNone ? refuse('a hidden Access="None" parameter') : "template";
    }
    return refuse("a parameter the configuration does not show");
  }
  return refuse("a parameter the configuration does not show");
}
// Whether an ETS full download shows a hidden plain parameter of a System B "Background" application at the template,
// by where the configuration hides it: from the lowest major MinEtsVersion shown (0: undeclared too) up to 5.
function backgroundTemplateShown(app: AppConfig, p: { rejected: boolean; untaken?: boolean; accessNone: boolean }): boolean {
  const lowest = p.rejected ? (p.accessNone ? 3 : 0) : p.untaken && !p.accessNone ? 4 : 5;
  if (app.minEtsVersion === undefined) return lowest === 0;
  const major = minEtsMajor(app);
  return major !== undefined && major >= Math.max(lowest, 3) && major <= 5;
}
// The rule of each parameter no active ref places, by its id in the image model, over all its refs: refs it
// decides differently for refuse.
const INSTANCE = /_M-\d+_MI-\d+/;
function hiddenRulesOf(app: AppConfig, refs: Iterable<{ id: string; paramId: string }>, rejectedRefs: Set<string>, untakenRefs: Set<string>, shown: Set<string | undefined>, form?: WriteForm): Map<string, HiddenWrite> {
  const out = new Map<string, HiddenWrite>();
  for (const ref of refs) {
    const isModule = INSTANCE.test(ref.id);
    const p = app.params.get(isModule ? ref.paramId.replace(INSTANCE, "") : ref.paramId);
    if (!p || shown.has(ref.paramId)) continue;
    const r = app.refs.get(isModule ? ref.id.replace(INSTANCE, "") : ref.id);
    const accessNone = isAccessNone(p, r);
    const rule = hiddenParameterRule(app, { rejected: rejectedRefs.has(ref.id), untaken: untakenRefs.has(ref.id), patchAlways: !!p.patchAlways, accessNone, moduleInstance: isModule, form });
    const was = out.get(ref.paramId);
    if (was === undefined || typeof was !== "string") { if (was === undefined) out.set(ref.paramId, rule); continue; }
    if (was !== rule) out.set(ref.paramId, typeof rule === "string" ? { refuse: `its ParameterRefs are hidden in ways ETS writes differently (${was}, ${rule})` } : rule);
  }
  return out;
}
// The declared parameter default of an inactive parameter (Parameter/@Value, never ParameterRef/@Value),
// applying Parameter@BaseValue inside a module instance when declared.
function hiddenParamDefault(app: AppConfig, refId: string, param: Param, cfgParam: CfgParam, instances: ModuleInstance[]): string | undefined {
  if (cfgParam.baseValueArg === undefined) return param.value ?? cfgParam.value;
  const inst = moduleInstanceForRef(app, refId, instances);
  return resolveParamDefault(undefined, cfgParam, inst ? moduleInstanceArgLookup(app, inst) : undefined);
}
// The image with `value` at the parameter's place; null where its type does not take the value.
function withValue(img: Buffer, param: { offset?: number; bitOffset?: number }, type: ParamType, value: string | undefined): Buffer | null {
  if (param.offset === undefined || value === undefined) return null;
  const trial = Buffer.from(img);
  try { return encode(trial, param.offset, param.bitOffset ?? 0, type, value) ? trial : null; } catch (e) { if (e instanceof ProductError) return null; throw e; }
}
// Whether any/all of the parameter's bits are set in `mask`.
function bitMask(len: number, param: { offset?: number; bitOffset?: number }, sizeInBit: number): number[] {
  const mine = new Array<number>(len).fill(0);
  if (param.offset !== undefined) markOwned(mine, [], param.offset, param.bitOffset ?? 0, sizeInBit, len, false);
  return mine;
}
function holdsBits(mask: number[], param: { offset?: number; bitOffset?: number }, sizeInBit: number): boolean {
  if (param.offset === undefined) return false;
  return bitMask(mask.length, param, sizeInBit).some((m, i) => (m & mask[i]) !== 0);
}
function bitOverlap(mask: number[], param: { offset?: number; bitOffset?: number }, sizeInBit: number): { kind: "none" | "partial" | "full"; mine: number[] } {
  const mine = bitMask(mask.length, param, sizeInBit);
  let any = false, all = true;
  for (let i = 0; i < mask.length; i++) {
    if (!mine[i]) continue;
    if ((mine[i] & mask[i]) !== 0) any = true;
    if ((mine[i] & mask[i]) !== mine[i]) all = false;
  }
  return { kind: !any ? "none" : all ? "full" : "partial", mine };
}
const hiddenRefusal = (refId: string, at: string, reason: string) =>
  new ProductError("PARAM_HIDDEN_UNSUPPORTED", `parameter ${refId} at ${at} is not shown in this configuration, its default differs from the segment's template there, and ${reason}${reason.includes("; refusing ") ? "" : "; refusing rather than guessing which of the two ETS writes"}`);

// `markers`: the bits of active Access="None" LegacyPatchAlways parameters, download markers ETS writes
// set every time and the device clears (the Theben MIX 2's P-199 "A_Download erfolgt", bit 0x80 of
// offset 39). Written, never asserted.
// `constant`, `constants`: the owned bits of constant parameters and whose they are, as DeviceSegmentTarget.
// `defaulted`: inactive parameters written at their default although the values hold another value for them.
// `refused`: ParameterRefs skipped in read-back mode (`textRefusals: "skip"`) because the codec refused them.
// `hiddenRefused`: ParameterRefs skipped in read-back mode because their hidden-parameter rule refused.
// `hidden`: the owned bits a download of changes writes at the segment's template because the configuration hides
// every parameter there (WriteForm "changes").
export interface RelativeSegmentTarget { lsm: number; size: number; bytes: Buffer; owned: number[]; verify: number[]; markers: number[]; constant: number[]; constants: ConstantPlacement[]; defaulted: Set<string>; refused: Set<string>; hiddenRefused: Set<string>; hidden?: number[] }

// The parameter segment a filled System B full download (LdCtrlRelSegment Mode 1) leaves on the device:
// on a segment without <Data>, unowned bytes hold the allocation's `fillByte` (left untouched by
// fillAllocatedRuns under DownloadInvisibleParameters="None" or ETS 5+ unset, and bridged across
// < 31-byte fill gaps on declared parameter bytes when Fill=0 under "Background" or MinEtsVersion < 5,
// see fullDownloadImageCoverage) while owned bytes keep `target.bytes` (partially-owned bytes keeping
// zero in their unowned bits, as ETS's download of M-00A6_A-0025-30-A50D into a simulated unit shows).
// Segments that declare <Data> keep `target.bytes` unchanged.
export function fullDownloadParamImage(
  app: AppConfig,
  target: Pick<RelativeSegmentTarget, "lsm" | "bytes" | "owned">,
  fillByte: number,
): Buffer {
  if (target.bytes.length !== target.owned.length) {
    throw new ProductError("FULL_DOWNLOAD_SEGMENT_UNKNOWN", `parameter image length ${target.bytes.length} does not match ownership length ${target.owned.length}`);
  }
  const seg = app.segments.find((s) => s.lsm === target.lsm);
  if (!seg || seg.data.length > 0) return target.bytes;
  const fill = fillByte & 0xff;
  if (fill === 0) return target.bytes;
  const out = Buffer.from(target.bytes);
  for (let i = 0; i < out.length; i++) if (!target.owned[i]) out[i] = fill;
  return out;
}

// form: what the image is written by (WriteForm); unset, no hidden parameter whose rule depends on it is taken.
type RelativeOpts = { lang?: string; moduleInstances?: ModuleInstance[]; ownIdleUnionDefaults?: boolean; textRefusals?: TextRefusals; fullFill?: number; form?: WriteForm };
export function buildRelativeSegmentTarget(
  app: AppConfig,
  values: Map<string, string>,
  lsm: number,
  // ownIdleUnionDefaults: handle the DefaultUnionParameter member of each top-level union with no
  // active member where ETS captures prove it (owned on System B without DownloadInvisibleParameters
  // from MinEtsVersion 5, kept at template for rejected branches under "None" and, as hiddenParameterRule
  // says, under "Background", refused otherwise
  // where default and template differ). Read-back leaves it unset so proven idle unions stay unowned
  // while textRefusals: "skip" still records unproven ones in hiddenRefused.
  opts: RelativeOpts = {},
): RelativeSegmentTarget | null {
  const built = relativeSegmentTarget(app, values, lsm, opts, {});
  if (!built?.taken.otherReading) return built?.target ?? null;
  const other = relativeSegmentTarget(app, values, lsm, opts, { prior: built.taken })!.target;
  if (!sameWrites(built.target, other, ["bytes", "owned", "verify", "markers", "constant", "hidden"])) throw unsettledDefaultRefusal(built.taken.unsettledChooses);
  return built.target;
}

function relativeSegmentTarget(app: AppConfig, values: Map<string, string>, lsm: number, opts: RelativeOpts, reading: Reading): { target: RelativeSegmentTarget; taken: DeviceConfigBuild } | null {
  const instances = opts.moduleInstances?.length ? opts.moduleInstances : (app.hasModules ? resolveModuleInstances(app, values) : []);
  refuseSubModules(instances);
  const model = toAppModel(app, { includeUnions: true, instances });
  const seg = model.segments.find((s) => s.lsm === lsm);
  if (!seg) return null;
  // Refuse any non-module <Memory> parameter lacking CodeSegment (referenced or unreferenced)
  // rather than assuming LSM 4 or silently omitting it from constantsAlone; reached/active
  // module-instance parameters are checked below so unreached imported instances do not block
  // unrelated builds or read-back.
  for (const p of model.params.values()) {
    if (p.offset === undefined || p.codeSegment || INSTANCE.test(p.id)) continue;
    throw new ProductError("PARAM_CODE_SEGMENT_MISSING", `memory parameter ${p.id} at offset ${p.offset} has no CodeSegment; refusing to assume LSM ${lsm}`);
  }
  // The results of the <ParameterCalculation>s Busforge runs, stored on their parameters as ETS stores them.
  const calc = applyCalculations(app, values, instances);
  const calculated = calc.values;
  // The calculations ran on the first reading's values; which of them the other reading would run is not known.
  if (reading.prior && app.calculations.length) throw unsettledDefaultRefusal(reading.prior.unsettledChooses);
  const taken = reading.prior ?? buildDeviceConfig(app, calculated, opts.lang, instances);
  if (!opts.moduleInstances?.length) refuseUnreachedInstances(app, taken, instances);
  const built = reading.prior ? reading.prior.otherReading! : taken;
  const active = built.imageValues;
  // The parameters an active ref places: another ref of theirs is not a hidden parameter.
  const shown = new Set([...active.keys()].map((r) => model.refs.get(r)?.paramId));
  // ETS's download of changes is shown on a segment whose <Data> covers it, of an application without modules.
  const form = opts.form === "changes" && (seg.data.length < seg.size || app.hasModules) ? undefined : opts.form;
  const hiddenRules = hiddenRulesOf(app, model.refs.values(), built.rejectedRefs, built.untakenRefs, shown, form);
  // The hidden parameters whose bytes no ETS download shows: refused after the loop where their default would change a
  // byte no written parameter holds. `excludeMask` masks bytes excluded from the comparison (e.g. inside a module region).
  const unshown: { refId: string; param: Param; type: ParamType | undefined; resolveValue: () => string | undefined; reason: string; accessNone: boolean; excludeMask?: number[] }[] = [];
  const activeBits = new Array<number>(seg.size).fill(0); // bits owned by active parameters (never clobbered by hidden defaults)
  // Parameters with at least one non-Access="None" ParameterRef (used to distinguish all-Access="None" idle unions).
  const hasUserFacingRef = new Set<string>();
  for (const r of app.refs.values()) if (r.access !== "None") hasUserFacingRef.add(r.paramId);
  // The unions with at least one active member (only those write an active member, not the default).
  const activeUnions = new Set<string>();
  for (const refId of active.keys()) {
    const u = app.params.get(app.refs.get(refId)?.paramId ?? "")?.unionId;
    if (u !== undefined) activeUnions.add(u);
  }

  // Only module instances whose <Module> node the configuration actually reaches participate in
  // module regions and inactive module-instance defaults: an unreached instance carried over from
  // an ETS project must neither displace active channels nor write defaults into another variant's memory.
  const reachedInstIds = new Set(instances.filter((mi) => built.modulesReached.has(`${app.id}_${mi.refId}`)).map((mi) => mi.id));

  // Memory spans [min, max] of each reached module instance's placed params, grouped per
  // (instance, BaseOffset argument) so disjoint allocators of one instance never form a single
  // bounding box over unrelated static parameters between them (e.g. M-0233_A-0002-01-F1F8's
  // MD-1_A-4 and MD-1_A-2). Fixed-offset module params without a BaseOffset argument contribute
  // only their own byte range. A non-module param fully inside these regions is a displaced channel
  // variant and is not owned; a partial overlap refuses if bytes outside module regions differ from
  // the template.
  const moduleSpans: { min: number; max: number }[] = [];
  const spanByInstAlloc = new Map<string, { min: number; max: number }>();
  const paramByteSpan = (p: Param, t: ParamType | undefined): number => {
    if (t?.base === "RawData") return validRawMaxSize(t.maxSize) ? 4 + t.maxSize : 1;
    const bits = t && Number.isFinite(t.sizeInBit) && t.sizeInBit > 0 ? t.sizeInBit : colorBits(app, p.typeId);
    return bits ? byteWidth(bits, p.bitOffset) : 1;
  };
  for (const ref of model.refs.values()) {
    if (!INSTANCE.test(ref.id)) continue;
    const refInst = moduleInstanceForRef(app, ref.id, instances);
    if (!refInst || !reachedInstIds.has(refInst.id)) continue;
    const p = model.params.get(ref.paramId);
    if (!p || p.offset === undefined) continue;
    if (!p.codeSegment) {
      throw new ProductError("PARAM_CODE_SEGMENT_MISSING", `memory parameter ${p.id} (ref ${ref.id}) at offset ${p.offset} has no CodeSegment; refusing to assume LSM ${lsm}`);
    }
    if (!Number.isFinite(p.offset)) continue;
    const off = p.offset;
    // Offsets are segment-relative; only count module params in THIS segment, else a
    // module in another LSM would pollute the span and exclude unrelated offsets here.
    if (model.segments.find((s) => s.id === p.codeSegment)?.lsm !== lsm) continue;
    const n = paramByteSpan(p, model.types.get(p.typeId));
    const baseParam = app.params.get(ref.paramId.replace(INSTANCE, ""));
    if (baseParam?.baseOffsetArg === undefined) {
      moduleSpans.push({ min: off, max: off + n - 1 });
      continue;
    }
    const key = `${refInst.id}\0${baseParam.baseOffsetArg}`;
    const s = spanByInstAlloc.get(key) ?? { min: Infinity, max: -Infinity };
    s.min = Math.min(s.min, off);
    s.max = Math.max(s.max, off + n - 1);
    spanByInstAlloc.set(key, s);
  }
  for (const s of spanByInstAlloc.values()) moduleSpans.push(s);
  const moduleRegionBits = new Array<number>(seg.size).fill(0);
  for (const s of moduleSpans) {
    for (let i = Math.max(0, s.min); i <= Math.min(seg.size - 1, s.max); i++) moduleRegionBits[i] = 0xff;
  }
  const moduleRegionOverlap = (offset: number, len = 1): "none" | "partial" | "full" => {
    let any = false, all = len > 0;
    for (let i = 0; i < len && offset + i < seg.size; i++) {
      if (offset + i >= 0 && moduleRegionBits[offset + i]) any = true;
      else all = false;
    }
    return !any ? "none" : all ? "full" : "partial";
  };

  const img = Buffer.alloc(seg.size);
  seg.data.copy(img); // manufacturer default image (overwritten where owned)
  const owned = new Array<number>(seg.size).fill(0);
  const verify = new Array<number>(seg.size).fill(0);
  const markers = new Array<number>(seg.size).fill(0);
  const constant = new Array<number>(seg.size).fill(0);
  const placements: ConstantPlacement[] = [];
  const constants = constantsAlone(app, [...model.params.values()].filter((p) => p.codeSegment && model.segments.find((s) => s.id === p.codeSegment)?.lsm === lsm), model.types, seg.size);
  const defaulted = new Set<string>();
  const refused = new Set<string>();
  const hiddenRefused = new Set<string>();
  const unionWrites: UnionWrites = new Map(), treeOrder = treeOrderOf(app, active);
  const contested = opts.textRefusals === "skip" ? new Array<number>(seg.size).fill(0) : null;
  const rawPlacements: { refId: string; paramId: string; offset: number; len: number }[] = [];

  type PendingHidden = { refId: string; paramId: string; param: Param; cfgParam: CfgParam; resolveValue: () => string | undefined };
  type PendingWrite = { refId: string; paramId: string; param: Param; cfgParam: ReturnType<typeof app.params.get>; value: string };
  const pendingHidden: PendingHidden[] = [];
  const pendingIdleUnion: PendingWrite[] = [];
  const family = maskInfo(app.mask).family;
  const rawDataAllowed = family === "system-b" && lsm === 4;
  const declared = declaredHiddenOptions(app);

  const writeParam = (
    refId: string,
    paramId: string,
    param: Param,
    cfgParam: ReturnType<typeof app.params.get>,
    v: string,
    kind: "active" | "hidden" | "idleUnion",
  ) => {
    if (param.offset === undefined) return;
    const type = model.types.get(param.typeId);
    const sized = !!type && Number.isFinite(type.sizeInBit) && type.sizeInBit > 0;
    if (!type || (!sized && !UNSIZED_CODEC_BASES.has(type.base))) return;
    // Active parameters always win over inactive hidden/idle-union defaults on overlapping bits, regardless of ref order.
    // A full bit overlap is skipped cleanly; a partial overlap refuses whenever uncovered bits would differ from the template.
    if (kind !== "active" && sized) {
      const ov = bitOverlap(activeBits, param, type.sizeInBit);
      if (ov.kind === "full") return;
      if (ov.kind === "partial") {
        if (CODEC_REFUSABLE_BASES.has(type.base) && isUnrepresentableLayout(type, param.bitOffset)) {
          if (opts.textRefusals === "skip") {
            refused.add(refId);
            return;
          }
          // Fall through to encode() below so write mode throws the layout refusal directly.
        } else {
          const trial = withValue(img, param, type, v);
          const tpl = opts.fullFill !== undefined ? fullDownloadParamImage(app, { lsm, bytes: img, owned }, opts.fullFill) : img;
          const differs = !trial || ov.mine.some((m, i) => {
            const free = m & ~activeBits[i];
            if (!free) return false;
            // On a byte with no active bits, compare the whole byte: on a dataless segment with
            // fullFill != 0, owning any bit of a previously-unowned byte flips its remaining bits
            // from fullFill to 0x00 (matching ETS's RelMemory(4)).
            return activeBits[i] === 0 ? trial[i] !== tpl[i] : ((trial[i] ^ tpl[i]) & free) !== 0;
          });
          if (differs) {
            if (opts.textRefusals === "skip") {
              hiddenRefused.add(refId);
              return;
            }
            throw hiddenRefusal(refId, `offset ${param.offset} of the parameter segment (LSM ${lsm})`, "it partially overlaps an active parameter on the same byte, and no ETS download shows whether ETS writes its uncovered bits at its default");
          }
          return;
        }
      }
    }
    let wrote: boolean;
    let writtenBits = type.sizeInBit;
    let rawWrittenLen: number | undefined;
    let before = Buffer.alloc(0);
    try {
      if (type.base === "RawData") {
        if (!rawDataAllowed) {
          throw new ProductError("PARAM_RAW_DATA_UNSUPPORTED", `TypeRawData parameter ${param.id} on ${family} LSM ${lsm}: no ETS download shows TypeRawData outside System B LSM 4`);
        }
        const raw = rawDataSegmentBytes(img.length, param.offset, param.bitOffset, type, v);
        rawWrittenLen = raw.length;
        writtenBits = raw.length * 8;
        before = Buffer.from(img.subarray(param.offset, param.offset + raw.length));
        raw.copy(img, param.offset);
        wrote = true;
      } else {
        if (sized && Number.isInteger(param.offset) && param.offset >= 0) {
          before = Buffer.from(img.subarray(param.offset, param.offset + byteWidth(type.sizeInBit, param.bitOffset)));
        }
        wrote = encode(img, param.offset, param.bitOffset, type, v);
      }
    } catch (e) {
      if (opts.textRefusals === "skip" && (isTextRefusal(e) || ((type.base === "Color" || type.base === "RawData" || CODEC_REFUSABLE_BASES.has(type.base)) && e instanceof ProductError))) {
        if (kind === "active" || isUnrepresentableLayout(type, param.bitOffset)) refused.add(refId);
        else hiddenRefused.add(refId);
        return;
      }
      throw e;
    }
    if (!wrote) {
      if (opts.textRefusals === "skip" && kind !== "active") hiddenRefused.add(refId);
      return;
    }
    if (contested && rawWrittenLen !== undefined) rawPlacements.push({ refId, paramId, offset: param.offset, len: rawWrittenLen });
    if (kind === "active") markOwned(activeBits, [], param.offset, param.bitOffset, writtenBits, seg.size, false);
    noteUnionWrite(unionWrites, treeOrder, contested, app, refId, paramId, before, img, param.offset, param.bitOffset ?? 0, writtenBits, `the parameter segment (LSM ${lsm})`);
    if (kind === "hidden" && calculated.has(refId) && calculated.get(refId) !== v) defaulted.add(refId);
    const verifiable = cfgParam?.access !== "None"; // Parameter/@Access="None" stays owned but unverified
    markOwned(owned, verify, param.offset, param.bitOffset, writtenBits, seg.size, verifiable);
    if (kind === "active" && !verifiable && cfgParam?.patchAlways) markOwned(markers, [], param.offset, param.bitOffset, writtenBits, seg.size, false);
    if (constants.has(param.id) && constantParams(app).get(param.id) === v) {
      markOwned(constant, [], param.offset, param.bitOffset, writtenBits, seg.size, false);
      placements.push({ paramRefId: refId, paramId: param.id, offset: param.offset, bitOffset: param.bitOffset ?? 0, sizeInBit: writtenBits });
    }
  };

  // The hidden parameters left at the template, each with the default ETS does not write (refuseStoredHidden).
  const leftOut: { param: Param; value: string | undefined }[] = [];
  // Under System B "Background" ETS leaves a hidden parameter at the template where the project stores another value for
  // it than the default, a union member and a plain one alike, shown with MinEtsVersion 4 (M-000C_A-1841-10-5CEF-O0064).
  // With another one a configuration that hides a default unlike the template and stores such a value is refused.
  const refuseStoredHidden = () => {
    const template = Buffer.alloc(seg.size);
    seg.data.copy(template);
    const free = (i: number) => ~(activeBits[i] | moduleRegionBits[i]) & 0xff;
    const bytes = (p: Param, v: string | undefined): Buffer | null => {
      const t = model.types.get(p.typeId);
      return t && (!Number.isFinite(t.sizeInBit) || t.sizeInBit <= 8 * MAX_INT_BYTES || t.base === "Text") ? withValue(template, p, t, v) : null;
    };
    const unlike = (b: Buffer | null, other: Buffer) => !b || b.some((x, i) => ((x ^ other[i]) & free(i)) !== 0);
    if (!leftOut.some(({ param, value }) => unlike(bytes(param, value), template))) return;
    for (const [id, stored] of calculated) {
      const p = INSTANCE.test(id) ? undefined : model.params.get(model.refs.get(id)?.paramId ?? "");
      if (!p || p.offset === undefined || shown.has(p.id) || app.params.get(p.id)?.patchAlways || model.segments.find((s) => s.id === p.codeSegment)?.lsm !== lsm) continue;
      const def = app.refs.get(id)?.value ?? p.value;
      if (stored === def) continue;
      const asStored = bytes(p, stored), asDefault = bytes(p, def);
      if (!unlike(asStored, template) || (asDefault && !unlike(asStored, asDefault))) continue;
      throw new ProductError("PARAM_HIDDEN_UNSUPPORTED", `the project stores ${stored} for parameter ${id} at offset ${p.offset} of the parameter segment (LSM ${lsm}), which this configuration does not show, and no ETS download shows what ETS writes for a hidden parameter with a stored value other than its default on ${family} with ${declared}; refusing rather than guessing`);
    }
  };

  for (const ref of model.refs.values()) {
    const param = model.params.get(ref.paramId);
    if (!param || param.offset === undefined) continue;
    const isModule = INSTANCE.test(ref.id);
    const refInst = isModule ? moduleInstanceForRef(app, ref.id, instances) : undefined;
    const isReachedModule = isModule && !!refInst && reachedInstIds.has(refInst.id);
    if (isModule && !isReachedModule && !active.has(ref.id)) continue;
    if (!param.codeSegment) {
      throw new ProductError("PARAM_CODE_SEGMENT_MISSING", `memory parameter ${param.id} (ref ${ref.id}) at offset ${param.offset} has no CodeSegment; refusing to assume LSM ${lsm}`);
    }
    if (model.segments.find((s) => s.id === param.codeSegment)?.lsm !== lsm) continue;
    const cfgParam = app.params.get(isModule ? ref.paramId.replace(INSTANCE, "") : ref.paramId);
    const cfgRef = app.refs.get(isModule ? ref.id.replace(INSTANCE, "") : ref.id);
    // An integer parameter wider than the integer codec (6 bytes) has no encoding Busforge knows;
    // it is never owned and the device byte is preserved. BinaryValue, Text, packed TypeTime,
    // Float, IPAddress, and TypeRawData all reach encode() so unproven widths or alignments refuse loudly.
    const wType = model.types.get(param.typeId);
    // Reserve activeBits for active parameters whose codec does not encode them (such as an unchanged
    // HSV TypeColor or a >6-byte integer) so an overlapping inactive default never overwrites their bytes.
    if (active.has(ref.id)) {
      const actBits = wType && wType.base !== "RawData" && Number.isFinite(wType.sizeInBit) && wType.sizeInBit > 0
        ? wType.sizeInBit
        : colorBits(app, param.typeId);
      if (actBits) markOwned(activeBits, [], param.offset, param.bitOffset, actBits, seg.size, false);
    }
    if (wType && (wType.base === "Number" || wType.base === "Value" || wType.base === "Other") && Number.isFinite(wType.sizeInBit) && byteWidth(wType.sizeInBit, param.bitOffset) > MAX_INT_BYTES) continue;
    // Value source / ownership, in priority order:
    //  - any active param: own immediately in pass 1, use its resolved value.
    //  - inactive non-union param (top-level outside module regions, or reached module-instance):
    //    deferred to pass 2 (after active bits are fixed) as hiddenParameterRule says. Where ETS
    //    writes its default, own it at its parameter (or BaseValue-resolved) default, not at a value
    //    the project still stores for it: the MDT IP Interface/Router's full download writes the
    //    defaults of inactive parameters the project holds other values for (private corpus
    //    captures/mdt-router-ets6log-fulldownload.txt, RelMemory(4) +122, +124, +231, +2692).
    //    Where ETS keeps the template: NOT owned. Parameter/@Access="None" defaults stay owned
    //    and written but excluded from `verify` (device-internal).
    //  - union member: active in pass 1, top-level idle DefaultUnionParameter below, module-instance
    //    unions stay unowned. Unreached module instances stay unowned.
    if (active.has(ref.id)) {
      const v = active.get(ref.id);
      // Keep active module-instance verify/markers consistent with absoluteSegmentTargets (unresolved
      // app.params lookup) so active module-instance Access="None" bytes stay verified and never drop
      // editable ParameterRef/@Access="ReadWrite" module params out of post-flash verify.
      if (v !== undefined) writeParam(ref.id, ref.paramId, param, isModule ? undefined : cfgParam, v, "active");
      continue;
    }
    const paramLen = paramByteSpan(param, wType);
    const modOverlap = isModule ? "none" : moduleRegionOverlap(param.offset, paramLen);
    if (cfgParam && !cfgParam.union && (isReachedModule || (!isModule && modOverlap !== "full")) && !shown.has(ref.paramId)) {
      const rule = hiddenRules.get(ref.paramId)!;
      if (rule === "template") {
        if (!isModule) leftOut.push({ param, value: param.value });
        continue;
      }
      // Lazy default resolution: defer hiddenParamDefault() until Pass 2 (after activeBits is complete)
      // so an inactive BaseValue parameter fully covered by an active parameter never throws
      // MODULE_ARG_UNRESOLVED, and read-back records hiddenRefused on unresolved args under any rule.
      // A LegacyPatchAlways one a calculation computed takes the computed value (bussard syn-param-calculation).
      const resolveValue = () =>
        !isModule && cfgParam.patchAlways && calc.computed.has(ref.id)
          ? calculated.get(ref.id)
          : hiddenParamDefault(app, ref.id, param, cfgParam, instances);
      if (!isModule && modOverlap === "partial") {
        unshown.push({
          refId: ref.id,
          param,
          type: wType,
          resolveValue,
          reason: "it partially overlaps a module region, and no ETS download shows whether ETS writes its bytes outside that region at its default",
          accessNone: isAccessNone(cfgParam, cfgRef),
          excludeMask: moduleRegionBits,
        });
      } else if (wType?.base === "RawData") {
        unshown.push({
          refId: ref.id,
          param,
          type: wType,
          resolveValue,
          reason: rule === "default" ? "no ETS download shows whether ETS writes a hidden raw-data parameter at its default" : rule.refuse,
          accessNone: isAccessNone(cfgParam, cfgRef),
        });
      } else if (isModule && app.types.get(param.typeId)?.kind === "TypeColor") {
        unshown.push({
          refId: ref.id,
          param,
          type: wType,
          resolveValue,
          reason: rule === "default" ? "no ETS download shows whether ETS writes a hidden module-instance colour parameter at its default" : rule.refuse,
          accessNone: isAccessNone(cfgParam, cfgRef),
        });
      } else if (rule === "default") {
        pendingHidden.push({ refId: ref.id, paramId: ref.paramId, param, cfgParam, resolveValue });
      } else {
        unshown.push({ refId: ref.id, param, type: wType, resolveValue, reason: rule.refuse, accessNone: isAccessNone(cfgParam, cfgRef) });
      }
      continue;
    }
    //  - a union with NO active member: ETS writes its user-facing DefaultUnionParameter member
    //    under System B without DownloadInvisibleParameters and with MinEtsVersion >= 5.0
    //    (GVS AMMA capture: every disabled channel's unions, byte for byte; M-0085_A-0033-22-81DC
    //    UP-124 where a user-facing ref sits alongside an Access="None" ref). Under System B
    //    DownloadInvisibleParameters="None" where every ref lies in a rejected branch, ETS keeps
    //    the template for both user-facing (M-0088_A-7315-11-401D-O0048 UP-60/UP-62) and
    //    Access="None" (M-0001_A-20DE/20DF, M-0004_A-7072, M-00A0_A-20DE/20DF) DefaultUnionParameter
    //    members. So it does where hiddenParameterRule says so under "Background" (user-facing: M-0085_A-002B-21-4744,
    //    M-0160_A-022B-10-BCA2-O0085). Every other combination (unrejected under "None" or "Background", what
    //    hiddenParameterRule refuses, MinEtsVersion < 5 without the option, LegacyPatchAlways, Access="None" or
    //    RawData outside rejected "None", non-System B) refuses
    //    where default and template differ. Module-instance unions stay unowned.
    if ((opts.ownIdleUnionDefaults || opts.textRefusals === "skip") && cfgParam?.unionDefault && cfgParam.unionId !== undefined && !isModule
      && !activeUnions.has(cfgParam.unionId) && modOverlap !== "full") {
      const unionAccessNone = cfgParam.access === "None" || !hasUserFacingRef.has(ref.paramId);
      const refAccessNone = app.refs.get(ref.id)?.access === "None";
      const defaultValue = app.refs.get(ref.id)?.value ?? param.value;
      const rule = hiddenRules.get(ref.paramId)!;
      const keepTemplate = family === "system-b" && rule === "template"
        && (app.downloadInvisibleParameters === "None" || (app.downloadInvisibleParameters === "Background" && built.rejectedRefs.has(ref.id) && !unionAccessNone));
      if (keepTemplate) leftOut.push({ param, value: defaultValue });
      const writeDefault = !unionAccessNone && !cfgParam.patchAlways && family === "system-b" && app.downloadInvisibleParameters === undefined && rule === "default";
      if (keepTemplate) {
        // Proven: ETS keeps the segment template unowned.
      } else if (modOverlap === "partial") {
        // Refuse if either the XML default or the stored/calculated value (which writeDefault would
        // write) differs from the template on bytes outside module regions.
        const pushPartial = (val: string | undefined) => unshown.push({
          refId: ref.id,
          param,
          type: wType,
          resolveValue: () => val,
          reason: "it partially overlaps a module region, and no ETS download shows whether ETS writes its bytes outside that region at its default",
          accessNone: isAccessNone(cfgParam, app.refs.get(ref.id)),
          excludeMask: moduleRegionBits,
        });
        pushPartial(defaultValue);
        if (writeDefault && !refAccessNone && calculated.has(ref.id) && calculated.get(ref.id) !== defaultValue) {
          pushPartial(calculated.get(ref.id));
        }
      } else if (wType?.base === "RawData") {
        // When the hidden rule itself is proven "default" on a mixed-access user-facing union, skip
        // sibling Access="None" refs just as pendingIdleUnion does; otherwise check every ref.
        if (!(writeDefault && refAccessNone)) {
          unshown.push({
            refId: ref.id,
            param,
            type: wType,
            resolveValue: () => defaultValue,
            reason: "no ETS download shows whether ETS writes a hidden raw-data union default",
            accessNone: isAccessNone(cfgParam, app.refs.get(ref.id)),
          });
        }
      } else if (writeDefault) {
        if (opts.ownIdleUnionDefaults && !refAccessNone) {
          const value = calculated.get(ref.id) ?? defaultValue;
          if (value !== undefined) pendingIdleUnion.push({ refId: ref.id, paramId: ref.paramId, param, cfgParam, value });
        }
      } else {
        let reason: string;
        if (unionAccessNone) {
          reason = family === "system-b" && app.downloadInvisibleParameters === "None"
            ? `no ETS download shows whether ETS writes a hidden Access="None" union default${cfgParam.patchAlways ? " with LegacyPatchAlways" : " outside a rejected branch"} on ${family} with ${declared}`
            : `no ETS download shows whether ETS writes a hidden Access="None"${cfgParam.patchAlways ? " LegacyPatchAlways" : ""} union default on ${family} with ${declared}`;
        } else if (cfgParam.patchAlways) {
          reason = `no ETS download shows whether ETS writes a hidden LegacyPatchAlways union default on ${family} with ${declared}`;
        } else if (typeof rule !== "string") {
          reason = rule.refuse;
        } else {
          reason = `no ETS download shows whether ETS writes a hidden union default on ${family} with ${declared}`;
        }
        unshown.push({
          refId: ref.id,
          param,
          type: model.types.get(param.typeId),
          resolveValue: () => defaultValue,
          reason,
          accessNone: isAccessNone(cfgParam, app.refs.get(ref.id)),
        });
      }
    }
  }
  // Two-pass order-independent conflict check across hidden defaults: resolve each default only
  // when not completely covered by activeBits, accumulate every bit each non-active-overlapping
  // hidden default would write, then reject every ref touching a bit where two defaults disagree
  // (refuse in write mode, record in hiddenRefused without owning any of its bits in read-back).
  const hiddenZero = new Uint8Array(seg.size);
  const hiddenOne = new Uint8Array(seg.size);
  const resolvedHidden: { h: PendingHidden; value: string; mask: { offset: number; bits: number[] } | null; partialActive: boolean }[] = [];
  for (const h of pendingHidden) {
    const type = model.types.get(h.param.typeId);
    const sized = !!type && Number.isFinite(type.sizeInBit) && type.sizeInBit > 0;
    const covBits = sized ? type.sizeInBit : colorBits(app, h.param.typeId);
    if (covBits !== undefined && bitOverlap(activeBits, h.param, covBits).kind === "full") continue;
    let value: string | undefined;
    try {
      value = h.resolveValue();
    } catch (e) {
      if (opts.textRefusals === "skip" && e instanceof ProductError && e.code === "MODULE_ARG_UNRESOLVED") {
        hiddenRefused.add(h.refId);
        continue;
      }
      throw e;
    }
    if (value === undefined) continue;
    let mask: { offset: number; bits: number[] } | null = null;
    let partialActive = false;
    const off = h.param.offset;
    if (sized && off !== undefined && Number.isInteger(off) && off >= 0) {
      const span = byteWidth(type.sizeInBit, h.param.bitOffset);
      if (off + span <= seg.size) {
        const bits = new Array<number>(span).fill(0);
        markOwned(bits, [], 0, h.param.bitOffset, type.sizeInBit, span, false);
        partialActive = bits.some((m, j) => (m & activeBits[off + j]) !== 0);
        if (!partialActive) {
          const scratch = Buffer.alloc(span);
          let ok = false;
          try { ok = encode(scratch, 0, h.param.bitOffset ?? 0, type, value); }
          catch (e) { if (!(e instanceof ProductError)) throw e; }
          if (ok) {
            for (let j = 0; j < span; j++) {
              const m = bits[j];
              if (!m) continue;
              hiddenOne[off + j] |= m & scratch[j];
              hiddenZero[off + j] |= m & ~scratch[j];
            }
            mask = { offset: off, bits };
          }
        }
      }
    }
    resolvedHidden.push({ h, value, mask, partialActive });
  }
  // Write all non-active-overlapping hidden defaults before evaluating partial-active-overlap
  // checks so ref declaration order never changes whether an uncovered bit agrees with img/tpl.
  const orderedHidden = [
    ...resolvedHidden.filter((e) => !e.partialActive),
    ...resolvedHidden.filter((e) => e.partialActive),
  ];
  for (const { h, value, mask } of orderedHidden) {
    if (mask && mask.bits.some((m, j) => (m & hiddenOne[mask.offset + j] & hiddenZero[mask.offset + j]) !== 0)) {
      if (opts.textRefusals === "skip") {
        hiddenRefused.add(h.refId);
        continue;
      }
      throw hiddenRefusal(h.refId, `offset ${h.param.offset} of the parameter segment (LSM ${lsm})`, "another hidden parameter's default on the same bits differs, and no ETS download shows which of them ETS writes");
    }
    writeParam(h.refId, h.paramId, h.param, h.cfgParam, value, "hidden");
  }
  for (const u of pendingIdleUnion) writeParam(u.refId, u.paramId, u.param, u.cfgParam, u.value, "idleUnion");
  // In a filled System B full download (`opts.fullFill` set), unowned bytes of a dataless segment stay at the
  // allocation fill rather than 0x00, so an unknown hidden parameter rule compares against that filled template
  // (while partially-owned bytes still keep zero in their unowned bits, matching ETS's RelMemory(4)). Partial
  // downloads, parameter flashes and structural flashes leave `opts.fullFill` unset and compare against `img`.
  if (unshown.length) {
    const template = opts.fullFill !== undefined ? fullDownloadParamImage(app, { lsm, bytes: img, owned }, opts.fullFill) : img;
    // Check user-facing hidden parameters before Access="None" ones so refusal messages stay on user-facing refs first.
    const ordered = [...unshown.filter((u) => !u.accessNone), ...unshown.filter((u) => u.accessNone)];
    for (const u of ordered) {
      if (!u.type) continue;
      const finite = Number.isFinite(u.type.sizeInBit);
      if (!finite && !UNSIZED_CODEC_BASES.has(u.type.base)) continue;
      const at = u.param.offset;
      let differs: boolean;
      const unrepresentable = CODEC_REFUSABLE_BASES.has(u.type.base) && isUnrepresentableLayout(u.type, u.param.bitOffset);
      const excluded = (i: number) => activeBits[i] | (u.excludeMask?.[i] ?? 0);
      const resolveUnshown = (): { ok: true; value: string | undefined } | { ok: false } => {
        try {
          return { ok: true, value: u.resolveValue() };
        } catch (e) {
          if (opts.textRefusals === "skip" && e instanceof ProductError && e.code === "MODULE_ARG_UNRESOLVED") {
            hiddenRefused.add(u.refId);
            return { ok: false };
          }
          throw e;
        }
      };
      if (u.type.base === "RawData") {
        const res = resolveUnshown();
        if (!res.ok) continue;
        let raw: Buffer | null = null;
        if (rawDataAllowed && at !== undefined && res.value !== undefined) {
          try { raw = rawDataSegmentBytes(img.length, at, u.param.bitOffset, u.type, res.value); }
          catch (e) { if (!(e instanceof ProductError)) throw e; }
        }
        const ov = raw ? bitOverlap(activeBits, u.param, raw.length * 8) : null;
        if (ov && !ov.mine.some((m, i) => (m & ~excluded(i)) !== 0)) continue;
        differs = !raw || at === undefined || !ov || ov.mine.some((m, i) => {
          const free = m & ~excluded(i);
          return free !== 0 && ((raw[i - at] ^ template[i]) & free) !== 0;
        });
      } else {
        const bits = finite && u.type.sizeInBit > 0 ? u.type.sizeInBit : colorBits(app, u.param.typeId);
        const ov = bits !== undefined ? bitOverlap(activeBits, u.param, bits) : null;
        if (ov && !ov.mine.some((m, i) => (m & ~excluded(i)) !== 0)) continue;
        const res = resolveUnshown();
        if (!res.ok) continue;
        const written = withValue(img, u.param, u.type, res.value);
        differs = !written || at === undefined || !ov || ov.mine.some((m, i) => {
          const excl = excluded(i);
          const free = m & ~excl;
          if (!free) return false;
          // On a byte with no excluded bits, compare the whole byte: on a dataless segment with
          // fullFill != 0, owning even 1 bit of an unowned byte flips its remaining bits from
          // fullFill to 0x00 (matching ETS's RelMemory(4)), so writing the default changes the byte.
          return excl === 0 ? written[i] !== template[i] : ((written[i] ^ template[i]) & free) !== 0;
        });
      }
      if (differs) {
        if (opts.textRefusals === "skip") {
          if (unrepresentable) refused.add(u.refId);
          else hiddenRefused.add(u.refId);
          continue;
        }
        throw hiddenRefusal(u.refId, `offset ${u.param.offset} of the parameter segment (LSM ${lsm})`, u.reason);
      }
    }
  }
  if (contested) {
    for (const [i, c] of contested.entries()) { owned[i] &= ~c; verify[i] &= ~c; markers[i] &= ~c; constant[i] &= ~c; }
    for (const rp of rawPlacements) {
      outer: for (let i = rp.offset; i < rp.offset + rp.len && i < contested.length; i++) {
        if (contested[i]) { refused.add(rp.refId); break; }
        // Exclude a raw-data ref from read-back whenever another active member of its union shares any of
        // its bytes (even if both agreed in the project, device bytes there cannot be unambiguously attributed).
        for (let b = 0; b < 8; b++) {
          const writes = unionWrites.get(i * 8 + b);
          if (writes && writes.some((w) => w.param !== rp.paramId)) { refused.add(rp.refId); break outer; }
        }
      }
    }
  }
  if (family === "system-b" && app.downloadInvisibleParameters === "Background" && form === "full" && minEtsMajor(app) !== 4) refuseStoredHidden();
  // ETS's download of changes writes the template where the configuration hides a parameter, union members included.
  const hidden = new Array<number>(seg.size).fill(0);
  if (family === "system-b" && app.downloadInvisibleParameters === "Background" && form === "changes" && !opts.textRefusals) {
    const hiddenVerify = new Array<number>(seg.size).fill(0);
    for (const [paramId, rule] of hiddenRules) {
      const p = model.params.get(paramId);
      if (rule !== "template" || !p || p.offset === undefined || model.segments.find((s) => s.id === p.codeSegment)?.lsm !== lsm) continue;
      const t = model.types.get(p.typeId);
      const bits = t && Number.isFinite(t.sizeInBit) && t.sizeInBit > 0 ? t.sizeInBit : colorBits(app, p.typeId);
      if (bits) markOwned(hidden, hiddenVerify, p.offset, p.bitOffset ?? 0, bits, seg.size, app.params.get(paramId)?.access !== "None");
    }
    for (let i = 0; i < seg.size; i++) {
      hidden[i] &= ~(owned[i] | activeBits[i]) & 0xff;
      owned[i] |= hidden[i];
      verify[i] |= hiddenVerify[i] & hidden[i];
    }
  }
  return { target: { lsm, size: seg.size, bytes: img, owned, verify, markers, constant, constants: placements, defaulted, refused, hiddenRefused, hidden }, taken };
}

// Merge a surgical relative target onto the live segment for a System B download: write
// ONLY owned bytes, carry every unowned byte over from the device read. Returns the full
// image to flash (the bytes a download may write or keep) and the count of
// bytes that differ from `current` (== owned bytes we are actually changing; 0 means a
// no-op reconfiguration). `current` is the device read, guaranteed `target.size` long.
// A byte differing only in constant bits (`target.constant`) goes into the image but is not counted.
export function mergeRelativeTarget(current: Buffer, target: RelativeSegmentTarget): { image: Buffer; diffBytes: number } {
  const image = Buffer.from(current);
  let diffBytes = 0;
  for (let i = 0; i < target.size; i++) {
    image[i] = mergeOwnedBits(current[i], target.bytes[i], target.owned[i]);
    if (((image[i] ^ current[i]) & ~target.constant[i]) !== 0) diffBytes++;
  }
  return { image, diffBytes };
}

// Verify a read-back against intended bytes, comparing ONLY the masked positions. This is
// THE owned-byte verify authority for both memory models: unmasked bytes are not under our
// authority (device-recomputed tables, unowned defaults), so a full-buffer equality check
// would report a correct flash as failed.
// `mask` is a bit mask per byte, or true/false for a whole byte.
export function verifyMaskedBytes(back: Buffer, want: Buffer, mask: ReadonlyArray<number | boolean>): boolean {
  if (back.length < mask.length) return false;
  for (let i = 0; i < mask.length; i++) {
    const m = mask[i] === true ? 0xff : mask[i] === false ? 0 : (mask[i] as number);
    if ((back[i] ^ want[i]) & m) return false;
  }
  return true;
}

// Bytes of a read-back that rest on the device's write confirmation alone: device addresses, in runs.
export interface ConfirmedOnlyRange { address: number; length: number }

// verifyMaskedBytes for a read-back taken at device address `at` after an operation that wrote with
// the confirmed extended write (`confirmed`: the chunks the device answered with return code 0, see
// KnxDevice.confirmedWrites). A byte that reads back otherwise than wanted is accepted on the
// confirmation alone, as ETS accepts it, only where the device does not give that byte back:
// - the device confirmed writing exactly the wanted value there in this operation;
// - it reads FF there, before the operation (`before`) and after it: what a device returns for a
//   byte it does not give back (MDT IP Interface/Router, its web interface password field). A byte
//   reading data, the old value of a lost or rejected write, is a mismatch;
// - and the read-back shows the operation landed: some other byte it changed and wrote reads back as
//   written. A device that lost or reverted the whole write shows none, and is not verified.
// Returns null where a byte differs that this does not cover, else the runs resting on the
// confirmation alone (empty when every byte reads back as wanted).
export function confirmedMatch(
  back: Buffer, want: Buffer, mask: ReadonlyArray<number | boolean>, at: number,
  confirmed: ReadonlyArray<{ address: number; bytes: Buffer }>, before: Buffer | null,
): ConfirmedOnlyRange[] | null {
  if (back.length < mask.length) return null;
  const wrote = new Map<number, number>();
  for (const c of confirmed) c.bytes.forEach((b, i) => wrote.set(c.address + i, b));
  const only: number[] = [];
  let landed = false;
  for (let i = 0; i < mask.length; i++) {
    const m = mask[i] === true ? 0xff : mask[i] === false ? 0 : (mask[i] as number);
    if (!m) continue;
    const w = wrote.get(at + i);
    if (!((back[i] ^ want[i]) & m)) {
      if (w !== undefined && before && before.length > i && ((before[i] ^ want[i]) & m)) landed = true;
      continue;
    }
    if (w === undefined || ((w ^ want[i]) & m) || !before || before.length <= i || back[i] !== 0xff || before[i] !== 0xff) return null;
    only.push(at + i);
  }
  if (only.length && !landed) return null;
  return addressRuns(only);
}

// Ascending device addresses as runs.
function addressRuns(addresses: number[]): ConfirmedOnlyRange[] {
  const runs: ConfirmedOnlyRange[] = [];
  for (const a of addresses) {
    const last = runs.at(-1);
    if (last && last.address + last.length === a) last.length++;
    else runs.push({ address: a, length: 1 });
  }
  return runs;
}

// The bytes mergeRelativeTarget counts as differing where the device reads FF, at device address `at`,
// in runs: what a device returns for a byte it does not give back (confirmedMatch). A read cannot tell
// such a byte from one that holds FF, so a dry run names them (FlashResult.readsFF) and a write of them
// shows which they are: where they read FF again afterwards, they rest on its write confirmation alone.
export function differingFF(current: Buffer, image: Buffer, target: RelativeSegmentTarget, at: number): ConfirmedOnlyRange[] {
  const ff: number[] = [];
  for (let i = 0; i < target.size; i++) if (current[i] === 0xff && ((image[i] ^ current[i]) & ~target.constant[i]) !== 0) ff.push(at + i);
  return addressRuns(ff);
}

// ETS's parameter download sends the bytes that differ from its record of the unit, the image of its last
// download; a parameter flash compares with its read of the unit instead, which stands for that record
// wherever the unit gives its bytes back. A byte it reads as FF says nothing there, so it is decided against
// the image of the programmed baseline (`base`, the parameters the device was last programmed with): where
// the target differs from the read at such a byte but not from the baseline (same owned bits, same bits),
// the project has not changed it since and the flash leaves it alone, as ETS's partial download leaves the
// MDT IP router's web interface password. `left`: those bytes as device addresses from `at`, in runs; the
// returned target no longer owns them and holds the unit's byte there, so no write, verify or count sees
// them. A unit that really holds FF there keeps it. A baseline of another size decides nothing.
export function leaveUnreadUnchanged(current: Buffer, target: RelativeSegmentTarget, base: RelativeSegmentTarget | null, at: number): { target: RelativeSegmentTarget; left: ConfirmedOnlyRange[] } {
  if (!base || base.size !== target.size) return { target, left: [] };
  const left: number[] = [];
  for (let i = 0; i < target.size; i++) {
    const m = target.owned[i];
    if (current[i] !== 0xff || m === 0 || base.owned[i] !== m) continue;
    if (((mergeOwnedBits(current[i], target.bytes[i], m) ^ current[i]) & ~target.constant[i]) === 0) continue;
    if (((target.bytes[i] ^ base.bytes[i]) & m) === 0) left.push(i);
  }
  if (!left.length) return { target, left: [] };
  const out = { ...target, bytes: Buffer.from(target.bytes), owned: [...target.owned], verify: [...target.verify] };
  for (const i of left) { out.bytes[i] = current[i]; out.owned[i] = 0; out.verify[i] = 0; }
  return { target: out, left: addressRuns(left.map((i) => at + i)) };
}

// Verify a relative flash: owned bytes minus Access="None" markers (the `verify` mask).
export function verifyRelativeOwned(back: Buffer, target: RelativeSegmentTarget): boolean {
  return verifyMaskedBytes(back, target.bytes, target.verify);
}

// A full download writes every byte of its image, so its read-back asserts every byte a
// verifiable parameter touches, the template bits beside it included, but not the bits of a
// download marker (`markers`, see RelativeSegmentTarget), which the device changes itself.
export function wholeBytes(verify: ReadonlyArray<number>, markers: ReadonlyArray<number> = []): number[] {
  return verify.map((m, i) => (m ? 0xff & ~((markers[i] ?? 0) & ~m) : 0));
}

// Which bytes of an absolute segment some parameter's memory location covers, every parameter of the
// segment whether active or not (union members and module-instance parameters included). Null when a
// parameter there has a type of no known width, so the bytes it covers cannot be told.
// `colorWidth`: count a TypeColor parameter in the RGB or the HSV space as three bytes, for the set of bytes
// a parameter download writes, where a colour keeps the device's own bits (the absolute image path encodes none).
export function parameterMemoryBytes(app: AppConfig, segId: string, size: number, opts: { moduleInstances?: ModuleInstance[]; colorWidth?: boolean } = {}): boolean[] | null {
  const model = toAppModel(app, { includeUnions: true, instances: opts.moduleInstances ?? [] });
  const covered = new Array<boolean>(size).fill(false);
  for (const p of model.params.values()) {
    if (p.codeSegment !== segId || p.offset === undefined) continue;
    const t = model.types.get(p.typeId);
    const bits = t && t.base !== "Color" && Number.isFinite(t.sizeInBit) && t.sizeInBit > 0 ? t.sizeInBit : opts.colorWidth ? colorBits(app, p.typeId) : undefined;
    if (!bits) return null;
    for (let b = 0; b < byteWidth(bits, p.bitOffset); b++) if (p.offset + b < size) covered[p.offset + b] = true;
  }
  return covered;
}
// A TypeColor declares no SizeInBit; its memory is three bytes in the RGB and the HSV space, the bytes
// ETS's image of the MDT BE-06001.02 parameter download lists for its RGBColor and HSV parameters. Other
// spaces have no width shown by a capture. The absolute image build encodes no colour, so a colour is never
// owned there.
export function colorBits(app: AppConfig, typeId: string): number | undefined {
  const t = app.types.get(typeId);
  return t?.kind === "TypeColor" && (t.colorSpace === "RGB" || t.colorSpace === "HSV") ? 24 : undefined;
}
// A TypeRawData declares MaxSize (maximum payload bytes), reserving 4 + MaxSize bytes in memory (4-byte
// big-endian length prefix + payload). Used conservatively for bit-overlap / constant-alone spans; actual
// ownership of an active value covers only the 4 + payload.length bytes written.
function rawBits(app: AppConfig, typeId: string): number | undefined {
  const t = app.types.get(typeId);
  return t?.kind === "TypeRawData" && validRawMaxSize(t.maxSize) ? (4 + t.maxSize) * 8 : undefined;
}

// The colour parameters with memory that a configuration activates, by ParameterRef id, with their values.
export function activeColorValues(app: AppConfig, values: Map<string, string>, instances: ModuleInstance[]): Map<string, string> {
  return colorReadings(app, values, instances)[0];
}
// The same, one map per reading of the configuration (readingsOf).
function colorReadings(app: AppConfig, values: Map<string, string>, instances: ModuleInstance[]): Map<string, string>[] {
  const model = toAppModel(app, { includeUnions: true, instances });
  return readingsOf(buildDeviceConfig(app, values, undefined, instances)).map((view) => {
    const out = new Map<string, string>();
    for (const [refId, v] of view.imageValues) {
      const ref = model.refs.get(refId);
      const p = ref ? model.params.get(ref.paramId) : undefined;
      if (p?.offset !== undefined && app.types.get(p.typeId)?.base === "Color") out.set(refId, v);
    }
    return out;
  });
}

// How ETS encodes a colour is shown for the RGB space on a relative segment (image.ts colorBytes): there
// the image path writes it, and `rgbWritten` says the operation's path is that one. Every other colour
// (another space, or any colour on an absolute segment, whose image path encodes none) has no encoding
// shown, and an operation that would have to write one refuses instead of leaving the device's bytes as
// they are and reporting the new colour programmed:
//  - a parameter or structural flash, when a colour in use differs from the configuration the device was
//    last programmed with, or comes into use (`base` given);
//  - a full download, and a parameter flash of a device never programmed from this project, for any colour
//    in use (`base` absent): it knows no configuration the device holds, and would leave there either the
//    segment's <Data> (a segment loaded afresh) or the unit's bytes (a segment written into the loaded
//    application), neither shown to be the colour.
export function refuseColorWrites(app: AppConfig, values: Map<string, string>, instances: ModuleInstance[], rgbWritten: boolean, base?: { values: Map<string, string>; instances: ModuleInstance[] }): void {
  const model = toAppModel(app, { includeUnions: true, instances });
  // Written by the relative image: an RGB colour in the parameter segment (LSM 4).
  const encoded = (ref: string) => {
    const p = model.params.get(model.refs.get(ref)?.paramId ?? "");
    return rgbWritten && !!p && model.types.get(p.typeId)?.base === "Color"
      && !!p.codeSegment && model.segments.find((s) => s.id === p.codeSegment)?.lsm === 4;
  };
  // A colour is unchanged only where every reading of the configuration the device holds has it.
  const before = base ? colorReadings(app, base.values, base.instances) : [];
  const written = [...new Set(colorReadings(app, values, instances).flatMap((now) => [...now]
    .filter(([ref, v]) => !encoded(ref) && (!base || before.some((b) => b.get(ref)?.toUpperCase() !== v.toUpperCase()))).map(([ref]) => ref)))];
  if (!written.length) return;
  const what = base
    ? `this flash writes the device's parameters, and ${written.length} colour parameter(s) among them changed or came into use (e.g. ${written[0]})`
    : `the configuration has ${written.length} colour parameter(s) in use (e.g. ${written[0]}), which a full download, or the flash of a device never programmed from this project, writes`;
  throw new ProductError("PARAM_COLOR_UNSUPPORTED",
    `${what}; no ETS download shows how a colour of this kind is encoded in this device's memory (only an RGB colour on a relative segment is shown), so Busforge cannot write it. Refusing rather than leaving the device's colour unchanged; apply the colour with ETS`);
}

// ETS computes the parameters of a <ParameterCalculation> once one it reads holds another value than its
// default: its LRTransformation sets the RParameters from the LParameters, its RLTransformation the
// LParameters from the RParameters; at the defaults every one keeps its value. The image builders above store
// the results of every calculation Busforge runs (applyCalculations, calculations.ts). An operation that writes a
// device's parameters refuses what that leaves open:
//  - a calculation it ran, where the configuration sets a result the user can edit to another value than the
//    script computes (ETS's RLTransformation would recompute the inputs from it), or where a result with memory that
//    no active branch places takes another value than its default (no ETS download shows whether ETS writes it;
//    the LegacyPatchAlways one on a relative segment is shown);
//  - every other calculation, where a parameter on one side takes another value than in the configuration the
//    device holds, and the other side reaches the image: a parameter with memory or in a property, or one a
//    <choose> tests or an <Assign> reads or sets, which decides what else is written. For a parameter or
//    structural flash that is the configuration the device was last programmed with (`base`); for a full
//    download, the System 1 download and the parameter flash of a device never programmed from this project
//    (`base` absent), the defaults.
// A parameter's value is that of its ref the configuration places, else one stored on any of its refs, in
// each module instance.
export function refuseCalculationWrites(app: AppConfig, values: Map<string, string>, instances: ModuleInstance[], base?: { values: Map<string, string>; instances: ModuleInstance[] }): void {
  if (!app.calculations.length) return;
  const refuse = (message: string): never => { throw new ProductError("PARAM_CALCULATION_UNSUPPORTED", `${message}; refusing rather than writing an image built from values nothing computed. Apply this change with ETS`); };
  const sameNow = sameParamValue(app, instances);
  const sameBeforeNow = sameParamValue(app, base?.instances ?? instances, instances);
  const applied = applyCalculations(app, values, instances);
  const computedRuns = applied.runs.filter((r) => r.state === "computed");
  if (computedRuns.length) {
    const view = buildDeviceConfig(app, applied.values, undefined, instances);
    const placed = new Map<string, string[]>(); // per instance and Parameter id: the refs the configuration places
    for (const r of view.imageValues.keys()) { const k = paramKey(app, r); if (k !== undefined) (placed.get(k) ?? placed.set(k, []).get(k)!).push(r); }
    // A result the user can edit: a ref of it the configuration places is neither read-only nor hidden.
    const editable = (key: string) => (placed.get(key) ?? []).some((r) => { const x = resolveParamRef(app, r)!; const access = x.ref.access ?? x.param?.access; return access !== "Read" && access !== "None"; });
    const stored = (v: Map<string, string>) => { const out = new Map<string, string>(); for (const [r, x] of v) { const k = paramKey(app, r); if (k !== undefined && !out.has(k)) out.set(k, x); } return out; };
    const storedNow = stored(values), storedBefore = base ? stored(base.values) : undefined;
    // The relative-segment image holds `value` for a result no active branch places: the LegacyPatchAlways case of
    // bussard's synthetic capture, where the builder writes the computed value.
    const imageHolds = (ref: string, value: string): boolean => {
      const { param } = resolveParamRef(app, ref)!;
      const seg = app.segments.find((g) => g.id === param!.codeSegment);
      if (!param!.patchAlways || !seg || param!.offset === undefined) return false;
      let target;
      // An image Busforge refuses to build for a hidden parameter holds nothing.
      try { target = buildRelativeSegmentTarget(app, values, seg.lsm, { moduleInstances: instances, ownIdleUnionDefaults: true }); }
      catch (e) { if (e instanceof ProductError && e.code === "PARAM_HIDDEN_UNSUPPORTED") return false; throw e; }
      const model = toAppModel(app, { includeUnions: true, instances });
      const p = model.params.get(param!.id), type = p && model.types.get(p.typeId);
      if (!target || !type || !target.owned[param!.offset]) return false;
      const expected = Buffer.from(target.bytes);
      encode(expected, param!.offset, param!.bitOffset ?? 0, type, value);
      return expected.equals(target.bytes);
    };
    for (const run of computedRuns) {
      // An input differs from the configuration the device was last programmed with: a result still stored from
      // before that change is the earlier computation's, which the script replaces.
      const inputChanged = !!storedBefore && run.inputs.some((r) => { const k = paramKey(app, r)!; return !sameBeforeNow(r, storedBefore.get(k) ?? null, storedNow.get(k) ?? null); });
      for (const [ref, value] of run.outputs) {
        const key = paramKey(app, ref)!;
        const set = storedNow.get(key);
        if (set !== undefined && !sameNow(ref, set, value) && editable(key)) {
          const stale = inputChanged && sameBeforeNow(ref, storedBefore!.get(key) ?? null, set);
          if (!stale) refuse(`parameter ${ref} is set to ${set} where the application's <ParameterCalculation> "${run.label}" computes ${value}, and ETS's RLTransformation would compute the calculation's inputs from it, which Busforge does not run`);
        }
        if (resolveParamRef(app, ref)!.param!.hasMemory && !placed.has(key) && !sameNow(ref, null, value) && !imageHolds(ref, value)) {
          refuse(`the application's <ParameterCalculation> "${run.label}" computes ${value} for parameter ${ref}, which no active branch places, and no ETS download shows whether ETS writes such a result`);
        }
      }
    }
  }
  // The parameters of the calculations Busforge ran in this configuration, unless another one it did not run reads
  // or sets them too.
  const notRun = new Map<string, CalculationRun>();
  for (const r of applied.runs) if (r.state !== "computed") for (const k of r.keys) if (!notRun.has(k)) notRun.set(k, r);
  // A calculation refused whatever the configuration is keyed by its Parameter ids alone (no instance).
  const bare = (key: string) => key.replace(/^_M-\d+_MI-\d+/, "");
  const covered = new Set(computedRuns.flatMap((r) => r.keys).filter((k) => !notRun.has(k) && !notRun.has(bare(k))));
  const paramOf = (refId: string | undefined) => (refId ? resolveParamRef(app, refId)?.param?.id : undefined);
  const steering = steeringParamIds(app);
  const reaches = (refs: string[]) => refs.some((r) => { const p = resolveParamRef(app, r)?.param; return !!p && (p.hasMemory || !!p.onProperty || steering.has(p.id)); });
  const feeding = new Map<string, string>(); // Parameter id -> name of a calculation that computes the image from it
  for (const c of app.calculations) {
    for (const [side, other] of [[c.lRefs, c.rRefs], [c.rRefs, c.lRefs]]) {
      if (!reaches(other)) continue;
      for (const id of side.map(paramOf)) if (id && !feeding.has(id)) feeding.set(id, c.name || c.id);
    }
  }
  if (!feeding.size) return;
  // Per module instance and Parameter id: the ref whose value counts and that value, one map per reading of the
  // configuration (readingsOf).
  const paramValues = (v: Map<string, string>, inst: ModuleInstance[]) => readingsOf(buildDeviceConfig(app, v, undefined, inst)).map((view) => {
    const out = new Map<string, { ref: string; value: string }>();
    const take = (entries: Iterable<[string, string]>) => {
      for (const [ref, value] of entries) {
        const id = paramOf(ref);
        const key = id && feeding.has(id) ? instanceMarker(ref) + id : undefined;
        if (key && !covered.has(key) && !out.has(key)) out.set(key, { ref, value });
      }
    };
    take(view.imageValues);
    take(v);
    return out;
  });
  // Both configurations as the builders write them, with the results Busforge computes: a result one calculation
  // computes can be the input of another that Busforge does not run.
  // Every reading of the configuration against every reading of the one the device holds.
  const befores = paramValues(base ? applyCalculations(app, base.values, base.instances).values : new Map(), base?.instances ?? instances);
  for (const now of paramValues(applied.values, instances)) for (const before of befores) for (const key of new Set([...now.keys(), ...before.keys()])) {
    const is = now.get(key), was = before.get(key);
    const ref = (is ?? was)!.ref;
    if (sameBeforeNow(ref, was?.value ?? null, is?.value ?? null)) continue;
    const run = notRun.get(key) ?? notRun.get(bare(key));
    const why = run?.state === "refused" ? `which Busforge cannot run as ETS does: ${run.reason}`
      : run ? "which ETS runs on a change of either side and Busforge only from inputs off their defaults"
      : "which Busforge does not run in a module instance the configuration does not place";
    refuse(`parameter ${ref} is ${is?.value ?? "at its default"} where ${base ? "the device was last programmed with" : "the defaults hold"} ${was?.value ?? "its default"}, and the application's <ParameterCalculation> "${run?.label ?? feeding.get(paramOf(ref)!)}" computes from it parameters that reach the device's image, ${why}`);
  }
}
