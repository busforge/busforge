import { sameParamValue, type AppConfig, type ModuleInstance } from "./appconfig.ts";
import { toAppModel } from "./application.ts";
import { buildDeviceConfig, readingsOf } from "./config.ts";
import { paramKey } from "./calculations.ts";
import { ProductError } from "./errors.ts";

// How ETS encodes a TypeRawData parameter is shown on System B relative segments (LSM 4, image.ts
// rawDataBytes: 4-byte big-endian payload length followed by the decoded payload bytes), and
// `relativeWritten` says the operation's path is that one. Every other raw-data parameter (on an
// absolute segment / System 7 / System 1, or in another segment than LSM 4) has no encoding shown, so
// no image writes one: the segment's <Data> or the unit's bytes stay where it lies. A CustomerAdjustable
// TypeRawData parameter on a parameter or structural flash (`base` given) is also refused: no ETS
// parameter download shows whether ETS preserves or overwrites customer-adjusted device data there.
// An operation that writes a device's parameters therefore refuses where:
//  - a parameter or structural flash activates a CustomerAdjustable TypeRawData parameter (any value);
//  - a parameter or structural flash has an unencoded raw-data parameter with memory holding another
//    value than in the configuration the device was last programmed with (`base`), or than its default
//    where that configuration did not activate it, compared per parameter of each module instance
//    whichever of its ParameterRefs places it;
//  - a full download, and the System 1 download (`base` absent): an unencoded raw-data parameter away
//    from its default;
//  - the parameter flash of a device never programmed from this project (`base` "unknown"): any
//    unencoded raw-data parameter in use, as the flash keeps the bytes the device holds there, which
//    nothing has shown.
export function refuseRawDataWrites(
  app: AppConfig,
  values: Map<string, string>,
  instances: ModuleInstance[],
  relativeWritten: boolean,
  base?: { values: Map<string, string>; instances: ModuleInstance[] } | "unknown",
): void {
  if (![...app.types.values()].some((t) => t.kind === "TypeRawData")) return;
  const currentModel = toAppModel(app, { includeUnions: true, instances });
  // Written by the relative image: a TypeRawData parameter in no code segment or in the parameter segment (LSM 4).
  const encoded = (ref: string) => {
    const p = currentModel.params.get(currentModel.refs.get(ref)?.paramId ?? "");
    return relativeWritten && !!p && currentModel.types.get(p.typeId)?.base === "RawData"
      && (!p.codeSegment || currentModel.segments.find((s) => s.id === p.codeSegment)?.lsm === 4);
  };
  const isCustomerAdjustable = (ref: string) => {
    const bareRef = ref.replace(/_M-\d+_MI-\d+/, "");
    const paramId = currentModel.refs.get(ref)?.paramId?.replace(/_M-\d+_MI-\d+/, "");
    return !!(app.refs.get(bareRef)?.customerAdjustable || (paramId && app.params.get(paramId)?.customerAdjustable));
  };
  // One map per reading of the configuration (readingsOf).
  const rawValues = (vals: Map<string, string>, inst: ModuleInstance[]) => {
    const model = inst === instances ? currentModel : toAppModel(app, { includeUnions: true, instances: inst });
    return readingsOf(buildDeviceConfig(app, vals, undefined, inst)).map((view) => {
      const out = new Map<string, { ref: string; value: string }>();
      for (const [refId, value] of view.imageValues) {
        const ref = model.refs.get(refId);
        const p = ref ? model.params.get(ref.paramId) : undefined;
        const key = paramKey(app, refId);
        if (key !== undefined && p?.offset !== undefined && app.types.get(p.typeId)?.kind === "TypeRawData") out.set(key, { ref: refId, value });
      }
      return out;
    });
  };
  const same = sameParamValue(app, base && base !== "unknown" ? base.instances : instances, instances);
  const now = rawValues(values, instances).flatMap((m) => [...m]);
  if (base !== undefined) {
    const customerAdj = [...new Set(now.filter(([, { ref }]) => isCustomerAdjustable(ref)).map(([, { ref }]) => ref))];
    if (customerAdj.length) {
      throw new ProductError("PARAM_RAW_DATA_UNSUPPORTED",
        `this flash writes the device's parameters, and ${customerAdj.length} active CustomerAdjustable raw-data parameter(s) are in use (e.g. ${customerAdj[0]}); no ETS parameter download shows whether ETS preserves or overwrites customer-adjusted device data there, so refusing rather than wiping data held on the device; apply this change with ETS`);
    }
  }
  if (base === "unknown") {
    const unencoded = now.filter(([, { ref }]) => !encoded(ref));
    if (!unencoded.length) return;
    throw new ProductError("PARAM_RAW_DATA_UNSUPPORTED",
      `this flash writes the parameters of a device never programmed from this project, and ${unencoded.length} raw-data parameter(s) are in use (e.g. ${unencoded[0][1].ref}); no ETS download shows how a TypeRawData value is laid out in this device's memory (only relative segments on System B are shown), so the flash would keep the device's bytes there, which nothing has shown to hold the value. Refusing; apply the value with ETS`);
  }
  // A value is unchanged only where every reading of the configuration the device holds has it.
  const befores = base ? rawValues(base.values, base.instances) : [new Map<string, { ref: string; value: string }>()];
  const written = [...new Set(now.filter(([key, { ref, value }]) => !encoded(ref) && befores.some((before) => !same(ref, before.get(key)?.value ?? null, value))).map(([, { ref }]) => ref))];
  if (!written.length) return;
  const what = base
    ? `this flash writes the device's parameters, and ${written.length} raw-data parameter(s) among them changed (e.g. ${written[0]})`
    : `the configuration has ${written.length} raw-data parameter(s) away from their default (e.g. ${written[0]}), which a full download writes`;
  throw new ProductError("PARAM_RAW_DATA_UNSUPPORTED",
    `${what}; no ETS download shows how a TypeRawData value is laid out in this device's memory (only relative segments on System B are shown), so Busforge cannot write it. Refusing rather than leaving the device's bytes as they are; apply the value with ETS`);
}
