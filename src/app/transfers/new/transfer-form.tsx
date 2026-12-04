"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
const QRScanner = dynamic(() => import("@/components/ui/qr-scanner").then(m => m.QRScanner), { ssr: false })
import { DecimalInput } from "@/components/ui/decimal-input"
import { Select } from "@/components/ui/select"
import { SearchableSelect } from "@/components/ui/searchable-select"
import { Plus, PackageX, ArrowRightLeft, Camera } from "lucide-react"
import Link from "next/link"

import { queueOfflineOperation } from "@/lib/offline-sync"

import { toast } from "sonner"

type TransferProduct = { id: string; code: string; name: string; unitId: string | null; barcode?: string | null }
type TransferWarehouse = { id: string; name: string; locations: { id: string; code: string }[] }
type Employee = { id: string; name: string; employeeCode?: string | null; qrToken?: string | null; qrStatus: string }
type Stock = { productId: string; warehouseId: string; locationId: string; quantity: number }
type TransferItem = { id: string; productId: string; quantity: number }

export function TransferForm({ warehouses, products, employees, stocks, userId, sessionExpiresAt, error }: {
  warehouses: TransferWarehouse[]
  products: TransferProduct[]
  employees: Employee[]
  stocks: Stock[]
  userId: string
  sessionExpiresAt: string
  error?: string
}) {
  const router = useRouter()
  const submissionKey = useRef(crypto.randomUUID())
  const submitting = useRef(false)
  const pendingPayload = useRef<string | null>(null)
  const [sourceWarehouseId, setSourceWarehouseId] = useState("")
  const [destinationWarehouseId, setDestinationWarehouseId] = useState("")
  const [requesterId, setRequesterId] = useState("")
  const [notes, setNotes] = useState("")
  const [scannerOpen, setScannerOpen] = useState(false)
  const [scanningProductItemId, setScanningProductItemId] = useState<string | null>(null)
  const [localStocks, setLocalStocks] = useState(stocks)
  useEffect(() => setLocalStocks(stocks), [stocks])
  const employeeOptions = useMemo(() => employees.map(e => ({ value: e.id, label: `${e.name}${e.employeeCode ? ` · ${e.employeeCode}` : ''}` })), [employees])
  const [sourceLocationId, setSourceLocationId] = useState("")
  const [destinationLocationId, setDestinationLocationId] = useState("")
  const [items, setItems] = useState<TransferItem[]>([{ id: crypto.randomUUID(), productId: "", quantity: 1 }])
  const [isSubmitting, setIsSubmitting] = useState(false)

  const sourceLocations = warehouses.find(w => w.id === sourceWarehouseId)?.locations ?? []
  const destinationLocations = warehouses.find(w => w.id === destinationWarehouseId)?.locations ?? []
  const balances = useMemo(() => {
    const result = new Map<string, number>()
    for (const stock of localStocks) {
      if (stock.locationId === sourceLocationId) result.set(stock.productId, (result.get(stock.productId) ?? 0) + stock.quantity)
    }
    return result
  }, [localStocks, sourceLocationId])
  const warehouseBalances = useMemo(() => {
    const result = new Map<string, number>()
    for (const stock of localStocks) {
      if (stock.warehouseId === sourceWarehouseId) result.set(stock.productId, (result.get(stock.productId) ?? 0) + stock.quantity)
    }
    return result
  }, [localStocks, sourceWarehouseId])
  const productOptions = useMemo(() => products.filter(p => (balances.get(p.id) ?? 0) > 0).map(p => ({ value: p.id, label: `${p.code} - ${p.name}` })), [products, balances])
  const scanEmployee = (value: string) => {
    const code = value.trim()
    const employee = employees.find(e => e.qrStatus === 'ACTIVE' && e.qrToken === code)
    setScannerOpen(false)
    if (!employee) return toast.error("QR Code inválido, revogado ou indisponível neste dispositivo.")
    setRequesterId(employee.id)
    toast.success(`Solicitante: ${employee.name}`)
  }
  const addItem = () => setItems(prev => [...prev, { id: crypto.randomUUID(), productId: "", quantity: 1 }])
  const removeItem = (id: string) => setItems(prev => prev.length > 1 ? prev.filter(i => i.id !== id) : prev)
  const updateItem = (id: string, field: keyof TransferItem, value: string | number) =>
    setItems(prev => prev.map(i => i.id === id ? { ...i, [field]: value } : i))

  const scanProduct = (value: string) => {
    const code = value.trim().toLowerCase()
    const itemId = scanningProductItemId
    setScanningProductItemId(null)
    if (!itemId || !code) return
    const matches = products.filter(product => product.code.toLowerCase() === code || product.barcode?.toLowerCase() === code)
    if (!matches.length) return toast.error("Produto não encontrado no catálogo deste dispositivo.")
    const available = matches.filter(product => (balances.get(product.id) ?? 0) > 0)
    if (!available.length) return toast.error("Produto sem saldo na localização de origem selecionada.")
    if (available.length > 1) return toast.error("Mais de um produto usa esta etiqueta. Selecione o produto pela lista.")
    const product = available[0]
    if (items.some(item => item.id !== itemId && item.productId === product.id)) {
      return toast.info("Produto já adicionado. Ajuste a quantidade na linha existente.")
    }
    updateItem(itemId, "productId", product.id)
    toast.success(`${product.name} selecionado.`)
  }

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (submitting.current) return
    const validItems = items.filter(i => i.productId && Number.isFinite(i.quantity) && i.quantity > 0)
    if (!sourceLocationId || !destinationLocationId) {
      toast.error("Selecione a localização de origem e destino.")
      return
    }
    if (sourceWarehouseId === destinationWarehouseId) {
      toast.error("Selecione outro almoxarifado de destino.")
      return
    }
    if (!validItems.length || validItems.length !== items.length) {
      toast.error("Informe produto e quantidade maior que zero em todos os itens.")
      return
    }
    if (navigator.onLine && Date.now() >= new Date(sessionExpiresAt).getTime()) {
      toast.error('Sessão expirada. Conecte-se e entre novamente antes de salvar a transferência.')
      return
    }

    if (!requesterId) return toast.error("Selecione o solicitante.")
    const totals = new Map<string, number>()
    for (const item of validItems) totals.set(item.productId, (totals.get(item.productId) ?? 0) + item.quantity)
    if ([...totals].some(([id, quantity]) => quantity > (balances.get(id) ?? 0))) return toast.error("Quantidade maior que o saldo disponível na localização de origem.")
    submitting.current = true
    setIsSubmitting(true)
    const payloadItems = validItems.map(i => ({
      productId: i.productId,
      quantity: i.quantity,
      unitId: products.find(p => p.id === i.productId)?.unitId || ""
    }))
    if (payloadItems.some(i => !i.unitId)) {
      toast.error("Produto sem unidade de medida definida.")
      submitting.current = false
      setIsSubmitting(false)
      return
    }

    const payload = { version: 2, sourceLocationId, destinationLocationId, requesterId, notes, items: payloadItems }
    if (pendingPayload.current && pendingPayload.current !== JSON.stringify(payload)) {
      submitting.current = false
      setIsSubmitting(false)
      toast.error("Há uma confirmação pendente. Restaure os dados enviados e tente novamente antes de criar outra transferência.")
      return
    }
    pendingPayload.current = JSON.stringify(payload)
    if (!navigator.onLine) {
      try {
        await queueOfflineOperation('CREATE_TRANSFER', payload, userId, { entityId: submissionKey.current })
        toast.success("Transferência salva neste dispositivo. Sincronizaremos ao reconectar.")
        setLocalStocks(current => {
          const updated = current.map(stock => {
            const quantity = totals.get(stock.productId) ?? 0
            if (stock.locationId === sourceLocationId) return { ...stock, quantity: stock.quantity - quantity }
            if (stock.locationId === destinationLocationId) return { ...stock, quantity: stock.quantity + quantity }
            return stock
          })
          for (const [productId, quantity] of totals) {
            if (!updated.some(stock => stock.locationId === destinationLocationId && stock.productId === productId)) {
              updated.push({ productId, quantity, locationId: destinationLocationId, warehouseId: destinationWarehouseId })
            }
          }
          return updated
        })
        pendingPayload.current = null
        submissionKey.current = crypto.randomUUID()
        setItems([{ id: crypto.randomUUID(), productId: "", quantity: 1 }])
      } catch (err) {
        toast.error("Erro ao salvar offline: " + (err instanceof Error ? err.message : "Erro desconhecido"))
      } finally {
        submitting.current = false
        setIsSubmitting(false)
      }
      return
    }

    try {
      const response = await fetch("/api/sync/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payload, userId, idempotencyKey: submissionKey.current })
      })
      const result = await response.json()
      if (!response.ok) {
        if (response.status < 500 && !result.error?.includes("alterada")) pendingPayload.current = null
        toast.error(result.error || "Falha ao transferir. Revise os dados e tente novamente.")
        return
      }
      toast.success("Transferência concluída.")
      router.push("/transfers")
      router.refresh()
    } catch {
      toast.error("Não foi possível confirmar a transferência. Tente novamente para verificar o resultado.")
    } finally {
      submitting.current = false
      setIsSubmitting(false)
    }
  }

  return (
    <>
      {error && (
        <div className="mb-6 p-4 rounded-lg bg-red-50 border border-red-200 flex items-center gap-3 slide-in-">
          <PackageX className="h-5 w-5 text-red-600" />
          <p className="text-sm font-medium text-red-800">{error}</p>
        </div>
      )}
      {scannerOpen && <QRScanner title="QR Code do solicitante" onScanSuccess={scanEmployee} onClose={() => setScannerOpen(false)} />}
      {scanningProductItemId && <QRScanner title="QR Code do produto" onScanSuccess={scanProduct} onClose={() => setScanningProductItemId(null)} />}
      <form onSubmit={handleSubmit} className="space-y-8">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-2">
            <label htmlFor="sourceWarehouse" className="text-sm font-medium">Almoxarifado de origem *</label>
            <Select id="sourceWarehouse" required value={sourceWarehouseId} onChange={e => {
              setSourceWarehouseId(e.target.value)
              setSourceLocationId(warehouses.find(w => w.id === e.target.value)?.locations[0]?.id ?? "")
              setItems([{ id: crypto.randomUUID(), productId: "", quantity: 1 }])
            }}><option value="">Selecione a origem</option>{warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</Select>
          </div>
          <div className="space-y-2">
            <label htmlFor="sourceLocation" className="text-sm font-medium">Localização de origem *</label>
            <Select id="sourceLocation" required value={sourceLocationId} onChange={e => { setSourceLocationId(e.target.value); setItems([{ id: crypto.randomUUID(), productId: "", quantity: 1 }]) }}>
              <option value="">Selecione a localização</option>{sourceLocations.map(l => <option key={l.id} value={l.id}>{l.code}</option>)}
            </Select>
          </div>
          <div className="md:col-span-2 space-y-2">
            <label className="text-sm font-medium">Solicitante *</label>
            <div className="flex gap-2"><div className="flex-1 min-w-0"><SearchableSelect required options={employeeOptions} value={requesterId} onChange={setRequesterId} placeholder="Buscar funcionário" /></div>
              <Button type="button" variant="outline" size="icon" aria-label="Escanear QR Code do solicitante" title="Escanear QR Code do solicitante" onClick={() => setScannerOpen(true)}><Camera className="h-5 w-5" /></Button>
            </div>
          </div>
        </div>

        <div className="space-y-4">
          <h3 className="text-lg font-medium border-b pb-2 flex items-center justify-between">
            Itens a Transferir
            <Button type="button" variant="outline" size="sm" className="h-8 gap-1" onClick={addItem}>
              <Plus className="h-4 w-4" /> Adicionar Item
            </Button>
          </h3>

          {items.map(item => (
            <div key={item.id} className="border rounded-lg p-4 bg-muted flex items-start gap-4">
              <div className="min-w-0 flex-1 grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="space-y-2">
                  <label className="block text-xs font-medium">Produto</label>
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <SearchableSelect
                        required
                        options={productOptions}
                        value={item.productId}
                        onChange={val => updateItem(item.id, "productId", val)}
                        placeholder="Selecione..."
                      />
                    </div>
                    <Button type="button" variant="outline" size="icon" className="h-11 w-11 shrink-0"
                      aria-label="Escanear QR Code do produto" title="Escanear QR Code do produto"
                      onClick={() => {
                        if (!sourceLocationId) return toast.error("Selecione a origem antes de escanear o produto.")
                        setScanningProductItemId(item.id)
                      }}>
                      <Camera className="h-5 w-5" />
                    </Button>
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="block text-xs font-medium">Quantidade a mover</label>
                  <DecimalInput min={0.0001} required value={item.quantity}
                    onValueChange={v => updateItem(item.id, "quantity", v)} />
                  <p className="text-xs text-muted-foreground">Saldo na localização: {(balances.get(item.productId) ?? 0).toLocaleString("pt-BR")} · No almoxarifado: {(warehouseBalances.get(item.productId) ?? 0).toLocaleString("pt-BR")}</p>
                </div>
              </div>
              {items.length > 1 && (
                <Button type="button" variant="ghost" onClick={() => removeItem(item.id)} aria-label="Remover item" className="text-red-500 hover:text-red-700 hover:bg-red-50 mt-6">
                  <PackageX className="h-5 w-5" />
                </Button>
              )}
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-2"><label htmlFor="destinationWarehouse" className="text-sm font-medium">Almoxarifado de destino *</label>
            <Select id="destinationWarehouse" required value={destinationWarehouseId} onChange={e => { setDestinationWarehouseId(e.target.value); setDestinationLocationId(warehouses.find(w => w.id === e.target.value)?.locations[0]?.id ?? "") }}>
              <option value="">Selecione o destino</option>{warehouses.filter(w => w.id !== sourceWarehouseId).map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
            </Select>
          </div>
          <div className="space-y-2"><label htmlFor="destinationLocation" className="text-sm font-medium">Localização de destino *</label>
            <Select id="destinationLocation" required value={destinationLocationId} onChange={e => setDestinationLocationId(e.target.value)}>
              <option value="">Selecione a localização</option>{destinationLocations.map(l => <option key={l.id} value={l.id}>{l.code}</option>)}
            </Select>
          </div>
          <div className="md:col-span-2 space-y-2"><label htmlFor="transferNotes" className="text-sm font-medium">Observações / motivo (opcional)</label>
            <textarea id="transferNotes" value={notes} maxLength={2000} onChange={e => setNotes(e.target.value)} rows={3} className="w-full rounded-md border border-border bg-background p-3 text-sm" />
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-3 pt-6 border-t">
          <Link href="/transfers">
            <Button type="button" variant="outline">Cancelar</Button>
          </Link>
          <Button type="submit" disabled={isSubmitting} className="bg-primary hover:bg-primary/90 text-primary-foreground flex items-center gap-2">
            <ArrowRightLeft className="h-4 w-4" />
            {isSubmitting ? "Salvando..." : "Confirmar transferência"}
          </Button>
        </div>
      </form>
    </>
  )
}
