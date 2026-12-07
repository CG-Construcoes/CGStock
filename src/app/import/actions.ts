"use server"

import { db } from "@/lib/db"
import { requireActionPermission } from "@/lib/action-guard"
import { assertWarehouseAccess } from "@/lib/dal"
import { runImportBatch } from "@/lib/import-execute"
import type { ImportDeliveriesOption } from "@/lib/import-deliveries"

export async function createImportBatchAction(warehouseId: string, rows: any[]) {
  const session = await requireActionPermission('CONFIG_MANAGE')

  await assertWarehouseAccess(warehouseId, session.userId)

  try {
    const batch = await db.importBatch.create({
      data: {
        createdById: session.userId,
        warehouseId,
        status: 'STAGING',
        rows: {
          create: rows.map(r => ({
            productCode: r.productCode ? String(r.productCode).trim() : 'N/A',
            productName: r.productName ? String(r.productName).trim() : 'N/A',
            quantity: Number(r.quantity) || 0,
            unitCost: r.unitCost != null && r.unitCost !== '' ? Number(r.unitCost) : null,
            unitCode: r.unitCode ? String(r.unitCode).trim().toUpperCase() : null,
            categoryName: r.categoryName ? String(r.categoryName).trim() : null,
            minimumStock: r.minimumStock != null && r.minimumStock !== '' ? Number(r.minimumStock) : null,
            status: 'PENDING'
          }))
        }
      }
    })

    return { success: true, batchId: batch.id }
  } catch (error: any) {
    console.error("Erro ao criar batch:", error)
    return { success: false, error: error.message || "Erro ao criar lote." }
  }
}

export async function executeImportBatchAction(
  batchId: string,
  rowIds?: string[],
  deliveries: ImportDeliveriesOption = { deduct: false, since: "" }
) {
  const session = await requireActionPermission('CONFIG_MANAGE')
  return runImportBatch(batchId, session.userId, rowIds, deliveries)
}
