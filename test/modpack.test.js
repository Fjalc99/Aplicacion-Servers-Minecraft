const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { tmpDir, writeFile } = require('./helpers');

process.env.DATA_DIR = tmpDir('msm-modpack-');
const { createZip, readZipEntries, readZipEntry } = require('../src/zipWriter');
const curseforge = require('../src/curseforge');
const { planModpack, buildModpack } = require('../src/modpack');

async function jar(dir, fileName, id, extra = '') {
  const src = tmpDir();
  const toml = `[[mods]]\nmodId="${id}"\ndisplayName="${id}"\n${extra}`;
  await createZip([{ name: 'META-INF/neoforge.mods.toml', filePath: writeFile(path.join(src, 'm.toml'), toml) }], path.join(dir, fileName));
  return path.join(dir, fileName);
}
const sha1 = (f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');

/**
 * servidor: create, jei 19.2, spark (solo servidor), ftblib, ferritecore (opcional en cliente), addon-raro (desconocido)
 * cliente:  create, jei 19.1, sodium (solo cliente), cosa-extra (no está en el servidor) + config/
 */
async function setup() {
  const root = tmpDir();
  const serverDir = path.join(root, 'srv');
  const smods = path.join(serverDir, 'mods');
  const instance = path.join(root, 'instancia');
  const cmods = path.join(instance, 'mods');
  fs.mkdirSync(smods, { recursive: true });
  fs.mkdirSync(cmods, { recursive: true });
  writeFile(path.join(instance, 'config', 'xaerominimap.txt'), 'minimap=true');
  writeFile(path.join(instance, 'config', 'jei', 'jei-client.ini'), '[a]');

  const projects = {};
  const reg = (file, id, client_side, server_side = 'required') => { projects[sha1(file)] = { id, title: id, slug: id, client_side, server_side }; };
  const createS = await jar(smods, 'create-6.0.jar', 'create');
  fs.copyFileSync(createS, path.join(cmods, 'create-6.0.jar'));
  reg(createS, 'create', 'required');
  reg(await jar(smods, 'jei-19.2.jar', 'jei', 'version="19.2"'), 'jei', 'required');
  reg(await jar(cmods, 'jei-19.1.jar', 'jei', 'version="19.1"'), 'jei', 'required');
  reg(await jar(smods, 'spark.jar', 'spark'), 'spark', 'unsupported');
  reg(await jar(smods, 'ftblib.jar', 'ftblib'), 'ftblib', 'required');
  reg(await jar(smods, 'ferritecore.jar', 'ferritecore'), 'ferritecore', 'optional');
  await jar(smods, 'addon-raro.jar', 'addonraro');
  reg(await jar(cmods, 'sodium.jar', 'sodium'), 'sodium', 'required', 'unsupported');
  reg(await jar(cmods, 'cosa-extra.jar', 'cosa'), 'cosa', 'required');

  // CurseForge conoce create (proyecto 100, archivo 1000) y jei 19.2 (200, 2000)
  const cfKnown = new Map([
    [curseforge.fingerprint(fs.readFileSync(createS)) >>> 0, { modId: 100, fileId: 1000 }],
    [curseforge.fingerprint(fs.readFileSync(path.join(smods, 'jei-19.2.jar'))) >>> 0, { modId: 200, fileId: 2000 }],
  ]);

  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    const json = (data) => ({ ok: true, status: 200, json: async () => data });
    if (url.endsWith('/version_files')) {
      return json(Object.fromEntries(body.hashes.filter((h) => projects[h]).map((h) => [h, { project_id: projects[h].id }])));
    }
    if (url.includes('/projects?ids=')) {
      const ids = JSON.parse(decodeURIComponent(url.split('ids=')[1]));
      const all = Object.values(projects);
      return json(ids.map((id) => all.find((p) => p.id === id)));
    }
    if (url.endsWith('/v1/fingerprints/432')) {
      return json({ data: { exactMatches: body.fingerprints.filter((f) => cfKnown.has(f)).map((f) => ({ id: cfKnown.get(f).modId, file: { id: cfKnown.get(f).fileId, modId: cfKnown.get(f).modId, fileFingerprint: f, gameVersions: ['1.21.1'] } })) } });
    }
    if (url.endsWith('/v1/mods')) return json({ data: body.modIds.map((id) => ({ id, name: `Mod ${id}`, slug: `m${id}` })) });
    throw new Error(`URL inesperada ${url}`);
  };
  const server = { id: `p${Math.random().toString(36).slice(2, 8)}`, name: 'Los Mineros', dir: serverDir, loader: 'neoforge', mcVersion: '1.21.1', loaderVersion: '21.1.263' };
  return { server, instance, cmods, smods, fetchImpl };
}

test('propone lo que lleva el modpack: lo necesario del servidor, lo de cliente y lo dudoso sin marcar', async () => {
  const { server, instance, fetchImpl } = await setup();
  const plan = await planModpack(server, { clientDir: instance, fetchImpl, curseforgeKey: null });
  const by = Object.fromEntries(plan.items.map((i) => [i.fileName, i]));

  assert.equal(by['jei-19.2.jar'].origin, 'server', 'va la versión del servidor, no la vieja del cliente');
  assert.ok(!by['jei-19.1.jar']);
  for (const f of ['create-6.0.jar', 'jei-19.2.jar', 'ftblib.jar', 'addon-raro.jar']) {
    assert.equal(by[f].group, 'needed', f);
    assert.equal(by[f].checked, true, f);
  }
  assert.equal(by['sodium.jar'].group, 'clientOnly');
  assert.equal(by['sodium.jar'].checked, true);
  assert.equal(by['ferritecore.jar'].group, 'optional');
  assert.equal(by['ferritecore.jar'].checked, false);
  assert.equal(by['cosa-extra.jar'].group, 'notOnServer');
  assert.equal(by['cosa-extra.jar'].checked, false);
  assert.ok(!by['spark.jar'], 'lo solo de servidor no va');
  assert.ok(plan.excluded.some((x) => x.name === 'spark'));
  assert.equal(plan.hasConfig, true);
  assert.equal(plan.configFiles, 2);
});

test('formato CurseForge: manifest con lo que está en CurseForge y el resto dentro; la versión sube solo si cambia', async () => {
  const { server, instance, fetchImpl } = await setup();
  const plan = await planModpack(server, { clientDir: instance, fetchImpl, curseforgeKey: null });
  const files = plan.items.filter((i) => i.checked).map((i) => i.file);
  const opts = { files, clientDir: plan.clientDir, includeConfig: true, format: 'curseforge', fetchImpl, curseforgeKey: 'clave-de-prueba' };

  const r1 = await buildModpack(server, opts);
  assert.equal(r1.version, 1);
  assert.equal(r1.inManifest, 2);
  assert.equal(r1.inZip, 3);
  const zip = path.join(process.env.DATA_DIR, 'modpacks', server.id, r1.fileName);
  const names = readZipEntries(zip).map((e) => e.name).sort();
  assert.deepEqual(names, [
    'LEEME.txt',
    'manifest.json',
    'overrides/config/jei/jei-client.ini',
    'overrides/config/xaerominimap.txt',
    'overrides/mods/addon-raro.jar',
    'overrides/mods/ftblib.jar',
    'overrides/mods/sodium.jar',
  ]);
  const manifest = JSON.parse(readZipEntry(zip, 'manifest.json').toString('utf-8'));
  assert.deepEqual(manifest.minecraft, { version: '1.21.1', modLoaders: [{ id: 'neoforge-21.1.263', primary: true }] });
  assert.deepEqual(manifest.files, [
    { projectID: 100, fileID: 1000, required: true },
    { projectID: 200, fileID: 2000, required: true },
  ]);
  assert.equal(manifest.overrides, 'overrides');
  assert.equal(manifest.version, '1');

  const again = await buildModpack(server, opts);
  assert.equal(again.version, 1);
  assert.equal(again.sameAsBefore, true);

  const fewer = await buildModpack(server, { ...opts, files: files.filter((f) => !f.endsWith('sodium.jar')) });
  assert.equal(fewer.version, 2);
  assert.equal(fewer.sameAsBefore, false);
});

test('formato para actualizar: todos los .jar en nuevos-mods y ACTUALIZAR.bat', async () => {
  const { server, instance, fetchImpl } = await setup();
  const plan = await planModpack(server, { clientDir: path.join(instance, 'mods'), fetchImpl, curseforgeKey: null });
  const files = plan.items.filter((i) => i.checked).map((i) => i.file);
  const r = await buildModpack(server, { files, clientDir: plan.clientDir, includeConfig: false, format: 'mods', fetchImpl, curseforgeKey: null });
  const zip = path.join(process.env.DATA_DIR, 'modpacks', server.id, r.fileName);
  const names = readZipEntries(zip).map((e) => e.name);
  const jars = names.filter((n) => n.startsWith('nuevos-mods/')).sort();
  assert.deepEqual(jars, ['nuevos-mods/addon-raro.jar', 'nuevos-mods/create-6.0.jar', 'nuevos-mods/ftblib.jar', 'nuevos-mods/jei-19.2.jar', 'nuevos-mods/sodium.jar']);
  assert.ok(names.includes('ACTUALIZAR.bat'));
  assert.ok(!names.some((n) => n.startsWith('mods/')), 'nada directamente en mods/: lo pone el .bat después de apartar los viejos');
  const bat = readZipEntry(zip, 'ACTUALIZAR.bat').toString('utf-8');
  assert.match(bat, /\r\n/, 'saltos de línea de Windows');
  assert.match(bat, /move \/y "mods\\\*\.jar" "%VIEJOS%\\"/, 'aparta los mods viejos');
  assert.match(bat, /move \/y "nuevos-mods\\\*\.jar" "mods\\"/, 'pone los nuevos');
  assert.ok(!/^\s*(del|erase)\s/im.test(bat), 'no borra mods de nadie');
  assert.ok(!/[^\x00-\x7f]/.test(bat), 'sin tildes: la consola de Windows no siempre las muestra bien');
  assert.match(r.fileName, /-mods\.zip$/);
});

test('no deja meter archivos de fuera de las carpetas mods', async () => {
  const { server, fetchImpl } = await setup();
  const outside = writeFile(path.join(tmpDir(), 'malo.jar'), 'x');
  await assert.rejects(buildModpack(server, { files: [outside], format: 'mods', fetchImpl, curseforgeKey: null }), /no es un mod/);
});
