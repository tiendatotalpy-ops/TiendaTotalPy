// netlify/functions/recordatorios-leads.mjs
// Aviso por WhatsApp (al número de WA_ALLOWED) con los leads a los que tenés que escribir hoy.
// Corre cada hora de 8:00 a 20:00 (hora de Paraguay); avisa una sola vez por lead y día.
// Si WhatsApp no deja enviar (ventana de 24hs cerrada), no marca el aviso y reintenta a la hora siguiente.
// Usa las mismas variables de entorno que whatsapp-gastos (WA_TOKEN, WA_PHONE_ID, WA_ALLOWED).

const DB = 'https://tienda-total-py-default-rtdb.firebaseio.com';
const GRAPH = 'https://graph.facebook.com/v21.0';
const hoyPY = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Asuncion' });
const soloDigitos = s => String(s || '').replace(/\D/g, '');
const fechaCorta = f => { const [, m, d] = f.split('-'); return d + '/' + m; };

function linkWA(tel) {
  let n = String(tel || '').replace(/[\s\-().]/g, '');
  if (!n) return '';
  if (n.startsWith('0')) n = '595' + n.slice(1);
  if (!n.startsWith('595') && !n.startsWith('+')) n = '595' + n;
  return 'https://wa.me/' + n.replace('+', '');
}

export default async () => {
  const to = (process.env.WA_ALLOWED || '').split(',').map(soloDigitos).filter(Boolean)[0];
  if (!to || !process.env.WA_TOKEN || !process.env.WA_PHONE_ID) return new Response('Faltan variables de WhatsApp', { status: 500 });

  const r = await fetch(`${DB}/pedidos.json`);
  if (!r.ok) return new Response('No pude leer pedidos: ' + r.status, { status: 500 });
  const peds = (await r.json()) || {};
  const hoy = hoyPY();

  const pendientes = Object.entries(peds).filter(([, p]) => p && p.recordar && !p.recordarHecho && p.recordar <= hoy &&
    p.recordarAvisado !== hoy && p.estado !== 'rechazado' && p.estado !== 'entregado');
  if (!pendientes.length) return new Response('Nada para avisar');

  const lineas = pendientes.map(([, p]) => {
    const atras = p.recordar < hoy ? ` (era para el ${fechaCorta(p.recordar)})` : '';
    return `• ${p.cliente || 'Sin nombre'}${atras}${p.recordarNota ? '\n  📝 ' + p.recordarNota : ''}${p.resumen ? '\n  ' + p.resumen : ''}\n  ${linkWA(p.telefono) || 'sin teléfono'}`;
  });
  const texto = `⏰ Hoy tenés que escribirle a ${pendientes.length === 1 ? '1 lead' : pendientes.length + ' leads'}:\n\n${lineas.join('\n\n')}`;

  const s = await fetch(`${GRAPH}/${process.env.WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: texto } }),
  });
  if (!s.ok) {
    const err = await s.text();
    console.error('WhatsApp send error', s.status, err);
    return new Response('No pude enviar el aviso: ' + s.status, { status: 500 });
  }
  const upd = {};
  for (const [k] of pendientes) upd[`${k}/recordarAvisado`] = hoy;
  await fetch(`${DB}/pedidos.json`, { method: 'PATCH', body: JSON.stringify(upd) });
  return new Response(`Aviso enviado (${pendientes.length})`);
};

// 11:00 a 23:00 UTC = 8:00 a 20:00 en Paraguay (UTC-3 todo el año)
export const config = { schedule: '0 11-23 * * *' };
