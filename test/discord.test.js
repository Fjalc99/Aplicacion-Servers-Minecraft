const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('./helpers');

process.env.DATA_DIR = tmpDir('msm-discord-');
const discord = require('../src/discord');
const settings = require('../src/settings');
const store = require('../src/store');
const { createAppCore } = require('../src/appCore');

const URL_OK = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_ABC-123';

function fakeDiscord({ status = 204, rateLimitFirst = false, getStatus = 200 } = {}) {
  const posts = [];
  let limited = rateLimitFirst;
  discord.setFetch(async (url, options = {}) => {
    if (options.method === 'GET') return { ok: getStatus === 200, status: getStatus, json: async () => ({ name: 'Los Mineros' }) };
    if (limited) {
      limited = false;
      return { ok: false, status: 429, json: async () => ({ retry_after: 0.01 }) };
    }
    posts.push({ url, body: JSON.parse(options.body) });
    return { ok: status < 300, status, json: async () => ({}) };
  });
  return posts;
}

const server = { id: 'srv1', name: 'Los Mineros', loader: 'neoforge', loaderVersion: '21.1.263', mcVersion: '1.21.1' };

test('rechaza URLs que no son webhooks y webhooks borrados; la URL nunca sale en publicInfo', async () => {
  fakeDiscord({ getStatus: 404 });
  await assert.rejects(discord.setConfig({ webhookUrl: 'https://example.com/hook' }), /no parece la URL/);
  await assert.rejects(discord.setConfig({ webhookUrl: URL_OK }), /no existe/);
  fakeDiscord();
  const info = await discord.setConfig({ webhookUrl: URL_OK });
  assert.equal(info.configured, true);
  assert.equal(info.webhookName, 'Los Mineros');
  assert.ok(!JSON.stringify(discord.publicInfo()).includes('webhooks'), 'la URL secreta no se devuelve');
  assert.equal(settings.readSettings().discord.webhookUrl, URL_OK);
});

test('avisos: encendido con dirección, jugadores, caída; sin menciones y con el nombre del servidor', async () => {
  await discord.setConfig({ events: { start: true, players: true, crash: true, backup: false }, showAddress: true });
  const posts = fakeDiscord();
  discord.started(server, { address: 'losmineros.duckdns.org', maxPlayers: 20 });
  discord.playerJoined(server, 'Fran', 1, 20);
  discord.playerLeft(server, 'Fran', 100);
  discord.crashed(server, { diagnosis: 'Se ha quedado sin memoria RAM.', restarting: true });
  discord.backupDone(server, { size: 1000 }); // desactivado: no se manda
  await discord.flush();

  assert.equal(posts.length, 4);
  for (const p of posts) {
    assert.deepEqual(p.body.allowed_mentions, { parse: [] });
    assert.equal(p.body.username, 'Los Mineros');
  }
  const startEmbed = posts[0].body.embeds[0];
  assert.match(startEmbed.title, /encendido/);
  assert.deepEqual(startEmbed.fields.map((f) => f.value), ['`losmineros.duckdns.org`', 'NeoForge 21.1.263 · Minecraft 1.21.1', '0 / 20']);
  assert.equal(posts[1].body.content, '➡️ **Fran** ha entrado (1/20)');
  assert.equal(posts[2].body.content, '⬅️ **Fran** ha salido tras 1 h 40 min');
  assert.match(posts[3].body.embeds[0].description, /sin memoria RAM\.\n\nSe vuelve a encender solo/);
});

test('sin dirección si se desmarca, y solo de los servidores elegidos', async () => {
  await discord.setConfig({ showAddress: false, servers: ['otro'] });
  const posts = fakeDiscord();
  discord.started(server, { address: '79.1.2.3' });
  await discord.flush();
  assert.equal(posts.length, 0, 'este servidor no está elegido');
  await discord.setConfig({ servers: null });
  discord.started(server, { address: '79.1.2.3' });
  await discord.flush();
  assert.ok(!JSON.stringify(posts[0].body).includes('79.1.2.3'), 'la IP no sale');
});

test('si Discord pide esperar (429) espera y reintenta; si el webhook ya no existe lo dice en Ajustes', async () => {
  let posts = fakeDiscord({ rateLimitFirst: true });
  assert.equal(await discord.stopped(server, { idleMinutes: 15 }), true);
  assert.equal(posts.length, 1);
  assert.match(posts[0].body.embeds[0].description, /15 min/);

  posts = fakeDiscord({ status: 404 });
  assert.equal(await discord.stopped(server), false);
  assert.match(discord.publicInfo().lastError, /ya no existe/);
});

test('botón "Enviar a Discord" de la pestaña Cambios', async () => {
  const dir = path.join(process.env.DATA_DIR, 'srv1');
  fs.mkdirSync(path.join(dir, 'mods'), { recursive: true });
  store.saveServer({ ...server, dir, memory: 1024, properties: { 'level-name': 'world' } });
  const core = createAppCore({ send: () => {}, notify: () => {} });
  core.handlers['changelog:list']('srv1'); // empieza el historial
  core.handlers['changelog:addNote']({ serverId: 'srv1', text: 'Nuevo modpack, descargadlo' }, {});
  const posts = fakeDiscord();
  const res = await core.handlers['changelog:sendDiscord']({ serverId: 'srv1' });
  assert.equal(res.ok, true, res.error);
  assert.equal(posts.length, 1);
  assert.match(posts[0].body.embeds[0].description, /📝 Nuevo modpack, descargadlo/);
  assert.ok(discord.getAnnouncedAt('srv1') > 0, 'se apunta hasta dónde se ha avisado');
});

test('quitar borra la URL guardada', () => {
  discord.remove();
  assert.equal(discord.publicInfo().configured, false);
  assert.equal(settings.readSettings().discord, undefined);
});

test('al encender: primero los cambios nuevos y luego "encendido"; jugadores y caída desde el servidor real', async () => {
  const javaProcess = require('../src/javaProcess');
  const original = { ...javaProcess };
  let callbacks = null;
  javaProcess.startServer = (srv, cb) => { callbacks = cb; };
  javaProcess.isRunning = () => false;
  try {
    fakeDiscord();
    await discord.setConfig({ webhookUrl: URL_OK, events: { start: true, players: true, crash: true, changes: true, stop: true }, showAddress: true, servers: null });
    const dir = path.join(process.env.DATA_DIR, 'srv2');
    fs.mkdirSync(path.join(dir, 'mods'), { recursive: true });
    store.saveServer({ id: 'srv2', name: 'Los Mineros', dir, loader: 'neoforge', loaderVersion: '21.1.263', mcVersion: '1.21.1', memory: 1024, joinAddress: 'losmineros.duckdns.org', properties: { 'level-name': 'world', 'max-players': '20' } });
    const core = createAppCore({ send: () => {}, notify: () => {} });

    // Primera vez: no se manda el historial viejo
    let posts = fakeDiscord();
    core.handlers['servers:start']('srv2');
    callbacks.onReady();
    await discord.flush();
    assert.deepEqual(posts.map((p) => p.body.embeds && p.body.embeds[0].title), ['🟢 Servidor encendido']);

    // Un cambio después, y al volver a encender sale antes del "encendido"
    await new Promise((r) => setTimeout(r, 5));
    core.handlers['changelog:addNote']({ serverId: 'srv2', text: 'Waystones añadido' }, {});
    posts = fakeDiscord();
    core.handlers['servers:start']('srv2');
    callbacks.onReady();
    callbacks.onPlayersChange(['Fran']);
    callbacks.onPlayersChange(['Fran', 'Lucía']);
    callbacks.onPlayersChange(['Fran']);
    await callbacks.onExit({ code: 1, crashed: true, recentLogText: 'java.lang.OutOfMemoryError: Java heap space' });
    await discord.flush();
    const summary = posts.map((p) => (p.body.embeds ? p.body.embeds[0].title : p.body.content));
    assert.deepEqual(summary, [
      '📋 Cambios en el servidor',
      '🟢 Servidor encendido',
      '➡️ **Fran** ha entrado (1/20)',
      '➡️ **Lucía** ha entrado (2/20)',
      '⬅️ **Lucía** ha salido tras 0 min',
      '🔴 El servidor se ha caído',
    ]);
    assert.match(posts[0].body.embeds[0].description, /Waystones añadido/);
    assert.equal(posts[1].body.embeds[0].fields[0].value, '`losmineros.duckdns.org`');

    // Los cambios ya avisados no se repiten
    posts = fakeDiscord();
    core.handlers['servers:start']('srv2');
    callbacks.onReady();
    await discord.flush();
    assert.deepEqual(posts.map((p) => p.body.embeds[0].title), ['🟢 Servidor encendido']);
  } finally {
    Object.assign(javaProcess, original);
  }
});
