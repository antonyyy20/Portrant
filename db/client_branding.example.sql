-- ─── Ejemplo: branding PDF en clients.config (merge JSONB) ─────────────────
-- Logo: data URI PNG/JPEG (recomendado no superar ~200KB). Alternativa: logo en CDN + URL https.

-- UPDATE clients SET config = config || jsonb_build_object(...)
--   WHERE id = '<UUID_DEL_FF>';

/*
Ejemplo de estructura esperada por src/pdf/quote-pdf.ts:

{
  "margin_percent": 15,
  "imap_user": "...",
  "company": {
    "name": "Colón Logistics S.A.",
    "tagline": "Su socio en logística internacional",
    "address": "Zona Libre de Colón, Edificio 123",
    "phone": "+507 430-0000",
    "email": "cotizaciones@colonlogistics.com",
    "website": "www.colonlogistics.com",
    "ruc": "123-456-78-9",
    "logo_b64": "data:image/png;base64,iVBORw0KGgo..."
  },
  "branding": {
    "primary_color": "#1a3a5c",
    "secondary_color": "#2d6a9f",
    "accent_color": "#e8a020",
    "font": "helvetica"
  },
  "quote_config": {
    "validity_days": 15,
    "margin_percent": 15,
    "show_breakdown": true,
    "show_margin": false,
    "footer_text": "Precios sujetos a disponibilidad de espacio y confirmación del carrier."
  }
}

show_margin: false → el PDF no muestra la fila de honorarios (margen) aunque exista en datos.
*/
