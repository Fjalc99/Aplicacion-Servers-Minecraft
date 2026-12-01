/**
 * "Modpack para amigos": lo que tiene que instalar cada jugador en SU
 * Minecraft (el cliente) para entrar al servidor.
 *
 *   - Los mods del servidor que también necesita el cliente (se quitan los que
 *     son solo de servidor), en la MISMA versión que el servidor.
 *   - Los mods solo de cliente que el admin elija de su propia instancia
 *     (minimapa, JEI, mods de FPS…).
 *   - Opcional: la carpeta config de esa instancia.
 *
 * Formatos:
 *   'curseforge' -> zip importable en CurseForge (manifest.json + overrides/).
 *                   Los mods que están en CurseForge van como referencia (el zip
 *                   pesa poco); los que no, van dentro en overrides/mods.
 *   'mods'       -> zip con los .jar tal cual (carpeta mods/) y config/.
 *
 * Los zips se guardan en <datos de la app>/modpacks/<id>/ (fuera de la carpeta
 * del servidor, para no meterlos en los backups). Cada vez que cambia el
 * contenido sube el número de versión del modpack.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const paths = require('./paths');
const curseforge = require('./curseforge');
const { analyzeMods, samePath } = require('./modAnalyzer');
const { compareClientWithServer } = require('./clientSync');
const { createZip } = require('./zipWriter');

const KEEP_PACKS = 5;
const MAX_CONFIG_FILE = 5 * 1024 * 1024;

function packsDir(serverId) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(serverId))) throw new Error('Servidor no válido.');
  return path.join(paths.userDataDir(), 'modpacks', serverId);
}

function safeName(s) {
  return String(s || 'servidor').replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '') || 'servidor';
}

/** Carpeta mods y raíz de la instancia, tanto si eligen la instancia como su carpeta mods. */
function resolveClient(dir) {
  if (!dir) return null;
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs)) throw new Error('No se encuentra la carpeta del cliente.');
  if (path.basename(abs).toLowerCase() === 'mods') return { modsDir: abs, rootDir: path.dirname(abs) };
  const inner = path.join(abs, 'mods');
  if (fs.existsSync(inner)) return { modsDir: inner, rootDir: abs };
  return { modsDir: abs, rootDir: path.dirname(abs) };
}

/**
 * Propone qué lleva el modpack. Devuelve
 * { items: [{ key, name, version, fileName, file, origin, group, checked, note }],
 *   excluded: [{ name, reason }], hasConfig, configFiles, clientDir, warnings }
 * group: 'needed' (del servidor, hace falta) · 'optional' (del servidor, opcional
 * en el cliente) · 'clientOnly' (solo de cliente, de tu instancia) ·
 * 'notOnServer' (de tu instancia, no está en el servidor: ojo).
 */
async function planModpack(server, { clientDir = null, fetchImpl, curseforgeKey } = {}) {
  const serverModsDir = path.join(server.dir, 'mods');
  if (!fs.existsSync(serverModsDir)) throw new Error('El servidor todavía no tiene carpeta mods.');
  const opts = { fetchImpl, curseforgeKey: curseforgeKey === undefined ? curseforge.getApiKey() : curseforgeKey };
  const items = [];
  const excluded = [];
  let warnings = [];
  const client = resolveClient(clientDir);
  if (client && samePath(client.modsDir, serverModsDir)) {
    throw new Error('Esa es la carpeta mods del propio servidor: elige la de tu Minecraft (la del cliente).');
  }

  const add = (side, name, origin, group, checked, note = '') => {
    items.push({ key: `${origin}:${side.fileName}`, name, version: side.version || null, fileName: side.fileName, file: side.file, origin, group, checked, note });
  };

  if (client) {
    const cmp = await compareClientWithServer(client.modsDir, serverModsDir, opts);
    warnings = cmp.warnings;
    for (const row of cmp.rows) {
      switch (row.kind) {
        case 'same':
        case 'different':
        case 'missing':
          add(row.server, row.name, 'server', 'needed', true, row.needUnknown ? 'No se sabe si hace falta en el cliente: va por si acaso.' : '');
          break;
        case 'clientInServer':
          add(row.server || row.client, row.name, row.server ? 'server' : 'client', 'clientOnly', true);
          break;
        case 'missingOptional':
          add(row.server, row.name, 'server', 'optional', false, 'Opcional en el cliente.');
          break;
        case 'fineClient':
          add(row.client, row.name, 'client', 'clientOnly', true);
          break;
        case 'extra':
          add(row.client, row.name, 'client', 'notOnServer', false, 'No está en el servidor. Si es de los dos lados, no os dejará entrar.');
          break;
        case 'fineServer':
          excluded.push({ name: row.name, reason: 'Solo de servidor' });
          break;
        case 'serverOnlyInClient':
          excluded.push({ name: row.name, reason: 'Solo de servidor (lo tienes en tu cliente y sobra)' });
          break;
        default:
          break;
      }
    }
  } else {
    const res = await analyzeMods(serverModsDir, opts);
    warnings = res.warnings;
    for (const r of res.results) {
      const side = { fileName: r.fileName, version: r.version, file: r.file };
      if (r.clientSide === 'unsupported') excluded.push({ name: r.name, reason: 'Solo de servidor' });
      else if (r.status === 'client-only') add(side, r.name, 'server', 'clientOnly', true);
      else if (r.clientSide === 'optional') add(side, r.name, 'server', 'optional', false, 'Opcional en el cliente.');
      else add(side, r.name, 'server', 'needed', true, r.clientSide ? '' : 'No se sabe si hace falta en el cliente: va por si acaso.');
    }
  }

  const order = { needed: 0, clientOnly: 1, optional: 2, notOnServer: 3 };
  items.sort((a, b) => order[a.group] - order[b.group] || a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  excluded.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));

  const configFiles = client ? listConfig(client.rootDir) : [];
  return {
    items,
    excluded,
    clientDir: client ? client.rootDir : null,
    hasConfig: configFiles.length > 0,
    configFiles: configFiles.length,
    warnings,
    curseforge: Boolean(opts.curseforgeKey),
    lastPack: lastPack(server),
  };
}

function listConfig(rootDir) {
  const base = path.join(rootDir, 'config');
  const out = [];
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (depth < 6) walk(full, depth + 1);
      } else if (e.isFile()) {
        try {
          if (fs.statSync(full).size > MAX_CONFIG_FILE) continue;
        } catch (err) {
          continue;
        }
        out.push({ rel: path.relative(base, full).split(path.sep).join('/'), filePath: full });
      }
    }
  };
  walk(base, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Versión del modpack
// ---------------------------------------------------------------------------

function stateFile(serverId) {
  return path.join(packsDir(serverId), 'estado.json');
}

function readState(serverId) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(serverId), 'utf-8'));
  } catch (err) {
    return { version: 0, signature: null, fileName: null, at: null };
  }
}

function lastPack(server) {
  const st = readState(server.id);
  if (!st.fileName) return null;
  const file = path.join(packsDir(server.id), st.fileName);
  return fs.existsSync(file) ? { version: st.version, fileName: st.fileName, at: st.at, size: fs.statSync(file).size } : null;
}

function prune(dir) {
  const zips = fs.readdirSync(dir).filter((f) => f.endsWith('.zip')).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const old of zips.slice(KEEP_PACKS)) fs.rmSync(path.join(dir, old.f), { force: true });
}

// ---------------------------------------------------------------------------
// Crear el zip
// ---------------------------------------------------------------------------

/**
 * files: rutas absolutas de los .jar elegidos (tienen que estar en la carpeta
 * mods del servidor o en la del cliente indicado).
 */
async function buildModpack(server, { files, clientDir = null, includeConfig = false, format = 'curseforge', author = '', fetchImpl, curseforgeKey } = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('No has elegido ningún mod.');
  if (!['curseforge', 'mods'].includes(format)) throw new Error('Formato no válido.');
  const serverModsDir = path.join(server.dir, 'mods');
  const client = resolveClient(clientDir);
  const allowed = [serverModsDir, client && client.modsDir].filter(Boolean).map((d) => path.resolve(d));
  const jars = [];
  const seen = new Set();
  for (const f of files) {
    const abs = path.resolve(String(f));
    if (!/\.jar$/i.test(abs) || !allowed.some((d) => path.dirname(abs) === d) || !fs.existsSync(abs)) {
      throw new Error(`Ese archivo no es un mod del servidor ni de tu cliente: ${path.basename(abs)}`);
    }
    const name = path.basename(abs);
    if (seen.has(name.toLowerCase())) continue; // el mismo nombre dos veces: vale con uno
    seen.add(name.toLowerCase());
    jars.push(abs);
  }
  const config = includeConfig && client ? listConfig(client.rootDir) : [];

  // Firma del contenido: si no cambia, se reutiliza el mismo número de versión.
  const hashes = jars.map((f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex')).sort();
  const configSig = config.map((c) => `${c.rel}:${fs.statSync(c.filePath).size}`).sort();
  const signature = crypto.createHash('sha1').update(JSON.stringify([format, server.loader, server.loaderVersion, server.mcVersion, hashes, configSig])).digest('hex');
  const state = readState(server.id);
  const version = state.signature === signature ? state.version : state.version + 1;

  const dir = packsDir(server.id);
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `modpack-${safeName(server.name)}-v${version}${format === 'mods' ? '-mods' : ''}.zip`;
  const outFile = path.join(dir, fileName);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msm-modpack-'));

  let inManifest = 0;
  let inZip = 0;
  try {
    const entries = [];
    if (format === 'curseforge') {
      const key = curseforgeKey === undefined ? curseforge.getApiKey() : curseforgeKey;
      const printToJar = new Map();
      for (const f of jars) printToJar.set(curseforge.fingerprint(fs.readFileSync(f)) >>> 0, f);
      let found = new Map();
      if (key) found = await curseforge.lookupFingerprints([...printToJar.keys()], { apiKey: key, fetchImpl });
      const manifestFiles = [];
      const inside = new Set(jars);
      for (const [print, f] of printToJar) {
        const cf = found.get(print);
        if (cf && cf.modId && cf.fileId) {
          manifestFiles.push({ projectID: cf.modId, fileID: cf.fileId, required: true });
          inside.delete(f);
        }
      }
      manifestFiles.sort((a, b) => a.projectID - b.projectID);
      const loaderId = loaderTag(server);
      const manifest = {
        minecraft: { version: server.mcVersion, modLoaders: loaderId ? [{ id: loaderId, primary: true }] : [] },
        manifestType: 'minecraftModpack',
        manifestVersion: 1,
        name: server.name,
        version: String(version),
        author: author || '',
        files: manifestFiles,
        overrides: 'overrides',
      };
      const manifestPath = path.join(tmp, 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      entries.push({ name: 'manifest.json', filePath: manifestPath });
      for (const f of [...inside].sort()) entries.push({ name: `overrides/mods/${path.basename(f)}`, filePath: f });
      for (const c of config) entries.push({ name: `overrides/config/${c.rel}`, filePath: c.filePath });
      inManifest = manifestFiles.length;
      inZip = inside.size;
      if (!key) inZip = jars.length;
    } else {
      // Para actualizar un perfil que ya tienen: los mods van en nuevos-mods/ y
      // ACTUALIZAR.bat aparta los viejos y pone estos (no toca nada más).
      for (const f of jars) entries.push({ name: `nuevos-mods/${path.basename(f)}`, filePath: f });
      for (const c of config) entries.push({ name: `nueva-config/${c.rel}`, filePath: c.filePath });
      const bat = path.join(tmp, 'ACTUALIZAR.bat');
      fs.writeFileSync(bat, updateBat(server, version, config.length > 0));
      entries.push({ name: 'ACTUALIZAR.bat', filePath: bat });
      inZip = jars.length;
    }
    const readme = path.join(tmp, 'LEEME.txt');
    fs.writeFileSync(readme, readmeText(server, version, format));
    entries.push({ name: 'LEEME.txt', filePath: readme });
    await createZip(entries, outFile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  fs.writeFileSync(stateFile(server.id), JSON.stringify({ version, signature, fileName, at: Date.now() }, null, 2));
  prune(dir);
  return {
    fileName,
    version,
    size: fs.statSync(outFile).size,
    mods: jars.length,
    inManifest,
    inZip,
    configFiles: config.length,
    format,
    sameAsBefore: state.signature === signature,
  };
}

/**
 * Script para Windows que deja la carpeta mods del perfil igual que el modpack.
 * Sin tildes en los mensajes: la consola de Windows no siempre las muestra bien.
 */
function updateBat(server, version, withConfig) {
  const name = String(server.name).replace(/[^\w .\-]/g, '');
  const lines = [
    '@echo off',
    'setlocal',
    'cd /d "%~dp0"',
    `title Actualizar modpack ${name} a la version ${version}`,
    'echo.',
    `echo  Actualizar el modpack de ${name} a la version ${version}`,
    'echo  ------------------------------------------------------',
    'echo.',
    'if not exist "nuevos-mods\\" (',
    '  echo  No encuentro la carpeta "nuevos-mods".',
    '  echo  Descomprime TODO el zip dentro de la carpeta de tu perfil y vuelve a abrir este archivo.',
    '  pause',
    '  exit /b 1',
    ')',
    'if not exist "mods\\" if not exist "options.txt" (',
    '  echo  Esta no parece la carpeta de un perfil de Minecraft: no hay carpeta "mods" ni "options.txt".',
    '  echo  En CurseForge: tu perfil - los tres puntos - Abrir carpeta. Descomprime ahi el zip.',
    '  pause',
    '  exit /b 1',
    ')',
    'tasklist /fi "imagename eq javaw.exe" 2>nul | find /i "javaw.exe" >nul && (',
    '  echo  Parece que Minecraft esta abierto. Cierralo antes de seguir.',
    '  pause',
    ')',
    'for /f %%i in (\'powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"\') do set "TS=%%i"',
    'if "%TS%"=="" set "TS=antes"',
    'set "VIEJOS=mods-viejos-%TS%"',
    'if not exist "mods\\" mkdir "mods"',
    'mkdir "%VIEJOS%" >nul 2>&1',
    'echo  Apartando tus mods de antes a la carpeta %VIEJOS% ...',
    'move /y "mods\\*.jar" "%VIEJOS%\\" >nul 2>&1',
    'move /y "mods\\*.disabled" "%VIEJOS%\\" >nul 2>&1',
    'echo  Poniendo los mods nuevos ...',
    'move /y "nuevos-mods\\*.jar" "mods\\" >nul',
    'if errorlevel 1 (',
    '  echo  No se han podido copiar los mods nuevos. Tus mods de antes estan en %VIEJOS%.',
    '  pause',
    '  exit /b 1',
    ')',
    'rmdir /s /q "nuevos-mods" >nul 2>&1',
  ];
  if (withConfig) {
    lines.push(
      'if exist "nueva-config\\" (',
      '  echo  Actualizando la configuracion de los mods ...',
      '  xcopy "nueva-config" "config" /e /i /y /q >nul',
      '  rmdir /s /q "nueva-config" >nul 2>&1',
      ')'
    );
  }
  lines.push(
    'echo.',
    `echo  Listo: ya tienes la version ${version} del modpack.`,
    'echo  Tus mundos, waypoints, ajustes y teclas siguen igual.',
    'echo  Tus mods de antes estan en %VIEJOS% por si los necesitas: si tenias alguno',
    'echo  tuyo (shaders, etc.), vuelve a pasarlo a "mods". Si todo va bien, puedes borrar esa carpeta.',
    'echo.',
    'pause'
  );
  return lines.join('\r\n') + '\r\n';
}

function loaderTag(server) {
  if (server.loader === 'neoforge' && server.loaderVersion) return `neoforge-${server.loaderVersion}`;
  if (server.loader === 'forge' && server.loaderVersion) return `forge-${server.loaderVersion}`;
  if (server.loader === 'fabric' && server.loaderVersion) return `fabric-${server.loaderVersion}`;
  return null;
}

function readmeText(server, version, format) {
  const loader = { neoforge: 'NeoForge', forge: 'Forge', fabric: 'Fabric' }[server.loader] || 'Minecraft';
  const lines = [
    `Modpack de ${server.name} (versión ${version})`,
    `Minecraft ${server.mcVersion}${server.loaderVersion ? ` con ${loader} ${server.loaderVersion}` : ''}`,
    '',
  ];
  if (format === 'curseforge') {
    lines.push(
      'Cómo instalarlo:',
      '1. Abre CurseForge y ve a Minecraft.',
      '2. Pulsa "Crear perfil personalizado" (o el + de arriba) -> "Importar".',
      '3. Elige este zip. CurseForge descarga solo los mods y la versión correcta.',
      '4. Juega con ese perfil.',
      '',
      'Si ya lo tenías instalado de antes, borra el perfil viejo e importa este.'
    );
  } else {
    lines.push(
      'Para ACTUALIZAR el modpack que ya tienes (sin perder mundos, waypoints ni ajustes):',
      '1. Cierra Minecraft.',
      '2. En CurseForge, en tu perfil: los tres puntos (...) -> "Abrir carpeta".',
      '3. Descomprime TODO este zip dentro de esa carpeta (donde están "mods" y "options.txt").',
      '4. Haz doble clic en ACTUALIZAR.bat.',
      '   Si Windows avisa ("Windows protegió su PC"): "Más información" -> "Ejecutar de todas formas".',
      '   Puedes abrir ACTUALIZAR.bat con el Bloc de notas para ver lo que hace.',
      '5. Abre Minecraft con ese mismo perfil.',
      '',
      'Qué hace ACTUALIZAR.bat:',
      '- Aparta tus mods de antes a una carpeta "mods-viejos-<fecha>" (no borra nada).',
      '- Pone los mods de esta versión en "mods".',
      '- No toca tus mundos, waypoints, ajustes, teclas ni capturas.',
      '',
      `Comprueba que tu perfil es de Minecraft ${server.mcVersion}${server.loaderVersion ? ` con ${loader} ${server.loaderVersion}` : ''}.`,
      'Si no lo es, cámbialo en CurseForge (perfil -> los tres puntos -> Editar perfil -> versión).',
      '',
      'Si lo prefieres a mano: vacía la carpeta "mods" de tu perfil y copia en ella lo que hay en "nuevos-mods".'
    );
  }
  return lines.join('\r\n');
}

/** Ruta de un modpack ya creado (para guardarlo o descargarlo). */
function packFilePath(server, fileName) {
  if (!/^modpack-[\w\-]+-v\d+(-mods)?\.zip$/.test(String(fileName))) throw new Error('Modpack no válido.');
  const file = path.join(packsDir(server.id), fileName);
  if (!fs.existsSync(file)) throw new Error('Ese modpack ya no existe; vuelve a crearlo.');
  return file;
}

module.exports = { planModpack, buildModpack, packFilePath, lastPack, packsDir };
