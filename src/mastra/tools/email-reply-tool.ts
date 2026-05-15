import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { sendEmail } from '../channels/email.sender.js'
import {
  getMailFromEnv,
  getSmtpConfigFromEnv,
} from '../lib/smtp-env.js'

export const emailReplyTool = createTool({
  id: 'send-quote-followup-email',
  description:
    'Envía un correo al cliente para pedir aclaraciones o datos faltantes. Usar replyToMessageId con el messageId del JSON del correo entrante para mantener el hilo.',
  inputSchema: z.object({
    to: z.string().email().describe('Correo del destinatario normalmente el from del entrada'),
    subject: z
      .string()
      .describe('Asunto sugerido reutiliza el subject original o tema corto'),
    body: z
      .string()
      .describe('Cuerpo en texto plano listando datos faltantes con tono profesional en español'),
    replyToMessageId: z
      .string()
      .optional()
      .describe('Message-ID del mensaje entrante para In-Reply-To y References'),
  }),
  outputSchema: z.object({ sent: z.boolean() }),
  execute: async (input) => {
    const smtp = getSmtpConfigFromEnv()
    const from = getMailFromEnv()
    await sendEmail(
      {
        from,
        to: input.to,
        subject: input.subject,
        text: input.body,
        ...(input.replyToMessageId && {
          inReplyTo: input.replyToMessageId,
          references: input.replyToMessageId,
        }),
      },
      smtp,
    )
    return { sent: true }
  },
})
