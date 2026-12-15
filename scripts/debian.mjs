import { createReadStream } from 'node:fs';
import { open, stat, writeFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { create } from 'tar';

// Standard Debian 2.0 ar layout: debian-binary, control.tar.gz, data.tar.gz.
// https://manpages.debian.org/bookworm/dpkg-dev/deb.5.en.html
export async function createDebianArchive(stage, destination) {
  const temp = await mkdtemp(path.join(path.dirname(destination), '.sb-deb-'));
  const normalize = (name, entry) => {
    entry.uid = 0; entry.gid = 0;
    if (entry.isDirectory()) entry.mode = (entry.mode & ~0o7777) | 0o755;
    else if (entry.isFile()) entry.mode = (entry.mode & ~0o777) | (entry.mode & 0o111 ? 0o755 : 0o644);
    // Set this in the archive header as well: some host filesystems strip
    // setuid from staging files. dpkg must install the helper as root:4755.
    if (entry.isFile() && name.replaceAll('\\', '/').endsWith('/chrome-sandbox')) entry.mode = (entry.mode & ~0o7777) | 0o4755;
    return true;
  };
  try {
    const format = path.join(temp, 'debian-binary'); await writeFile(format, '2.0\n');
    const control = path.join(temp, 'control.tar.gz'); const data = path.join(temp, 'data.tar.gz');
    const options = { gzip: { level: 6 }, noMtime: true, noPax: true, strict: true, filter: normalize };
    await create({ ...options, cwd: path.join(stage, 'DEBIAN'), file: control }, ['.']);
    await create({ ...options, cwd: stage, file: data }, ['opt', 'usr']);
    const output = await open(destination, 'w', 0o644);
    const write = async buffer => {
      let offset = 0;
      while (offset < buffer.length) offset += (await output.write(buffer, offset, buffer.length - offset)).bytesWritten;
    };
    try {
      await write(Buffer.from('!<arch>\n'));
      for (const filename of [format, control, data]) {
        const size = (await stat(filename)).size;
        if (size > 9999999999) throw new Error('Debian archive member is too large.');
        const header = (path.basename(filename) + '/').padEnd(16) + '0'.padEnd(12) +
          '0'.padEnd(6) + '0'.padEnd(6) + '100644'.padEnd(8) + String(size).padEnd(10) + '`\n';
        await write(Buffer.from(header));
        for await (const chunk of createReadStream(filename)) await write(chunk);
        if (size % 2) await write(Buffer.from('\n'));
      }
    } finally { await output.close(); }
  } catch (error) { await rm(destination, { force: true }); throw error; }
  finally { await rm(temp, { force: true, recursive: true }); }
  return destination;
}
