// Vercel Serverless Function: POST /api/create-payment
// Crea una preferencia real de Checkout Pro en Mercado Pago (sin librerías externas)
// Variables de entorno requeridas en Vercel:
//   MP_ACCESS_TOKEN  -> Tu Access Token de Mercado Pago (Prueba o Producción)
// Opcionales (precios en ARS):
//   MP_PRICE_BRONCE  -> ej: 3000
//   MP_PRICE_PLATA   -> ej: 12000
//   MP_PRICE_ORO     -> ej: 22000

const PLAN_CONFIG = {
  bronce: {
    title: 'IRONFLOW · Plan Bronce (hasta 5 alumnos)',
    priceEnv: 'MP_PRICE_BRONCE',
    defaultPrice: 3000
  },
  plata: {
    title: 'IRONFLOW · Plan Plata (hasta 10 alumnos)',
    priceEnv: 'MP_PRICE_PLATA',
    defaultPrice: 12000
  },
  oro: {
    title: 'IRONFLOW · Plan Oro (alumnos ilimitados)',
    priceEnv: 'MP_PRICE_ORO',
    defaultPrice: 22000
  }
};

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido. Usá POST.' });
  }

  const accessToken = process.env.MP_ACCESS_TOKEN;
  if (!accessToken) {
    return res.status(500).json({
      error: 'Falta configurar MP_ACCESS_TOKEN en Vercel -> Settings -> Environment Variables.'
    });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const planKey = String(body.plan || 'oro').toLowerCase();
    const coachId = String(body.coachId || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const name = String(body.name || 'Profesor').trim();

    const cfg = PLAN_CONFIG[planKey];
    if (!cfg) {
      return res.status(400).json({ error: 'Plan inválido. Debe ser bronce, plata u oro.' });
    }
    if (!coachId) {
      return res.status(400).json({ error: 'Falta coachId para vincular el pago a tu cuenta.' });
    }

    const rawPrice = Number(process.env[cfg.priceEnv]);
    const unitPrice = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : cfg.defaultPrice;

    const proto = req.headers['x-forwarded-proto'] || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const origin = `${proto}://${host}`;

    const preference = {
      items: [
        {
          id: `ironflow-${planKey}`,
          title: cfg.title,
          quantity: 1,
          currency_id: 'ARS',
          unit_price: unitPrice
        }
      ],
      payer: email ? { email, name } : undefined,
      external_reference: `${coachId}|${planKey}`,
      notification_url: `${origin}/api/webhook`,
      back_urls: {
        success: `${origin}/?pago=ok&plan=${encodeURIComponent(planKey)}`,
        pending: `${origin}/?pago=pendiente&plan=${encodeURIComponent(planKey)}`,
        failure: `${origin}/?pago=error&plan=${encodeURIComponent(planKey)}`
      },
      auto_return: 'approved',
      statement_descriptor: 'IRONFLOW'
    };

    const mpRes = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(preference)
    });

    const mpData = await mpRes.json();
    if (!mpRes.ok) {
      return res.status(mpRes.status).json({
        error: mpData.message || 'Mercado Pago rechazó la creación del pago.',
        details: mpData
      });
    }

    const isTestToken = accessToken.startsWith('TEST-');
    const redirectUrl = isTestToken ? (mpData.sandbox_init_point || mpData.init_point) : mpData.init_point;

    return res.status(200).json({
      id: mpData.id,
      init_point: redirectUrl,
      amount_ars: unitPrice,
      plan: planKey,
      sandbox: isTestToken
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Error interno al crear el pago.' });
  }
}

// Vercel Serverless Function: POST/GET /api/webhook
// Recibe la confirmación oficial de Mercado Pago, verifica el pago en el servidor
// y actualiza automáticamente el plan del profesor en Supabase (tabla public.coaches).
// Variables de entorno requeridas en Vercel:
//   MP_ACCESS_TOKEN           -> Access Token de Mercado Pago
//   SUPABASE_URL              -> https://lflzrnqyemytheudrjdg.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY -> Clave service_role de Supabase (Settings -> API)

const VALID_PLANS = new Set(['bronce', 'plata', 'oro']);

module.exports = async function handler(req, res) {
  const accessToken = process.env.MP_ACCESS_TOKEN;
  const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const query = req.query || {};
    const body = typeof req.body === 'string'
      ? JSON.parse(req.body || '{}')
      : (req.body || {});

    const topic = body.type || body.topic || query.type || query.topic || '';
    const paymentId = body?.data?.id || query['data.id'] || query.id || body.id;

    // Ignorar notificaciones que no sean de pago o sin ID
    if (!paymentId || (topic && !String(topic).includes('payment'))) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    if (!accessToken || !supabaseUrl || !serviceKey) {
      console.error('Faltan variables de entorno (MP_ACCESS_TOKEN / SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)');
      return res.status(200).json({ ok: false, error: 'Missing env vars' });
    }

    // Verificar el pago directo contra la API oficial de Mercado Pago (nunca confiar solo en el body)
    const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    if (!mpRes.ok) {
      return res.status(200).json({ ok: false, reason: 'payment_lookup_failed' });
    }
    const payment = await mpRes.json();

    if (payment.status !== 'approved') {
      return res.status(200).json({ ok: true, status: payment.status });
    }

    const extRef = String(payment.external_reference || '');
    const [coachId, rawPlan] = extRef.split('|');
    const plan = String(rawPlan || '').toLowerCase();

    if (!coachId || !VALID_PLANS.has(plan)) {
      return res.status(200).json({ ok: false, reason: 'invalid_external_reference' });
    }

    // Actualizar el plan del profesor en Supabase con service_role
    const sbRes = await fetch(`${supabaseUrl}/rest/v1/coaches?id=eq.${encodeURIComponent(coachId)}`, {
      method: 'PATCH',
      headers: {
        'apikey': serviceKey,
        'Authorization': `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify({ plan })
    });

    if (!sbRes.ok) {
      const errText = await sbRes.text();
      console.error('Error actualizando coach en Supabase:', errText);
      return res.status(200).json({ ok: false, reason: 'supabase_update_failed' });
    }

    return res.status(200).json({ ok: true, updated: true, coachId, plan });
  } catch (err) {
    console.error('Webhook error:', err);
    return res.status(200).json({ ok: false, error: err.message });
  }
}
