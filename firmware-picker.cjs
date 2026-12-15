'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

function pickerOptions(mode, directory) {
  if (!['merged', 'hex', 'addressed'].includes(mode)) throw new Error('Select a valid firmware mode.');
  return {
    title: mode === 'addressed' ? 'Choose addressed BIN image' : 'Choose BIN or Intel HEX firmware',
    buttonLabel: 'Select firmware', properties: ['openFile'],
    ...(directory ? { defaultPath: directory } : {}),
    filters: mode === 'addressed' ? [{ name: 'Flash binary', extensions: ['bin'] }]
      : [{ name: 'Firmware (BIN and Intel HEX)', extensions: ['bin', 'hex'] },
        { name: 'Intel HEX', extensions: ['hex'] }, { name: 'Flash binary', extensions: ['bin'] }],
  };
}

class FirmwarePicker {
  constructor(dialog) { this.dialog = dialog; this.directory = undefined; this.busy = false; }
  async pick(window, mode) {
    if (this.busy) throw new Error('A firmware file picker is already open.');
    const options = pickerOptions(mode, this.directory);
    this.busy = true;
    try {
      const result = await this.dialog.showOpenDialog(window, options);
      if (result.canceled || !result.filePaths?.length) return null;
      return await this.select(result.filePaths[0], mode);
    } finally { this.busy = false; }
  }
  async select(filename, mode) {
      pickerOptions(mode);
      if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.includes('\0')) throw new Error('Choose a file or enter its full absolute path.');
      const extension = path.extname(filename).toLowerCase();
      if (!['.bin', '.hex'].includes(extension) || (mode === 'addressed' && extension !== '.bin')) {
        throw new Error(mode === 'addressed' ? 'Addressed images must be BIN files. Use Intel HEX mode for HEX files.' : 'Select a .bin or .hex firmware file.');
      }
      const stat = await fs.stat(filename);
      if (!stat.isFile() || !stat.size) throw new Error('Choose a nonempty firmware file.');
      if (stat.size > (extension === '.hex' ? 48 : 128) * 1048576) throw new Error('The selected firmware file is too large.');
      this.directory = path.dirname(filename);
      return { path: filename, name: path.basename(filename), size: stat.size,
        mode: mode === 'addressed' ? 'addressed' : extension === '.hex' ? 'hex' : 'merged' };
  }
}

module.exports = { FirmwarePicker, pickerOptions };
