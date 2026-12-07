import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/action-guard", () => ({ requireActionPermission: vi.fn().mockResolvedValue({ userId: "admin" }) }))
vi.mock("@/lib/dal", () => ({ assertWarehouseAccess: vi.fn() }))
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }))
vi.mock("@/lib/stock", () => ({ createStockMovement: vi.fn().mockResolvedValue({ movement: { id: "mov" } }) }))

const state = vi.hoisted(() => ({ rows: [] as any[], products: [] as any[], stocks: [] as any[] }))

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
      importBatchRow: { update: vi.fn(), count: vi.fn().mockResolvedValue(0) },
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
      $transaction: vi.fn(async (fn: any) => fn(tx)),
    },
  }
})

import { createStockMovement } from "@/lib/stock"
import { executeImportBatchAction } from "@/app/import/actions"
import { importTargetQuantity, pickPrimaryProduct } from "@/lib/import-parser"

const row = (code: string, quantity: number, productName = "Produto") => ({ id: `r-${code}`, productCode: code, productName, quantity, unitCost: null, status: "PENDING" })
const product = (id: string, code: string, defaultLocationId: string, createdAt = "2026-11-01") =>
  ({ id, code, name: "Produto", defaultLocationId, averageCost: null, createdAt: new Date(createdAt), stocks: state.stocks.filter(s => s.productId === id) })

beforeEach(() => {
  vi.clearAllMocks()
  state.rows = []; state.products = []; state.stocks = []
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
})
