import { openCatalogArchive, type CatalogArchive } from "@busforge/project";
import { comObjectUniverse, MANUFACTURERS } from "@busforge/product";
import { ingestArchivePrograms, putCatalogProduct, getCatalogBaggage, pictureType, listCatalogProducts, backfillCatalogFromDevices } from "../db/catalog.ts";
import { loadCatalogApp } from "../deviceservice.ts";
import { baggageBudget } from "../db/baggage.ts";
import { json, err } from "../httputil.ts";
import { errorCode } from "../errors.ts";
import type { AppState } from "../app.ts";

// /api/catalog/...  -> browsable device catalog for placing into projects
export async function handle(req: Request, url: URL, seg: string[], state: AppState): Promise<Response | null> {
  if (seg[1] !== "catalog") return null;
  const { db } = state;

  // /api/catalog/apps/:appProgramId/comobjects  -> the application's COMPLETE
  // com-object universe (every ComObjectRef, ref overrides resolved), NOT gated by
  // parameter visibility: the link-mapping step of "replace device" must offer
  // objects that only become visible once channel parameters are set (GA-preserve
  // semantics). Cost note: this parses the stored application XML, which can be
  // huge (the OpenKNX RaumController is ~75 MB); loadCatalogApp caches recent parses
  // in a bounded LRU (AppCache), so repeated calls for the active program hit cache.
  if (seg.length === 5 && seg[2] === "apps" && seg[4] === "comobjects" && req.method === "GET") {
    const app = loadCatalogApp(state, decodeURIComponent(seg[3]));
    if (!app) return err("APP_PROGRAM_MISSING", "application program not in catalog", 404);
    return json(comObjectUniverse(app, url.searchParams.get("lang") ?? undefined));
  }

  // /api/catalog/apps/:appProgramId/pictures/:baggageId  -> the image a TypePicture parameter of the
  // program shows. Only image types are served, never sniffed, and a script in an SVG opened on its
  // own does not run (the CSP).
  if (seg.length === 6 && seg[2] === "apps" && seg[4] === "pictures" && req.method === "GET") {
    const file = getCatalogBaggage(db, decodeURIComponent(seg[3]), decodeURIComponent(seg[5]));
    if (!file) return err("PICTURE_MISSING", "the catalogue holds no such image for this application program", 404);
    const type = pictureType(file.name);
    if (!type) return err("PICTURE_TYPE_UNSUPPORTED", `the baggage file ${file.name} is not an image type Busforge shows`, 415);
    return new Response(new Uint8Array(file.data), { headers: { "content-type": type, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'; form-action 'none'; base-uri 'none'", "cache-control": "private, max-age=3600" } });
  }

  // /api/catalog/manufacturers  -> where each known manufacturer publishes its product data
  if (seg.length === 3 && seg[2] === "manufacturers" && req.method === "GET") return json(MANUFACTURERS);

  if (seg.length === 3 && seg[2] === "products" && req.method === "GET") {
    // Surface products from projects imported before the catalog table existed.
    backfillCatalogFromDevices(db);
    return json(listCatalogProducts(db));
  }
  // /api/catalog/import  -> ingest an official .knxprod product database into the
  // catalog (products + their application programs). No project is created; the
  // products are pinned so they persist independent of any project.
  if (seg.length === 3 && seg[2] === "import" && req.method === "POST") {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof Blob)) return err("FILE_MISSING", "missing file");
    const bytes = Buffer.from(await file.arrayBuffer());
    // A file that is no zip (a document that does not parse, or one that starts like a zip and is none:
    // the zip reader's INVALID_KNXPROJ) or a zip without manufacturer data is the realistic wrong-file case;
    // report it as "not a product database" rather than leaking the .knxproj-worded INVALID_KNXPROJ. An
    // encrypted zip is refused in the catalogue's words, since the catalogue import takes no password.
    // Every other refusal of a zip keeps its own code, and so does product data that describe a Hardware2Program twice.
    const zip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b; // "PK"
    let archive: CatalogArchive | null = null;
    try { archive = openCatalogArchive(bytes); } catch (e) {
      const code = errorCode(e);
      if (code === "PASSWORD_REQUIRED" || code === "ZIP_ENCRYPTION_UNSUPPORTED") return err("CATALOG_ENCRYPTED", "the product database is encrypted; Busforge does not read an encrypted one");
      if ((zip && code !== "INVALID_KNXPROJ") || code === "HARDWARE_PROGRAM_DUPLICATE" || code === "CATALOG_MULTI_APP_XML") throw e;
      archive = null;
    }
    if (!archive || archive.products.length === 0) return err("CATALOG_IMPORT_EMPTY", "no manufacturer products found in the archive");
    const presentPrograms = new Set(archive.products.map((p) => p.appProgramId).filter((pid) => archive!.hasAppProgram(pid)));
    // Only keep products whose application program is present, so every catalog
    // entry stays placeable, and the products that carry no application program.
    const placeable = archive.products.filter((p) => presentPrograms.has(p.appProgramId) || !p.hasApplication);
    const checkBudget = baggageBudget();
    try {
      db.transaction(() => {
        ingestArchivePrograms(db, archive!, presentPrograms, checkBudget);
        for (const p of placeable) putCatalogProduct(db, p, true);
      })();
    } catch (e) {
      // Lazy zip decompression surfaces corrupt program or picture streams inside the transaction
      // as INVALID_KNXPROJ; translate it here too so /api/catalog/import never leaks .knxproj wording.
      if (errorCode(e) === "INVALID_KNXPROJ") return err("CATALOG_IMPORT_EMPTY", "no manufacturer products found in the archive");
      throw e;
    }
    return json({ products: placeable.length, programs: presentPrograms.size }, 201);
  }
  return err("NOT_FOUND", "not found", 404);
}
