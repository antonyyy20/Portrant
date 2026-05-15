import { ImapFlow } from 'imapflow'
import { ParsedMail, simpleParser } from 'mailparser'
import { log } from '../lib/logger.js'

export interface ImapConfig {
  clientId: string
  host: string
  port: number
  user: string
  pass: string
  secure?: boolean
  mailbox?: string
  maxEmailsPerCheck?: number
}

export interface ParsedAttachment {
  filename?: string
  mimeType: string
  data: string
  size: number
}

export interface ParsedEmail {
  messageId: string
  from: string
  fromName?: string
  subject?: string
  text: string
  html?: string
  attachments: ParsedAttachment[]
  inReplyTo?: string
  date: Date
  raw: ParsedMail
}

export type EmailHandler = (
  email: ParsedEmail,
  config: ImapConfig
) => Promise<void>

interface PollerState {
  timer: NodeJS.Timeout | null
  running: boolean
}

const pollers = new Map<string, PollerState>()
const POLL_INTERVAL_MS = 60_000
const INITIAL_LOOKBACK_MS = 60 * 60 * 1000
const MESSAGE_TIMEOUT_MS = 30_000

// ─── Timeout helper ────────────────────────────────────────────────────────

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timeout después de ${ms}ms: ${label}`)),
      ms
    )
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

// ─── Construir ParsedEmail ─────────────────────────────────────────────────

function buildParsedEmail(parsed: ParsedMail, messageId: string): ParsedEmail {
  const from = parsed.from?.value[0]
  const inReplyTo = Array.isArray(parsed.inReplyTo)
    ? parsed.inReplyTo[0]
    : parsed.inReplyTo

  const attachments: ParsedAttachment[] = (parsed.attachments ?? [])
    .filter(a =>
      a.contentType.includes('pdf') ||
      a.contentType.startsWith('image/')
    )
    .map(a => ({
      filename: a.filename ?? undefined,
      mimeType: a.contentType,
      data: (a.content as Buffer).toString('base64'),
      size: a.size ?? 0
    }))

  return {
    messageId,
    from: from?.address ?? '',
    fromName: from?.name || undefined,
    subject: parsed.subject || undefined,
    text: parsed.text ?? '',
    html: typeof parsed.html === 'string' ? parsed.html : undefined,
    attachments,
    inReplyTo: inReplyTo || undefined,
    date: parsed.date ?? new Date(),
    raw: parsed
  }
}

// ─── Procesar un mensaje individual ───────────────────────────────────────

async function processMessage(
  client: ImapFlow,
  uid: number,
  source: Buffer,
  config: ImapConfig,
  handler: EmailHandler
): Promise<void> {

  // 1. Marcar como leído
  try {
    await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true })
  } catch (flagErr) {
    log('warn', 'imap_flag_error', {
      clientId: config.clientId,
      uid,
      error: (flagErr as Error).message
    })
  }

  // 2. Parsear
  let parsed: ParsedMail
  try {
    parsed = await simpleParser(source)
  } catch (parseErr) {
    log('error', 'imap_parse_error', {
      clientId: config.clientId,
      uid,
      error: (parseErr as Error).message
    })
    return
  }

  // 3. Validar messageId
  const messageId = parsed.messageId?.trim()
  if (!messageId) {
    log('warn', 'imap_no_message_id', { clientId: config.clientId, uid })
    return
  }

  // 4. Construir y delegar al handler
  const email = buildParsedEmail(parsed, messageId)

  try {
    await handler(email, config)
  } catch (handlerErr) {
    log('error', 'imap_handler_error', {
      clientId: config.clientId,
      messageId,
      error: (handlerErr as Error).message
    })
  }
}

// ─── Check principal ───────────────────────────────────────────────────────

async function checkEmails(
  config: ImapConfig,
  handler: EmailHandler
): Promise<void> {

  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.secure ?? true,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    socketTimeout: 30_000,      // ← timeout de socket
    connectionTimeout: 15_000   // ← timeout de conexión
  })

  try {
    log('info', 'imap_check_start', { clientId: config.clientId })
    await client.connect()
    await client.mailboxOpen(config.mailbox ?? 'INBOX')

    const since = new Date(Date.now() - INITIAL_LOOKBACK_MS)
    const maxPerCheck = config.maxEmailsPerCheck ?? 20

    // Recolectar mensajes primero para no mantener el fetch abierto
    const messages: Array<{ uid: number; source: Buffer }> = []

    for await (const msg of client.fetch(
      { seen: false, since },
      { source: true, uid: true },
      { uid: true }
    )) {
      if (!msg.uid || !msg.source) continue
      messages.push({ uid: msg.uid, source: msg.source })
      if (messages.length >= maxPerCheck) break
    }

    log('info', 'imap_unseen_count', {
      clientId: config.clientId,
      processing: messages.length
    })

    // Procesar cada mensaje con timeout individual
    let processed = 0
    for (const { uid, source } of messages) {
      try {
        await withTimeout(
          processMessage(client, uid, source, config, handler),
          MESSAGE_TIMEOUT_MS,
          `uid ${uid}`
        )
        processed++
      } catch (err) {
        log('error', 'imap_message_timeout_or_error', {
          clientId: config.clientId,
          uid,
          error: (err as Error).message
        })
      }
    }

    log('info', 'imap_check_complete', {
      clientId: config.clientId,
      processed
    })

  } catch (err) {
    log('error', 'imap_check_error', {
      clientId: config.clientId,
      host: config.host,
      error: (err as Error).message
    })
  } finally {
    try { await client.logout() } catch {}
  }
}

// ─── API pública ───────────────────────────────────────────────────────────

export function startPoller(config: ImapConfig, handler: EmailHandler): void {
  if (pollers.has(config.clientId)) {
    log('warn', 'imap_poller_already_running', { clientId: config.clientId })
    return
  }

  log('info', 'imap_poller_started', {
    clientId: config.clientId,
    host: config.host,
    user: config.user
  })

  const state: PollerState = { timer: null, running: false }
  pollers.set(config.clientId, state)

  async function tick() {
    if (state.running) {
      log('warn', 'imap_tick_skipped', { clientId: config.clientId })
      return
    }
    state.running = true
    try {
      await checkEmails(config, handler)
    } finally {
      state.running = false
    }
  }

  void tick()
  state.timer = setInterval(() => void tick(), POLL_INTERVAL_MS)
}

export function stopPoller(clientId: string): void {
  const state = pollers.get(clientId)
  if (!state) return
  if (state.timer) clearInterval(state.timer)
  pollers.delete(clientId)
  log('info', 'imap_poller_stopped', { clientId })
}

export function startAllPollers(
  configs: ImapConfig[],
  handler: EmailHandler
): void {
  configs.forEach((config, index) => {
    setTimeout(() => startPoller(config, handler), index * 5_000)
  })
}

export function stopAllPollers(): void {
  for (const clientId of pollers.keys()) stopPoller(clientId)
}