#!/usr/bin/env node
/**
 * Compila e instala la app en un Android conectado por USB, desde ESTA máquina.
 *
 * Por qué existe, teniendo `eas build`:
 *
 *  1. EAS empaqueta desde **git**, no desde el working tree: un cambio sin
 *     commitear no entra en el APK y el build sale "igual que antes" sin que
 *     nada avise. Esto compila lo que hay en el disco, que es lo que querés
 *     mientras iterás.
 *  2. El mapa (MapLibre) es código nativo y no existe en Expo Go, así que la
 *     pestaña de Paradas sólo se puede probar sobre una build nativa.
 *
 * El JDK es el motivo por el que esto no es un `expo run:android` pelado: el
 * `java` del PATH suele ser un JRE 8 viejo, y AGP necesita 17+. Android Studio
 * trae su propio JDK (JBR) y es el que se usa acá, sin tocar el PATH del
 * sistema ni pedirle a nadie que instale nada.
 *
 * Usage:
 *   npm run android:local
 *   npm run android:local -- --device        # elegir entre varios dispositivos
 *   npm run android:local -- --variant release
 */

import { existsSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

/** AGP 9 no arranca con menos que esto. */
const MIN_JDK = 17;

const args = process.argv.slice(2);

function fail(message) {
  console.error(`\n✖ ${message}`);
  process.exit(1);
}

function info(message) {
  console.log(`→ ${message}`);
}

function warn(message) {
  console.log(`⚠ ${message}`);
}

/** Versión mayor de un JDK, o null si ese java no corre. */
function jdkMajor(javaHome) {
  const bin = join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  if (!existsSync(bin)) {
    return null;
  }
  const res = spawnSync(bin, ['-version'], { encoding: 'utf8' });
  // `java -version` escribe en stderr. Formatos: "1.8.0_511" y "25.0.3".
  const out = `${res.stderr ?? ''}${res.stdout ?? ''}`;
  const m = out.match(/version "(\d+)(?:\.(\d+))?/);
  if (m === null) {
    return null;
  }
  const first = Number(m[1]);
  return first === 1 ? Number(m[2] ?? 0) : first;
}

/** Candidatos en orden de preferencia: primero el JDK que Android Studio ya usa. */
function javaHomeCandidates() {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles ?? 'C:\Program Files';
  return [
    process.env.JAVA_HOME,
    join(local, 'Programs', 'Android Studio', 'jbr'),
    join(programFiles, 'Android', 'Android Studio', 'jbr'),
    join(programFiles, 'Android', 'Android Studio', 'jre'),
    '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
    join(homedir(), '.jdks'),
  ].filter((p) => typeof p === 'string' && p !== '');
}

function resolveJavaHome() {
  for (const candidate of javaHomeCandidates()) {
    if (!existsSync(candidate)) {
      continue;
    }
    const major = jdkMajor(candidate);
    if (major !== null && major >= MIN_JDK) {
      return { home: candidate, major };
    }
    // ~/.jdks guarda un JDK por subcarpeta.
    if (major === null) {
      for (const entry of readdirSync(candidate, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const nested = join(candidate, entry.name);
        const nestedMajor = jdkMajor(nested);
        if (nestedMajor !== null && nestedMajor >= MIN_JDK) {
          return { home: nested, major: nestedMajor };
        }
      }
    }
  }
  return null;
}

function resolveAndroidSdk() {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  for (const candidate of [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(local, 'Android', 'Sdk'),
    join(homedir(), 'Library', 'Android', 'sdk'),
    join(homedir(), 'Android', 'Sdk'),
  ]) {
    if (typeof candidate === 'string' && candidate !== '' && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Dispositivos/emuladores listos según adb. No frena el build: sólo avisa. */
function connectedDevices(sdk) {
  const adb = join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  if (!existsSync(adb)) {
    return null;
  }
  const res = spawnSync(adb, ['devices'], { encoding: 'utf8' });
  if (res.status !== 0) {
    return null;
  }
  return res.stdout
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l.endsWith('\tdevice'))
    .map((l) => l.split('\t')[0]);
}

const sdk = resolveAndroidSdk();
if (sdk === null) {
  fail(
    'No se encontró el SDK de Android.\n' +
      '  Instalalo desde Android Studio, o seteá ANDROID_HOME apuntando al SDK.',
  );
}
info(`Android SDK: ${sdk}`);

const jdk = resolveJavaHome();
if (jdk === null) {
  fail(
    `No se encontró un JDK ${MIN_JDK}+ (AGP no compila con menos).\n` +
      '  La vía más corta es instalar Android Studio: trae su propio JDK (JBR) y\n' +
      '  este script lo usa solo, sin tocar el PATH.\n' +
      '  Si ya tenés uno, apuntá JAVA_HOME a esa carpeta.',
  );
}
info(`JDK ${jdk.major}: ${jdk.home}`);

const devices = connectedDevices(sdk);
if (devices !== null && devices.length === 0) {
  warn(
    'adb no ve ningún dispositivo. Conectá el Android por USB con la depuración\n' +
      '  USB activada (y aceptá el diálogo de confianza), o arrancá un emulador.\n' +
      '  Sigo igual: expo te va a pedir el dispositivo o fallará con más detalle.',
  );
} else if (devices !== null) {
  info(`Dispositivos: ${devices.join(', ')}`);
}

// `expo run:android` corre prebuild si hace falta y compila el working tree.
const result = spawnSync('npx', ['expo', 'run:android', ...args], {
  cwd: ROOT,
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: {
    ...process.env,
    JAVA_HOME: jdk.home,
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
  },
});

process.exit(result.status ?? 1);
