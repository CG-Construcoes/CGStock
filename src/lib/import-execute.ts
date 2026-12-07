import { db } from "./db"
import { assertWarehouseAccess } from "./dal"
import { logAudit } from "./audit"
import { createStockMovement } from "./stock"
import { IMPORT_REFERENCE, importTargetAfterDeliveries, importTargetQuantity, pickPrimaryProduct, roundQty } from "./import-parser"
import { quickIssueTotalsByCode, type ImportDeliveriesOption } from "./import-deliveries"

/**
 * Executa (parte de) um lote de importação: a planilha vira o saldo-alvo do
 * almoxarifado e cada diferença vira movimentação de ajuste (origem IMPORT).
 * A autorização fica com quem chama (server action exige CONFIG_MANAGE).
 */
export async function runImportBatch(
  batchId: string,
  userId: string,
  rowIds?: string[],
  deliveries: ImportDeliveriesOption = { deduct: false, since: "" }
) {
  const session = { userId }
  const batch = await db.importBatch.findUnique({
    where: { id: batchId },
    include: {
      rows: {
        where: {
          status: 'PENDING',
          ...(rowIds && rowIds.length > 0 ? { id: { in: rowIds } } : {})
        }
      }
    }
  })

  if (!batch) return { success: false, error: "Lote não encontrado." }
  if (!batch.warehouseId) return { success: false, error: "Almoxarifado de destino não definido no lote." }
  await assertWarehouseAccess(batch.warehouseId, session.userId)
  if (batch.status !== 'STAGING') return { success: false, error: "Lote já processado ou cancelado." }

  const warehouseId = batch.warehouseId

  // Itens novos vão para a localização mais usada do almoxarifado (ex.: o corredor principal);
  // itens já endereçados continuam na localização do próprio produto.
  const warehouseLocations = await db.warehouseLocation.findMany({
    where: { warehouseId },
    select: { id: true, status: true, _count: { select: { stocks: true } } },
  })
  let locationId = warehouseLocations
    .filter(l => l.status === 'ACTIVE')
    .sort((a, b) => b._count.stocks - a._count.stocks)[0]?.id ?? warehouseLocations[0]?.id

  if (!locationId) {
    const warehouse = await db.warehouse.findUnique({ where: { id: warehouseId } })
    const baseCode = warehouse ? warehouse.code : "ALM"
    let locCode = `${baseCode}-GERAL`
    const existing = await db.warehouseLocation.findUnique({ where: { code: locCode } })
    if (existing) {
      locCode = `${baseCode}-GERAL-${Date.now().toString().slice(-4)}`
    }

    const created = await db.warehouseLocation.create({
      data: {
        warehouseId,
        code: locCode,
        name: "Estoque Geral",
        description: "Localização padrão criada automaticamente para importação",
        status: "ACTIVE"
      }
    })
    locationId = created.id
  }
  const warehouseLocationIds = new Set([...warehouseLocations.map(l => l.id), locationId])

  // Categoria/unidade usadas quando a planilha não informa (produtos novos)
  const [defaultCategory, defaultUnit] = await Promise.all([
    db.productCategory.findFirst({ where: { name: 'Geral' } }).then(c => c ?? db.productCategory.findFirst({ orderBy: { createdAt: 'asc' } })),
    db.productUnit.findFirst({ where: { code: 'UN' } }).then(u => u ?? db.productUnit.findFirst()),
  ])

  const rowsToProcess = batch.rows
  if (rowsToProcess.length === 0) {
    const remainingPending = await db.importBatchRow.count({
      where: { batchId, status: 'PENDING' }
    })
    if (remainingPending === 0) {
      await db.importBatch.update({
        where: { id: batchId },
        data: { status: 'COMPLETED' }
      })
    }
    return { success: true, processed: 0, rowResults: [], completed: remainingPending === 0 }
  }

  // Produtos já existentes neste almoxarifado, agrupados por código (pode haver cadastro duplicado)
  const productCodes = Array.from(new Set(rowsToProcess.map(r => r.productCode).filter(Boolean)))
  const productInclude = { stocks: { where: { warehouseId }, select: { quantity: true } } }
  const existingProducts = await db.product.findMany({
    where: {
      code: { in: productCodes },
      OR: [
        { stocks: { some: { warehouseId } } },
        { defaultLocation: { warehouseId } }
      ]
    },
    include: productInclude,
  })
  const deliveredByCode = await quickIssueTotalsByCode(warehouseId, productCodes, deliveries)
  const productsByCode = new Map<string, typeof existingProducts>()
  const addProduct = (p: (typeof existingProducts)[number]) => {
    const group = productsByCode.get(p.code)
    if (group) group.push(p)
    else productsByCode.set(p.code, [p])
  }
  existingProducts.forEach(addProduct)

  // Create missing products in bulk if needed (exclusivos deste almoxarifado)
  const missingCodes = productCodes.filter(code => !productsByCode.has(code))
  if (missingCodes.length > 0) {
    // Resolve unidades e categorias informadas na planilha (cria as que faltam)
    const sheetUnitCodes = [...new Set(rowsToProcess.map(r => r.unitCode).filter((u): u is string => !!u))]
    const sheetCategoryNames = [...new Set(rowsToProcess.map(r => r.categoryName).filter((c): c is string => !!c))]

    const existingUnits = sheetUnitCodes.length
      ? await db.productUnit.findMany({ where: { code: { in: sheetUnitCodes } } })
      : []
    const unitMap = new Map(existingUnits.map(u => [u.code, u.id]))
    const missingUnits = sheetUnitCodes.filter(c => !unitMap.has(c))
    if (missingUnits.length > 0) {
      await db.productUnit.createMany({
        data: missingUnits.map(code => ({ code, name: code })),
        skipDuplicates: true,
      })
      const created = await db.productUnit.findMany({ where: { code: { in: missingUnits } } })
      created.forEach(u => unitMap.set(u.code, u.id))
    }

    const existingCategories = sheetCategoryNames.length
      ? await db.productCategory.findMany({ where: { name: { in: sheetCategoryNames } } })
      : []
    const categoryMap = new Map(existingCategories.map(c => [c.name, c.id]))
    const missingCategories = sheetCategoryNames.filter(n => !categoryMap.has(n))
    if (missingCategories.length > 0) {
      await db.productCategory.createMany({
        data: missingCategories.map(name => ({ name })),
        skipDuplicates: true,
      })
      const created = await db.productCategory.findMany({ where: { name: { in: missingCategories } } })
      created.forEach(c => categoryMap.set(c.name, c.id))
    }

    const newProductsData = missingCodes.map(code => {
      const row = rowsToProcess.find(r => r.productCode === code)!
      const cost = row.unitCost != null ? Number(row.unitCost) : null
      const minStock = row.minimumStock != null ? Number(row.minimumStock) : null
      return {
        code,
        name: row.productName || code,
        categoryId: (row.categoryName && categoryMap.get(row.categoryName)) || defaultCategory?.id,
        unitId: (row.unitCode && unitMap.get(row.unitCode)) || defaultUnit?.id,
        defaultLocationId: locationId,
        averageCost: cost != null && cost > 0 ? cost : null,
        minimumStock: minStock != null && minStock > 0 ? minStock : undefined,
      }
    }).filter(p => p.categoryId && p.unitId) as {
      code: string; name: string; categoryId: string; unitId: string;
      defaultLocationId: string; averageCost: number | null; minimumStock: number | undefined
    }[]

    await db.product.createMany({
      data: newProductsData,
    })

    const newlyCreated = await db.product.findMany({
      where: {
        code: { in: missingCodes },
        defaultLocationId: locationId,
      },
      include: productInclude,
    })
    newlyCreated.filter(p => !productsByCode.has(p.code)).forEach(addProduct)
  }

  let successCount = 0
  const rowResults: { id: string; status: 'SUCCESS' | 'ERROR'; errorMessage?: string | null }[] = []
  const fmt = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 4 })

  // Linhas sem nenhuma mudança (saldo, nome e custo iguais) não abrem transação:
  // só são marcadas como "Mantido" num único UPDATE.
  const isUnchanged = (row: (typeof rowsToProcess)[number]) => {
    const group = productsByCode.get(row.productCode)
    if (!group?.length) return false
    const product = pickPrimaryProduct(group)
    const stocks = group.flatMap(p => p.stocks)
    if (stocks.length === 0 || !product.defaultLocationId) return false
    const currentQty = roundQty(stocks.reduce((sum, s) => sum + Number(s.quantity), 0))
    const targetQty = importTargetAfterDeliveries(row.quantity, deliveredByCode.get(row.productCode) ?? 0)
    if (roundQty(targetQty - currentQty) !== 0) return false
    if (row.productName && row.productName !== 'N/A' && row.productName !== product.name) return false
    const cost = row.unitCost != null ? Number(row.unitCost) : null
    return !(cost != null && cost > 0 && (product.averageCost == null || Math.abs(Number(product.averageCost) - cost) > 0.0001))
  }
  const unchangedRows = rowsToProcess.filter(isUnchanged)
  const unchangedIds = new Set(unchangedRows.map(r => r.id))
  const changedRows = rowsToProcess.filter(r => !unchangedIds.has(r.id))
  const UNCHANGED_MESSAGE = "Mantido (estoque já igual à planilha)"
  if (unchangedRows.length > 0) {
    await db.importBatchRow.updateMany({
      where: { id: { in: unchangedRows.map(r => r.id) } },
      data: { status: 'SUCCESS', errorMessage: UNCHANGED_MESSAGE },
    })
    unchangedRows.forEach(r => rowResults.push({ id: r.id, status: 'SUCCESS', errorMessage: UNCHANGED_MESSAGE }))
    successCount += unchangedRows.length
  }

  // Concorrência baixa: cada linha segura uma conexão (transação) do pool
  const CONCURRENCY = 5
  const changedResults: typeof rowResults = []
  for (let i = 0; i < changedRows.length; i += CONCURRENCY) {
    const slice = changedRows.slice(i, i + CONCURRENCY)
    await Promise.all(slice.map(async (row) => {
      try {
        if (!row.productCode || row.productCode === 'N/A') {
          throw new Error("Código do produto ausente.")
        }

        const group = productsByCode.get(row.productCode)
        if (!group?.length) {
          throw new Error("Não há categoria ou unidade padrão para criar o produto.")
        }
        const product = pickPrimaryProduct(group)
        const groupIds = group.map(p => p.id)

        const sheetQty = importTargetQuantity(row.quantity)
        const delivered = deliveredByCode.get(row.productCode) ?? 0
        const targetQty = importTargetAfterDeliveries(row.quantity, delivered)
        const deliveriesNote = delivered > 0 ? ` (planilha ${fmt(sheetQty)} − entregas rápidas ${fmt(delivered)})` : ""
        const unitCost = row.unitCost != null ? Number(row.unitCost) : undefined

        // Respeita a localização configurada no produto (se for deste almoxarifado);
        // só usa a localização padrão do almoxarifado quando o produto ainda não foi endereçado.
        const targetLocationId =
          product.defaultLocationId && warehouseLocationIds.has(product.defaultLocationId)
            ? product.defaultLocationId
            : locationId

        let actionMessage = "Sem alterações (estoque já igual)"

        await db.$transaction(async (tx) => {
          // Saldo do código neste almoxarifado (somando cadastros duplicados)
          const warehouseStocks = await tx.stock.findMany({
            where: { productId: { in: groupIds }, warehouseId },
            orderBy: { quantity: 'desc' }
          })

          const currentWarehouseQty = roundQty(warehouseStocks.reduce((sum, s) => sum + Number(s.quantity), 0))
          const diff = roundQty(targetQty - currentWarehouseQty)
          // Toda diferença vira movimentação (Ajuste ±, origem "Importação"), visível no histórico e nos relatórios
          const movement = {
            warehouseId,
            referenceType: IMPORT_REFERENCE,
            referenceId: batch.id,
            reason: `Importação de planilha: ${fmt(currentWarehouseQty)} → ${fmt(targetQty)}${deliveriesNote}`,
            performedById: session.userId,
          }

          if (diff > 0) {
            await createStockMovement({ ...movement, productId: product.id, locationId: targetLocationId, type: 'ADJUSTMENT_IN', quantity: diff }, tx)
            actionMessage = currentWarehouseQty === 0
              ? `Novo saldo importado (+${fmt(diff)})`
              : `Estoque ajustado: ${fmt(currentWarehouseQty)} → ${fmt(targetQty)} (+${fmt(diff)})`
          } else if (diff < 0) {
            // Planilha tem MENOS do que o sistema: baixa primeiro da localização do produto principal
            let remainingToDeduct = -diff
            const rank = (s: { productId: string; locationId: string }) =>
              s.productId === product.id ? (s.locationId === targetLocationId ? 0 : 1) : 2
            const sortedStocks = [...warehouseStocks].sort((a, b) => rank(a) - rank(b) || b.quantity - a.quantity)

            for (const st of sortedStocks) {
              if (remainingToDeduct <= 0) break
              if (st.quantity <= 0) continue
              const deductFromLoc = st.quantity <= remainingToDeduct ? st.quantity : remainingToDeduct
              remainingToDeduct = roundQty(remainingToDeduct - deductFromLoc)
              await createStockMovement({ ...movement, productId: st.productId, locationId: st.locationId, type: 'ADJUSTMENT_OUT', quantity: deductFromLoc }, tx)
            }

            actionMessage = `Estoque ajustado: ${fmt(currentWarehouseQty)} → ${fmt(targetQty)} (${fmt(diff)})`
          } else if (warehouseStocks.length === 0) {
            await tx.stock.upsert({
              where: {
                productId_locationId: {
                  productId: product.id,
                  locationId: targetLocationId,
                }
              },
              update: {},
              create: {
                productId: product.id,
                warehouseId,
                locationId: targetLocationId,
                quantity: 0,
                reservedQuantity: 0
              }
            })
            actionMessage = `Item cadastrado no almoxarifado (saldo 0)`
          } else {
            // Quantidade idêntica no sistema e na planilha: mantém sem criar movimentação duplicada
            actionMessage = `Mantido (${fmt(targetQty)} em estoque)`
          }

          // Atualiza nome do produto e/ou custo unitário se necessário (nunca sobrescreve defaultLocationId existente)
          const productUpdates: { name?: string; averageCost?: number; defaultLocationId?: string } = {}
          if (!product.defaultLocationId) {
            productUpdates.defaultLocationId = targetLocationId
          }
          if (row.productName && row.productName !== 'N/A' && row.productName !== product.name) {
            productUpdates.name = row.productName
            actionMessage += ` · nome atualizado (antes: "${product.name}")`
          }
          if (unitCost != null && unitCost > 0) {
            const currentAvg = product.averageCost != null ? Number(product.averageCost) : null
            if (currentAvg === null || Math.abs(currentAvg - unitCost) > 0.0001) {
              productUpdates.averageCost = unitCost
            }
          }

          if (Object.keys(productUpdates).length > 0) {
            await tx.product.update({
              where: { id: product.id },
              data: productUpdates
            })
          }
        }, { timeout: 30000 })

        changedResults.push({ id: row.id, status: 'SUCCESS', errorMessage: actionMessage + deliveriesNote })
        successCount++
      } catch (err: any) {
        changedResults.push({
          id: row.id,
          status: 'ERROR',
          errorMessage: err.message || "Erro desconhecido"
        })
      }
    }))
  }

  // Persist status and sync messages for all processed rows
  // (em sequência numa só conexão — disparar tudo em paralelo esgotava as conexões do MariaDB)
  if (changedResults.length > 0) {
    await db.$transaction(changedResults.map(item =>
      db.importBatchRow.update({
        where: { id: item.id },
        data: { status: item.status, errorMessage: item.errorMessage }
      })
    ))
  }
  rowResults.push(...changedResults)

  // Check if all rows are done
  const remainingPending = await db.importBatchRow.count({
    where: { batchId, status: 'PENDING' }
  })

  if (remainingPending === 0) {
    await db.importBatch.update({
      where: { id: batchId },
      data: { status: 'COMPLETED' }
    })
    await logAudit("IMPORT_EXECUTED", "ImportBatch", batchId, { successCount, remainingPending }, session.userId)
  }

  return {
    success: true,
    processed: successCount,
    rowResults,
    completed: remainingPending === 0
  }
}
