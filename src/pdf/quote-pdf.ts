/**
 * PDF de cotización con branding dinámico (clients.config).
 * HTML → Puppeteer → Buffer. Logo en clients.config.company.logo_b64 (data URI).
 */

import type { Browser } from 'puppeteer-core'

import { getPool } from '../db/pool.js'
import { log } from '../mastra/lib/logger.js'

export interface ClientBranding {
  company: {
    name: string
    tagline?: string
    address?: string
    phone?: string
    email?: string
    website?: string
    ruc?: string
    /** data:image/png;base64,... o URL https (preferible data URI para PDF offline) */
    logo_b64?: string
  }
  branding: {
    primary_color: string
    secondary_color: string
    accent_color: string
    font?: string
  }
  quote_config: {
    validity_days: number
    margin_percent: number
    show_breakdown: boolean
    show_margin: boolean
    footer_text?: string
  }
}

export interface QuotePricingLine {
  key: string
  labelEs: string
  amountUsd: number
}

/** Payload alineado con quotes + breakdown JSON del motor portrant-nac-v1 */
export interface QuoteForPDF {
  quoteId: string
  origin: string
  destination: string
  cargoType: string
  carrier: string
  incoterm: string
  weightKg?: number
  volumeCbm?: number
  transitDays: number | null
  validUntil: string
  marginPercent: number
  pricingLines: QuotePricingLine[]
  subtotalCostUsd: number
  marginUsd: number
  totalUsd: number
  exclusions: string[]
  contactName?: string
  contactEmail?: string
  generatedAt: string
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function fmtUsd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '—'
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** Monto grande del total sin prefijo $ (el símbolo va aparte en el template). */
function fmtUsdPlain(n: number): string {
  if (!Number.isFinite(n)) return '0.00'
  return n.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
}

function fontStack(b: ClientBranding): string {
  const f = (b.branding.font ?? 'helvetica').toLowerCase()
  if (f.includes('times')) return `'Times New Roman', Times, serif`
  if (f.includes('georgia')) return `Georgia, serif`
  return `'Helvetica Neue', Helvetica, Arial, sans-serif`
}

export async function loadClientBranding(
  clientId: string,
): Promise<ClientBranding> {
  const pool = getPool()
  const { rows } = await pool.query(
    `SELECT config FROM clients WHERE id = $1::uuid AND active = true`,
    [clientId],
  )
  const c = rows[0]?.config as Record<string, unknown> | undefined
  const co = (c?.company ?? {}) as Record<string, unknown>
  const br = (c?.branding ?? {}) as Record<string, unknown>
  const qc = (c?.quote_config ?? {}) as Record<string, unknown>

  return {
    company: {
      name: String(co.name ?? 'Freight Forwarder'),
      tagline: co.tagline != null ? String(co.tagline) : undefined,
      address: co.address != null ? String(co.address) : undefined,
      phone: co.phone != null ? String(co.phone) : undefined,
      email: co.email != null ? String(co.email) : undefined,
      website: co.website != null ? String(co.website) : undefined,
      ruc: co.ruc != null ? String(co.ruc) : undefined,
      logo_b64:
        co.logo_b64 != null ? String(co.logo_b64)
        : co.logo_base64 != null ? String(co.logo_base64)
        : undefined,
    },
    branding: {
      primary_color: String(br.primary_color ?? '#0f1d3d'),
      secondary_color: String(br.secondary_color ?? '#1a3a6e'),
      accent_color: String(br.accent_color ?? '#3b7bf8'),
      font: br.font != null ? String(br.font) : undefined,
    },
    quote_config: {
      validity_days: Number(qc.validity_days ?? 15),
      margin_percent: Number(qc.margin_percent ?? 15),
      show_breakdown: qc.show_breakdown !== false,
      show_margin: qc.show_margin === true,
      footer_text:
        qc.footer_text != null ? String(qc.footer_text) : undefined,
    },
  }
}

/** Interpreta breakdown JSONB persistente (+ totales columna quotes). */
export function parseQuotesBreakdown(
  breakdown: unknown,
  rowTotalUsd: number,
  rowMarginPct: number,
): Pick<
  QuoteForPDF,
  'pricingLines' | 'subtotalCostUsd' | 'marginUsd' | 'totalUsd' | 'marginPercent'
> {
  if (!breakdown || typeof breakdown !== 'object') {
    return {
      pricingLines: [],
      subtotalCostUsd: rowTotalUsd,
      marginUsd: 0,
      totalUsd: rowTotalUsd,
      marginPercent: rowMarginPct,
    }
  }
  const o = breakdown as Record<string, unknown>
  const linesRaw = o.lines
  const pricingLines: QuotePricingLine[] = Array.isArray(linesRaw)
    ? linesRaw
        .map((x) => {
          if (!x || typeof x !== 'object') return null
          const l = x as Record<string, unknown>
          const amount = Number(l.amountUsd ?? l.amount ?? 0)
          return {
            key: String(l.key ?? 'line'),
            labelEs: String(l.labelEs ?? l.label ?? 'Concepto'),
            amountUsd: Number.isFinite(amount) ? amount : 0,
          }
        })
        .filter((x): x is QuotePricingLine => x != null)
    : []

  const subtotalCostUsd = Number(
    o.subtotalCostUsd ?? o.subtotal ?? pricingLines.reduce((s, l) => s + l.amountUsd, 0),
  )
  const marginUsd = Number(o.marginUsd ?? o.margen ?? 0)
  const totalUsd = Number(o.totalUsd ?? o.total ?? rowTotalUsd)
  const marginPercent = Number(o.marginPercent ?? rowMarginPct)

  return {
    pricingLines,
    subtotalCostUsd: Number.isFinite(subtotalCostUsd) ? subtotalCostUsd : rowTotalUsd,
    marginUsd: Number.isFinite(marginUsd) ? marginUsd : 0,
    totalUsd: Number.isFinite(totalUsd) ? totalUsd : rowTotalUsd,
    marginPercent: Number.isFinite(marginPercent) ? marginPercent : rowMarginPct,
  }
}

export async function loadQuoteForPdfFromDb(
  clientId: string,
  quoteId: string,
): Promise<QuoteForPDF | null> {
  const pool = getPool()
  const { rows } = await pool.query(
    `SELECT id, origin, destination, cargo_type, carrier, incoterm,
            weight_kg, volume_cbm, transit_days, valid_until, margin_percent,
            breakdown, total_usd, exclusions
     FROM quotes
     WHERE id = $1::uuid AND client_id = $2::uuid`,
    [quoteId, clientId],
  )
  if (rows.length === 0) return null

  const r = rows[0] as Record<string, unknown>
  const totalUsd = Number(r.total_usd ?? 0)
  const marginPct = Number(r.margin_percent ?? 15)
  const parsed = parseQuotesBreakdown(r.breakdown, totalUsd, marginPct)

  const vd = r.valid_until
  const validUntil =
    vd instanceof Date ? vd.toISOString().slice(0, 10) : String(vd ?? '').slice(0, 10)

  const ex = r.exclusions
  const exclusions = Array.isArray(ex) ? ex.map((x) => String(x)) : []

  return {
    quoteId: String(r.id),
    origin: String(r.origin ?? ''),
    destination: String(r.destination ?? ''),
    cargoType: String(r.cargo_type ?? ''),
    carrier: String(r.carrier ?? 'TBN'),
    incoterm: String(r.incoterm ?? 'FOB'),
    weightKg: r.weight_kg != null ? Number(r.weight_kg) : undefined,
    volumeCbm: r.volume_cbm != null ? Number(r.volume_cbm) : undefined,
    transitDays: r.transit_days != null ? Number(r.transit_days) : null,
    validUntil,
    marginPercent: parsed.marginPercent,
    pricingLines: parsed.pricingLines,
    subtotalCostUsd: parsed.subtotalCostUsd,
    marginUsd: parsed.marginUsd,
    totalUsd: parsed.totalUsd,
    exclusions,
    generatedAt: new Date().toLocaleDateString('es-PA', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }),
  }
}

export function buildQuoteHTML(q: QuoteForPDF, b: ClientBranding): string {
  const p = escapeHtml(b.branding.primary_color)
  const a = escapeHtml(b.branding.accent_color)
  const s = escapeHtml(b.branding.secondary_color)
  const ref = escapeHtml(q.quoteId.replace(/-/g, '').slice(0, 8).toUpperCase())
  const tipo = escapeHtml(q.cargoType.replace(/_/g, ' '))

  const cargoLine = [
    q.weightKg ? `${escapeHtml(String(q.weightKg))} kg` : '',
    q.volumeCbm != null ? `${escapeHtml(String(q.volumeCbm))} CBM` : '',
  ]
    .filter(Boolean)
    .join(' · ')

  const logoRaw = b.company.logo_b64?.trim()
  const logoSafe =
    logoRaw &&
    (logoRaw.startsWith('data:image/') ||
      logoRaw.startsWith('https://') ||
      logoRaw.startsWith('http://'))
      ? logoRaw
      : null

  const logoHTML = logoSafe
    ? `<img src="${logoSafe.replace(/"/g, '&quot;')}" alt="${escapeHtml(b.company.name)}" style="max-height:52px;max-width:200px;object-fit:contain">`
    : `<div style="font-size:20px;font-weight:700;color:${p};letter-spacing:-0.4px">${escapeHtml(b.company.name)}</div>`

  const contactSection =
    q.contactName || q.contactEmail
      ? `<div class="card">
      <div class="card-label">Cotización para</div>
      <div class="card-value">${escapeHtml(q.contactName ?? '')}</div>
      <div class="card-sub">${escapeHtml(q.contactEmail ?? '')}</div>
    </div>`
      : `<div class="card">
      <div class="card-label">Tipo de carga</div>
      <div class="card-value">${tipo}</div>
      <div class="card-sub">${cargoLine || escapeHtml('Sin especificar peso/vol')}</div>
    </div>`

  let desgloseHTML = ''
  if (b.quote_config.show_breakdown) {
    const lineRows =
      q.pricingLines.length > 0
        ? q.pricingLines
            .map(
              (l) =>
                `<tr><td>${escapeHtml(l.labelEs)} <span class="abbr">${escapeHtml(l.key)}</span></td><td>${fmtUsd(l.amountUsd)}</td></tr>`,
            )
            .join('')
        : `<tr><td colspan="2">Sin líneas detalladas en breakdown</td></tr>`

    desgloseHTML = `
    <div class="section-label">Desglose de costos</div>
    <table>
      ${lineRows}
    </table>
    <hr class="div">
    <table>
      <tr class="sub-row"><td>Subtotal costos</td><td>${fmtUsd(q.subtotalCostUsd)}</td></tr>
      ${
        b.quote_config.show_margin
          ? `<tr class="margin-row"><td>${escapeHtml(`Honorarios de agencia (${q.marginPercent}%)`)}</td><td>${fmtUsd(q.marginUsd)}</td></tr>`
          : ''
      }
    </table>`
  }

  const contactLine = [b.company.phone, b.company.email, b.company.website]
    .filter(Boolean)
    .map((x) => escapeHtml(String(x)))
    .join(' · ')

  const exclusionList =
    q.exclusions.length > 0
      ? q.exclusions.map((e) => `<li>${escapeHtml(e)}</li>`).join('')
      : '<li>Precios sujetos a confirmación operativa del carrier y disponibilidad de equipo.</li>'

  const transitLbl =
    q.transitDays != null && Number.isFinite(q.transitDays)
      ? `${q.transitDays} días`
      : '—'

  const ff = fontStack(b)

  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:${ff};font-size:12px;color:#1a1a1a;background:#fff;padding:36px 44px}
.header{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:18px;border-bottom:3px solid ${p};margin-bottom:20px}
.brand-sub{font-size:9px;color:#9898a6;text-transform:uppercase;letter-spacing:1px;margin-top:4px}
.meta{text-align:right}
.meta-label{font-size:9px;color:#9898a6;text-transform:uppercase;letter-spacing:1px;margin-bottom:3px}
.meta-id{font-size:16px;font-weight:700;color:${a};font-family:'Courier New',monospace}
.meta-date{font-size:9px;color:#9898a6;margin-top:3px}
.route-banner{background:${p};border-radius:10px;padding:16px 20px;display:flex;justify-content:space-between;align-items:center;margin-bottom:18px}
.route-main{font-size:20px;font-weight:700;color:#fff;letter-spacing:-0.3px}
.route-arrow{color:${a};margin:0 10px}
.route-sub{font-size:10px;color:rgba(255,255,255,0.65);margin-top:4px}
.route-badges{display:flex;gap:8px;align-items:center}
.badge{background:rgba(255,255,255,0.12);border:1px solid rgba(255,255,255,0.2);border-radius:20px;padding:5px 12px;font-size:9px;color:rgba(255,255,255,0.9);text-transform:uppercase;letter-spacing:.5px}
.badge-accent{background:${a};border-color:${a};font-weight:600;color:#fff}
.grid{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:20px}
.card{background:#f7f7f8;border:1px solid #e8e8ee;border-radius:8px;padding:11px 13px}
.card-label{font-size:8px;font-weight:600;text-transform:uppercase;letter-spacing:1px;color:#9898a6;margin-bottom:4px}
.card-value{font-size:12px;font-weight:600;color:#0a0a0b;margin-bottom:2px}
.card-sub{font-size:10px;color:${s};}
.section-label{font-size:8px;font-weight:600;text-transform:uppercase;letter-spacing:1px;color:#9898a6;margin-bottom:8px}
table{width:100%;border-collapse:collapse;margin-bottom:6px}
tr{border-bottom:1px solid #f0f0f5}
tr:last-child{border-bottom:none}
td{padding:6px 0;font-size:11px}
td:last-child{text-align:right;font-family:'Courier New',monospace;font-weight:500;color:#0a0a0b}
td:first-child{color:#4a4a5a}
.abbr{font-size:8px;color:#b0b0b8;margin-left:4px;text-transform:uppercase}
hr.div{border:none;border-top:1px solid #e8e8ee;margin:6px 0}
.sub-row td{padding:7px 0;color:#4a4a5a}
.margin-row td{padding:4px 0;color:#9898a6;font-size:10px;font-style:italic}
.total-box{background:${p};border-radius:10px;padding:16px 20px;display:flex;justify-content:space-between;align-items:center;margin:14px 0 18px}
.total-label{font-size:9px;font-weight:600;color:rgba(255,255,255,.55);text-transform:uppercase;letter-spacing:1px;margin-bottom:4px}
.total-amount{font-size:28px;font-weight:800;color:#fff;font-family:'Courier New',monospace;letter-spacing:-.5px}
.total-curr{font-size:13px;color:${a};margin-left:3px;font-weight:400}
.validity{background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.18);border-radius:8px;padding:9px 14px;text-align:center}
.validity-label{font-size:8px;color:rgba(255,255,255,.5);text-transform:uppercase;letter-spacing:.5px;margin-bottom:3px}
.validity-date{font-size:12px;font-weight:600;color:#fff}
.validity-ref{font-size:9px;color:${a};font-family:'Courier New',monospace;margin-top:2px}
.excl{background:#fffaf0;border:1px solid #f0ddb5;border-left:3px solid #e8a020;border-radius:6px;padding:12px 14px;margin-bottom:18px}
.excl .section-label{color:#b07030;margin-bottom:6px}
.excl ul{list-style:none;padding:0}
.excl ul li{font-size:9px;color:#7a5520;padding:2px 0 2px 12px;position:relative;line-height:1.6}
.excl ul li::before{content:"•";position:absolute;left:3px;color:#e8a020}
.excl-footer{font-size:9px;color:#9898a6;margin-top:8px;border-top:1px solid #f0ddb5;padding-top:7px}
.footer{border-top:1px solid #e8e8ee;padding-top:12px;display:flex;justify-content:space-between;align-items:flex-end}
.footer-company{font-size:9px;color:#4a4a5a;line-height:1.8}
.footer-company strong{font-size:10px;color:${p};display:block;margin-bottom:2px}
.footer-right{font-size:8px;color:#9898a6;text-align:right;line-height:1.8}
.powered{font-size:7px;color:#d0d0d8;text-align:center;margin-top:8px}
</style>
</head>
<body>

<div class="header">
  <div>${logoHTML}<div class="brand-sub">${escapeHtml(b.company.tagline ?? '')}</div></div>
  <div class="meta">
    <div class="meta-label">Cotización de flete</div>
    <div class="meta-id">${ref}</div>
    <div class="meta-date">${escapeHtml(q.generatedAt)}</div>
  </div>
</div>

<div class="route-banner">
  <div>
    <div class="route-main">
      ${escapeHtml(q.origin.toUpperCase())}<span class="route-arrow">→</span>${escapeHtml(q.destination.toUpperCase())}
    </div>
    <div class="route-sub">${escapeHtml(q.carrier)} · ${escapeHtml(transitLbl)} tránsito estimado · ${escapeHtml(q.incoterm)}${cargoLine ? ` · ${cargoLine}` : ''}</div>
  </div>
  <div class="route-badges">
    <div class="badge badge-accent">${tipo}</div>
    <div class="badge">${escapeHtml(q.incoterm)}</div>
  </div>
</div>

<div class="grid">
  ${contactSection}
  <div class="card">
    <div class="card-label">Naviera</div>
    <div class="card-value">${escapeHtml(q.carrier)}</div>
    <div class="card-sub">${escapeHtml(transitLbl)} desde tarifa cargada</div>
  </div>
  <div class="card">
    <div class="card-label">Validez oferta</div>
    <div class="card-value">${escapeHtml(String(b.quote_config.validity_days))} días (config FF)</div>
    <div class="card-sub">Vence según fecha en sistema: ${escapeHtml(q.validUntil)}</div>
  </div>
</div>

${desgloseHTML}

<div class="total-box">
  <div>
    <div class="total-label">Total cotización</div>
    <div class="total-amount">$${fmtUsdPlain(q.totalUsd)}<span class="total-curr">USD</span></div>
  </div>
  <div class="validity">
    <div class="validity-label">Válido hasta</div>
    <div class="validity-date">${escapeHtml(q.validUntil)}</div>
    <div class="validity-ref">Ref: ${ref}</div>
  </div>
</div>

<div class="excl">
  <div class="section-label">Subject to — exclusiones y condiciones</div>
  <ul>${exclusionList}</ul>
  ${b.quote_config.footer_text ? `<div class="excl-footer">${escapeHtml(b.quote_config.footer_text)}</div>` : ''}
</div>

<div class="footer">
  <div class="footer-company">
    <strong>${escapeHtml(b.company.name)}</strong>
    ${b.company.address ? escapeHtml(b.company.address) + '<br>' : ''}
    ${b.company.ruc ? escapeHtml(`RUC: ${b.company.ruc}`) + '<br>' : ''}
    ${contactLine}
  </div>
  <div class="footer-right">
    Generado por Portrant AI · ${escapeHtml(q.generatedAt)}<br>Ref: ${ref}
  </div>
</div>
<div class="powered">Powered by Portrant AI</div>

</body>
</html>`
}

async function launchBrowser(): Promise<Browser> {
  const puppeteer = await import('puppeteer-core')

  const custom =
    process.env.PUPPETEER_EXECUTABLE_PATH?.trim() ||
    process.env.CHROME_EXECUTABLE_PATH?.trim()

  if (custom) {
    return puppeteer.default.launch({
      executablePath: custom,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    })
  }

  try {
    const chromium = await import('@sparticuz/chromium')
    const executablePath = await chromium.default.executablePath()
    return puppeteer.default.launch({
      args: chromium.default.args,
      executablePath,
      headless: true,
    })
  } catch {
    throw new Error(
      'No se encontró navegador para PDF. Define PUPPETEER_EXECUTABLE_PATH apuntando a Chrome/Chromium (local), o usa despliegue Linux con @sparticuz/chromium.',
    )
  }
}

/** Genera PDF en buffer a partir del HTML ya renderizado */
export async function htmlToPdfBuffer(html: string): Promise<Buffer> {
  let browser: Browser | undefined
  try {
    browser = await launchBrowser()
    const page = await browser.newPage()
    await page.setContent(html, { waitUntil: 'load', timeout: 30_000 })
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '0', right: '0', bottom: '0', left: '0' },
    })
    log('info', 'pdf_generated', { bytes: pdf.length })
    return Buffer.from(pdf)
  } finally {
    await browser?.close()
  }
}

export async function generateQuotePDF(
  quote: QuoteForPDF,
  branding: ClientBranding,
): Promise<Buffer> {
  const html = buildQuoteHTML(quote, branding)
  return htmlToPdfBuffer(html)
}

export async function generateQuotePDFFromRow(
  clientId: string,
  quoteId: string,
): Promise<{ buffer: Buffer; branding: ClientBranding; quote: QuoteForPDF }> {
  const quote = await loadQuoteForPdfFromDb(clientId, quoteId)
  if (!quote) throw new Error('Cotización no encontrada para ese cliente.')
  const branding = await loadClientBranding(clientId)
  const buffer = await generateQuotePDF(quote, branding)
  return { buffer, branding, quote }
}

/** Útil si los datos vienen del agente sin fila persistida aún */
export async function generateQuotePDFPayload(
  clientId: string,
  payload: Omit<QuoteForPDF, 'generatedAt'>,
): Promise<Buffer> {
  const branding = await loadClientBranding(clientId)
  const quote: QuoteForPDF = {
    ...payload,
    generatedAt: new Date().toLocaleDateString('es-PA', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }),
  }
  return generateQuotePDF(quote, branding)
}
