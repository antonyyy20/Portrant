-- ═══════════════════════════════════════════════════════════════════════════
-- Seed de desarrollo — Portrant (ejecutar después de portrant_business_schema.sql)
-- ═══════════════════════════════════════════════════════════════════════════

DO $$
DECLARE
  v_client_id UUID;
BEGIN
  INSERT INTO clients (company_name, plan, config)
  VALUES (
    'Colón Logistics S.A.',
    'starter',
    '{
      "margin_percent": 15,
      "imap_user": "agente@colonlogistics.com",
      "whatsapp_number": "50769000000",
      "preferred_carriers": ["MSC", "Maersk"],
      "common_routes": ["Miami-Colón", "Shanghai-Balboa"]
    }'::jsonb
  )
  RETURNING id INTO v_client_id;

  INSERT INTO users (client_id, email, name, role)
  VALUES (
    v_client_id,
    'juan@colonlogistics.com',
    'Juan García',
    'owner'
  );

  INSERT INTO rates (
    client_id, origin, destination, cargo_type, carrier,
    base_rate_usd, handling_origin, handling_dest, bl_fee, baf_usd, transit_days
  )
  VALUES
    (v_client_id, 'miami', 'colon', 'FCL_20', 'MSC',
      1200, 150, 120, 75, 180, 5),
    (v_client_id, 'miami', 'colon', 'FCL_40', 'MSC',
      1800, 150, 120, 75, 220, 5),
    (v_client_id, 'miami', 'colon', 'FCL_40HC', 'MSC',
      1950, 150, 120, 75, 220, 5),
    (v_client_id, 'miami', 'colon', 'LCL', 'MSC',
      NULL, 150, 120, 75, 0, 7),
    (v_client_id, 'shanghai', 'balboa', 'FCL_40', 'Maersk',
      2800, 200, 150, 85, 320, 28),
    (v_client_id, 'shanghai', 'colon', 'FCL_40', 'MSC',
      2650, 200, 150, 85, 300, 30);

  UPDATE rates
  SET rate_per_cbm = 65
  WHERE client_id = v_client_id
    AND origin = 'miami'
    AND cargo_type = 'LCL';

  RAISE NOTICE 'Cliente seed creado con id: %', v_client_id;
END $$;
