// netlify/functions/whatsapp-gastos.mjs
// Bot de WhatsApp para cargar gastos/ingresos en la caja de Tienda Total.
// Flujo: le escribís "gasté 80 mil en nafta" → lo interpreta por reglas (sin IA, sin costo) → te pide confirmación
// → al decir "sí" lo guarda en Firebase (movimientos/), con el mismo formato que usa la app.
//
// Variables de entorno (Netlify → Site configuration → Environment variables):
//   WA_VERIFY_TOKEN   texto cualquiera que elegís (se usa al configurar el webhook en Meta)
//   WA_TOKEN          token de acceso de WhatsApp Cloud API (permanente)
//   WA_PHONE_ID       "Phone number ID" del número de prueba de Meta
//   WA_APP_SECRET     "App secret" de la app de Meta (valida que los mensajes vengan de Meta)
//   WA_ALLOWED        tu número, solo dígitos con código de país (ej: 595981123456); varios separados por coma

import crypto from 'node:crypto';

const DB = 'https://tienda-total-py-default-rtdb.firebaseio.com';
const GRAPH = 'https://graph.facebook.com/v21.0';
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

// ── Interpretación por reglas (sin IA, sin costo) ──
const NUMW = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };
const numTok = '(\\d+(?:[.,]\\d+)?|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)';
const aNum = s => NUMW[s] ?? parseFloat(String(s).replace(',', '.'));

// devuelve { monto, resto } (resto = texto sin la parte del monto) o null
function parseMonto(t) {
  let m;
  if ((m = t.match(/\bmedio palo\b/))) return { monto: 500000, resto: t.replace(m[0], ' ') };
  if ((m = t.match(new RegExp(`(?:${numTok}\\s*)?\\b(?:palos?|millon(?:es)?)\\b`)))) return { monto: Math.round((m[1] ? aNum(m[1]) : 1) * 1e6), resto: t.replace(m[0], ' ') };
  if ((m = t.match(new RegExp(`(?:${numTok}\\s*)?\\blucas?\\b`)))) return { monto: Math.round((m[1] ? aNum(m[1]) : 1) * 1000), resto: t.replace(m[0], ' ') };
  if ((m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:mil|k)\b/))) return { monto: Math.round(aNum(m[1]) * 1000), resto: t.replace(m[0], ' ') };
  if ((m = t.match(/\d{1,3}(?:\.\d{3})+/))) return { monto: parseInt(m[0].replace(/\./g, ''), 10), resto: t.replace(m[0], ' ') };
  const nums = [...t.matchAll(/\d+/g)].map(x => x[0]);
  if (nums.length) { const big = nums.sort((a, b) => b.length - a.length)[0]; let v = parseInt(big, 10); if (v < 1000) v *= 1000; /* "80" = 80 mil */ return { monto: v, resto: t.replace(big, ' ') }; }
  return null;
}

const RE_INGRESO = /\b(me pago|me pagaron|me pagan|me pagó|cobre|cobramos|cobro|me transfirio|me transfirieron|me deposito|me depositaron|recibi|entro|entraron|ingreso|vendi|venta)\b/;
const RE_GASTO = /\b(gaste|gastamos|gasto|pague|pagamos|pago|compre|compramos|saque|invertí|invertimos|me cobraron)\b/;

const KW_GASTO = {
  combustible: /\b(nafta|combustible|diesel|gasoil|gasolina|shell|copetrol|petropar|surtidor)\b/,
  publicidad: /\b(publicidad|ads|anuncios?|campana|campanas|meta|facebook|instagram|google|tiktok|pauta)\b/,
  envios: /\b(delivery|envios?|flete|fletes|moto|motoboy|courier|encomienda)\b/,
  proveedores: /\b(proveedor|proveedores|mercaderia|stock|mayorista|compra de mercaderia)\b/,
  comida: /\b(comida|almuerzo|cena|desayuno|merienda|super|supermercado|pizza|hamburguesa|cafe|restaurante|resto|asado|helado|panaderia)\b/,
  salidas: /\b(salida|salidas|bar|cine|boliche|cerveza|cervezas|birra|trago|tragos|fiesta)\b/,
  ande: /\b(ande|luz|agua|essap|internet|wifi|tigo|claro|personal|vox|servicios?)\b/,
  pago_gnb: /\b(pago|pague|pagamos|cancele)\s+(de\s+)?(la\s+)?tarjeta\b|\btarjeta\s+gnb\b.*\b(pago|pague)\b/,
  obra_social: /\b(obra social|ips|seguro medico|prepaga|medico|farmacia)\b/,
};
const KW_INGRESO = {
  rendicion: /\b(rendicion|rendiciones)\b/,
  servicios: /\b(crearte|mgm|cafeteria|cafebreria|servicios?|honorarios|comision|comisiones|anuncios|publicidad|ads|web|pagina)\b/,
  transf_cliente: /\b(cliente|clientes|transferencia cliente)\b/,
};

function detectarRubro(t, categoria, lista) {
  const kw = categoria === 'ingreso' ? KW_INGRESO : KW_GASTO;
  const orden = categoria === 'gasto' ? ['pago_gnb', ...Object.keys(kw).filter(k => k !== 'pago_gnb')] : Object.keys(kw);
  for (const id of orden) if (kw[id].test(t) && lista.some(r => r.id === id)) return id;
  // rubros propios de la app: palabra del nombre/id presente en el mensaje
  for (const r of lista) {
    if (r.id === 'varios') continue;
    const palabras = norm(`${r.nombre} ${r.id}`).split(/[^a-z0-9]+/).filter(w => w.length >= 5 && !['pago', 'tarjeta', 'otros', 'varios', 'servicios'].includes(w));
    if (palabras.some(w => new RegExp(`\\b${w}\\b`).test(t))) return r.id;
  }
  return null;
}

function detectarMet(t) {
  if (/\b(pago|pague|pagamos)\s+(de\s+)?(la\s+)?tarjeta\b/.test(t)) return null;
  if (/\b(tarjeta|gnb|credito)\b/.test(t)) return 'gnb';
  if (/\b(transferencia|transf|transferi|transferencia|banco|ueno|continental|giro|qr|alias|deposito)\b/.test(t)) return 'tr';
  if (/\b(efectivo|cash|billete|billetes)\b/.test(t)) return 'ef';
  return null;
}

function detectarFecha(t) {
  const dias = /\banteayer\b/.test(t) ? 2 : /\bayer\b/.test(t) ? 1 : 0;
  if (!dias) return null;
  const d = new Date(hoyPY() + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - dias);
  return d.toISOString().slice(0, 10);
}

function limpiarDesc(resto) {
  let s = resto
    .replace(RE_INGRESO, ' ').replace(RE_GASTO, ' ')
    .replace(/\b(con|en|por|de|a)\s+(la\s+)?(tarjeta( de credito)?|gnb|efectivo|transferencia|transf|banco|ueno|continental)\b/g, ' ')
    .replace(/\b(ayer|anteayer|hoy)\b/g, ' ')
    .replace(/\b(gs|guaranies|guarani)\b|[$₲,;:.!¡¿?]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 4; i++) s = s.replace(/^(en|de|del|por|para|a|al|el|la|los|las|un|una|unos|unas|me|le|que|fue|fueron|eran|era)\s+/, '').trim();
  s = s.replace(/\s+(en|de|por|para|a|el|la|con)$/, '').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

// Devuelve el mismo JSON que antes devolvía Claude: {accion,categoria,monto,rubroId,desc,met,fecha,pregunta}
async function interpretar(texto, pendiente, rubros) {
  const t = norm(texto).replace(/\s+/g, ' ');
  const hayVerbo = RE_INGRESO.test(t) || RE_GASTO.test(t);
  const pm = parseMonto(t);

  // corrección de un movimiento pendiente ("eran 90 mil", "fue con tarjeta", "es de combustible")
  if (pendiente && !hayVerbo) {
    const m = { ...pendiente };
    let cambio = false;
    if (pm && pm.monto > 0) { m.monto = pm.monto; cambio = true; }
    const met = detectarMet(t); if (met) { m.met = met; cambio = true; }
    const rub = detectarRubro(t, m.categoria, rubros[m.categoria]) || (/\b(varios|otros)\b/.test(t) ? 'varios' : null); if (rub) { m.rubroId = rub; cambio = true; }
    const fecha = detectarFecha(t); if (fecha) { m.fecha = fecha; cambio = true; }
    if (cambio) return { accion: 'cargar', categoria: m.categoria, monto: m.monto, rubroId: m.rubroId, desc: m.desc, met: m.met, fecha: m.fecha };
  }

  if (!pm || !(pm.monto > 0)) {
    return { accion: 'preguntar', pregunta: 'No entendí el monto. Escribilo así: "gasté 80 mil en nafta" o "me pagó Crearte 500 mil".' };
  }
  const categoria = RE_INGRESO.test(t) ? 'ingreso' : 'gasto';
  const rubroId = detectarRubro(t, categoria, rubros[categoria]) || 'varios';
  const met = detectarMet(t) || (categoria === 'gasto' ? 'ef' : 'tr');
  const fecha = detectarFecha(t) || hoyPY();
  const desc = limpiarDesc(pm.resto);
  return { accion: 'cargar', categoria, monto: pm.monto, rubroId, desc, met, fecha };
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
