import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { getPool } from '../../db/pool.js'

const cargoTypeEnum = z.enum([
  'FCL_20',
  'FCL_40',
  'FCL_40HC',
  'LCL',
  'AIR',
])

const rateMatchSchema = z.object({
  id: z.string().uuid(),
  clientId: z.string().uuid(),
  origin: z.string(),
  destination: z.string(),
  cargoType: cargoTypeEnum,
  carrier: z.string().nullable(),
  baseRateUsd: z.number().nullable(),
  ratePerCbm: z.number().nullable(),
  handlingOriginUsd: z.number(),
  handlingDestUsd: z.number(),
  blFeeUsd: z.number(),
  bafUsd: z.number(),
  cafPercent: z.number(),
  pssUsd: z.number(),
  warUsd: z.number(),
  ispsUsd: z.number(),
  transitDays: z.number().nullable(),
  validFrom: z.string(),
  validTo: z.string(),
  active: z.boolean(),
  createdAt: z.string(),
})

export type RateMatch = z.infer<typeof rateMatchSchema>

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number' && !Number.isNaN(v)) return v
  const n = Number.parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}

function numReq(v: unknown): number {
  const n = num(v)
  return n ?? 0
}

function mapRow(row: Record<string, unknown>): RateMatch {
  return {
    id: String(row.id),
    clientId: String(row.client_id),
    origin: String(row.origin),
    destination: String(row.destination),
    cargoType: row.cargo_type as RateMatch['cargoType'],
    carrier: row.carrier != null ? String(row.carrier) : null,
    baseRateUsd: num(row.base_rate_usd),
    ratePerCbm: num(row.rate_per_cbm),
    handlingOriginUsd: numReq(row.handling_origin),
    handlingDestUsd: numReq(row.handling_dest),
    blFeeUsd: numReq(row.bl_fee),
    bafUsd: numReq(row.baf_usd),
    cafPercent: numReq(row.caf_percent),
    pssUsd: numReq(row.pss_usd),
    warUsd: numReq(row.war_usd),
    ispsUsd: numReq(row.isps_usd),
    transitDays: num(row.transit_days),
    validFrom: formatDate(row.valid_from),
    validTo: formatDate(row.valid_to),
    active: Boolean(row.active),
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  }
}

function formatDate(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  if (typeof v === 'string') return v.slice(0, 10)
  return String(v)
}

function normalizeRouteToken(s: string): string {
  return s.trim().toLowerCase()
}

const lookupRateInputSchema = z.object({
  clientId: z
    .string()
    .uuid()
    .describe('UUID del freight forwarder en tabla clients (aislamiento multi-tenant).'),
  origin: z
    .string()
    .min(1)
    .describe(
      'Origen operativo (ciudad puerto región). Se normaliza a minúsculas para coincidir con rates.',
    ),
  destination: z
    .string()
    .min(1)
    .describe('Destino operativo; misma normalización que origin.'),
  cargoType: cargoTypeEnum.describe(
    'Tipo de equipo modal alineado con CHECK de rates: FCL 20/40/HC LCL AIR.',
  ),
  carrier: z
    .string()
    .optional()
    .describe(
      'Opcional: filtra por naviera línea (ej. MSC). Comparación insensible a mayúsculas.',
    ),
  asOfDate: z
    .string()
    .optional()
    .describe(
      'Fecha de vigencia para la consulta en formato YYYY-MM-DD. Por defecto hoy UTC.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Máximo de filas (por defecto 15).'),
})

export const lookupRateTool = createTool({
  id: 'lookup-nac-rate',
  description: `Consulta la tabla rates en PostgreSQL para tarifas NAC del cliente (freight forwarder).
Filtra por client_id, origen, destino y cargo_type; solo filas active = true y donde as_of esté entre valid_from y valid_to inclusive.
Origen y destino se comparan en minúsculas tras trim (convención del esquema).
Para FCL suele aplicarse base_rate_usd; para LCL rate_per_cbm más cargos (handling bl baf etc.).
Si carrier no se indica, devuelve todas las navieras candidatas ordenadas (preferencia del carrier coincidente si lo pasas después no aplica hasta que filtres).
Devuelve totalMatchingRates y las filas en matches.`,
  inputSchema: lookupRateInputSchema,
  outputSchema: z.object({
    ok: z.boolean(),
    clientId: z.string().uuid(),
    normalizedOrigin: z.string(),
    normalizedDestination: z.string(),
    asOfDate: z.string(),
    filters: z.object({
      cargoType: cargoTypeEnum,
      carrier: z.string().nullable(),
    }),
    totalMatchingRates: z.number().int(),
    matches: z.array(rateMatchSchema),
    hint: z.string(),
  }),
  execute: async (input) => {
    const pool = getPool()
    const originQ = normalizeRouteToken(input.origin)
    const destQ = normalizeRouteToken(input.destination)
    const asOf =
      input.asOfDate?.trim() ||
      new Date().toISOString().slice(0, 10)
    const carrierFilter =
      input.carrier?.trim() ? normalizeRouteToken(input.carrier) : null
    const limit = input.limit ?? 15

    const baseParams: unknown[] = [
      input.clientId,
      originQ,
      destQ,
      input.cargoType,
      asOf,
    ]
    let carrierClause = ''
    if (carrierFilter !== null) {
      carrierClause =
        ' AND lower(trim(carrier)) = lower(trim($6::text)) '
      baseParams.push(carrierFilter)
    }

    const whereSql = `
      client_id = $1::uuid
      AND lower(trim(origin)) = $2::text
      AND lower(trim(destination)) = $3::text
      AND cargo_type = $4::text
      AND active = true
      AND valid_from <= $5::date
      AND valid_to >= $5::date
      ${carrierClause}
    `

    const countSql = `
      SELECT COUNT(*)::integer AS c
      FROM rates
      WHERE ${whereSql}
    `
    const countRes = await pool.query(countSql, baseParams)
    const totalMatchingRates = Number(countRes.rows[0]?.c ?? 0)

    const orderSql = `ORDER BY valid_to DESC, carrier ASC NULLS LAST`

    const limitParamIndex = carrierFilter !== null ? 7 : 6
    const dataSql = `
      SELECT
        id,
        client_id,
        origin,
        destination,
        cargo_type,
        carrier,
        base_rate_usd,
        rate_per_cbm,
        handling_origin,
        handling_dest,
        bl_fee,
        baf_usd,
        caf_percent,
        pss_usd,
        war_usd,
        isps_usd,
        transit_days,
        valid_from,
        valid_to,
        active,
        created_at
      FROM rates
      WHERE ${whereSql}
      ${orderSql}
      LIMIT $${limitParamIndex}::integer
    `
    const dataParams = [...baseParams, limit]
    const dataRes = await pool.query(dataSql, dataParams)

    const matches = dataRes.rows.map((row) =>
      mapRow(row as Record<string, unknown>),
    )

    let hint = ''
    if (totalMatchingRates === 0) {
      hint =
        'No hay tarifa activa y vigente para esa combinación. Revisa ortografía de origen/destino (deben coincidir con los guardados en rates), tipo de equipo cargo_type, fecha as_of o naviera.'
    } else if (matches.length < totalMatchingRates) {
      hint = `Hay ${totalMatchingRates} tarifas coincidentes; se devuelven las primeras ${matches.length} por limit.`
    } else {
      hint =
        'Usa base_rate_usd para FCL AIR típicamente; rate_per_cbm para LCL. Suma cargos según política del FF.'
    }

    return {
      ok: totalMatchingRates > 0,
      clientId: input.clientId,
      normalizedOrigin: originQ,
      normalizedDestination: destQ,
      asOfDate: asOf,
      filters: {
        cargoType: input.cargoType,
        carrier: carrierFilter !== null ? input.carrier!.trim() : null,
      },
      totalMatchingRates,
      matches,
      hint,
    }
  },
})
