import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

const GATEWAY = "https://connector-gateway.lovable.dev/google_sheets/v4";
const SPREADSHEET_ID = "1odIesSnlh16zP035ddzpdn8xAoONderyAcwQlQtAziI";
const STOCK_TAB = "App Stock";
const MOVES_TAB = "App Movimientos";
const FBA_TAB = "App Reservado FBA";


function headers() {
  const lovableKey = process.env["LOVABLE_API_KEY"];
  const connectionKey = process.env["GOOGLE_SHEETS_API_KEY"];
  if (!lovableKey || !connectionKey) throw new Error("Falta la conexión con Google Sheets");
  return {
    Authorization: `Bearer ${lovableKey}`,
    "X-Connection-Api-Key": connectionKey,
    "Content-Type": "application/json",
  };
}

async function sheetsFetch(path: string, init?: RequestInit) {
  const res = await fetch(`${GATEWAY}${path}`, { ...init, headers: headers() });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`[sheets] ${res.status} ${body}`);
    throw new Error(`Google Sheets falló (${res.status}) ${body.slice(0, 200)}`);
  }
  return res.json() as Promise<Record<string, unknown>>;
}

async function ensureTabs() {
  const meta = (await sheetsFetch(
    `/spreadsheets/${SPREADSHEET_ID}?fields=sheets.properties.title`,
  )) as { sheets?: Array<{ properties?: { title?: string } }> };
  const titles = new Set((meta.sheets ?? []).map((s) => s.properties?.title));
  const missing = [STOCK_TAB, MOVES_TAB, FBA_TAB].filter((t) => !titles.has(t));

  if (missing.length === 0) return;
  await sheetsFetch(`/spreadsheets/${SPREADSHEET_ID}:batchUpdate`, {
    method: "POST",
    body: JSON.stringify({
      requests: missing.map((title) => ({ addSheet: { properties: { title } } })),
    }),
  });
}

async function writeTab(tab: string, values: (string | number)[][]) {
  await sheetsFetch(
    `/spreadsheets/${SPREADSHEET_ID}/values/${encodeURIComponent(tab)}!A1:Z10000:clear`,
    { method: "POST", body: "{}" },
  );
  await sheetsFetch(
    `/spreadsheets/${SPREADSHEET_ID}/values/${encodeURIComponent(tab)}!A1?valueInputOption=USER_ENTERED`,
    { method: "PUT", body: JSON.stringify({ values }) },
  );
}

async function readTab(tab: string): Promise<(string | number)[][]> {
  const data = (await sheetsFetch(
    `/spreadsheets/${SPREADSHEET_ID}/values/${encodeURIComponent(tab)}!A2:D5000?valueRenderOption=UNFORMATTED_VALUE`,
  )) as { values?: (string | number)[][] };
  return data.values ?? [];
}

const PLATFORM_LABEL: Record<string, string> = {
  wallapop: "Wallapop",
  vinted: "Vinted",
  almacen: "Almacén",
  fba: "Enviado a FBA",
};


function fmt(iso: string) {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const syncSheet = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase } = context;

    const [

      { data: products, error: pErr },
      { data: sales, error: sErr },
      { data: reserved, error: rErr },
    ] = await Promise.all([
      supabase.from("products").select("name,quantity,price,updated_at").order("name"),
      supabase
        .from("sales")
        .select("platform,quantity,sold_at,products(name)")
        .order("sold_at", { ascending: false })
        .limit(2000),
      supabase
        .from("fba_reservations")
        .select("product_name,quantity,created_at")
        .order("product_name"),
    ]);
    if (pErr) throw pErr;
    if (sErr) throw sErr;
    if (rErr) throw rErr;


    await ensureTabs();

    const stockRows: (string | number)[][] = [
      ["Producto", "Cantidad", "Precio", "Actualizado"],
      ...(products ?? []).map((p) => [
        p.name,
        p.quantity,
        p.price ?? "",
        fmt(p.updated_at),
      ]),
    ];

    const moveRows: (string | number)[][] = [
      ["Fecha", "Producto", "Destino", "Cantidad"],
      ...(sales ?? []).map((s) => {
        const rel = s.products as unknown as { name?: string } | { name?: string }[] | null;
        const name = Array.isArray(rel) ? (rel[0]?.name ?? "") : (rel?.name ?? "");
        return [fmt(s.sold_at), name, PLATFORM_LABEL[s.platform] ?? s.platform, s.quantity];
      }),
    ];

    const reservedRows: (string | number)[][] = [
      ["Producto", "Unidades reservadas", "Añadido"],
      ...(reserved ?? []).map((r) => [r.product_name, r.quantity, fmt(r.created_at)]),
    ];

    await writeTab(STOCK_TAB, stockRows);
    await writeTab(MOVES_TAB, moveRows);
    await writeTab(FBA_TAB, reservedRows);

    return {
      products: (products ?? []).length,
      moves: (sales ?? []).length,
      reserved: (reserved ?? []).length,
    };
  });

export const pullFromSheet = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabase, userId } = context;

    let rows: (string | number)[][] = [];
    try {
      rows = await readTab(STOCK_TAB);
    } catch (err) {
      console.warn("[sheets] No se pudo leer la hoja:", err);
      return { updated: 0, inserted: 0 };
    }

    if (!rows || rows.length === 0) return { updated: 0, inserted: 0 };

    const { data: dbProducts, error } = await supabase
      .from("products")
      .select("id,name,quantity,price");
    if (error) throw error;

    const normalize = (v: string) =>
      v
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim();

    const byName = new Map((dbProducts ?? []).map((p) => [normalize(p.name), p]));

    let updated = 0;
    let inserted = 0;

    for (const row of rows) {
      if (!row || !row[0]) continue;
      const rawName = String(row[0]).trim();
      if (!rawName) continue;

      // Columna B: Cantidad
      const rawQty = row[1] != null ? Number(String(row[1]).replace(/[^\d-]/g, "")) : 0;
      const quantity = Number.isFinite(rawQty) ? Math.max(0, Math.round(rawQty)) : 0;

      // Columna C: Precio (respeta decimales con coma o punto)
      let price: number | null = null;
      if (row[2] != null && String(row[2]).trim() !== "") {
        if (typeof row[2] === "number") {
          price = Math.round(row[2] * 100) / 100;
        } else {
          const cleanPrice = String(row[2]).replace(/[^\d.,-]/g, "").replace(",", ".");
          const numPrice = Number(cleanPrice);
          if (Number.isFinite(numPrice)) {
            price = Math.round(numPrice * 100) / 100;
          }
        }
      }

      const existing = byName.get(normalize(rawName));
      if (existing) {
        const qtyDiff = existing.quantity !== quantity;
        const currentPrice = existing.price != null ? Number(existing.price) : null;
        const priceDiff = currentPrice !== price;

        if (qtyDiff || priceDiff) {
          await supabase
            .from("products")
            .update({ quantity, price, updated_at: new Date().toISOString() })
            .eq("id", existing.id);
          updated++;
        }
      } else {
        await supabase.from("products").insert({
          user_id: userId,
          name: rawName,
          quantity,
          price,
        });
        inserted++;
      }
    }

    return { updated, inserted };
  });

