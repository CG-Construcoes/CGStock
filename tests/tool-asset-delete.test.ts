/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from "vitest"

const dbMock = vi.hoisted(() => ({
  toolAsset: { findUnique: vi.fn(), delete: vi.fn() },
  toolLoanItem: { count: vi.fn() },
}))
vi.mock("@/lib/db", () => ({ db: dbMock }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))
vi.mock("next/headers", () => ({ cookies: vi.fn() }))
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }))
vi.mock("@/lib/action-guard", () => ({ requireActionPermission: vi.fn(async () => ({ userId: "u1" })) }))
vi.mock("@/lib/permissions", () => ({ hasAnyPermission: vi.fn(async () => true) }))
vi.mock("@/lib/dal", () => ({ assertWarehouseAccess: vi.fn(), getAccessibleWarehouses: vi.fn(), warehouseScopeIds: vi.fn() }))
vi.mock("@/lib/sequential", () => ({ createWithUniqueNumber: vi.fn() }))
vi.mock("@/lib/notification", () => ({ sendNotification: vi.fn() }))
vi.mock("@/lib/employee-warehouse", () => ({ ensureWarehouseWorksite: vi.fn(), resolveEmployeeForOperatorWarehouse: vi.fn() }))

import { logAudit } from "@/lib/audit"
import { hasAnyPermission } from "@/lib/permissions"
import { deleteToolAssetAction } from "@/app/tool-loans/actions"

const tool = {
  id: "t1",
  code: "CV-360",
  name: "Furadeira",
  warehouseId: "w1",
  trackingType: "ASSET",
  totalQuantity: 1,
  warehouse: { name: "Almoxarifado Central" },
}

describe("exclusão de ferramenta", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    dbMock.toolAsset.findUnique.mockResolvedValue(tool)
    dbMock.toolLoanItem.count.mockResolvedValue(0)
  })

  it("exclui ferramenta sem histórico e registra auditoria", async () => {
    const res = await deleteToolAssetAction("t1")
    expect(res.success).toBe(true)
    expect(dbMock.toolAsset.delete).toHaveBeenCalledWith({ where: { id: "t1" } })
    expect(logAudit).toHaveBeenCalledWith("TOOL_ASSET_DELETED", "ToolAsset", "t1", expect.objectContaining({ code: "CV-360" }), "u1")
  })

  it("bloqueia exclusão quando há histórico de empréstimos", async () => {
    dbMock.toolLoanItem.count.mockResolvedValue(3)
    const res = await deleteToolAssetAction("t1")
    expect(res.error).toContain("inative")
    expect(dbMock.toolAsset.delete).not.toHaveBeenCalled()
  })

  it("recusa quando a ferramenta não existe", async () => {
    dbMock.toolAsset.findUnique.mockResolvedValue(null)
    expect((await deleteToolAssetAction("t1")).error).toBeTruthy()
  })

  it("exige permissão", async () => {
    vi.mocked(hasAnyPermission).mockResolvedValueOnce(false)
    expect((await deleteToolAssetAction("t1")).error).toBe("Não autorizado.")
  })
})
