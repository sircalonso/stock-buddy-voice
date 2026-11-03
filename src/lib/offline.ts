import { supabase } from "@/integrations/supabase/client";

/** Cambio pendiente de enviar cuando vuelva internet. */
export type Op = {
  table: "products" | "sales" | "alerts" | "fba_reservations";
  kind: "insert" | "update" | "delete";
  values?: Record<string, unknown> | Record<string, unknown>[];
  id?: string;
};

const OUTBOX_KEY = "stock-pendientes";
const PRODUCTS_KEY = "stock-productos";

export function isOnline() {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

function read<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* almacenamiento lleno */
  }
}

export const readProductsCache = <T>() => read<T[] | undefined>(PRODUCTS_KEY, undefined);
export const writeProductsCache = (rows: unknown[]) => write(PRODUCTS_KEY, rows);

export const readOutbox = () => read<Op[]>(OUTBOX_KEY, []);
const writeOutbox = (ops: Op[]) => write(OUTBOX_KEY, ops);

function isNetworkError(message: string | undefined) {
  return !!message && /fetch|network|load failed|timeout/i.test(message);
}

async function exec(op: Op) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const table = supabase.from(op.table) as any;
  let res: { error: { message: string } | null };
  if (op.kind === "insert") res = await table.insert(op.values);
  else if (op.kind === "update") res = await table.update(op.values).eq("id", op.id);
  else res = await table.delete().eq("id", op.id);
  if (res.error) throw new Error(res.error.message);
}

/** Guarda el cambio en la nube, o lo apunta en el móvil si no hay conexión. */
export async function db(op: Op): Promise<"done" | "queued"> {
  if (!isOnline()) {
    writeOutbox([...readOutbox(), op]);
    return "queued";
  }
  try {
    await exec(op);
    return "done";
  } catch (err) {
    if (isNetworkError((err as Error).message)) {
      writeOutbox([...readOutbox(), op]);
      return "queued";
    }
    throw err;
  }
}

let flushing: Promise<number> | null = null;

/** Envía en orden los cambios hechos sin conexión. Devuelve cuántos se enviaron. */
export function flushOutbox(): Promise<number> {
  if (flushing) return flushing;
  flushing = (async () => {
    let sent = 0;
    let ops = readOutbox();
    while (ops.length > 0 && isOnline()) {
      try {
        await exec(ops[0]!);
      } catch (err) {
        if (isNetworkError((err as Error).message)) break;
        console.error("Cambio descartado al sincronizar", ops[0], err);
      }
      ops = ops.slice(1);
      writeOutbox(ops);
      sent++;
    }
    return sent;
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}
