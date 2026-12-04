import { db } from "@/lib/db"
import { warehouseScopeIds } from "@/lib/dal"
import { Card, CardContent } from "@/components/ui/card"
import { BackButton } from "@/components/ui/back-button"
import { requirePermissionPage } from "@/lib/permissions"
import { getValidatedSession } from "@/lib/auth"
import { redirect } from "next/navigation"
import { TransferForm } from "./transfer-form"

export default async function NewTransferPage({
  searchParams
}: {
  searchParams: Promise<{ error?: string }>
}) {
  await requirePermissionPage('STOCK_TRANSFER')
  const session = await getValidatedSession()
  if (!session) redirect("/login")
  const resolvedParams = await searchParams
  const error = resolvedParams?.error
  const scope = await warehouseScopeIds()
  const [warehouses, products, employees, stocks] = await Promise.all([
    db.warehouse.findMany({ 
      where: { status: 'ACTIVE', id: { in: scope ?? undefined } },
      select: { id: true, name: true, locations: { where: { status: 'ACTIVE' }, select: { id: true, code: true } } }
    }),
    db.product.findMany({ 
      where: { status: 'ACTIVE' },
      select: { id: true, code: true, name: true, unitId: true, barcode: true },
      orderBy: { name: 'asc' }
    }),
    db.user.findMany({ where: { status: 'ACTIVE' }, select: { id: true, name: true, employeeCode: true, qrToken: true, qrStatus: true }, orderBy: { name: 'asc' } }),
    db.stock.findMany({ where: { warehouseId: { in: scope ?? undefined }, quantity: { gt: 0 } }, select: { productId: true, warehouseId: true, locationId: true, quantity: true } })
  ])

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="flex items-center gap-4">
        <BackButton />
        <div>
          <h2 className="text-2xl font-bold tracking-tight">Nova Transferência</h2>
          <p className="text-muted-foreground">Mova materiais entre diferentes localizações ou estoques.</p>
        </div>
      </div>

      <Card>
        <CardContent className="p-6 sm:p-6 sm:pt-8">
          <TransferForm
            warehouses={JSON.parse(JSON.stringify(warehouses))}
            products={JSON.parse(JSON.stringify(products))}
            employees={employees}
            stocks={stocks.map(s => ({ ...s, quantity: Number(s.quantity) }))}
            userId={session.userId}
            sessionExpiresAt={new Date(session.expiresAt).toISOString()}
            error={error}
          />
        </CardContent>
      </Card>
    </div>
  )
}
