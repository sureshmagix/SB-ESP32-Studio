import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listPackage, extractFile } from '@electron/asar';

const root = fileURLToPath(new URL('..', import.meta.url));
export async function verifyPackage(destination) {
const bundle = path.resolve(destination);
const resources = path.join(bundle, bundle.endsWith('.app') ? 'Contents/Resources' : 'resources');
const archive = path.join(resources, 'app.asar');
const files = listPackage(archive);
const modules = ['main.cjs', 'firmware-picker.cjs', 'library.cjs', 'command-learning.cjs', 'ota.cjs', 'discovery.cjs', 'engine.cjs', 'preflight.cjs', 'operations.cjs', 'monitor.cjs',
  'storage.cjs', 'telemetry.cjs', 'preload.cjs', 'ui/index.html', 'ui/studio.js', 'ui/style.css'];
for (const filename of modules) {
  if (!files.includes('/' + filename)) throw new Error(`Missing packaged source: ${filename}`);
  if (!extractFile(archive, filename).equals(await readFile(path.join(root, filename)))) throw new Error(`Stale packaged source: ${filename}`);
}
if (files.some(filename => filename === '/firmware' || filename.startsWith('/firmware/'))) throw new Error('Local firmware projects must not be included in app packages.');
const manifest = JSON.parse(extractFile(archive, 'package.json').toString('utf8'));
const current = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
if (manifest.version !== current.version) throw new Error(`Stale packaged version: ${manifest.version}; expected ${current.version}.`);
if (manifest.dependencies?.serialport !== '13.0.0') throw new Error('Missing expected runtime SerialPort dependency.');
for (const target of ['darwin-x64+arm64', 'linux-x64', 'win32-x64']) {
  const bindings = files.filter(filename => filename.includes(`/prebuilds/${target}/`) && filename.endsWith('.node'));
  if (!bindings.length) throw new Error(`Missing SerialPort prebuild: ${target}`);
  for (const filename of bindings) await access(path.join(resources, 'app.asar.unpacked', filename.slice(1)));
}
if (files.some(filename => /^\/(tests|test-results|playwright-report)\//.test(filename))) throw new Error('Test artifacts were packaged.');
await access(path.join(resources, 'flash-engine', 'esptool')).catch(async () => {
  await access(path.join(resources, 'flash-engine', 'esptool.exe'));
});
console.log('Verified current packaged source, runtime serial dependency, unpacked native bindings, engine and test exclusions.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Pass the unpacked application directory or macOS .app directory.');
  await verifyPackage(process.argv[2]);
}
