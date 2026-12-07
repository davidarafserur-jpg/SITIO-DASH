// Crea en Stripe el producto, los precios, los Payment Links, los precios de empresa y el cupón
// Fundadores. Se puede correr varias veces: reutiliza lo que ya exista (por lookup_key / metadata).
//   Pruebas:     npm run stripe:prueba          → llave sk_test_ de .env (STRIPE_SECRET_KEY); IDs a .env
//   Producción:  npm run stripe:produccion      → llave sk_live_ de .env (STRIPE_SECRET_KEY_LIVE); IDs a .env.produccion
import Stripe from 'stripe';
import path from 'node:path';
import { actualizarEnv as actualizarEnvBase, cargarEnv, raiz } from './env.mjs';

cargarEnv();
const PRODUCCION = process.argv.includes('--produccion');
const llave = (PRODUCCION ? process.env.STRIPE_SECRET_KEY_LIVE : process.env.STRIPE_SECRET_KEY) || '';
if (PRODUCCION && !/^(sk|rk)_live_/.test(llave)) {
  console.error('\n✖ Para producción pega la llave REAL (sk_live_… o rk_live_…) en .env, en STRIPE_SECRET_KEY_LIVE=\n');
  process.exit(1);
}
if (!PRODUCCION && !/^sk_test_/.test(llave)) {
  console.error('\n✖ Pon tu llave secreta de PRUEBA (sk_test_…) en el archivo .env, en STRIPE_SECRET_KEY=');
  console.error('  Para producción usa: npm run stripe:produccion\n');
  process.exit(1);
}
const actualizarEnv = (cambios) => actualizarEnvBase(cambios, PRODUCCION ? path.join(raiz, '.env.produccion') : undefined);
const stripe = new Stripe(llave);
const sitio = (PRODUCCION ? (process.env.SITE_URL_PRODUCCION || 'https://dashmediccare.com') : (process.env.SITE_URL || 'http://localhost:8888')).replace(/\/$/, '');
console.log(`Modo: ${PRODUCCION ? 'PRODUCCIÓN (cobros reales)' : 'prueba'} · sitio ${sitio}`);

const PLANES = [
  { clave: 'mensual', nombre: 'Mensual', monto: 63684, recurrente: true },
  { clave: 'trimestral', nombre: 'Prepago 3 meses', monto: 191052 },
  { clave: 'anual', nombre: 'Anual (paga 10, recibe 12)', monto: 636840 },
  // Salud Digital familiar: cada familiar $275 + IVA al mes (tarifario DASH INDIVIDUAL). Sin Payment Link:
  // se cobran junto con el titular desde /api/checkout.
  { clave: 'familiar_mensual', nombre: 'Familiar (mensual)', monto: 31900, recurrente: true, sinEnlace: true, familiar: true },
  { clave: 'familiar_anual', nombre: 'Familiar (anual, paga 10 recibe 12)', monto: 319000, sinEnlace: true, familiar: true },
];

const PRODUCTOS = {
  salud_digital: { name: 'DASH MEDIC CARE – Salud Digital', description: 'Membresía Salud Digital (incluye IVA)' },
  salud_digital_familiar: { name: 'Salud Digital – Familiar', description: 'Familiar adicional de la membresía Salud Digital familiar (incluye IVA)' },
};

async function producto(clave = 'salud_digital') {
  // list (no search): la búsqueda de Stripe tarda en ver productos recién creados
  for await (const p of stripe.products.list({ limit: 100, active: true })) {
    if (p.metadata?.dash === clave) return p;
  }
  return stripe.products.create({ ...PRODUCTOS[clave], metadata: { dash: clave } });
}

async function precio(prod, p) {
  const lookup = `dash_salud_digital_${p.clave}${p.familiar ? '_v2' : ''}`;
  const r = await stripe.prices.list({ lookup_keys: [lookup], limit: 1 });
  if (r.data[0]) return r.data[0];
  return stripe.prices.create({
    product: prod.id,
    currency: 'mxn',
    unit_amount: p.monto,
    tax_behavior: 'inclusive',
    lookup_key: lookup,
    nickname: `Salud Digital – ${p.nombre}`,
    ...(p.recurrente ? { recurring: { interval: 'month' } } : {}),
  });
}

async function enlaceExistente(clave) {
  for await (const l of stripe.paymentLinks.list({ limit: 100, active: true })) {
    if (l.metadata?.dash_plan === clave) return l;
  }
  return null;
}

// Ever Health pide nombre, apellido paterno y apellido materno por separado (Stripe permite 3 campos).
const CAMPOS = [
  { key: 'nombre', label: { type: 'custom', custom: 'Nombre(s)' }, type: 'text' },
  { key: 'apellidopaterno', label: { type: 'custom', custom: 'Apellido paterno' }, type: 'text' },
  { key: 'apellidomaterno', label: { type: 'custom', custom: 'Apellido materno' }, type: 'text', optional: true },
];

async function enlace(p, pr) {
  const previo = await enlaceExistente(p.clave);
  if (previo) {
    const claves = (previo.custom_fields || []).map((c) => c.key).join(',');
    if (claves === CAMPOS.map((c) => c.key).join(',')) return previo;
    return stripe.paymentLinks.update(previo.id, { custom_fields: CAMPOS });
  }
  const base = {
    line_items: [{ price: pr.id, quantity: 1 }],
    metadata: { dash_plan: p.clave },
    custom_fields: CAMPOS,
    phone_number_collection: { enabled: true },
    after_completion: { type: 'redirect', redirect: { url: `${sitio}/gracias-membresia.html` } },
  };
  if (p.recurrente) {
    return stripe.paymentLinks.create({ ...base, payment_method_types: ['card'] });
  }
  try {
    return await stripe.paymentLinks.create({ ...base, customer_creation: 'always', payment_method_types: ['card', 'oxxo'] });
  } catch (e) {
    console.warn(`  (OXXO no disponible en tu cuenta: ${e.message}) → sólo tarjeta`);
    return stripe.paymentLinks.create({ ...base, customer_creation: 'always', payment_method_types: ['card'] });
  }
}

const prod = await producto();
console.log(`Producto: ${prod.id}`);
const env = {};
for (const p of PLANES) {
  const pr = await precio(p.familiar ? await producto('salud_digital_familiar') : prod, p);
  const M = p.clave.toUpperCase();
  env[`STRIPE_PRICE_${M}`] = pr.id;
  if (p.sinEnlace) { console.log(`${p.nombre.padEnd(36)} ${pr.id}`); continue; }
  const l = await enlace(p, pr);
  env[`STRIPE_LINK_${M}`] = l.url;
  console.log(`${p.nombre.padEnd(36)} ${pr.id}  ${l.url}`);
}
actualizarEnv(env);

// ---- Precios especiales por empresa (lib/empresas.mjs) y cupón Fundadores
const { EMPRESAS, lookupEmpresa } = await import(new URL('../lib/empresas.mjs', import.meta.url).href);
for (const [codigo, emp] of Object.entries(EMPRESAS)) {
  const clave = `salud_digital_${codigo}`;
  let prodEmp = null;
  for await (const p of stripe.products.list({ limit: 100, active: true })) if (p.metadata?.dash === clave) { prodEmp = p; break; }
  prodEmp ||= await stripe.products.create({
    name: `Salud Digital – ${emp.nombre}`,
    description: `Membresía Salud Digital, precio exclusivo para colaboradores de ${emp.nombre} (incluye IVA)`,
    metadata: { dash: clave, empresa: codigo },
  });
  for (const paq of emp.paquetes) {
    for (const modalidad of ['mensual', 'anual']) {
      const lookup = lookupEmpresa(codigo, paq.clave, modalidad);
      const ya = await stripe.prices.list({ lookup_keys: [lookup], limit: 1 });
      const pr = ya.data[0] || await stripe.prices.create({
        product: prodEmp.id, currency: 'mxn', tax_behavior: 'inclusive', lookup_key: lookup,
        unit_amount: Math.round(paq[modalidad] * 116), // + IVA, en centavos
        nickname: `${emp.nombre} – ${paq.nombre} (${paq.personas} ${paq.personas === 1 ? 'persona' : 'personas'}) ${modalidad}`,
        metadata: { empresa: codigo, paquete: paq.clave, personas: String(paq.personas), modalidad },
        ...(modalidad === 'mensual' ? { recurring: { interval: 'month' } } : {}),
      });
      console.log(`${emp.nombre} ${paq.nombre} ${modalidad}`.padEnd(40), pr.id, `$${pr.unit_amount / 100}`);
    }
  }
  if (emp.fundadores?.cupon) {
    try {
      await stripe.coupons.retrieve(emp.fundadores.cupon);
    } catch {
      await stripe.coupons.create({
        id: emp.fundadores.cupon, percent_off: emp.fundadores.porcentaje, duration: 'once',
        name: `Fundadores ${emp.nombre}`.slice(0, 40), // Stripe: máx. 40 caracteres
        applies_to: { products: [prodEmp.id] },
      });
    }
    console.log(`Cupón ${emp.fundadores.cupon}: ${emp.fundadores.porcentaje}% en el primer pago`);
  }
}
console.log(`\n✔ Listo. Los IDs quedaron guardados en ${PRODUCCION ? '.env.produccion (PRODUCCIÓN)' : '.env (modo prueba)'}.`);
