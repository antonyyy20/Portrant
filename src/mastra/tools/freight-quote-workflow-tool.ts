import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { freightQuoteWorkflowTriggerSchema } from '../lib/freight-quote-schema.js'

export const freightQuoteWorkflowTool = createTool({
  id: 'run-freight-quote-workflow',
  description:
    'Ejecuta el workflow freight-quote-workflow: lookup NAC en Postgres → calcular total → validar → INSERT quotes → evaluador LLM. Requiere Mastra y DATABASE_URL. El payload debe incluir clientId (UUID del FF) y cargoType (FCL_20|FCL_40|FCL_40HC|LCL|AIR) además de los campos del correo normalizado.',
  inputSchema: freightQuoteWorkflowTriggerSchema,
  outputSchema: z.object({
    ok: z.boolean(),
    runId: z.string(),
    message: z.string(),
    quoteId: z.string().uuid().optional(),
    totalUsd: z.number().optional(),
    highRisk: z.boolean().optional(),
    evaluationSummary: z.string().optional(),
    pdfUrl: z.string().nullable().optional(),
    pdfByteLength: z.number().optional(),
  }),
  execute: async (inputData, context) => {
    const mastra = context?.mastra
    if (!mastra) throw new Error('No hay Mastra enlazado al ejecutar el tool.')

    const wf = mastra.getWorkflow('freightQuoteWorkflow')
    const run = await wf.createRun({ resourceId: inputData.messageId })
    const result = await run.start({ inputData })

    if (result.status !== 'success') {
      const msg =
        result.status === 'failed'
          ? result.error.message
          : `Estado del workflow: ${result.status}`
      return {
        ok: false,
        runId: run.runId,
        message: msg,
      }
    }

    const r = result.result as {
      quoteId: string
      totalUsd: number
      highRisk: boolean
      evaluationSummary: string
    }

    return {
      ok: true,
      runId: run.runId,
      message: 'Cotización NAC generada, evaluada y PDF generado.',
      quoteId: r.quoteId,
      totalUsd: r.totalUsd,
      highRisk: r.highRisk,
      evaluationSummary: r.evaluationSummary,
      pdfUrl: r.pdfUrl ?? null,
      pdfByteLength: r.pdfByteLength,
    }
  },
})
