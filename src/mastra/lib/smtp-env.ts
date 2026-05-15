import type { SmtpConfig } from '../channels/email.sender.js'

function req(name: string): string {
  const v = process.env[name]?.trim()
  if (!v) throw new Error(`Variable de entorno requerida: ${name}`)
  return v
}

export function getSmtpConfigFromEnv(): SmtpConfig {
  return {
    host: req('SMTP_HOST'),
    port: Number.parseInt(process.env.SMTP_PORT ?? '587', 10),
    user: req('SMTP_USER'),
    pass: req('SMTP_PASS'),
  }
}

/** Dirección envelope From para envíos salientes debe coincidir con credenciales si el relay lo exige */
export function getMailFromEnv(): string {
  return req('MAIL_FROM_ADDRESS')
}
