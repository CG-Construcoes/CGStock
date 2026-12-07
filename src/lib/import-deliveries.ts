import { db } from "./db"
import { roundQty } from "./import-parser"

/** Opção da importação: descontar Entregas Rápidas a partir de `since` (YYYY-MM-DD; vazio = desde o início). */
export type ImportDeliveriesOption = { deduct: boolean; since: string }

const brDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" })

export function normalizeSince(value: unknown): string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : ""
}

/** Padrão: entregas feitas a partir da última importação concluída do almoxarifado. */
export async function defaultDeliveriesSince(warehouseId: string): Promise<string> {
  const last = await db.importBatch.findFirst({
    where: { warehouseId, status: "COMPLETED" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  })
  return last ? brDay.format(last.createdAt) : ""
}

/** Total entregue por Entrega Rápida, por código de produto, neste almoxarifado. */
export async function quickIssueTotalsByCode(warehouseId: string, codes: string[], option: ImportDeliveriesOption) {
  const totals = new Map<string, number>()
  if (!option.deduct || codes.length === 0) return totals
  const since = normalizeSince(option.since)
  const movements = await db.stockMovement.findMany({
    where: {
      warehouseId,
      referenceType: "QUICK_ISSUE",
      type: "EXIT",
      product: { code: { in: codes } },
      ...(since ? { createdAt: { gte: new Date(`${since}T00:00:00-03:00`) } } : {}),
    },
    select: { quantity: true, product: { select: { code: true } } },
  })
  for (const m of movements) {
    totals.set(m.product.code, roundQty((totals.get(m.product.code) ?? 0) + Math.abs(Number(m.quantity))))
  }
  return totals
}
