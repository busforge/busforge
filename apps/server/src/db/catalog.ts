import type { Database } from "bun:sqlite";
import { appProgramName, type CatalogProduct, type ProgramArchive } from "@busforge/project";

// Catalog layer: manufacturer application programs, keyed by application-program
// id (a device's devices.app_program_id). Global and shared across projects; a
// re-import or a second project using the same product reuses the stored entry.
// We keep the decrypted XML and parse it at runtime, so the parser stays the
// single source of truth (see docs/storage-and-snapshots.md, milestone 1).

// Store an application program (idempotent: the XML for a given id is identical
// manufacturer data, so an existing row is left untouched).
export function putAppProgram(db: Database, id: string, xml: string): void {
  db.prepare("INSERT OR IGNORE INTO app_programs (id, xml) VALUES (?, ?)").run(id, xml);
}

// The stored application-program XML for an id, or null when not in the catalog.
export function getAppProgram(db: Database, id: string): string | null {
  const r = db.query("SELECT xml FROM app_programs WHERE id = ?").get(id) as { xml: string } | null;
  return r?.xml ?? null;
}

// Store the images a program's TypePicture parameters show (extractPictureBaggage), after the program
// itself. Idempotent like putAppProgram.
export function putCatalogBaggage(db: Database, appProgramId: string, files: Map<string, { name: string; data: Buffer }>): void {
  const ins = db.prepare("INSERT OR IGNORE INTO catalog_baggage (app_program_id, baggage_id, name, data) VALUES (?, ?, ?, ?)");
  for (const [id, f] of files) ins.run(appProgramId, id, f.name, f.data);
}

// Stream each referenced application program and its TypePicture baggage from an open archive into
// SQLite one program at a time, enforcing the shared embedded-file size budget as pictures arrive.
export function ingestArchivePrograms(
  db: Database,
  archive: ProgramArchive,
  programIds: Iterable<string>,
  checkBudget: (blobs: Iterable<{ name: string; bytes: number }>) => void,
): void {
  for (const pid of programIds) {
    const xml = archive.readAppProgram(pid);
    if (xml === undefined) continue;
    putAppProgram(db, pid, xml);
    const pics = archive.readPicturesFor(xml);
    if (pics.size > 0) {
      checkBudget([...pics.values()].map((f) => ({ name: f.name, bytes: f.data.length })));
      putCatalogBaggage(db, pid, pics);
    }
  }
}

// One stored baggage file of a program, or null.
export function getCatalogBaggage(db: Database, appProgramId: string, baggageId: string): { name: string; data: Buffer } | null {
  const r = db.query("SELECT name, data FROM catalog_baggage WHERE app_program_id = ? AND baggage_id = ?").get(appProgramId, baggageId) as { name: string; data: Uint8Array } | null;
  return r ? { name: r.name, data: Buffer.from(r.data) } : null;
}

// Every stored baggage file of a program, by baggage id.
export function listCatalogBaggage(db: Database, appProgramId: string): Map<string, { name: string; data: Buffer }> {
  const rows = db.query("SELECT baggage_id AS id, name, data FROM catalog_baggage WHERE app_program_id = ?").all(appProgramId) as { id: string; name: string; data: Uint8Array }[];
  return new Map(rows.map((r) => [r.id, { name: r.name, data: Buffer.from(r.data) }]));
}

// The image types the picture route serves, by file extension.
export const PICTURE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp", svg: "image/svg+xml" };
export const pictureType = (name: string): string | undefined => PICTURE_TYPES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];

// The file names of a program's stored baggage, by baggage id.
export function catalogBaggageNames(db: Database, appProgramId: string): Map<string, string> {
  return new Map((db.query("SELECT baggage_id AS id, name FROM catalog_baggage WHERE app_program_id = ?").all(appProgramId) as { id: string; name: string }[]).map((r) => [r.id, r.name]));
}

// The baggage ids of a program the catalogue holds a file for.
export function catalogBaggageIds(db: Database, appProgramId: string): Set<string> {
  return new Set((db.query("SELECT baggage_id AS id FROM catalog_baggage WHERE app_program_id = ?").all(appProgramId) as { id: string }[]).map((r) => r.id));
}

// Catalog product metadata (the browsable layer for placing devices). Idempotent:
// the first ingest of a (product, app program) wins; richer Hardware.xml data is
// not overwritten by a later minimal backfill. A PEI program any ingest shows is kept: a
// row that arrived without one (a backfill from devices) takes it from the next ingest that names it. `pin` marks an official-source
// (.knxprod) ingest: the row stays in the catalog independent of any project, and
// re-importing a product that arrived earlier via a project upgrades it to pinned.
export function putCatalogProduct(db: Database, p: CatalogProduct, pin = false): void {
  if (pin) {
    db.prepare(
      "INSERT INTO catalog_products (app_ref, product_ref, app_program_id, manufacturer, name, order_number, hw_version, has_application, pei_program, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT(app_ref, product_ref) DO UPDATE SET pinned = 1, pei_program = MAX(pei_program, excluded.pei_program)",
    ).run(p.appRef, p.productRef, p.appProgramId, p.manufacturer, p.name, p.orderNumber, p.hwVersion, p.hasApplication ? 1 : 0, p.peiProgram ? 1 : 0);
  } else {
    db.prepare(
      "INSERT INTO catalog_products (app_ref, product_ref, app_program_id, manufacturer, name, order_number, hw_version, has_application, pei_program) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(app_ref, product_ref) DO UPDATE SET pei_program = MAX(pei_program, excluded.pei_program)",
    ).run(p.appRef, p.productRef, p.appProgramId, p.manufacturer, p.name, p.orderNumber, p.hwVersion, p.hasApplication ? 1 : 0, p.peiProgram ? 1 : 0);
  }
}

const PRODUCT_COLUMNS = "app_ref AS appRef, product_ref AS productRef, app_program_id AS appProgramId, manufacturer, name, order_number AS orderNumber, hw_version AS hwVersion, has_application AS hasApplication, pei_program AS peiProgram";
const productOf = (r: Omit<CatalogProduct, "hasApplication" | "peiProgram"> & { hasApplication: number; peiProgram: number }): CatalogProduct => ({ ...r, hasApplication: r.hasApplication === 1, peiProgram: r.peiProgram === 1 });

// All placeable catalog products, ordered for the device picker.
export function listCatalogProducts(db: Database): CatalogProduct[] {
  return (db.query(`SELECT ${PRODUCT_COLUMNS} FROM catalog_products ORDER BY name, order_number`).all() as Parameters<typeof productOf>[0][]).map(productOf);
}

// One catalog product by its (appRef, productRef) key, or null.
export function getCatalogProduct(db: Database, appRef: string, productRef: string): CatalogProduct | null {
  const r = db.query(`SELECT ${PRODUCT_COLUMNS} FROM catalog_products WHERE app_ref = ? AND product_ref = ?`).get(appRef, productRef) as Parameters<typeof productOf>[0] | null;
  return r ? productOf(r) : null;
}

// Derive catalog products from device rows that have none, for projects whose Hardware.xml was
// not kept (a .busforge archive carries no catalog rows). Only the application program is at hand:
// the name is the manufacturer's name of that program (never a device's own name, which is the
// installer's), order number and hardware version are unknown. Only products whose application
// program is in the catalog are added, so every entry stays placeable, and products without an
// application program, which need none to be placed (they have no program to name them: the picker
// shows their product id). A PEI program a device's hardware carries goes along, also onto a row the catalogue
// already holds without it. Idempotent (only keys not yet in the catalog are added). Returns the number of rows added.
export function backfillCatalogFromDevices(db: Database): number {
  const stored = new Set((db.query("SELECT id FROM app_programs").all() as { id: string }[]).map((r) => r.id));
  const rows = db.query(
    "SELECT d.app_ref AS appRef, d.product_ref AS productRef, d.manufacturer, d.app_program_id AS appProgramId, MIN(d.has_application) AS hasApplication, MAX(d.pei_program) AS peiProgram FROM devices d LEFT JOIN catalog_products c ON c.app_ref = d.app_ref AND c.product_ref = d.product_ref WHERE c.app_ref IS NULL GROUP BY d.app_ref, d.product_ref, d.manufacturer, d.app_program_id",
  ).all() as { appRef: string; productRef: string; manufacturer: number; appProgramId: string; hasApplication: number; peiProgram: number }[];
  // One parse per program (several products can share one, and a program can be tens of MB). A program
  // whose XML does not parse names nothing here; the picker then shows the product id, and the list of
  // every other product stays available.
  const names = new Map<string, string>();
  const nameOf = (id: string) => {
    if (!names.has(id)) {
      let name = "";
      try { name = appProgramName(getAppProgram(db, id) ?? "", id); }
      catch (e) { console.error(`catalog: application program ${id} does not parse, listed without a name: ${(e as Error).message}`); }
      names.set(id, name);
    }
    return names.get(id)!;
  };
  let n = 0;
  db.transaction(() => {
    db.run("UPDATE catalog_products SET pei_program = 1 WHERE pei_program = 0 AND EXISTS (SELECT 1 FROM devices d WHERE d.app_ref = catalog_products.app_ref AND d.product_ref = catalog_products.product_ref AND d.pei_program = 1)");
    for (const r of rows) {
      if (r.hasApplication === 0) {
        n += db.prepare(
          "INSERT OR IGNORE INTO catalog_products (app_ref, product_ref, app_program_id, manufacturer, name, order_number, hw_version, has_application, pei_program) VALUES (?, ?, '', ?, '', '', '', 0, ?)",
        ).run(r.appRef, r.productRef, r.manufacturer, r.peiProgram).changes;
        continue;
      }
      // Devices of one product can name different programs: a row stored before the program was resolved
      // from the Hardware2Program holds the program its id names, which on two-program hardware is none.
      // Only a program the catalog holds makes the product placeable.
      const id = r.appProgramId;
      if (!stored.has(id)) continue;
      n += db.prepare(
        "INSERT OR IGNORE INTO catalog_products (app_ref, product_ref, app_program_id, manufacturer, name, order_number, hw_version, pei_program) VALUES (?, ?, ?, ?, ?, '', '', ?)",
      ).run(r.appRef, r.productRef, id, r.manufacturer, nameOf(id), r.peiProgram).changes;
    }
  })();
  return n;
}

// Drop catalog entries no longer referenced by any device (ref-counting GC, run
// after a project is deleted). The reference key is a device's app_program_id. Pinned catalog
// products (ingested from an official .knxprod) are independent GC roots, so their
// program and row survive even with no device using them. Returns the number of
// removed entries.
export function gcAppPrograms(db: Database): number {
  const live = new Set((db.query("SELECT DISTINCT app_program_id AS id FROM devices WHERE app_program_id != ''").all() as { id: string }[]).map((r) => r.id));
  for (const r of db.query("SELECT DISTINCT app_program_id AS id FROM catalog_products WHERE pinned = 1").all() as { id: string }[]) live.add(r.id);
  const ids = db.query("SELECT id FROM app_programs").all() as { id: string }[];
  const del = db.prepare("DELETE FROM app_programs WHERE id = ?");
  // A catalog product without its program XML is unplaceable, so drop those rows
  // alongside the program (keeps the "every catalog product is placeable" invariant).
  const delProd = db.prepare("DELETE FROM catalog_products WHERE app_program_id = ?");
  let n = 0;
  db.transaction(() => {
    for (const { id } of ids) if (!live.has(id)) { del.run(id); delProd.run(id); n++; }
    // A product without an application program has no program to collect: its row goes once no
    // device uses it, unless it was pinned.
    n += db.prepare("DELETE FROM catalog_products WHERE has_application = 0 AND pinned = 0 AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.app_ref = catalog_products.app_ref AND d.product_ref = catalog_products.product_ref)").run().changes;
  })();
  return n;
}
