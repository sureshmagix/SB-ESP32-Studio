import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = fileURLToPath(new URL('..', import.meta.url));
const version = '5.3.0';
const builds = {
  darwin: { platform: 'macos', ext: 'tar.gz', sha: 'ea33d15db3cc1f7aec1e6af0ed327ec13c82f139f442a100eca76d5b29094be9' },
  win32: { platform: 'windows', ext: 'zip', sha: 'c86e30586e559f0ae5b41a828f21b4c69a7fc11a194e09391f5a2e31952b2471' },
  linux: { platform: 'linux', ext: 'tar.gz', sha: '46ca7b52c309790bc4d140990680f6088e8cad40b230fda6999661efc24845b6' },
};

export function call(program, args, options = {}) {
  const result = spawnSync(program, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} failed (status ${result.status}).`);
}

async function hash(filename) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filename)) digest.update(chunk);
  return digest.digest('hex');
}

async function download(url, output) {
  call(process.platform === 'win32' ? 'curl.exe' : 'curl',
    ['--fail', '--location', '--silent', '--show-error', '--retry', '2', '--output', output, url]);
}

export async function prepareEngine(target) {
  const build = builds[target];
  if (!build) throw new Error('Choose darwin, win32, or linux.');
  const cache = path.resolve(process.env.SB_DOWNLOAD_CACHE || path.join(root, '.build-cache'));
  const filename = `esptool-v${version}-${build.platform}-amd64.${build.ext}`;
  const sourceName = `esptool-source-v${version}.tar.gz`;
  const binary = target === 'win32' ? 'esptool.exe' : 'esptool';
  const engineDir = path.join(root, 'vendor', target, 'flash-engine');
  await mkdir(cache, { recursive: true });
  await mkdir(engineDir, { recursive: true });
  const temp = await mkdtemp(path.join(tmpdir(), 'sb-engine-'));
  try {
    for (const [name, expected, url] of [
      [filename, build.sha, `https://github.com/espressif/esptool/releases/download/v${version}/${filename}`],
      [sourceName, 'dc0b86091e2cf775d34f8b9f65e5e8d7c10eb5708a25342b3eb43a0aad32f526',
        `https://codeload.github.com/espressif/esptool/tar.gz/refs/tags/v${version}`],
    ]) {
      const file = path.join(cache, name);
      const exists = await access(file).then(() => true, () => false);
      if (!exists) {
        const staged = path.join(cache, `.${name}.${process.pid}.download`);
        try {
          await download(url, staged);
          if (await hash(staged) !== expected) throw new Error(`Checksum mismatch for ${name}.`);
          await rename(staged, file);
        } finally {
          await rm(staged, { force: true });
        }
      }
      if (await hash(file) !== expected) throw new Error(`Checksum mismatch for ${name}. Remove the cached file and retry.`);
    }
    const prefix = `esptool-${build.platform}-amd64`;
    const tar = process.platform === 'win32' ? 'tar.exe' : 'tar';
    const entries = [binary, 'LICENSE', 'README.md'].map(item => `${prefix}/${item}`);
    if (build.ext === 'zip' && process.platform !== 'win32') {
      call('unzip', ['-q', path.join(cache, filename), ...entries, '-d', temp]);
    } else {
      call(tar, ['--no-same-owner', '-xf', path.join(cache, filename), '-C', temp, ...entries]);
    }
    const { copyFile, writeFile } = await import('node:fs/promises');
    for (const item of [binary, 'LICENSE', 'README.md']) {
      await copyFile(path.join(temp, prefix, item), path.join(engineDir, item));
    }
    if (target !== 'win32') await chmod(path.join(engineDir, binary), 0o755);
    await copyFile(path.join(cache, sourceName), path.join(engineDir, sourceName));
    await writeFile(path.join(engineDir, 'UPSTREAM.txt'),
      `Unmodified Espressif esptool v${version} release executable.\nRelease and build references\nhttps://github.com/espressif/esptool/releases/tag/v${version}\n`);
    return engineDir;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.arch !== 'x64' && !process.argv[2]) throw new Error('The supported native build architecture is x64.');
  console.log(await prepareEngine(process.argv[2] || process.platform));
}
