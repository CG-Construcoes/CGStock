import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/action-guard", () => ({ requireActionPermission: vi.fn().mockResolvedValue({ userId: "admin" }) }))
vi.mock("@/lib/dal", () => ({ assertWarehouseAccess: vi.fn() }))
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }))
vi.mock("@/lib/stock", () => ({ createStockMovement: vi.fn().mockResolvedValue({ movement: { id: "mov" } }) }))

const state = vi.hoisted(() => ({ rows: [] as any[], products: [] as any[], stocks: [] as any[], deliveries: [] as any[] }))

vi.mock("@/lib/db", () => {
  const tx = {
    stock: {
      findMany: vi.fn(async ({ where }: any) => state.stocks.filter(s => where.productId.in.includes(s.productId))),
      upsert: vi.fn(),
    },
    product: { update: vi.fn() },
  }
  return {
    db: {
      importBatch: {
        findUnique: vi.fn(async () => ({ id: "batch", warehouseId: "mahay", status: "STAGING", rows: state.rows })),
        update: vi.fn(),
      },
      importBatchRow: { update: vi.fn(), updateMany: vi.fn(), count: vi.fn().mockResolvedValue(0) },
      warehouseLocation: {
        findMany: vi.fn().mockResolvedValue([
          { id: "a01", status: "ACTIVE", _count: { stocks: 43 } },
          { id: "cor03", status: "ACTIVE", _count: { stocks: 927 } },
        ]),
      },
      productCategory: { findFirst: vi.fn().mockResolvedValue({ id: "geral" }), findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn() },
      productUnit: { findFirst: vi.fn().mockResolvedValue({ id: "un" }), findMany: vi.fn().mockResolvedValue([]), createMany: vi.fn() },
      product: {
        findMany: vi.fn(async ({ where }: any) => state.products.filter(p => where.code.in.includes(p.code))),
        createMany: vi.fn(),
      },
      stockMovement: {
        findMany: vi.fn(async ({ where }: any) => state.deliveries
          .filter(d => where.product.code.in.includes(d.product.code) && (!where.createdAt || d.createdAt >= where.createdAt.gte))),
      },
      $transaction: vi.fn(async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(tx))),
    },
  }
})

import { createStockMovement } from "@/lib/stock"
import { db } from "@/lib/db"
import { executeImportBatchAction } from "@/app/import/actions"
import { importTargetAfterDeliveries, importTargetQuantity, pickPrimaryProduct } from "@/lib/import-parser"

const row = (code: string, quantity: number, productName = "Produto") => ({ id: `r-${code}`, productCode: code, productName, quantity, unitCost: null, status: "PENDING" })
const product = (id: string, code: string, defaultLocationId: string, createdAt = "2026-11-01") =>
  ({ id, code, name: "Produto", defaultLocationId, averageCost: null, createdAt: new Date(createdAt), stocks: state.stocks.filter(s => s.productId === id) })

beforeEach(() => {
  vi.clearAllMocks()
  state.rows = []; state.products = []; state.stocks = []; state.deliveries = []
})

describe("importação de planilha", () => {
  it("mantém frações e ignora negativos", () => {
    expect(importTargetQuantity(10152.89)).toBe(10152.89)
    expect(importTargetQuantity(4.8556)).toBe(4.8556)
    expect(importTargetQuantity(-3)).toBe(0)
  })

  it("escolhe como principal o cadastro com mais saldo", () => {
    const a = { id: "a", createdAt: new Date("2026-01-01"), stocks: [{ quantity: 1 }] }
    const b = { id: "b", createdAt: new Date("2026-02-01"), stocks: [{ quantity: 10 }] }
    expect(pickPrimaryProduct([a, b]).id).toBe("b")
  })

  it("ajuste para cima vira movimentação de importação sem arredondar", async () => {
    state.stocks = [{ id: "s1", productId: "aco", locationId: "a01", quantity: 10000 }]
    state.products = [product("aco", "000024-000", "a01")]
    state.rows = [row("000024-000", 10152.89)]

    const res = await executeImportBatchAction("batch")

    expect(res.rowResults?.[0].status).toBe("SUCCESS")
    expect(createStockMovement).toHaveBeenCalledTimes(1)
    expect(createStockMovement).toHaveBeenCalledWith(expect.objectContaining({
      productId: "aco", locationId: "a01", type: "ADJUSTMENT_IN", quantity: 152.89, referenceType: "IMPORT", referenceId: "batch",
    }), expect.anything())
  })

  it("cadastros duplicados somam o saldo e não duplicam o estoque", async () => {
    // BOTA DE COURO: 27 em A01 + 29 em TEC.SEGURANÇA; planilha = 56
    state.stocks = [
      { id: "s1", productId: "bota1", locationId: "a01", quantity: 27 },
      { id: "s2", productId: "bota2", locationId: "tec", quantity: 29 },
    ]
    state.products = [product("bota1", "015423-000", "a01"), product("bota2", "015423-000", "tec")]
    state.rows = [row("015423-000", 56)]

    const res = await executeImportBatchAction("batch")

    expect(res.rowResults?.[0].errorMessage).toContain("Mantido")
    expect(createStockMovement).not.toHaveBeenCalled()
  })

  it("redução baixa primeiro da localização do produto e registra cada saída", async () => {
    state.stocks = [
      { id: "s1", productId: "p", locationId: "cor03", quantity: 5 },
      { id: "s2", productId: "p", locationId: "a01", quantity: 20 },
    ]
    state.products = [product("p", "027067-000", "a01")]
    state.rows = [row("027067-000", 3)]

    await executeImportBatchAction("batch")

    expect(vi.mocked(createStockMovement).mock.calls.map(c => [c[0].locationId, c[0].type, c[0].quantity])).toEqual([
      ["a01", "ADJUSTMENT_OUT", 20],
      ["cor03", "ADJUSTMENT_OUT", 2],
    ])
  })

  it("desconta da planilha as Entregas Rápidas que o Informakon ainda não conhece", async () => {
    // Sistema: 12 (já com as entregas); planilha do Informakon: 82; entregues no CGStock: 67 → alvo 15
    state.stocks = [{ id: "s1", productId: "calca", locationId: "a01", quantity: 12 }]
    state.products = [product("calca", "027854-000", "a01")]
    state.rows = [row("027854-000", 82)]
    state.deliveries = [
      { quantity: -60, createdAt: new Date("2026-11-10T12:00:00Z"), product: { code: "027854-000" } },
      { quantity: -7, createdAt: new Date("2026-11-20T12:00:00Z"), product: { code: "027854-000" } },
    ]

    const res = await executeImportBatchAction("batch", undefined, { deduct: true, since: "" })

    expect(createStockMovement).toHaveBeenCalledWith(expect.objectContaining({ type: "ADJUSTMENT_IN", quantity: 3 }), expect.anything())
    expect(res.rowResults?.[0].errorMessage).toContain("entregas rápidas 67")
  })

  it("respeita a data de corte e a opção de não descontar", async () => {
    state.stocks = [{ id: "s1", productId: "calca", locationId: "a01", quantity: 12 }]
    state.products = [product("calca", "027854-000", "a01")]
    state.rows = [row("027854-000", 82)]
    state.deliveries = [
      { quantity: -60, createdAt: new Date("2026-11-10T12:00:00Z"), product: { code: "027854-000" } },
      { quantity: -7, createdAt: new Date("2026-11-20T12:00:00Z"), product: { code: "027854-000" } },
    ]

    await executeImportBatchAction("batch", undefined, { deduct: true, since: "2026-11-15" })
    expect(vi.mocked(createStockMovement).mock.calls[0][0].quantity).toBe(63) // 82 − 7 − 12

    vi.mocked(createStockMovement).mockClear()
    await executeImportBatchAction("batch", undefined, { deduct: false, since: "" })
    expect(vi.mocked(createStockMovement).mock.calls[0][0].quantity).toBe(70) // 82 − 12
  })

  it("linhas sem alteração não abrem transação e são fechadas num único UPDATE", async () => {
    state.stocks = [
      { id: "s1", productId: "p1", locationId: "a01", quantity: 10 },
      { id: "s2", productId: "p2", locationId: "a01", quantity: 5 },
    ]
    state.products = [product("p1", "000001-000", "a01"), product("p2", "000002-000", "a01")]
    state.rows = [row("000001-000", 10), row("000002-000", 7)]

    const res = await executeImportBatchAction("batch")

    expect(db.importBatchRow.updateMany).toHaveBeenCalledTimes(1)
    expect(vi.mocked(db.importBatchRow.updateMany).mock.calls[0][0]).toMatchObject({ where: { id: { in: ["r-000001-000"] } }, data: { status: "SUCCESS" } })
    expect(db.importBatchRow.update).toHaveBeenCalledTimes(1)
    expect(createStockMovement).toHaveBeenCalledTimes(1)
    expect(res.rowResults).toHaveLength(2)
    expect(res.processed).toBe(2)
  })

  it("custo diferente ainda passa pela atualização mesmo com saldo igual", async () => {
    state.stocks = [{ id: "s1", productId: "p1", locationId: "a01", quantity: 10 }]
    state.products = [product("p1", "000001-000", "a01")]
    state.rows = [{ ...row("000001-000", 10), unitCost: 3.5 }]

    await executeImportBatchAction("batch")

    expect(db.importBatchRow.updateMany).not.toHaveBeenCalled()
    expect(db.importBatchRow.update).toHaveBeenCalledTimes(1)
  })

  it("entregas maiores que a planilha zeram o alvo", () => {
    expect(importTargetAfterDeliveries(10, 15)).toBe(0)
    expect(importTargetAfterDeliveries(3769.8325, 403.2)).toBe(3366.6325)
  })
})
