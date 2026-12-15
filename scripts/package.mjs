import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { packager } from '@electron/packager';
import { NtExecutable, NtExecutableResource, Data, Resource } from 'resedit';
import { call, prepareEngine, root } from './engine.mjs';
import { createDebianArchive } from './debian.mjs';
import { create as createTar } from 'tar';
import { verifyPackage } from './verify-package.mjs';

const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const version = manifest.version;
const name = 'SB ESP32 Flashing Studio';
const appId = 'com.sb.esp32studio';
const slug = 'sb-esp32-studio';
const release = path.join(root, 'dist');

async function windowsBranding(executable) {
  const exe = NtExecutable.from(await readFile(executable), { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  const ico = Data.IconFile.from(await readFile(path.join(root, 'assets', 'icon.ico')));
  for (const group of Resource.IconGroupEntry.fromEntries(resources.entries)) {
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang,
      ico.icons.map(item => item.data));
  }
  for (const info of Resource.VersionInfo.fromEntries(resources.entries)) {
    for (const language of info.getAllLanguagesForStringValues()) {
      info.setStringValues(language, { FileDescription: name, ProductName: name, OriginalFilename: name + '.exe' });
    }
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  await writeFile(executable, Buffer.from(exe.generate()));
}

async function debian(packagePath) {
  const stage = path.join(release, '.deb-stage');
  const appDir = path.join(stage, 'opt', slug);
  const desktopDir = path.join(stage, 'usr', 'share', 'applications');
  const iconDir = path.join(stage, 'usr', 'share', 'icons', 'hicolor', '512x512', 'apps');
  await rm(stage, { force: true, recursive: true });
  try {
    for (const dir of [appDir, desktopDir, iconDir, path.join(stage, 'DEBIAN')]) {
      await mkdir(dir, { recursive: true });
    }
    await cp(packagePath, appDir, { recursive: true, verbatimSymlinks: true });
    await chmod(path.join(appDir, 'chrome-sandbox'), 0o4755);
    await cp(path.join(root, 'assets', 'icon.png'), path.join(iconDir, slug + '.png'));
    await writeFile(path.join(desktopDir, slug + '.desktop'), [
      '[Desktop Entry]', 'Type=Application', `Name=${name}`, `Exec=/opt/${slug}/${slug}`,
      `Icon=${slug}`, 'Terminal=false', 'Categories=Development;Electronics;',
      `StartupWMClass=${name}`, '',
    ].join('\n'));
    const dependencies = ['libc6 (>= 2.35)', 'libgtk-3-0 | libgtk-3-0t64', 'libasound2 | libasound2t64',
      'libnss3', 'libnspr4', 'libatk1.0-0 | libatk1.0-0t64', 'libatk-bridge2.0-0 | libatk-bridge2.0-0t64',
      'libcups2 | libcups2t64', 'libdrm2', 'libgbm1', 'libx11-6', 'libx11-xcb1', 'libxcb1',
      'libxcomposite1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxrandr2', 'libxkbcommon0',
      'libdbus-1-3', 'libpango-1.0-0', 'libcairo2', 'libexpat1', 'libglib2.0-0 | libglib2.0-0t64',
      'libudev1', 'libxcb-dri3-0'];
    await writeFile(path.join(stage, 'DEBIAN', 'control'), [
      `Package: ${slug}`, `Version: ${version}`, 'Section: electronics', 'Priority: optional',
      'Architecture: amd64', 'Maintainer: SB', `Depends: ${dependencies.join(', ')}`,
      `Description: ${name}`, ' Desktop USB firmware programmer for ESP32-family devices.', '',
    ].join('\n'));
    const output = path.join(release, `${slug}_${version}_amd64.deb`);
    await createDebianArchive(stage, output);
    return output;
  } finally {
    await rm(stage, { force: true, recursive: true });
  }
}

async function zipBundle(target, packagePath) {
  const mac = target === 'darwin';
  const output = path.join(release, `${slug}-${version}-${mac ? 'mac-intel' : 'windows-x64'}.zip`);
  const cwd = mac ? packagePath : path.dirname(packagePath);
  const item = mac ? name + '.app' : path.basename(packagePath);
  await rm(output, { force: true });
  if (process.platform === 'win32') {
    if (mac) throw new Error('Create the macOS ZIP on Linux or macOS to preserve its framework symlinks.');
    call('tar.exe', ['-a', '-cf', output, '-C', cwd, item]);
  } else {
    call('zip', ['-q', '-y', '-r', '-3', output, item], { cwd });
  }
  return output;
}

async function build(target) {
  if (!['darwin', 'win32', 'linux'].includes(target)) throw new Error('Choose darwin, win32, linux, or all.');
  const engine = await prepareEngine(target);
  const cache = process.env.SB_ELECTRON_ZIP_DIR;
  const [result] = await packager({
    dir: root, out: release, name,
    executableName: target === 'linux' ? slug : name,
    platform: target, arch: 'x64', overwrite: true,
    // SerialPort ships Node-API prebuilds for each supported OS. Native files
    // must live outside ASAR so the packaged app can load them.
    asar: { unpack: '**/*.{node,dll}' },
    electronVersion: manifest.devDependencies.electron,
    ...(cache ? { electronZipDir: path.resolve(cache) } : {}),
    appBundleId: appId, appVersion: version, appCopyright: 'SB',
    ...(target === 'darwin' ? { icon: path.join(root, 'assets', 'icon.icns') } : {}),
    extraResource: [engine],
    ignore: [/^\/(?:vendor|dist|scripts|tests|test-results|playwright-report|firmware|\.build-cache|\.git)(?:\/|$)/,
      /^\/playwright\.config\.cjs$/,
      /^\/assets\/(?:SB_ESP_Logo\.png|icon\.ico|icon\.icns)$/],
  });
  if (target === 'win32') await windowsBranding(path.join(result, name + '.exe'));
  await verifyPackage(target === 'darwin' ? path.join(result, name + '.app') : result);
  if (target === 'linux') {
    const archive = path.join(release, `${slug}-${version}-linux-x64.tar.gz`);
    await createTar({ cwd: path.dirname(result), file: archive, gzip: { level: 6 }, portable: true }, [path.basename(result)]);
    console.log(archive);
    console.log(await debian(result));
  } else {
    console.log(await zipBundle(target, result));
    if (target === 'darwin') {
      // Refresh the older convenience location as well as the versioned ZIP.
      const convenience = path.join(release, name + '.app');
      await rm(convenience, { force: true, recursive: true });
      await cp(path.join(result, name + '.app'), convenience, { recursive: true, verbatimSymlinks: true });
    }
  }
}

const target = process.argv[2] || process.platform;
await mkdir(release, { recursive: true });
for (const platform of target === 'all' ? ['darwin', 'win32', 'linux'] : [target]) {
  await build(platform);
}
