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

    // Vencimiento automático a 30 días desde la aprobación del pago
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    // Actualizar el plan y vencimiento del profesor en Supabase con service_role
    const sbRes = await fetch(`${supabaseUrl}/rest/v1/coaches?id=eq.${encodeURIComponent(coachId)}`, {
      method: 'PATCH',
      headers: {
        'apikey': serviceKey,
        'Authorization': `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify({
        plan,
        plan_expires_at: expiresAt
      })
    });

    if (!sbRes.ok) {
      const errText = await sbRes.text();
      console.error('Error actualizando coach en Supabase:', errText);
      return res.status(200).json({ ok: false, reason: 'supabase_update_failed' });
    }

    return res.status(200).json({ ok: true, updated: true, coachId, plan, plan_expires_at: expiresAt });
  } catch (err) {
    console.error('Webhook error:', err);
    return res.status(200).json({ ok: false, error: err.message });
  }
}
