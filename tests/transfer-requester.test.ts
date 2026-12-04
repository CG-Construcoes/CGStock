import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/auth", () => ({ getValidatedSession: vi.fn().mockResolvedValue({ userId: "operator", roles: ["ADMIN"] }) }))
vi.mock("@/lib/dal", () => ({ assertWarehouseAccess: vi.fn() }))
vi.mock("@/lib/stock", () => ({ executeStockTransfer: vi.fn() }))
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }))
vi.mock("@/lib/sync-idempotency", () => ({
  checkSyncReplay: vi.fn(), isSyncKey: () => true, isUniqueConflict: () => false, payloadHash: () => "hash",
}))
vi.mock("@/lib/db", () => ({ db: {
  warehouseLocation: { findUnique: vi.fn() },
  user: { findFirst: vi.fn() },
  product: { findMany: vi.fn() },
  stockTransfer: { count: vi.fn(), create: vi.fn() },
  offlineSyncOperation: { create: vi.fn(), update: vi.fn() },
  $transaction: vi.fn(),
} }))

import { db } from "@/lib/db"
import { executeStockTransfer } from "@/lib/stock"
import { checkSyncReplay } from "@/lib/sync-idempotency"
import { POST } from "@/app/api/sync/transfer/route"

const payload = {
  version: 2, sourceLocationId: "source", destinationLocationId: "destination",
  requesterId: "employee", notes: "Material para concretagem",
  items: [{ productId: "product", unitId: "unit", quantity: 1.5 }],
}
const send = (value: object) => POST({ json: async () => ({ payload: value, idempotencyKey: "transfer-key", userId: "operator" }) } as never)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkSyncReplay).mockResolvedValue(null)
  vi.mocked(db.warehouseLocation.findUnique).mockImplementation(args => Promise.resolve({ warehouseId: args.where.id === "source" ? "origin" : "target" }) as never)
  vi.mocked(db.user.findFirst).mockResolvedValue({ id: "employee" } as never)
  vi.mocked(db.product.findMany).mockResolvedValue([{ id: "product", unitId: "unit" }] as never)
  vi.mocked(db.stockTransfer.count).mockResolvedValue(0)
  vi.mocked(db.stockTransfer.create).mockResolvedValue({ id: "transfer" } as never)
  vi.mocked(db.offlineSyncOperation.create).mockResolvedValue({ id: "sync" } as never)
  vi.mocked(db.$transaction).mockImplementation(async callback => (callback as unknown as (tx: typeof db) => Promise<unknown>)(db))
})

describe("transferências com solicitante", () => {
  it("salva solicitante e motivo com quantidades fracionadas na mesma transação", async () => {
    expect((await send(payload)).status).toBe(200)
    expect(db.stockTransfer.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ requesterId: "employee", notes: payload.notes }) }))
    expect(executeStockTransfer).toHaveBeenCalledWith("transfer", "operator", expect.arrayContaining([expect.objectContaining({ quantity: 1.5 })]), db)
  })
  it("exige solicitante para o formulário novo", async () => {
    expect((await send({ ...payload, requesterId: undefined })).status).toBe(400)
    expect(db.$transaction).not.toHaveBeenCalled()
  })
  it("recusa solicitante inativo", async () => {
    vi.mocked(db.user.findFirst).mockResolvedValue(null)
    expect((await send(payload)).status).toBe(400)
    expect(db.$transaction).not.toHaveBeenCalled()
  })
  it("preserva operações offline antigas sem solicitante", async () => {
    expect((await send({ ...payload, version: undefined, requesterId: undefined })).status).toBe(200)
  })
  it("repetição de uma transferência confirmada não gera outra movimentação", async () => {
    vi.mocked(checkSyncReplay).mockResolvedValue("replayed")
    expect((await send(payload)).status).toBe(200)
    expect(executeStockTransfer).not.toHaveBeenCalled()
    expect(db.$transaction).not.toHaveBeenCalled()
  })
  it("recusa transferência nova para o próprio almoxarifado", async () => {
    vi.mocked(db.warehouseLocation.findUnique).mockResolvedValue({ warehouseId: "origin" } as never)
    expect((await send(payload)).status).toBe(400)
    expect(db.$transaction).not.toHaveBeenCalled()
  })
})
