import { db } from "@/lib/db"
import { warehouseScopeIds } from "@/lib/dal"
import { notFound } from "next/navigation"
import { requirePermissionPage } from "@/lib/permissions"
import { PreviewClient } from "./preview-client"
import { importTargetQuantity, pickPrimaryProduct, roundQty } from "@/lib/import-parser"

export const metadata = {
  title: "Preview de Importação | CGStock",
}

export default async function ImportPreviewPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePermissionPage('CONFIG_MANAGE')
  const resolvedParams = await params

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
  const stockByCode = new Map<string, { qty: number; name: string; duplicates: number }>()
  for (const [code, group] of groups) {
    const qty = roundQty(group.reduce((sum, p) => sum + p.stocks.reduce((s, st) => s + Number(st.quantity), 0), 0))
    stockByCode.set(code, { qty, name: pickPrimaryProduct(group).name, duplicates: group.length })
  }

  const serializedBatch = {
    ...batch,
    rows: batch.rows.map((row) => {
      const targetQty = importTargetQuantity(row.quantity)
      const existing = stockByCode.get(row.productCode)
      const currentQty = existing?.qty ?? 0
      return {
        ...row,
        quantity: Number(row.quantity),
        targetQty,
        currentQty: existing ? currentQty : null,
        diffQty: roundQty(targetQty - currentQty),
        isNewProduct: !existing,
        currentName: existing && existing.name !== row.productName ? existing.name : null,
        duplicates: existing?.duplicates ?? 0,
        unitCost: row.unitCost !== null ? Number(row.unitCost) : null,
      }
    }),
  }

  return <PreviewClient batch={serializedBatch} />
}
