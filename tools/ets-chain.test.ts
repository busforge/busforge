import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { iaToNum } from "../packages/knx/src/index.ts";
import { buildDeviceConfig, parseAppConfig, ProductError, type FlashResult } from "../packages/product/src/index.ts";
import { downloadDeviceFull, flashDeviceParameters, flashDeviceStructure } from "../apps/server/src/deviceprofile.ts";
import { corpusPath } from "./corpus.ts";
import { corpusDescribe } from "./corpus-test.ts";
import { busforgeSessionIntoSim, etsOutcome, ROW_FILES, rowUnit, runState, simRefusals, type RowConfiguration, type RowSpec } from "./ets-sweep.ts";
import { catalogueUnit, isCatalogueUnit, unitAppXml } from "./sim-unit-catalogue.ts";

// ETS's downloads of one device one after the other into one simulated unit (tools/ets-driver.ts row --hold, step),
// and Busforge's of the same configurations into a fresh one: after every step both units hold the same bytes.
const APPLICATION = "M-000C_A-1841-10-5CEF-O0064";
const CHAIN = `captures/ets-chains/${APPLICATION}`;
// Each step with the write Busforge has for it: "structure" where the change alters the com-object table.
type Step = [step: string, write: "full" | "parameters" | "structure"];
const STEPS: Step[] = [
  ["1-full", "full"],
  ["2-toggle-lock-separate", "structure"], // function 1 toggles, the lock set per button: P-2002 to P-2004 shown
  ["3-lock-master", "parameters"],         // the lock by a master button: they are hidden (rejected)
  ["4-lock-separate", "parameters"],
  ["5-blind", "structure"],                // function 1 from toggle to blind
  ["6-toggle", "structure"],
  ["7-stored-shown", "structure"],         // LED behaviour 8 (a union member), cycle factor 50 (a plain parameter)
  ["8-stored-hidden", "structure"],        // both hidden, their values stored; the lock off
  ["9-stored-hidden-full", "full"],
];
// A second unit: the lock's kind back at its default and the lock off skip P-2002 to P-2004, whose choose nothing decides
// then, and the blind function takes bit 0x01 of byte 50, where dimming holds 0x09.
const DIMMING: Step[] = [["dimming-1-full", "full"], ["dimming-2-dimming-lock-separate", "structure"], ["dimming-3-blind-lock-off", "structure"]];
const PARAMETERS = 4;

corpusDescribe("a chain of ETS downloads into one simulated unit (System B, \"Background\", MinEtsVersion 4)", () => {
  const read = (step: string, file: string) => readFileSync(corpusPath(`${CHAIN}/${step}/${file}`));
  const confOf = (step: string) => JSON.parse(read(step, ROW_FILES.configuration).toString()) as RowConfiguration;
  const spec = JSON.parse(read("1-full", ROW_FILES.row).toString()) as RowSpec;
  const unitOf = () => rowUnit(CHAIN, corpusPath(`${CHAIN}/1-full`), APPLICATION, spec);
  const device = iaToNum(confOf("1-full").ia);
  // What ETS's steps left in the unit's memory after each of them.
  const etsMemory = (steps: Step[]) => {
    const held = new Map<number, number>();
    return steps.map(([step]) => {
      const run = runState(read(step, ROW_FILES.ets).toString(), "ETS", device, "MV-07B0");
      for (const [a, b] of run.memory) held.set(a, b);
      return { step, run, held: new Map(held) };
    });
  };

  test("ETS downloaded every step into the simulator alone, which refused nothing", () => {
    for (const [step, write] of [...STEPS, ...DIMMING]) {
      expect([step, etsOutcome(read(step, ROW_FILES.ets6log).toString("latin1"), confOf(step).ia, spec.simulator, write === "full" ? "Application" : "Partial")]).toEqual([step, { kind: "completed" }]);
      expect([step, simRefusals(read(step, ROW_FILES.etsSim).toString())]).toEqual([step, []]);
    }
  });

  test("ETS writes the template over a parameter its change hides, whatever the unit holds and the project stores", () => {
    const runs = [...etsMemory(STEPS), ...etsMemory(DIMMING)];
    const base = parseInt(runs[0].run.tableReferences.get(PARAMETERS)!, 16);
    const wrote = (step: string, offsets: number[]) => offsets.map((o) => runs.find((x) => x.step === step)!.run.memory.get(base + o));
    expect(wrote("2-toggle-lock-separate", [146, 147, 148])).toEqual([0x80, 0x80, 0x80]);
    expect(wrote("3-lock-master", [146, 147, 148])).toEqual([0, 0, 0]);
    // Toggle's event at 55 is no byte of the blind function's.
    expect([wrote("2-toggle-lock-separate", [55]), wrote("5-blind", [55])]).toEqual([[10], [0]]);
    // The LED behaviour (default 2, template 0, stored 8) and the factor (default and template 10, stored 50).
    const stored = new Map(confOf("9-stored-hidden-full").params);
    expect([stored.get(`${APPLICATION}_UP-122_R-124`), stored.get(`${APPLICATION}_P-1955_R-2016`)]).toEqual(["8", "50"]);
    expect([wrote("7-stored-shown", [45, 163]), wrote("8-stored-hidden", [45, 163]), wrote("9-stored-hidden-full", [45, 163])]).toEqual([[8, 50], [0, 10], [0, 10]]);
    expect(wrote("8-stored-hidden", [146, 147, 148])).toEqual([0, 0, 0]);
    // Skipped parameters, and the bits of a union member hidden beside the active one.
    const skips = buildDeviceConfig(parseAppConfig(unitAppXml(unitOf())), new Map(confOf("dimming-3-blind-lock-off").params), undefined, []);
    for (const ref of ["P-2002_R-2063", "P-2003_R-2064", "P-2004_R-2065"].map((x) => `${APPLICATION}_${x}`)) expect([ref, skips.untakenRefs.has(ref), skips.rejectedRefs.has(ref)]).toEqual([ref, true, false]);
    expect([wrote("dimming-2-dimming-lock-separate", [50, 146, 147, 148]), wrote("dimming-3-blind-lock-off", [50, 146, 147, 148])]).toEqual([[9, 0x80, 0x80, 0x80], [0, 0, 0, 0]]);
  });

  // Busforge's writes of the chain up to `until`, into one fresh unit.
  async function busforge(steps: Step[], memorylessKnown: boolean) {
    const unit = unitOf();
    if (!isCatalogueUnit(unit)) throw new Error("the chain's unit is a catalogue unit");
    const sim = catalogueUnit(unit).make();
    const appXml = unitAppXml(unit), app = parseAppConfig(appXml);
    let stamps: Extract<FlashResult, { kind: "flashed" }>["stamps"];
    const held = new Map<number, number>();
    const states: { step: string; result: FlashResult; held: Map<number, number> }[] = [];
    for (const [i, [step, write]] of steps.entries()) {
      const conf = confOf(step), base = i ? confOf(steps[i - 1][0]) : conf;
      const { value: result, capture } = await busforgeSessionIntoSim(sim, unit, (connection, dataDir): Promise<FlashResult> => {
        const common = { projectId: "chain", deviceId: "row", ia: conf.ia, app, appXml, dataDir, connection, params: new Map(conf.params), dryRun: false };
        const changes = { ...common, baseParams: new Map(base.params), stampRecord: stamps, memorylessKnown };
        if (write === "full") return downloadDeviceFull({ ...common, links: conf.links, comObjectOverrides: new Map() });
        if (write === "parameters") return flashDeviceParameters({ ...changes, neverProgrammed: false });
        return flashDeviceStructure({ ...changes, links: conf.links, comObjectOverrides: new Map(), comObjectOverrideBase: new Map() });
      }, () => true);
      if (result.kind === "flashed") stamps = result.stamps;
      for (const [a, b] of runState(capture, "Busforge", device, "MV-07B0").memory) held.set(a, b);
      states.push({ step, result, held: new Map(held) });
    }
    return { sim, states };
  }

  test.each([["lock and function", STEPS], ["dimming", DIMMING]] as const)("Busforge's full download, parameter flash and structural flash leave the bytes ETS leaves: %s", async (_, chain) => {
    const steps = [...chain];
    const { sim, states } = await busforge(steps, true);
    expect(sim.refusals).toEqual([]);
    const ets = etsMemory(steps);
    const bytes = (m: Map<number, number>) => [...m].sort(([a], [b]) => a - b).map(([a, b]) => `${a.toString(16)}=${b.toString(16)}`).join(" ");
    for (const [i, { step, result, held }] of states.entries()) {
      expect([step, result.kind, result.kind === "flashed" && result.verified]).toEqual([step, "flashed", true]);
      expect([step, bytes(held)]).toEqual([step, bytes(ets[i].held)]);
    }
  }, 300_000);

  test("Busforge refuses to overwrite hidden bytes where the project may not know what hides them", async () => {
    const refusal = await busforge(STEPS.slice(0, 3), false).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(ProductError);
    expect(refusal).toMatchObject({ code: "PARAM_HIDDEN_BYTES_UNKNOWN" });
  }, 120_000);
});
