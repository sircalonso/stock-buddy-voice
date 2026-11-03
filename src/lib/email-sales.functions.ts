import { createServerFn } from "@tanstack/react-start";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { matchProductsInText, detectPlatform } from "./email-sales";

const GMAIL = "https://connector-gateway.lovable.dev/google_mail/gmail/v1";
const QUERY =
  '((from:vinted.es subject:"Has vendido") OR (from:info@wallapop.com subject:"Has hecho una venta")) newer_than:14d';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

async function gmail(path: string) {
  const lovableKey = process.env["LOVABLE_API_KEY"];
  const key = process.env["GOOGLE_MAIL_API_KEY"];
  if (!lovableKey || !key) throw new Error("Falta la conexión con Gmail");
  const res = await fetch(`${GMAIL}${path}`, {
    headers: { Authorization: `Bearer ${lovableKey}`, "X-Connection-Api-Key": key },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`[gmail] ${res.status} ${body}`);
    throw new Error(`Gmail falló (${res.status})`);
  }
  return res.json() as Promise<Record<string, unknown>>;
}

type Msg = { id: string; snippet?: string; payload?: { headers?: { name: string; value: string }[] } };

export const importEmailSales = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const db = context.supabase as unknown as SupabaseClient;
    const userId = context.userId;

    const list = (await gmail(
      `/users/me/messages?maxResults=30&q=${encodeURIComponent(QUERY)}`,
    )) as { messages?: { id: string }[] };
    const ids = (list.messages ?? []).map((m) => m.id);
    if (ids.length === 0) return { applied: [] as string[], unmatched: [] as string[] };

    const { data: seenRows, error: seenErr } = await db
      .from("email_sales")
      .select("message_id")
      .eq("user_id", userId);
    if (seenErr) throw seenErr;
    const firstRun = (seenRows ?? []).length === 0;
    const seen = new Set((seenRows ?? []).map((r: { message_id: string }) => r.message_id));
    const fresh = ids.filter((id) => !seen.has(id));
    if (fresh.length === 0) return { applied: [], unmatched: [] };

    // Primera vez: las ventas antiguas ya las apuntaste tú, solo se marcan como leídas.
    if (firstRun) {
      await db.from("email_sales").insert(
        fresh.map((id) => ({ user_id: userId, message_id: id, platform: "previo" })),
      );
      return { applied: [], unmatched: [] };
    }

    const { data: products, error: pErr } = await db
      .from("products")
      .select("id,name,quantity")
      .eq("user_id", userId);
    if (pErr) throw pErr;
    const stock = (products ?? []) as { id: string; name: string; quantity: number }[];

    const applied: string[] = [];
    const unmatched: string[] = [];

    for (const id of fresh.reverse()) {
      const msg = (await gmail(
        `/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
      )) as Msg;
      const from = msg.payload?.headers?.find((h) => h.name === "From")?.value ?? "";
      const platform = detectPlatform(from);
      const snippet = msg.snippet ?? "";
      const matches = platform ? matchProductsInText(snippet, stock) : [];

      if (!platform || matches.length === 0) {
        await db.from("email_sales").insert({
          user_id: userId,
          message_id: id,
          platform: platform ?? "desconocido",
          snippet,
        });
        unmatched.push(snippet.slice(0, 120));
        continue;
      }

      for (const product of matches) {
        const quantity = Math.max(0, product.quantity - 1);
        await db.from("products").update({ quantity }).eq("id", product.id);
        await db.from("sales").insert({ user_id: userId, product_id: product.id, platform, quantity: 1 });
        await db.from("alerts").insert({
          user_id: userId,
          product_id: product.id,
          product_name: product.name,
          kind: "republish",
          due_at: new Date(Date.now() + WEEK_MS).toISOString(),
          message: `Ha pasado una semana desde que vendiste "${product.name}". Vuelve a publicarlo.`,
        });
        if (quantity === 0) {
          await db.from("alerts").insert({
            user_id: userId,
            product_id: product.id,
            product_name: product.name,
            kind: "delete",
            due_at: new Date().toISOString(),
            message: `Te has quedado sin "${product.name}". Bórralo de Wallapop y de Vinted.`,
          });
        }
        product.quantity = quantity;
        applied.push(`${product.name} (${platform === "vinted" ? "Vinted" : "Wallapop"})`);
      }
      await db.from("email_sales").insert({
        user_id: userId,
        message_id: id,
        platform,
        product_id: matches[0]!.id,
        product_name: matches.map((m) => m.name).join(" + "),
        snippet,
      });
    }

    return { applied, unmatched };
  });
