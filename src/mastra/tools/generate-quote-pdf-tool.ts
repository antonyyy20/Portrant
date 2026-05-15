import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import {
  generateQuotePDFFromRow,
  generateQuotePDFPayload,
  type QuoteForPDF,
  type QuotePricingLine,
} from '../../pdf/quote-pdf.js'
import {
  sendPdfBufferEmail,
  sendQuotePdfEmail,
} from '../../pdf/send-quote-pdf-email.js'

const pricingLineSchema = z.object({
  key: z.string(),
  labelEs: z.string(),
  amountUsd: z.number(),
})

const quotePayloadSchema = z.object({
  quoteId: z.string().uuid(),
  origin: z.string(),
  destination: z.string(),
  cargoType: z.string(),
  carrier: z.string(),
  incoterm: z.string(),
  weightKg: z.number().optional(),
  volumeCbm: z.number().optional(),
  transitDays: z.number().nullable().optional(),
  validUntil: z.string(),
  marginPercent: z.number(),
  pricingLines: z.array(pricingLineSchema),
  subtotalCostUsd: z.number(),
  marginUsd: z.number(),
  totalUsd: z.number(),
  exclusions: z.array(z.string()).optional(),
  contactName: z.string().optional(),
  contactEmail: z.string().optional(),
})

export const generateQuotePdfTool = createTool({
  id: 'generate-quote-pdf',
  description: `Genera un PDF de cotización con branding del cliente (clients.config: company, branding, quote_config).
Modo DB: pasar quoteId + clientId tras persistir quotes.
Modo borrador: pasar quotePayload + clientId cuando aún no hay fila quotes (same shape que breakdown del motor portrant).

Opciones de salida:
- Por defecto pdfBase64 (Buffer encode) para uso en automatizaciones si returnPdfBase64=true.
- Envío por correo opcional si se informan mailTo mailSubject mailText.`,
  inputSchema: z.object({
    clientId: z.string().uuid(),
    quoteId: z.string().uuid().optional().describe('Si existe cotización persistida.'),
    quotePayload: quotePayloadSchema
      .optional()
      .describe('Borrador sin DB: mismos datos que espera el PDF.'),
    returnPdfBase64: z.boolean().optional(),
    mailTo: z.string().email().optional(),
    mailSubject: z.string().optional(),
    mailText: z.string().optional(),
    attachmentFilename: z.string().optional(),
  }),
  outputSchema: z.object({
    ok: z.boolean(),
    byteLength: z.number().optional(),
    pdfBase64: z.string().optional(),
    emailSent: z.boolean().optional(),
    error: z.string().optional(),
  }),
  execute: async (input) => {
    try {
      let buffer: Buffer

      if (input.quoteId) {
        const out = await generateQuotePDFFromRow(input.clientId, input.quoteId)
        buffer = out.buffer
      } else if (input.quotePayload) {
        const p = input.quotePayload
        const lines: QuotePricingLine[] = p.pricingLines.map((l) => ({
          key: l.key,
          labelEs: l.labelEs,
          amountUsd: l.amountUsd,
        }))
        const payload: Omit<QuoteForPDF, 'generatedAt'> = {
          quoteId: p.quoteId,
          origin: p.origin,
          destination: p.destination,
          cargoType: p.cargoType,
          carrier: p.carrier,
          incoterm: p.incoterm,
          weightKg: p.weightKg,
          volumeCbm: p.volumeCbm,
          transitDays: p.transitDays ?? null,
          validUntil: p.validUntil,
          marginPercent: p.marginPercent,
          pricingLines: lines,
          subtotalCostUsd: p.subtotalCostUsd,
          marginUsd: p.marginUsd,
          totalUsd: p.totalUsd,
          exclusions: p.exclusions ?? [],
          contactName: p.contactName,
          contactEmail: p.contactEmail,
        }
        buffer = await generateQuotePDFPayload(input.clientId, payload)
      } else {
        return {
          ok: false,
          error: 'Indica quoteId persistido o quotePayload completo.',
        }
      }

      const wantsMail =
        Boolean(input.mailTo) &&
        Boolean(input.mailSubject) &&
        input.mailText != null

      if (wantsMail) {
        if (input.quoteId) {
          await sendQuotePdfEmail({
            clientId: input.clientId,
            quoteId: input.quoteId,
            to: input.mailTo!,
            subject: input.mailSubject!,
            textBody: input.mailText!,
            filename: input.attachmentFilename,
            pdfBuffer: buffer,
          })
        } else {
          await sendPdfBufferEmail({
            to: input.mailTo!,
            subject: input.mailSubject!,
            textBody: input.mailText!,
            pdfBuffer: buffer,
            filename: input.attachmentFilename,
          })
        }
        return {
          ok: true,
          byteLength: buffer.length,
          emailSent: true,
          ...(input.returnPdfBase64 === true && {
            pdfBase64: buffer.toString('base64'),
          }),
        }
      }

      return {
        ok: true,
        byteLength: buffer.length,
        ...(input.returnPdfBase64 === true && {
          pdfBase64: buffer.toString('base64'),
        }),
      }
    } catch (e) {
      return {
        ok: false,
        error: (e as Error).message,
      }
    }
  },
})
