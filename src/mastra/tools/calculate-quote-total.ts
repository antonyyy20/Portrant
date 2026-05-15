import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { getPool } from '../../db/pool.js'
import {
  computeNacQuotePricing,
  extractMarginPercentFromClientConfig,
  type CargoTypeCode,
  type NacRateSnapshot,
  PRICING_POLICY_VERSION,
} from '../lib/quote-pricing.js'

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number' && !Number.isNaN(v)) return v
  const n = Number.parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}

function numReq(v: unknown): number {
  return num(v) ?? 0
}

function formatDateCol(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  if (typeof v === 'string') return v.slice(0, 10)
  return String(v)
}

function mapRateRow(row: Record<string, unknown>): NacRateSnapshot {
  return {
    id: String(row.id),
    clientId: String(row.client_id),
    origin: String(row.origin),
    destination: String(row.destination),
    cargoType: row.cargo_type as CargoTypeCode,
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
    validFrom: formatDateCol(row.valid_from),
    validTo: formatDateCol(row.valid_to),
  }
}

const pricingLineSchema = z.object({
  key: z.string(),
  labelEs: z.string(),
  amountUsd: z.number(),
})

export const calculateQuoteTotalTool = createTool({
  id: 'calculate-nac-quote-total',
  description: `Calcula el total USD de una cotización NAC usando una fila de la tabla rates y el margen del cliente (clients.config.margin_percent).
Política ${PRICING_POLICY_VERSION}: FCL/AIR usa base_rate_usd × contenedores; LCL usa rate_per_cbm × CBM; CAF sobre (flete+BAF); cargos fijos según tarifa; margen sobre subtotal de costo.
Valida vigencia de la tarifa salvo ignoreRateValidity. Devuelve líneas listas para persistir en quotes.breakdown.`,
  inputSchema: z.object({
    clientId: z.string().uuid().describe('UUID del FF en clients.'),
    rateId: z.string().uuid().describe('UUID de la fila rates seleccionada (lookup).'),
    volumeCbm: z
      .number()
      .positive()
      .optional()
      .describe('Obligatorio si cargo_type es LCL: volumen en CBM.'),
    containerCount: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe('Contenedores para FCL/AIR (por defecto 1).'),
    marginPercentOverride: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe('Si se informa, sustituye el margen de clients.config.'),
    asOfDate: z
      .string()
      .optional()
      .describe('Fecha de validez YYYY-MM-DD (por defecto hoy UTC).'),
    ignoreRateValidity: z
      .boolean()
      .optional()
      .describe('Si true, calcula aunque la tarifa esté fuera de vigencia.'),
  }),
  outputSchema: z.object({
    ok: z.boolean(),
    policyVersion: z.string(),
    error: z.string().optional(),
    warnings: z.array(z.string()),
    rate: z
      .object({
        id: z.string().uuid(),
        origin: z.string(),
        destination: z.string(),
        cargoType: z.string(),
        carrier: z.string().nullable(),
      })
      .optional(),
    breakdown: z
      .object({
        lines: z.array(pricingLineSchema),
        subtotalCostUsd: z.number(),
        cafBaseUsd: z.number(),
        cafAmountUsd: z.number(),
        marginPercent: z.number(),
        marginUsd: z.number(),
        totalUsd: z.number(),
        transitDays: z.number().nullable(),
      })
      .optional(),
    /** Objeto listo para persistir en quotes.breakdown (JSONB). */
    quotesBreakdownJson: z.any().optional(),
  }),
  execute: async (input) => {
    const pool = getPool()
    const asOf =
      input.asOfDate?.trim() ||
      new Date().toISOString().slice(0, 10)

    const rateRes = await pool.query(
      `SELECT *
       FROM rates
       WHERE id = $1::uuid
         AND client_id = $2::uuid
         AND active = true`,
      [input.rateId, input.clientId],
    )

    if (rateRes.rows.length === 0) {
      return {
        ok: false,
        policyVersion: PRICING_POLICY_VERSION,
        error:
          'No se encontró la tarifa activa para ese rateId y clientId (o está inactiva).',
        warnings: [],
      }
    }

    const clientRes = await pool.query(
      `SELECT id, config FROM clients WHERE id = $1::uuid AND active = true`,
      [input.clientId],
    )

    if (clientRes.rows.length === 0) {
      return {
        ok: false,
        policyVersion: PRICING_POLICY_VERSION,
        error: 'Cliente no encontrado o inactivo.',
        warnings: [],
      }
    }

    const config = clientRes.rows[0].config
    const defaultMargin = 15
    const marginPercent =
      input.marginPercentOverride ??
      extractMarginPercentFromClientConfig(config, defaultMargin)

    const rate = mapRateRow(rateRes.rows[0] as Record<string, unknown>)

    const result = computeNacQuotePricing({
      rate,
      volumeCbm: input.volumeCbm,
      containerCount: input.containerCount ?? 1,
      marginPercent,
      asOfDate: asOf,
      ignoreRateValidity: input.ignoreRateValidity ?? false,
    })

    if (!result.ok) {
      return {
        ok: false,
        policyVersion: result.policyVersion,
        error: result.error,
        warnings: result.warnings,
        rate: {
          id: rate.id,
          origin: rate.origin,
          destination: rate.destination,
          cargoType: rate.cargoType,
          carrier: rate.carrier,
        },
      }
    }

    const quotesBreakdownJson = {
      policyVersion: result.policyVersion,
      lines: result.lines.map((l) => ({
        key: l.key,
        labelEs: l.labelEs,
        amountUsd: l.amountUsd,
      })),
      subtotalCostUsd: result.subtotalCostUsd,
      cafBaseUsd: result.cafBaseUsd,
      cafAmountUsd: result.cafAmountUsd,
      marginPercent: result.marginPercent,
      marginUsd: result.marginUsd,
      totalUsd: result.totalUsd,
      transitDays: result.transitDays,
    }

    return {
      ok: true,
      policyVersion: result.policyVersion,
      warnings: result.warnings,
      rate: {
        id: rate.id,
        origin: rate.origin,
        destination: rate.destination,
        cargoType: rate.cargoType,
        carrier: rate.carrier,
      },
      breakdown: {
        lines: result.lines,
        subtotalCostUsd: result.subtotalCostUsd,
        cafBaseUsd: result.cafBaseUsd,
        cafAmountUsd: result.cafAmountUsd,
        marginPercent: result.marginPercent,
        marginUsd: result.marginUsd,
        totalUsd: result.totalUsd,
        transitDays: result.transitDays,
      },
      quotesBreakdownJson,
    }
  },
})
