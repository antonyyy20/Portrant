import type { Mastra } from '@mastra/core/mastra'
import type { ParsedEmail } from '../channels/imap.poller.js'
import {
  formatEmailForVerifier,
  FREIGHT_QUOTE_CHECKLIST_ES,
} from '../lib/freight-quote-schema.js'

/**
 * Punto de enganche recomendado para el EmailHandler del IMAP poller:
 * valida datos de cotización y dispara workflow o correo de seguimiento vía herramientas del agente.
 */
export async function verifyFreightInboundEmail(
  email: ParsedEmail,
  mastra: Mastra,
): Promise<void> {
  const agent = mastra.getAgent('verifierAgent')
  const payload = formatEmailForVerifier(email)

  await agent.generate(
    [
      {
        role: 'user',
        content: [
          `Checklist de referencia:\n${FREIGHT_QUOTE_CHECKLIST_ES}`,
          '',
          'Datos del correo parseado por IMAP (JSON):',
          payload,
        ].join('\n'),
      },
    ],
    {
      mastra,
      maxSteps: 12,
      memory: {
        thread: email.messageId.replace(/[^a-zA-Z0-9_.-]+/g, '_').slice(0, 200),
        resource: email.from,
      },
    },
  )
}
