import { db } from "@/lib/db"
import { warehouseScopeIds } from "@/lib/dal"
import { notFound } from "next/navigation"
import { requirePermissionPage } from "@/lib/permissions"
import { PreviewClient } from "./preview-client"
import { importTargetAfterDeliveries, pickPrimaryProduct, roundQty } from "@/lib/import-parser"
import { defaultDeliveriesSince, normalizeSince, quickIssueTotalsByCode } from "@/lib/import-deliveries"

export const metadata = {
  title: "Preview de Importação | CGStock",
}

export default async function ImportPreviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ entregas?: string; desde?: string }>
}) {
  await requirePermissionPage('CONFIG_MANAGE')
  const resolvedParams = await params
  const query = await searchParams

  const scope = await warehouseScopeIds()
  const batch = await db.importBatch.findFirst({
    where: { id: resolvedParams.id, warehouseId: { in: scope ?? undefined } },
    include: {
      warehouse: true,
      rows: true,
      createdBy: true
    }
  })

  if (!batch) notFound()

  const productCodes = Array.from(
    new Set(batch.rows.map((r) => r.productCode).filter(Boolean))
  )

  const existingProducts = batch.warehouseId && productCodes.length > 0
    ? await db.product.findMany({
        where: {
          code: { in: productCodes },
          OR: [
            { stocks: { some: { warehouseId: batch.warehouseId } } },
            { defaultLocation: { warehouseId: batch.warehouseId } },
          ],
        },
        select: {
          code: true,
          name: true,
          averageCost: true,
          createdAt: true,
          stocks: {
            where: { warehouseId: batch.warehouseId },
            select: { quantity: true },
          },
        },
      })
    : []

  // Mesma regra da execução: cadastros duplicados do mesmo código somam um só saldo
  const groups = new Map<string, typeof existingProducts>()
  for (const p of existingProducts) groups.set(p.code, [...(groups.get(p.code) ?? []), p])
  const stockByCode = new Map<string, { qty: number; name: string; averageCost: number | null; duplicates: number }>()
  for (const [code, group] of groups) {
    const qty = roundQty(group.reduce((sum, p) => sum + p.stocks.reduce((s, st) => s + Number(st.quantity), 0), 0))
    const primary = pickPrimaryProduct(group)
    stockByCode.set(code, { qty, name: primary.name, averageCost: primary.averageCost != null ? Number(primary.averageCost) : null, duplicates: group.length })
  }

  // Opcional: descontar Entregas Rápidas que a planilha ainda não conhece. Desligado por padrão —
  // quando as saídas já foram lançadas no Informakon, descontar contaria a entrega duas vezes.
  const defaultSince = batch.warehouseId ? await defaultDeliveriesSince(batch.warehouseId) : ""
  const deliveries = {
    deduct: query.entregas === "1",
    since: query.desde === undefined ? defaultSince : normalizeSince(query.desde),
    defaultSince,
  }
  const deliveredByCode = batch.warehouseId
    ? await quickIssueTotalsByCode(batch.warehouseId, productCodes, deliveries)
    : new Map<string, number>()

  const serializedBatch = {
    ...batch,
    rows: batch.rows.map((row) => {
      const deliveredQty = deliveredByCode.get(row.productCode) ?? 0
      const targetQty = importTargetAfterDeliveries(row.quantity, deliveredQty)
      const existing = stockByCode.get(row.productCode)
      const currentQty = existing?.qty ?? 0
      const unitCost = row.unitCost !== null ? Number(row.unitCost) : null
      return {
        ...row,
        quantity: Number(row.quantity),
        targetQty,
        currentQty: existing ? currentQty : null,
        diffQty: roundQty(targetQty - currentQty),
        isNewProduct: !existing,
        currentName: existing && existing.name !== row.productName ? existing.name : null,
        duplicates: existing?.duplicates ?? 0,
        deliveredQty,
        unitCost,
        // Mesma regra da execução: custo informado e diferente do custo médio atual também é alteração
        costChanged: !!existing && unitCost != null && unitCost > 0 && (existing.averageCost == null || Math.abs(existing.averageCost - unitCost) > 0.0001),
      }
    }),
  }

  return <PreviewClient batch={serializedBatch} deliveries={deliveries} />
}
