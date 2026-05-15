import { sendEmail } from '../mastra/channels/email.sender.js'
import {
  getMailFromEnv,
  getSmtpConfigFromEnv,
} from '../mastra/lib/smtp-env.js'
import { generateQuotePDFFromRow } from './quote-pdf.js'

/** Envío genérico con PDF ya generado (p. ej. borrador sin fila quotes). */
export async function sendPdfBufferEmail(params: {
  to: string
  subject: string
  textBody: string
  htmlBody?: string
  pdfBuffer: Buffer
  from?: string
  filename?: string
}): Promise<void> {
  const smtp = getSmtpConfigFromEnv()
  const from = params.from ?? getMailFromEnv()
  const name =
    params.filename ?? `cotizacion-${Date.now()}.pdf`

  await sendEmail(
    {
      from,
      to: params.to,
      subject: params.subject,
      subjectAsIs: true,
      text: params.textBody,
      html: params.htmlBody,
      attachments: [
        {
          filename: name,
          content: params.pdfBuffer,
          contentType: 'application/pdf',
        },
      ],
    },
    smtp,
  )
}

export async function sendQuotePdfEmail(params: {
  clientId: string
  quoteId: string
  to: string
  from?: string
  subject: string
  textBody: string
  htmlBody?: string
  filename?: string
  /** Si ya generaste el PDF (p. ej. en la tool), evita un segundo render. */
  pdfBuffer?: Buffer
}): Promise<void> {
  const buffer =
    params.pdfBuffer ??
    (
      await generateQuotePDFFromRow(params.clientId, params.quoteId)
    ).buffer
  const smtp = getSmtpConfigFromEnv()
  const from = params.from ?? getMailFromEnv()
  const name =
    params.filename ?? `cotizacion-${params.quoteId.slice(0, 8)}.pdf`

  await sendEmail(
    {
      from,
      to: params.to,
      subject: params.subject,
      subjectAsIs: true,
      text: params.textBody,
      html: params.htmlBody,
      attachments: [
        {
          filename: name,
          content: buffer,
          contentType: 'application/pdf',
        },
      ],
    },
    smtp,
  )
}
