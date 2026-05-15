/**
 * Política de pricing Portrant — versión explícita para auditoría y PDF.
 *
 * POLICY_VERSION: portrant-nac-v1
 *
 * Reglas:
 * - FCL / AIR: flete base = base_rate_usd × containerCount.
 * - LCL: flete base = rate_per_cbm × volumeCbm (volume obligatorio).
 * - BAF: en FCL se multiplica por containerCount (supuesto: celda NAC por TEU/equipo).
 *   En LCL el BAF del contrato se aplica una vez por embarque (sumando al subtotal).
 * - CAF (%): se aplica sobre (flete_base + BAF efectivo) antes del resto de cargos fijos.
 * - Handling origen/destino, BL, PSS, guerra, ISPS: montos fijos del contrato por cotización
 *   (no multiplicados por contenedor en v1; ampliable después).
 * - Margen del FF: margin_percent sobre el subtotal de COSTO (todo lo anterior); el total es costo + margen.
 */

export const PRICING_POLICY_VERSION = 'portrant-nac-v1'

export type CargoTypeCode =
  | 'FCL_20'
  | 'FCL_40'
  | 'FCL_40HC'
  | 'LCL'
  | 'AIR'

export interface NacRateSnapshot {
  id: string
  clientId: string
  origin: string
  destination: string
  cargoType: CargoTypeCode
  carrier: string | null
  baseRateUsd: number | null
  ratePerCbm: number | null
  handlingOriginUsd: number
  handlingDestUsd: number
  blFeeUsd: number
  bafUsd: number
  cafPercent: number
  pssUsd: number
  warUsd: number
  ispsUsd: number
  transitDays: number | null
  validFrom: string
  validTo: string
}

export interface PricingLine {
  key: string
  labelEs: string
  amountUsd: number
}

export interface QuotePricingInput {
  rate: NacRateSnapshot
  volumeCbm?: number
  /** Contenedores equivalentes para LCL = 1 */
  containerCount: number
  marginPercent: number
  /** YYYY-MM-DD — si la tarifa no cubre esta fecha, devolver error (salvo ignoreValidity). */
  asOfDate: string
  ignoreRateValidity?: boolean
}

export interface QuotePricingResult {
  policyVersion: string
  ok: boolean
  error?: string
  warnings: string[]
  lines: PricingLine[]
  /** Suma de líneas de costo (sin margen). */
  subtotalCostUsd: number
  marginPercent: number
  marginUsd: number
  totalUsd: number
  transitDays: number | null
  /** Base sobre la que se calculó CAF (flete + BAF efectivo). */
  cafBaseUsd: number
  /** Importe CAF en USD. */
  cafAmountUsd: number
}

function roundUsd(n: number): number {
  return Math.round(n * 100) / 100
}

function isDateInRange(isoDate: string, from: string, to: string): boolean {
  const d = isoDate.slice(0, 10)
  const f = from.slice(0, 10)
  const t = to.slice(0, 10)
  return d >= f && d <= t
}

export function computeNacQuotePricing(input: QuotePricingInput): QuotePricingResult {
  const warnings: string[] = []
  const { rate, marginPercent, asOfDate, ignoreRateValidity } = input
  const n = Math.max(1, Math.floor(input.containerCount))
  const isLcl = rate.cargoType === 'LCL'

  if (!ignoreRateValidity && !isDateInRange(asOfDate, rate.validFrom, rate.validTo)) {
    return {
      policyVersion: PRICING_POLICY_VERSION,
      ok: false,
      error: `La tarifa ${rate.id} no es válida para la fecha ${asOfDate} (vigencia ${rate.validFrom} → ${rate.validTo}).`,
      warnings,
      lines: [],
      subtotalCostUsd: 0,
      marginPercent,
      marginUsd: 0,
      totalUsd: 0,
      transitDays: rate.transitDays,
      cafBaseUsd: 0,
      cafAmountUsd: 0,
    }
  }

  let oceanUsd = 0
  let bafEffectiveUsd = 0

  if (isLcl) {
    const cbm = input.volumeCbm
    if (cbm == null || cbm <= 0) {
      return {
        policyVersion: PRICING_POLICY_VERSION,
        ok: false,
        error: 'Para LCL debes indicar volumeCbm (> 0).',
        warnings,
        lines: [],
        subtotalCostUsd: 0,
        marginPercent,
        marginUsd: 0,
        totalUsd: 0,
        transitDays: rate.transitDays,
        cafBaseUsd: 0,
        cafAmountUsd: 0,
      }
    }
    const rpc = rate.ratePerCbm
    if (rpc == null || rpc <= 0) {
      return {
        policyVersion: PRICING_POLICY_VERSION,
        ok: false,
        error: 'La tarifa LCL no tiene rate_per_cbm aplicable.',
        warnings,
        lines: [],
        subtotalCostUsd: 0,
        marginPercent,
        marginUsd: 0,
        totalUsd: 0,
        transitDays: rate.transitDays,
        cafBaseUsd: 0,
        cafAmountUsd: 0,
      }
    }
    oceanUsd = roundUsd(rpc * cbm)
    bafEffectiveUsd = roundUsd(rate.bafUsd)
    warnings.push(
      `LCL: flete = ${rpc} USD/CBM × ${cbm} CBM; BAF contrato aplicado una vez (${bafEffectiveUsd} USD).`,
    )
  } else {
    const br = rate.baseRateUsd
    if (br == null || br <= 0) {
      return {
        policyVersion: PRICING_POLICY_VERSION,
        ok: false,
        error: `Para ${rate.cargoType} la tarifa debe incluir base_rate_usd > 0.`,
        warnings,
        lines: [],
        subtotalCostUsd: 0,
        marginPercent,
        marginUsd: 0,
        totalUsd: 0,
        transitDays: rate.transitDays,
        cafBaseUsd: 0,
        cafAmountUsd: 0,
      }
    }
    oceanUsd = roundUsd(br * n)
    bafEffectiveUsd = roundUsd(rate.bafUsd * n)
    warnings.push(
      `FCL/AIR: flete base × ${n} contenedor(es); BAF × ${n} según política portrant-nac-v1.`,
    )
  }

  const cafBaseUsd = roundUsd(oceanUsd + bafEffectiveUsd)
  const cafAmountUsd = roundUsd((cafBaseUsd * rate.cafPercent) / 100)

  const lines: PricingLine[] = []

  if (isLcl) {
    lines.push({
      key: 'ocean_lcl',
      labelEs: `Flete marítimo LCL (${input.volumeCbm} CBM)`,
      amountUsd: oceanUsd,
    })
  } else {
    lines.push({
      key: 'ocean_fcl',
      labelEs:
        rate.cargoType === 'AIR'
          ? `Flete aéreo (tarifa base × ${n})`
          : `Flete marítimo ${rate.cargoType} (× ${n})`,
      amountUsd: oceanUsd,
    })
  }

  lines.push({
    key: 'baf',
    labelEs: isLcl ? 'BAF (Bunker Adjustment Factor)' : `BAF (× ${n})`,
    amountUsd: bafEffectiveUsd,
  })

  lines.push({
    key: 'caf',
    labelEs: `CAF ${rate.cafPercent}% sobre (flete + BAF)`,
    amountUsd: cafAmountUsd,
  })

  lines.push(
    {
      key: 'handling_origin',
      labelEs: 'Handling origen',
      amountUsd: roundUsd(rate.handlingOriginUsd),
    },
    {
      key: 'handling_dest',
      labelEs: 'Handling destino',
      amountUsd: roundUsd(rate.handlingDestUsd),
    },
    {
      key: 'bl_fee',
      labelEs: 'Emisión BL / documentación',
      amountUsd: roundUsd(rate.blFeeUsd),
    },
    {
      key: 'pss',
      labelEs: 'PSS (Peak Season Surcharge)',
      amountUsd: roundUsd(rate.pssUsd),
    },
    {
      key: 'war',
      labelEs: 'War risk',
      amountUsd: roundUsd(rate.warUsd),
    },
    {
      key: 'isps',
      labelEs: 'ISPS / seguridad portuaria',
      amountUsd: roundUsd(rate.ispsUsd),
    },
  )

  const subtotalCostUsd = roundUsd(
    lines.reduce((s, l) => s + l.amountUsd, 0),
  )

  const marginUsd = roundUsd((subtotalCostUsd * marginPercent) / 100)
  const totalUsd = roundUsd(subtotalCostUsd + marginUsd)

  return {
    policyVersion: PRICING_POLICY_VERSION,
    ok: true,
    warnings,
    lines,
    subtotalCostUsd,
    marginPercent,
    marginUsd,
    totalUsd,
    transitDays: rate.transitDays,
    cafBaseUsd,
    cafAmountUsd,
  }
}

export function extractMarginPercentFromClientConfig(
  config: unknown,
  fallback: number,
): number {
  if (config == null || typeof config !== 'object') return fallback
  const m = (config as { margin_percent?: unknown }).margin_percent
  if (typeof m === 'number' && Number.isFinite(m) && m >= 0) return m
  if (typeof m === 'string') {
    const p = Number.parseFloat(m)
    if (Number.isFinite(p) && p >= 0) return p
  }
  return fallback
}
