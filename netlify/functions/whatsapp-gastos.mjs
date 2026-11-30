// netlify/functions/whatsapp-gastos.mjs
// Bot de WhatsApp para cargar gastos/ingresos en la caja de Tienda Total.
// Flujo: le escribís "gasté 80 mil en nafta" → Claude lo interpreta → te pide confirmación
// → al decir "sí" lo guarda en Firebase (movimientos/), con el mismo formato que usa la app.
//
// Variables de entorno (Netlify → Site configuration → Environment variables):
//   WA_VERIFY_TOKEN   texto cualquiera que elegís (se usa al configurar el webhook en Meta)
//   WA_TOKEN          token de acceso de WhatsApp Cloud API (permanente)
//   WA_PHONE_ID       "Phone number ID" del número de prueba de Meta
//   WA_APP_SECRET     "App secret" de la app de Meta (valida que los mensajes vengan de Meta)
//   WA_ALLOWED        tu número, solo dígitos con código de país (ej: 595981123456); varios separados por coma
//   ANTHROPIC_API_KEY clave de la API de Claude

import crypto from 'node:crypto';

const DB = 'https://tienda-total-py-default-rtdb.firebaseio.com';
const GRAPH = 'https://graph.facebook.com/v21.0';
const MODEL = 'claude-haiku-5-5';
const PENDIENTE_MAX_MIN = 60;

// Mismos rubros base que la app (por si config/rubros* todavía no existe)
const RUB_GASTO_BASE = [
  { id: 'publicidad', nombre: 'Publicidad' }, { id: 'envios', nombre: 'Envíos / Delivery' },
  { id: 'proveedores', nombre: 'Proveedores / Mercadería' }, { id: 'comida', nombre: 'Comida' },
  { id: 'salidas', nombre: 'Salidas' }, { id: 'combustible', nombre: 'Combustible' },
  { id: 'ande', nombre: 'Servicios (ANDE, agua, internet)' }, { id: 'pago_gnb', nombre: 'Pago tarjeta GNB' },
  { id: 'tarjeta', nombre: 'Tarjeta de crédito' }, { id: 'obra_social', nombre: 'Obra social' },
  { id: 'varios', nombre: 'Varios' },
];
const RUB_INGRESO_BASE = [
  { id: 'rendicion', nombre: 'Rendición delivery' }, { id: 'transf_cliente', nombre: 'Transferencia cliente' },
  { id: 'servicios', nombre: 'Servicios' }, { id: 'varios', nombre: 'Otros ingresos' },
];
const MET = { ef: 'Efectivo', tr: 'Transferencia', gnb: 'Tarjeta GNB (no resta de la caja)' };

// ── utilidades ──
const hoyPY = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Asuncion' });
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const gs = n => '₲ ' + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const soloDigitos = s => String(s || '').replace(/\D/g, '');
const norm = s => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const fbGet = async p => { const r = await fetch(`${DB}/${p}.json`); return r.ok ? r.json() : null; };
const fbPut = (p, v) => fetch(`${DB}/${p}.json`, { method: 'PUT', body: JSON.stringify(v) });
const fbDel = p => fetch(`${DB}/${p}.json`, { method: 'DELETE' });

async function responder(to, texto) {
  const r = await fetch(`${GRAPH}/${process.env.WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: texto } }),
  });
  if (!r.ok) console.error('WhatsApp send error', r.status, await r.text());
}

async function leerRubros() {
  const [g, i] = await Promise.all([fbGet('config/rubrosGasto'), fbGet('config/rubrosIngreso')]);
  const lista = (v, base) => { const l = v ? Object.values(v).filter(Boolean) : []; return l.length ? l : base; };
  return { gasto: lista(g, RUB_GASTO_BASE), ingreso: lista(i, RUB_INGRESO_BASE) };
}

// ── Claude interpreta el mensaje ──
async function interpretar(texto, pendiente, rubros) {
  const system = `Sos el asistente que carga movimientos de caja de Tienda Total PY (Paraguay, moneda: guaraníes, Gs).
Hoy es ${hoyPY()} (zona America/Asuncion). Interpretá el mensaje y respondé SOLO con un JSON, sin texto extra.

Formato:
{"accion":"cargar"|"preguntar","categoria":"gasto"|"ingreso","monto":número entero en guaraníes,"rubroId":"id de la lista","desc":"descripción corta","met":"ef"|"tr"|"gnb","fecha":"YYYY-MM-DD","pregunta":"solo si accion=preguntar"}

Reglas:
- Montos: "80 mil"/"80k"/"80.000" = 80000; "luca" = 1000; "palo" = 1.000.000; "medio palo" = 500000. Siempre número entero.
- Gasto = plata que sale (gasté, pagué, compré). Ingreso = plata que entra (me pagaron, cobré, entró, me transfirieron).
- rubroId: elegí el más adecuado de la lista de su categoría. Si ninguno encaja, "varios".
- desc: breve y clara, siempre completa (ej: "nafta", "almuerzo con cliente"). Nunca vacía.
- met: ef = efectivo; tr = transferencia/banco/ueno/Continental; gnb = tarjeta GNB o tarjeta de crédito. Si no lo dice: gasto → "ef", ingreso → "tr".
- fecha: hoy salvo que diga "ayer", "anteayer" o una fecha.
- Si falta el monto o no se entiende qué es, accion="preguntar" con una pregunta corta en español.
${pendiente ? `\nHay un movimiento pendiente de confirmar: ${JSON.stringify(pendiente)}\nSi el mensaje lo corrige (ej: "fue con tarjeta", "eran 90 mil"), devolvé el movimiento COMPLETO ya corregido.` : ''}

Rubros de gasto: ${JSON.stringify(rubros.gasto.map(r => ({ id: r.id, nombre: r.nombre })))}
Rubros de ingreso: ${JSON.stringify(rubros.ingreso.map(r => ({ id: r.id, nombre: r.nombre })))}`;

  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 400, system, messages: [{ role: 'user', content: texto }] }),
  });
  if (!r.ok) throw new Error('Claude API ' + r.status + ' ' + (await r.text()));
  const out = (await r.json()).content?.[0]?.text || '';
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('Respuesta sin JSON: ' + out);
  return JSON.parse(m[0]);
}

// Valida lo que devolvió Claude y lo deja en el formato de la app
function normalizar(j, rubros) {
  if (j.accion === 'preguntar') return { pregunta: j.pregunta || '¿Me repetís el monto y en qué fue?' };
  const categoria = j.categoria === 'ingreso' ? 'ingreso' : 'gasto';
  const monto = Math.round(Number(j.monto));
  if (!(monto > 0)) return { pregunta: '¿De cuánto fue?' };
  const lista = rubros[categoria];
  const rub = lista.find(r => r.id === j.rubroId) || lista.find(r => r.id === 'varios') || lista[lista.length - 1];
  const met = ['ef', 'tr', 'gnb'].includes(j.met) ? j.met : categoria === 'gasto' ? 'ef' : 'tr';
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(j.fecha || '') ? j.fecha : hoyPY();
  const desc = String(j.desc || '').trim() || rub.nombre;
  return { mov: { fecha, categoria, tipo: rub.id, rubroId: rub.id, label: rub.nombre, met, monto, desc } };
}

const resumen = m =>
  `${m.categoria === 'gasto' ? '🔻 Gasto' : '🔺 Ingreso'} ${gs(m.monto)}\n` +
  `Rubro: ${m.label}\nDescripción: ${m.desc}\nPago: ${MET[m.met]}\n` +
  `Fecha: ${m.fecha === hoyPY() ? 'hoy' : m.fecha}`;

// ── lógica principal por cada mensaje ──
async function procesarMensaje(from, texto) {
  const t = norm(texto);
  const pend = await fbGet(`botPendientes/${from}`);
  const vigente = pend && Date.now() - new Date(pend.creadoEn).getTime() < PENDIENTE_MAX_MIN * 60000 ? pend.mov : null;

  // deshacer el último que cargó el bot
  if (/^(deshacer|borrar|eliminar|anular)\b/.test(t)) {
    const ultimo = await fbGet(`botUltimo/${from}`);
    if (!ultimo) return responder(from, 'No tengo nada reciente para deshacer.');
    await fbDel(`movimientos/${ultimo.id}`);
    await fbDel(`botUltimo/${from}`);
    return responder(from, `↩️ Borrado: ${gs(ultimo.monto)} · ${ultimo.desc}`);
  }

  if (vigente) {
    // "sí"/"no" valen solo si son el mensaje completo; "no, fue con tarjeta" es una corrección
    const palabras = t.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    const soloDe = set => palabras.length > 0 && palabras.length <= 3 && palabras.every(w => set.has(w));
    const SI = new Set(['si', 's', 'ok', 'dale', 'listo', 'confirmo', 'confirmado', 'va', 'vale', '1', 'y', 'yes', 'cargalo', 'cargala', 'gracias']);
    const NO = new Set(['no', 'n', 'cancelar', 'cancela', 'cancelalo', 'nada', '2', 'nop']);
    const emoji = texto.trim();
    if (soloDe(SI) || emoji === '👍' || emoji === '✅') {
      const id = uid();
      const mov = { ...vigente, id, creadoEn: new Date().toISOString(), origen: 'whatsapp' };
      const r = await fbPut(`movimientos/${id}`, mov);
      if (!r.ok) return responder(from, '⚠️ No pude guardarlo en la app. Probá de nuevo en un rato.');
      await fbDel(`botPendientes/${from}`);
      await fbPut(`botUltimo/${from}`, { id, monto: mov.monto, desc: mov.desc });
      return responder(from, `✅ Cargado en la caja\n${resumen(mov)}\n\n(Escribí "deshacer" para borrarlo)`);
    }
    if (soloDe(NO) || emoji === '❌' || emoji === '👎') {
      await fbDel(`botPendientes/${from}`);
      return responder(from, 'Cancelado, no cargué nada.');
    }
  }

  // mensaje nuevo (o corrección del pendiente)
  const rubros = await leerRubros();
  const res = normalizar(await interpretar(texto, vigente, rubros), rubros);
  if (res.pregunta) return responder(from, res.pregunta);
  await fbPut(`botPendientes/${from}`, { mov: res.mov, creadoEn: new Date().toISOString() });
  return responder(from, `${resumen(res.mov)}\n\n¿Lo cargo? Respondé "sí" o "no" (o corregime: "fue con tarjeta", "eran 90 mil"…)`);
}

// ── endpoint ──
export default async (req) => {
  // Verificación del webhook (Meta hace un GET al configurarlo)
  if (req.method === 'GET') {
    const u = new URL(req.url);
    if (u.searchParams.get('hub.mode') === 'subscribe' && process.env.WA_VERIFY_TOKEN &&
        u.searchParams.get('hub.verify_token') === process.env.WA_VERIFY_TOKEN) {
      return new Response(u.searchParams.get('hub.challenge'), { status: 200 });
    }
    return new Response('Forbidden', { status: 403 });
  }
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const raw = await req.text();

  // Solo aceptar mensajes firmados por Meta
  const secret = process.env.WA_APP_SECRET;
  if (secret) {
    const esperado = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const recibido = req.headers.get('x-hub-signature-256') || '';
    const ok = esperado.length === recibido.length && crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(recibido));
    if (!ok) return new Response('Bad signature', { status: 401 });
  }

  let body;
  try { body = JSON.parse(raw); } catch { return new Response('ok', { status: 200 }); }

  const permitidos = (process.env.WA_ALLOWED || '').split(',').map(soloDigitos).filter(Boolean);

  for (const entry of body.entry || []) {
    for (const ch of entry.changes || []) {
      for (const msg of ch.value?.messages || []) {
        const from = soloDigitos(msg.from);
        if (!permitidos.includes(from)) continue; // ignora números no autorizados

        // Meta reintenta si tardamos: evitar procesar dos veces el mismo mensaje
        const clave = String(msg.id || '').replace(/[^A-Za-z0-9]/g, '_');
        const ultimo = await fbGet(`botEstado/${from}/ultimoMsg`);
        if (ultimo === clave) continue;
        await fbPut(`botEstado/${from}/ultimoMsg`, clave);

        try {
          if (msg.type !== 'text') {
            await responder(from, 'Por ahora solo entiendo mensajes de texto. Escribime el gasto, ej: "gasté 80 mil en nafta".');
          } else {
            await procesarMensaje(from, msg.text?.body || '');
          }
        } catch (e) {
          console.error('Error procesando mensaje', e);
          await responder(from, '⚠️ Se me complicó interpretar eso. Probá de nuevo o escribilo de otra forma.');
        }
      }
    }
  }
  return new Response('ok', { status: 200 });
};
