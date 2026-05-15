import { z } from 'zod'
import type { ParsedEmail } from '../channels/imap.poller.js'

/** Campos normalizados que el workflow de cotización recibirá (placeholder hasta ampliarlo). */
export const freightQuoteWorkflowInputSchema = z
  .object({
    messageId: z.string().describe('Message-ID del correo entrante (hilo).'),
    clientEmail: z.string().email(),
    clientName: z.string().optional(),
    origin: z.string().min(2).describe('Origen (puerto, ciudad/país o dirección útil para ruta).'),
    destination: z
      .string()
      .min(2)
      .describe('Destino (puerto, ciudad/país o dirección útil para ruta).'),
    commodityDescription: z.string().min(3).describe('Descripción de la mercancía / tipo de carga.'),
    weightKg: z.number().positive().optional(),
    volumeCbm: z.number().positive().optional(),
    packageCount: z.number().int().positive().optional(),
    pallets: z.number().int().positive().optional(),
    isHazardous: z
      .boolean()
      .describe('true si peligrosa o restricciones especiales aplican.'),
    incoterm: z.string().optional(),
    preferredMode: z.enum(['sea', 'air', 'road', 'unknown']).optional(),
    notes: z.string().optional(),
  })
  .refine(
    (d) =>
      d.weightKg != null ||
      d.volumeCbm != null ||
      d.packageCount != null ||
      d.pallets != null,
    {
      message:
        'Se requiere al menos uno: peso (kg), volumen (cbm), cantidad de bultos o pallets.',
    },
  )

export type FreightQuoteWorkflowInput = z.infer<
  typeof freightQuoteWorkflowInputSchema
>

/** Disparo del workflow NAC en Postgres: mismos datos del correo + clientId y equipo (rates). */
export const freightQuoteWorkflowTriggerSchema =
  freightQuoteWorkflowInputSchema.extend({
    clientId: z.string().uuid().describe('UUID del FF en clients (tenant).'),
    cargoType: z.enum(['FCL_20', 'FCL_40', 'FCL_40HC', 'LCL', 'AIR']),
    containerCount: z.number().int().min(1).max(500).optional(),
    threadId: z
      .string()
      .optional()
      .describe('Hilo Mastra/correo; por defecto se deriva de messageId.'),
    asOfDate: z
      .string()
      .optional()
      .describe('YYYY-MM-DD para vigencia de tarifa (hoy UTC si omitido).'),
  })

export type FreightQuoteWorkflowTrigger = z.infer<
  typeof freightQuoteWorkflowTriggerSchema
>

/** Texto para system instructions — lista única de verificación */
export const FREIGHT_QUOTE_CHECKLIST_ES = `
Datos necesarios para solicitar cotización freight (internacional):
1) Origen y destino utilizables para ruta (puertos ciudades/países dirección operativa si aplica).
2) Descripción clara de la mercancía.
3) Al menos uno: peso total estimado (kg), volumen (m³/CBM), número de bultos o pallets.
4) Confirmación explícita si es carga peligrosa o sujeta a restricciones (sí o no interpretable).
 Opcionales recomendadas: incoterm, modal preferido marítimo/aéreo terrestre, ventana fecha, HS si la tiene.
Adjuntos PDF imágenes se listan por nombre y tamaño el cuerpo del correo es la fuente principal para extraer números.
`.trim()

/**
 * Prompt seguro sin volcar adjuntos binarios enormes solo metadatos.
 */
export function formatEmailForVerifier(email: ParsedEmail): string {
  const attachmentsSummary = email.attachments.map(
    (a) =>
      `${a.filename ?? '(sin nombre)'} | ${a.mimeType} | ${a.size} bytes`,
  )

  return JSON.stringify(
    {
      messageId: email.messageId,
      from: email.from,
      fromName: email.fromName,
      subject: email.subject,
      inReplyTo: email.inReplyTo,
      dateIso: email.date.toISOString(),
      textBody: email.text ?? '',
      hasHtmlBody: Boolean(email.html?.length),
      attachmentsSummary,
    },
    null,
    2,
  )
}
