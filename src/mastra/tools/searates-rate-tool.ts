import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { log } from '../lib/logger.js'

// ─── Tipos internos ───────────────────────────────────────────────────────────

interface SeaRatesRate {
  carrier: string
  totalUsd: number
  transitDays: number
  validFrom: string
  validTo: string
  spot: boolean
  indicative: boolean
  breakdown: {
    pointTariff: Array<{
      name: string
      abbr: string
      price: number
      currency: string
    }>
    routeTariff: Array<{
      name: string
      abbr: string
      price: number
      currency: string
    }>
  }
}

// Mapeo Portrant → nomenclatura SeaRates (ContainerTypes)
const CONTAINER_MAP: Record<string, string> = {
  FCL_20: 'ST20',
  FCL_40: 'ST40',
  FCL_40HC: 'HC40',
  FCL_REF20: 'REF20',
  FCL_REF40: 'REF40',
}

const PORT_COORDS: Record<string, [number, number]> = {
  shanghai: [31.3563, 121.5701],
  ningbo: [29.8683, 121.544],
  shenzhen: [22.5678, 114.2653],
  guangzhou: [22.7291, 113.6208],
  qingdao: [36.0671, 120.3826],
  tianjin: [38.9897, 117.7464],
  yantian: [22.5678, 114.2653],
  miami: [25.7748, -80.1789],
  houston: [29.734, -95.0078],
  'new york': [40.6892, -74.0445],
  'los angeles': [33.7395, -118.2653],
  savannah: [32.0809, -81.0912],
  colon: [9.35, -79.8978],
  cristobal: [9.35, -79.8978],
  balboa: [8.9424, -79.5678],
  panama: [8.9936, -79.5197],
  'panama city': [8.9936, -79.5197],
  manzanillo: [9.2833, -79.7167],
  rodman: [8.9333, -79.5667],
  buenaventura: [3.8801, -77.0311],
  cartagena: [10.391, -75.4794],
  guayaquil: [-2.2653, -79.9006],
}

export function getCoords(city: string): [number, number] | null {
  const normalized = city.toLowerCase().trim()
  if (PORT_COORDS[normalized]) return PORT_COORDS[normalized]
  for (const [key, coords] of Object.entries(PORT_COORDS)) {
    if (normalized.includes(key) || key.includes(normalized.split(' ')[0] ?? '')) {
      return coords
    }
  }
  return null
}

/** SeaRates suele devolver un único objeto `rates`; a veces lista. */
function bundleToArray<T>(x: T | T[] | null | undefined): T[] {
  if (x == null) return []
  return Array.isArray(x) ? x : [x]
}

// ─── Query GraphQL FCL ───────────────────────────────────────────────────────

const RATES_QUERY = `
query GetRates(
  $coordinatesFrom: [Float]!
  $coordinatesTo: [Float]!
  $container: ContainerTypes!
  $date: Date!
) {
  rates(
    shippingType: FCL
    container: $container
    coordinatesFrom: $coordinatesFrom
    coordinatesTo: $coordinatesTo
    date: $date
    includedServices: p2p
    portFromFees: false
    portToFees: false
    expired: false
  ) {
    points {
      location { name country code pointType }
      provider
      routeTariff { name abbr price currency }
      pointTariff { name abbr price currency }
      totalPrice
      totalCurrency
      transitTime { rate port route }
    }
    general {
      shipmentId
      validityFrom
      validityTo
      totalPrice
      totalCurrency
      totalTransitTime
      spot
      indicative
      spaceGuarantee
      expired
    }
  }
}
`

async function callSeaRates(
  query: string,
  variables?: Record<string, unknown>,
): Promise<unknown> {
  const token = process.env.SEARATES_TOKEN?.trim()
  if (!token) throw new Error('Falta SEARATES_TOKEN en las variables de entorno')

  const res = await fetch('https://rates.searates.com/graphql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(variables != null ? { query, variables } : { query }),
    signal: AbortSignal.timeout(15_000),
  })

  if (!res.ok) {
    throw new Error(`SeaRates HTTP ${res.status}: ${res.statusText}`)
  }

  const json = (await res.json()) as {
    errors?: { message: string }[]
    data?: unknown
  }

  if (json.errors?.length) {
    throw new Error(`SeaRates GraphQL error: ${json.errors[0].message}`)
  }

  return json.data
}

function normalizeRates(rawBundles: unknown[]): SeaRatesRate[] {
  if (!rawBundles.length) return []

  return rawBundles
    .filter((r) => {
      const g = (r as { general?: { totalPrice?: number; expired?: boolean } })
        .general
      const total = g?.totalPrice ?? 0
      return total > 0 && !g?.expired
    })
    .map((r) => {
      const raw = r as {
        general?: Record<string, unknown>
        points?: Array<{
          provider?: string
          routeTariff?: SeaRatesRate['breakdown']['routeTariff']
          pointTariff?: SeaRatesRate['breakdown']['pointTariff']
        }>
      }
      const general = raw.general ?? {}
      const points = raw.points ?? []

      const carrier =
        points.find((p) => p.provider)?.provider ?? 'TBN'

      const routeTariffs = points.flatMap((p) => p.routeTariff ?? [])
      const pointTariffs = points.flatMap((p) => p.pointTariff ?? [])

      const totalPrice = Number(general.totalPrice ?? 0)

      return {
        carrier,
        totalUsd: Math.round(totalPrice),
        transitDays: Number(general.totalTransitTime ?? 0),
        validFrom: String(general.validityFrom ?? ''),
        validTo: String(general.validityTo ?? ''),
        spot: Boolean(general.spot ?? false),
        indicative: Boolean(general.indicative ?? false),
        breakdown: {
          pointTariff: pointTariffs,
          routeTariff: routeTariffs,
        },
      }
    })
    .sort((a, b) => a.totalUsd - b.totalUsd)
}

const rateRowOut = z.object({
  carrier: z.string(),
  totalUsd: z.number(),
  transitDays: z.number(),
  validFrom: z.string(),
  validTo: z.string(),
  spot: z.boolean(),
  indicative: z.boolean(),
})

export const searatesRateTool = createTool({
  id: 'get_spot_rate_searates',
  description: `Consulta tarifas spot en tiempo real desde SeaRates (GraphQL) para FCL.
Úsala como fallback cuando no hay tarifa NAC en base de datos.
Devuelve opciones ordenadas por precio ascendente (top 5 en resumen).
Requiere SEARATES_TOKEN. Origen/destino deben resolverse a puertos conocidos (coords internas).`,
  inputSchema: z.object({
    origin: z
      .string()
      .describe(
        'Ciudad o puerto de origen (ej. shanghai, miami). Se normaliza a minúsculas.',
      ),
    destination: z
      .string()
      .describe('Ciudad o puerto de destino (ej. colon, balboa).'),
    cargoType: z
      .enum(['FCL_20', 'FCL_40', 'FCL_40HC'])
      .describe('Tipo de contenedor FCL.'),
    date: z
      .string()
      .optional()
      .describe('Fecha de embarque YYYY-MM-DD. Por defecto: ~2 semanas desde hoy.'),
  }),
  outputSchema: z.object({
    found: z.boolean(),
    rates: z.array(rateRowOut),
    bestRate: z
      .object({
        carrier: z.string(),
        totalUsd: z.number(),
        transitDays: z.number(),
        validUntil: z.string(),
      })
      .optional(),
    message: z.string().optional(),
    source: z.literal('searates'),
  }),
  execute: async (inputData) => {
    const { origin, destination, cargoType, date } = inputData

    const coordsFrom = getCoords(origin)
    const coordsTo = getCoords(destination)
    const portList = Object.keys(PORT_COORDS).join(', ')

    if (!coordsFrom) {
      return {
        found: false,
        rates: [],
        message: `Puerto de origen no reconocido: "${origin}". Referencia: ${portList}`,
        source: 'searates' as const,
      }
    }

    if (!coordsTo) {
      return {
        found: false,
        rates: [],
        message: `Puerto de destino no reconocido: "${destination}". Referencia: ${portList}`,
        source: 'searates' as const,
      }
    }

    const embarqueDate =
      date?.trim() ||
      new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

    const container = CONTAINER_MAP[cargoType] ?? 'ST40'

    log('info', 'searates_query', {
      origin,
      destination,
      cargoType,
      container,
      date: embarqueDate,
      coordsFrom,
      coordsTo,
    })

    try {
      const data = (await callSeaRates(RATES_QUERY, {
        coordinatesFrom: coordsFrom,
        coordinatesTo: coordsTo,
        container,
        date: embarqueDate,
      })) as { rates?: unknown }

      const rawBundles = bundleToArray(data?.rates)
      const normalized = normalizeRates(rawBundles)

      log('info', 'searates_result', {
        origin,
        destination,
        found: normalized.length,
        bestPrice: normalized[0]?.totalUsd,
      })

      if (normalized.length === 0) {
        return {
          found: false,
          rates: [],
          message: `Sin tarifas spot para ${origin} → ${destination} (${cargoType}) fecha ${embarqueDate}`,
          source: 'searates' as const,
        }
      }

      const best = normalized[0]!

      return {
        found: true,
        rates: normalized.slice(0, 5).map((r) => ({
          carrier: r.carrier,
          totalUsd: r.totalUsd,
          transitDays: r.transitDays,
          validFrom: r.validFrom,
          validTo: r.validTo,
          spot: r.spot,
          indicative: r.indicative,
        })),
        bestRate: {
          carrier: best.carrier,
          totalUsd: best.totalUsd,
          transitDays: best.transitDays,
          validUntil: best.validTo,
        },
        source: 'searates' as const,
      }
    } catch (err) {
      const msg = (err as Error).message
      log('error', 'searates_error', { origin, destination, error: msg })
      return {
        found: false,
        rates: [],
        message: `SeaRates no disponible: ${msg}`,
        source: 'searates' as const,
      }
    }
  },
})

const lclRowOut = z.object({
  shippingType: z.string(),
  carrier: z.string(),
  totalUsd: z.number(),
  transitDays: z.number(),
  validFrom: z.string(),
  validTo: z.string(),
})

export const searatesLCLTool = createTool({
  id: 'get_spot_rate_searates_lcl',
  description: `Consulta tarifas LCL (carga consolidada) vía SeaRates ratesAuto.
Úsala cuando el cliente pide LCL y no hay NAC en base.
Requiere SEARATES_TOKEN; peso en kg obligatorio.`,
  inputSchema: z.object({
    origin: z.string().describe('Puerto de origen'),
    destination: z.string().describe('Puerto de destino'),
    weightKg: z.number().positive().describe('Peso total en kg'),
    volumeCbm: z.number().positive().optional().describe('Volumen en CBM'),
    date: z.string().optional().describe('YYYY-MM-DD'),
  }),
  outputSchema: z.object({
    found: z.boolean(),
    rates: z.array(lclRowOut),
    bestRate: z
      .object({
        carrier: z.string(),
        totalUsd: z.number(),
        transitDays: z.number(),
        validUntil: z.string(),
      })
      .optional(),
    message: z.string().optional(),
    source: z.literal('searates'),
  }),
  execute: async (inputData) => {
    const { origin, destination, weightKg, volumeCbm, date } = inputData

    const coordsFrom = getCoords(origin)
    const coordsTo = getCoords(destination)

    if (!coordsFrom || !coordsTo) {
      return {
        found: false,
        rates: [],
        message: `Coordenadas no encontradas para "${origin}" o "${destination}"`,
        source: 'searates' as const,
      }
    }

    const embarqueDate =
      date?.trim() ||
      new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

    const volLine =
      volumeCbm != null && volumeCbm > 0
        ? `volume: ${volumeCbm}\n        volumeUnit: M3`
        : ''

    const query = `
    {
      ratesAuto(
        coordinatesFrom: [${coordsFrom[0]}, ${coordsFrom[1]}]
        coordinatesTo: [${coordsTo[0]}, ${coordsTo[1]}]
        date: "${embarqueDate}"
        weight: ${weightKg}
        weightUnit: KG
        ${volLine}
        expired: false
      ) {
        shippingType
        rates {
          points {
            provider
            routeTariff { name abbr price currency }
            totalPrice
            totalCurrency
            transitTime { rate }
          }
          general {
            totalPrice
            totalCurrency
            totalTransitTime
            spot
            validityFrom
            validityTo
            expired
          }
        }
      }
    }
    `

    log('info', 'searates_lcl_query', { origin, destination, weightKg, volumeCbm })

    try {
      const token = process.env.SEARATES_TOKEN?.trim()
      if (!token) throw new Error('Falta SEARATES_TOKEN')

      const res = await fetch('https://rates.searates.com/graphql', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(15_000),
      })

      if (!res.ok) {
        throw new Error(`SeaRates HTTP ${res.status}`)
      }

      const json = (await res.json()) as {
        errors?: { message: string }[]
        data?: { ratesAuto?: unknown }
      }

      if (json.errors?.length) {
        throw new Error(json.errors[0].message)
      }

      const auto = json.data?.ratesAuto
      const groups = bundleToArray(auto)

      const allRates = groups
        .flatMap((g) => {
          const shippingType = String(
            (g as { shippingType?: string }).shippingType ?? 'UNKNOWN',
          )
          const ratesList = bundleToArray(
            (g as { rates?: unknown }).rates,
          ) as Array<{
            points?: Array<{ provider?: string }>
            general?: {
              totalPrice?: number
              expired?: boolean
              totalTransitTime?: number
              validityFrom?: string
              validityTo?: string
            }
          }>

          return ratesList
            .filter((r) => {
              const price = r.general?.totalPrice ?? 0
              return !r.general?.expired && price > 0
            })
            .map((r) => ({
              shippingType,
              carrier:
                r.points?.find((p) => p.provider)?.provider ?? 'TBN',
              totalUsd: Math.round(r.general?.totalPrice ?? 0),
              transitDays: r.general?.totalTransitTime ?? 0,
              validFrom: r.general?.validityFrom ?? '',
              validTo: r.general?.validityTo ?? '',
            }))
        })
        .sort((a, b) => a.totalUsd - b.totalUsd)

      if (allRates.length === 0) {
        return {
          found: false,
          rates: [],
          message: `Sin tarifas LCL para ${origin} → ${destination}`,
          source: 'searates' as const,
        }
      }

      const best = allRates[0]!

      return {
        found: true,
        rates: allRates.slice(0, 5),
        bestRate: {
          carrier: best.carrier,
          totalUsd: best.totalUsd,
          transitDays: best.transitDays,
          validUntil: best.validTo,
        },
        source: 'searates' as const,
      }
    } catch (err) {
      log('error', 'searates_lcl_error', { error: (err as Error).message })
      return {
        found: false,
        rates: [],
        message: `SeaRates LCL no disponible: ${(err as Error).message}`,
        source: 'searates' as const,
      }
    }
  },
})
