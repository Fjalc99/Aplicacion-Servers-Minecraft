/**
 * Avisos en un canal de Discord mediante un webhook (un enlace secreto que da
 * Discord en Ajustes del servidor → Integraciones → Webhooks).
 *
 * El enlace se guarda en settings.json ("discord.webhookUrl") y nunca se
 * devuelve a la interfaz: publicInfo() solo dice si está puesto.
 *
 * Los avisos se mandan de uno en uno (cola) y, si Discord dice que vamos
 * demasiado rápido (429), se espera lo que pida. Un fallo nunca rompe nada:
 * se apunta en lastError para enseñarlo en Ajustes.
 */
const fs = require('fs');
const path = require('path');
const settings = require('./settings');
const paths = require('./paths');

const WEBHOOK_PATTERN = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,25}\/[\w-]{20,120}$/;

const EVENTS = {
  start: true, // servidor encendido (con la dirección)
  stop: true, // servidor apagado
  players: true, // jugadores que entran y salen
  crash: true, // el servidor se ha caído
  changes: true, // cambios de mods/versión/config (al encender o con el botón)
  backup: false, // copias de seguridad automáticas
};

const COLORS = { ok: 0x6fa85a, off: 0x8a90a0, bad: 0xc1554a, warn: 0xe8963f };

let fetchImpl = (...args) => fetch(...args);
/** Solo para tests. */
function setFetch(fn) {
  fetchImpl = fn;
}

function config() {
  const saved = settings.readSettings().discord || {};
  return {
    webhookUrl: saved.webhookUrl || null,
    events: { ...EVENTS, ...(saved.events || {}) },
    servers: Array.isArray(saved.servers) ? saved.servers : null, // null = todos
    showAddress: saved.showAddress !== false,
  };
}

let lastError = null;
let lastOkAt = null;

function publicInfo() {
  const c = config();
  return {
    configured: Boolean(c.webhookUrl),
    events: c.events,
    servers: c.servers,
    showAddress: c.showAddress,
    lastError,
    lastOkAt,
  };
}

function save(next) {
  const all = settings.readSettings();
  all.discord = next;
  settings.writeSettings(all);
}

/** Comprueba con Discord que el webhook existe. Devuelve su nombre. */
async function checkWebhook(url) {
  let res;
  try {
    res = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(15000) });
  } catch (err) {
    throw new Error('No se ha podido contactar con Discord. Comprueba la conexión a internet.');
  }
  if (res.status === 401 || res.status === 404) throw new Error('Ese webhook no existe (¿lo has borrado en Discord?). Copia la URL otra vez.');
  if (!res.ok) throw new Error(`Discord ha respondido con un error (${res.status}).`);
  const data = await res.json().catch(() => ({}));
  return data && data.name ? String(data.name) : null;
}

/**
 * Guarda la configuración. webhookUrl vacío = conservar el que haya.
 */
async function setConfig({ webhookUrl, events, servers, showAddress } = {}) {
  const current = config();
  let url = current.webhookUrl;
  let name = null;
  const typed = String(webhookUrl || '').trim();
  if (typed) {
    if (!WEBHOOK_PATTERN.test(typed)) {
      throw new Error('Eso no parece la URL de un webhook de Discord. Cópiala con "Copiar URL de webhook" (empieza por https://discord.com/api/webhooks/).');
    }
    name = await checkWebhook(typed);
    url = typed;
  }
  if (!url) throw new Error('Pega primero la URL del webhook.');
  const clean = { ...current.events };
  for (const key of Object.keys(EVENTS)) if (events && typeof events[key] === 'boolean') clean[key] = events[key];
  save({
    webhookUrl: url,
    events: clean,
    servers: Array.isArray(servers) ? servers.map(String).slice(0, 200) : servers === null ? null : current.servers,
    showAddress: typeof showAddress === 'boolean' ? showAddress : current.showAddress,
  });
  lastError = null;
  return { ...publicInfo(), webhookName: name };
}

function remove() {
  const all = settings.readSettings();
  delete all.discord;
  settings.writeSettings(all);
  lastError = null;
  lastOkAt = null;
  return publicInfo();
}

// ---------------------------------------------------------------------------
// Envío
// ---------------------------------------------------------------------------

let queue = Promise.resolve();

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function post(url, payload) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      throw new Error('No se ha podido contactar con Discord.');
    }
    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      await wait(Math.min(30000, Math.ceil(((data && data.retry_after) || 2) * 1000)));
      continue;
    }
    if (res.status === 401 || res.status === 404) throw new Error('El webhook ya no existe en Discord: vuelve a pegar la URL en Ajustes.');
    if (!res.ok) throw new Error(`Discord ha respondido con un error (${res.status}).`);
    return;
  }
  throw new Error('Discord dice que mandamos demasiados mensajes seguidos.');
}

/** Pone un mensaje en la cola. Devuelve una promesa que no falla nunca (resuelve true/false). */
function enqueue(payload, { url } = {}) {
  const target = url || config().webhookUrl;
  if (!target) return Promise.resolve(false);
  const body = {
    allowed_mentions: { parse: [] }, // nada de @everyone por un nombre o una nota
    ...payload,
  };
  const job = queue.then(async () => {
    try {
      await post(target, body);
      lastOkAt = Date.now();
      lastError = null;
      return true;
    } catch (err) {
      lastError = err.message;
      return false;
    }
  });
  queue = job;
  return job;
}

function trim(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** ¿Hay que avisar de este tipo de cosa para este servidor? */
function wants(server, event) {
  const c = config();
  if (!c.webhookUrl || !c.events[event]) return false;
  return !c.servers || c.servers.includes(server.id);
}

function author(server) {
  return { username: trim(server.name, 80) || 'Servidor de Minecraft' };
}

const LOADER = { neoforge: 'NeoForge', forge: 'Forge', fabric: 'Fabric', vanilla: 'Minecraft', paper: 'Paper' };

function versionText(server) {
  const loader = LOADER[server.loader] || server.loader || 'Minecraft';
  if (server.loader === 'vanilla' || !server.loaderVersion) return `Minecraft ${server.mcVersion || ''}`.trim();
  return `${loader} ${server.loaderVersion} · Minecraft ${server.mcVersion}`;
}

function embed(title, color, description, fields) {
  const e = { title: trim(title, 250), color };
  if (description) e.description = trim(description, 4000);
  if (fields && fields.length) e.fields = fields.slice(0, 10).map((f) => ({ name: trim(f.name, 250), value: trim(f.value, 1000) || '—', inline: f.inline !== false }));
  e.timestamp = new Date().toISOString();
  return e;
}

// ---------------------------------------------------------------------------
// Avisos
// ---------------------------------------------------------------------------

function started(server, { address, maxPlayers } = {}) {
  if (!wants(server, 'start')) return Promise.resolve(false);
  const fields = [];
  if (address && config().showAddress) fields.push({ name: 'Dirección', value: `\`${address}\`` });
  fields.push({ name: 'Versión', value: versionText(server) });
  if (maxPlayers) fields.push({ name: 'Jugadores', value: `0 / ${maxPlayers}` });
  return enqueue({ ...author(server), embeds: [embed('🟢 Servidor encendido', COLORS.ok, 'Ya podéis entrar.', fields)] });
}

function stopped(server, { idleMinutes } = {}) {
  if (!wants(server, 'stop')) return Promise.resolve(false);
  const text = idleMinutes ? `Nadie conectado durante ${idleMinutes} min, así que se ha apagado solo.` : 'Se ha apagado.';
  return enqueue({ ...author(server), embeds: [embed('⚫ Servidor apagado', COLORS.off, text)] });
}

function crashed(server, { diagnosis, restarting } = {}) {
  if (!wants(server, 'crash')) return Promise.resolve(false);
  const extra = restarting ? '\n\nSe vuelve a encender solo en unos segundos.' : '';
  return enqueue({ ...author(server), embeds: [embed('🔴 El servidor se ha caído', COLORS.bad, `${diagnosis || 'Se ha cerrado de golpe.'}${extra}`)] });
}

function playerJoined(server, name, count, max) {
  if (!wants(server, 'players')) return Promise.resolve(false);
  return enqueue({ ...author(server), content: trim(`➡️ **${name}** ha entrado (${count}${max ? `/${max}` : ''})`, 1900) });
}

function playerLeft(server, name, minutes) {
  if (!wants(server, 'players')) return Promise.resolve(false);
  const time = minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
  return enqueue({ ...author(server), content: trim(`⬅️ **${name}** ha salido${minutes != null ? ` tras ${time}` : ''}`, 1900) });
}

function backupDone(server, { size, kind } = {}) {
  if (!wants(server, 'backup')) return Promise.resolve(false);
  const mb = size ? ` (${size >= 1024 ** 3 ? `${(size / 1024 ** 3).toFixed(1)} GB` : `${Math.round(size / 1024 ** 2)} MB`})` : '';
  return enqueue({ ...author(server), embeds: [embed('💾 Copia de seguridad hecha', COLORS.off, `${kind === 'full' ? 'Backup completo' : 'Backup del mundo'}${mb}.`)] });
}

/**
 * Cambios del historial, en dos partes: lo que ha cambiado en el servidor y lo
 * que tienen que hacer los jugadores en su Minecraft.
 * force: mandarlo aunque el aviso "changes" esté desmarcado (botón manual).
 */
function changes(server, { serverLines = [], clientLines = [], modsChanged = false } = {}, { force = false } = {}) {
  if (!serverLines.length && !clientLines.length) return Promise.resolve(false);
  if (!force && !wants(server, 'changes')) return Promise.resolve(false);
  if (force && !config().webhookUrl) return Promise.resolve(false);
  const block = (lines, budget) => {
    let text = '';
    let used = 0;
    for (const line of lines) {
      if (text.length + line.length > budget) break;
      text += `${text ? '\n' : ''}${line}`;
      used++;
    }
    if (used < lines.length) text += `\n…y ${lines.length - used} más.`;
    return text;
  };
  const parts = [];
  if (serverLines.length) parts.push(`**🖥️ En el servidor**\n${block(serverLines, clientLines.length ? 1700 : 3500)}`);
  if (clientLines.length) parts.push(`**🎮 Qué tenéis que hacer en vuestro Minecraft**\n${block(clientLines, serverLines.length ? 1700 : 3500)}`);
  if (clientLines.length) parts.push('_O pedid el modpack actualizado y os lo ahorráis._');
  else if (modsChanged) parts.push('_Actualizad vuestros mods (o el modpack) antes de entrar._');
  return enqueue({ ...author(server), embeds: [embed('📋 Cambios en el servidor', COLORS.warn, parts.join('\n\n'))] });
}

function test(server) {
  const c = config();
  if (!c.webhookUrl) return Promise.reject(new Error('Pega primero la URL del webhook.'));
  return enqueue({
    username: server ? trim(server.name, 80) : 'Minecraft Server Manager',
    embeds: [embed('✅ Prueba', COLORS.ok, 'Si ves esto, los avisos del servidor llegarán a este canal.')],
  }).then((ok) => {
    if (!ok) throw new Error(lastError || 'No se ha podido mandar el mensaje.');
    return true;
  });
}

// ---------------------------------------------------------------------------
// Qué cambios se han avisado ya (para mandar solo lo nuevo al encender)
// ---------------------------------------------------------------------------

function stateFile() {
  return path.join(paths.userDataDir(), 'discord-estado.json');
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf-8'));
  } catch (err) {
    return {};
  }
}

function getAnnouncedAt(serverId) {
  const v = readState()[serverId];
  return typeof v === 'number' ? v : null;
}

function setAnnouncedAt(serverId, at) {
  const st = readState();
  st[serverId] = at;
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(st, null, 2));
}

/** Espera a que se hayan mandado los mensajes en cola (para tests). */
function flush() {
  return queue;
}

module.exports = {
  EVENTS,
  publicInfo,
  setConfig,
  remove,
  test,
  wants,
  started,
  stopped,
  crashed,
  playerJoined,
  playerLeft,
  backupDone,
  changes,
  getAnnouncedAt,
  setAnnouncedAt,
  flush,
  setFetch,
  WEBHOOK_PATTERN,
};
