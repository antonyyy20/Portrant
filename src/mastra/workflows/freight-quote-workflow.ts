import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { z } from 'zod'
import { getPool } from '../../db/pool.js'
import { generateQuotePDFFromRow } from '../../pdf/quote-pdf.js'
import { freightQuoteWorkflowTriggerSchema } from '../lib/freight-quote-schema.js'
import { lookupRateTool } from '../tools/lookup_rate.js'
import { calculateQuoteTotalTool } from '../tools/calculate-quote-total.js'

const HIGH_RISK_USD = 15_000

const lookupOutputSchema = z.object({
  trigger: freightQuoteWorkflowTriggerSchema,
  asOfDate: z.string(),
  lookupOk: z.boolean(),
  totalMatchingRates: z.number(),
  pickedRateId: z.string().uuid(),
  pickedCarrier: z.string().nullable(),
})

const afterCalcSchema = lookupOutputSchema.extend({
  calcOk: z.boolean(),
  calcError: z.string().optional(),
  quotesBreakdownJson: z.any().optional(),
  totalUsd: z.number(),
  marginPercent: z.number(),
  transitDays: z.number().nullable(),
  policyVersion: z.string().optional(),
})

const afterSaveSchema = afterCalcSchema.extend({
  quoteId: z.string().uuid(),
  threadId: z.string(),
  validUntil: z.string(),
  highRisk: z.boolean(),
})

const afterEvalSchema = afterSaveSchema.extend({
  evaluationSummary: z.string(),
})

const finalWorkflowResultSchema = afterEvalSchema.extend({
  /** URL pública si QUOTE_PDF_PUBLIC_BASE_URL; local:ruta o null si no se persistió archivo. */
  pdfUrl: z.string().nullable(),
  pdfByteLength: z.number(),
})

const lookupNacStep = createStep({
  id: 'lookup-nac-rate',
  description: 'Busca tarifa NAC vigente en PostgreSQL (rates).',
  inputSchema: freightQuoteWorkflowTriggerSchema,
  outputSchema: lookupOutputSchema,
  execute: async ({ inputData }) => {
    if (!inputData) throw new Error('Sin input del workflow.')
    const asOf =
      inputData.asOfDate?.trim() ||
      new Date().toISOString().slice(0, 10)

    const exec = lookupRateTool.execute
    if (!exec) throw new Error('lookupRateTool sin execute')
    const lookup = await exec(
      {
        clientId: inputData.clientId,
        origin: inputData.origin,
        destination: inputData.destination,
        cargoType: inputData.cargoType,
        asOfDate: asOf,
      },
      {} as never,
    )

    if (!lookup.ok || lookup.totalMatchingRates < 1 || !lookup.matches[0]) {
      throw new Error(
        lookup.hint ||
          'No hay tarifa NAC para esta ruta y tipo. Usa SeaRates o amplía rates.',
      )
    }

    const first = lookup.matches[0]
    return {
      trigger: inputData,
      asOfDate: lookup.asOfDate,
      lookupOk: true,
      totalMatchingRates: lookup.totalMatchingRates,
      pickedRateId: first.id,
      pickedCarrier: first.carrier,
    }
  },
})

const calculateTotalStep = createStep({
  id: 'calculate-nac-total',
  description: 'Calcula total y breakdown con política portrant-nac-v1.',
  inputSchema: lookupOutputSchema,
  outputSchema: afterCalcSchema,
  execute: async ({ inputData }) => {
    if (!inputData) throw new Error('Sin datos del paso anterior.')
    const exec = calculateQuoteTotalTool.execute
    if (!exec) throw new Error('calculateQuoteTotalTool sin execute')

    const calc = await exec(
      {
        clientId: inputData.trigger.clientId,
        rateId: inputData.pickedRateId,
        volumeCbm: inputData.trigger.volumeCbm,
        containerCount: inputData.trigger.containerCount ?? 1,
        asOfDate: inputData.asOfDate,
      },
      {} as never,
    )

    if (!calc.ok || !calc.breakdown) {
      return {
        ...inputData,
        calcOk: false,
        calcError: calc.error ?? 'Cálculo inválido',
        quotesBreakdownJson: undefined,
        totalUsd: 0,
        marginPercent: 0,
        transitDays: null,
        policyVersion: calc.policyVersion,
      }
    }

    const total = calc.breakdown.totalUsd
    if (!Number.isFinite(total) || total <= 0) {
      return {
        ...inputData,
        calcOk: false,
        calcError: 'total_usd debe ser > 0',
        quotesBreakdownJson: calc.quotesBreakdownJson,
        totalUsd: total,
        marginPercent: calc.breakdown.marginPercent,
        transitDays: calc.breakdown.transitDays,
        policyVersion: calc.policyVersion,
      }
    }

    return {
      ...inputData,
      calcOk: true,
      quotesBreakdownJson: calc.quotesBreakdownJson,
      totalUsd: total,
      marginPercent: calc.breakdown.marginPercent,
      transitDays: calc.breakdown.transitDays,
      policyVersion: calc.policyVersion,
    }
  },
})

const validateCalcStep = createStep({
  id: 'validate-calculation',
  description: 'Validación determinista (schema + total > 0).',
  inputSchema: afterCalcSchema,
  outputSchema: afterCalcSchema,
  execute: async ({ inputData }) => {
    if (!inputData) throw new Error('Sin datos.')
    if (!inputData.calcOk) {
      throw new Error(inputData.calcError ?? 'Cálculo rechazado')
    }
    return inputData
  },
})

const persistQuoteStep = createStep({
  id: 'save-quote-postgres',
  description: 'INSERT en quotes (status sent, source nac).',
  inputSchema: afterCalcSchema,
  outputSchema: afterSaveSchema,
  execute: async ({ inputData }) => {
    if (!inputData) throw new Error('Sin datos.')
    const pool = getPool()
    const t = inputData.trigger
    const threadId =
      t.threadId?.trim() ||
      t.messageId.replace(/[^a-zA-Z0-9_.-]+/g, '_').slice(0, 240)

    const { rows: cr } = await pool.query(
      `SELECT config FROM clients WHERE id = $1::uuid`,
      [t.clientId],
    )
    const validityDays = Number(
      (cr[0]?.config as { quote_config?: { validity_days?: number } } | undefined)
        ?.quote_config?.validity_days ?? 15,
    )
    const marginPct = inputData.marginPercent

    const validUntil = new Date()
    validUntil.setUTCDate(validUntil.getUTCDate() + validityDays)
    const validUntilStr = validUntil.toISOString().slice(0, 10)

    const carrier = inputData.pickedCarrier ?? 'TBN'

    const { rows } = await pool.query(
      `INSERT INTO quotes (
        client_id, thread_id, origin, destination, cargo_type, carrier,
        incoterm, weight_kg, volume_cbm, breakdown, total_usd, margin_percent,
        transit_days, validity_days, valid_until, source, status, exclusions
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10::jsonb, $11, $12,
        $13, $14, $15::date, 'nac', 'sent', $16::text[]
      )
      RETURNING id`,
      [
        t.clientId,
        threadId,
        t.origin,
        t.destination,
        t.cargoType,
        carrier,
        t.incoterm ?? 'FOB',
        t.weightKg ?? null,
        t.volumeCbm ?? null,
        JSON.stringify(inputData.quotesBreakdownJson ?? {}),
        inputData.totalUsd,
        marginPct,
        inputData.transitDays,
        validityDays,
        validUntilStr,
        [], // exclusions: ampliar desde trigger si defines campo
      ],
    )

    const quoteId = String(rows[0].id)
    const highRisk = inputData.totalUsd > HIGH_RISK_USD

    return {
      ...inputData,
      quoteId,
      threadId,
      validUntil: validUntilStr,
      highRisk,
    }
  },
})

const evaluatorStep = createStep({
  id: 'quote-evaluator-llm',
  description:
    'Segunda pasada: agente evaluador confirma coherencia (usa calculate-nac-quote-total).',
  inputSchema: afterSaveSchema,
  outputSchema: afterEvalSchema,
  execute: async ({ inputData, mastra }) => {
    if (!inputData) throw new Error('Sin datos.')
    if (!mastra) throw new Error('Mastra no disponible en el workflow.')

    const agent = mastra.getAgent('quoteEvaluatorAgent')
    const prompt = [
      'Audita esta cotización ya guardada. Debes llamar calculate-nac-quote-total con los mismos parámetros y confirmar APROBADO o RECHAZADO.',
      '',
      `clientId: ${inputData.trigger.clientId}`,
      `rateId: ${inputData.pickedRateId}`,
      `containerCount: ${inputData.trigger.containerCount ?? 1}`,
      `volumeCbm: ${inputData.trigger.volumeCbm ?? 'null'}`,
      `asOfDate: ${inputData.asOfDate}`,
      `quoteId persistido: ${inputData.quoteId}`,
      `totalUsd guardado: ${inputData.totalUsd}`,
      `breakdown JSON (resumen): ${JSON.stringify(inputData.quotesBreakdownJson)}`,
      '',
      inputData.highRisk
        ? 'ALERTA: total > 15000 USD — marca revisión ejecutiva si procede.'
        : 'Riesgo estándar según umbral actual.',
    ].join('\n')

    const out = await agent.generate(
      [{ role: 'user', content: prompt }],
      { maxSteps: 8 },
    )

    const evaluationSummary =
      typeof out.text === 'string' && out.text.length > 0
        ? out.text
        : 'Sin texto de evaluación.'

    return {
      ...inputData,
      evaluationSummary,
    }
  },
})

const generateQuotePdfStep = createStep({
  id: 'generate-quote-pdf',
  description:
    'Genera PDF con branding (clients.config) y actualiza quotes.pdf_url si hay carpeta de salida.',
  inputSchema: afterEvalSchema,
  outputSchema: finalWorkflowResultSchema,
  execute: async ({ inputData }) => {
    if (!inputData) throw new Error('Sin datos.')
    const clientId = inputData.trigger.clientId
    const quoteId = inputData.quoteId

    const { buffer } = await generateQuotePDFFromRow(clientId, quoteId)

    const outDir =
      process.env.QUOTE_PDF_OUTPUT_DIR?.trim() ||
      join(process.cwd(), 'generated-quotes')

    await mkdir(outDir, { recursive: true })
    const filePath = join(outDir, `${quoteId}.pdf`)
    await writeFile(filePath, buffer)

    const base = process.env.QUOTE_PDF_PUBLIC_BASE_URL?.trim()
    const pdfUrl = base
      ? `${base.replace(/\/$/, '')}/${quoteId}.pdf`
      : `local:${filePath}`

    const pool = getPool()
    await pool.query(`UPDATE quotes SET pdf_url = $1::text WHERE id = $2::uuid`, [
      pdfUrl,
      quoteId,
    ])

    return {
      ...inputData,
      pdfUrl,
      pdfByteLength: buffer.length,
    }
  },
})

const freightQuoteWorkflow = createWorkflow({
  id: 'freight-quote-workflow',
  description:
    'Pipeline NAC: lookup → calcular → validar → guardar → evaluador LLM → PDF + pdf_url.',
  inputSchema: freightQuoteWorkflowTriggerSchema,
  outputSchema: finalWorkflowResultSchema,
})
  .then(lookupNacStep)
  .then(calculateTotalStep)
  .then(validateCalcStep)
  .then(persistQuoteStep)
  .then(evaluatorStep)
  .then(generateQuotePdfStep)

freightQuoteWorkflow.commit()

export { freightQuoteWorkflow }
