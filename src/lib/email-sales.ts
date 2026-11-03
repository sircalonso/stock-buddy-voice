export function normalizeText(value: string) {
  return value
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function detectPlatform(from: string): "wallapop" | "vinted" | null {
  const f = from.toLowerCase();
  if (f.includes("vinted")) return "vinted";
  if (f.includes("wallapop")) return "wallapop";
  return null;
}

/** Busca qué productos del stock aparecen en el texto del correo de venta. */
export function matchProductsInText<T extends { name: string; quantity: number }>(
  snippet: string,
  products: T[],
): T[] {
  const lower = normalizeText(snippet);
  const idx = lower.indexOf("comprado");
  const text = ` ${idx >= 0 ? lower.slice(idx + 8) : lower} `;
  const hits = products.filter((p) => {
    const n = normalizeText(p.name);
    return n.length >= 4 && p.quantity > 0 && text.includes(` ${n} `);
  });
  // Si un nombre está contenido en otro más largo, nos quedamos con el largo.
  return hits.filter(
    (p) =>
      !hits.some(
        (o) => o !== p && normalizeText(o.name).length > normalizeText(p.name).length &&
          normalizeText(o.name).includes(normalizeText(p.name)),
      ),
  );
}
