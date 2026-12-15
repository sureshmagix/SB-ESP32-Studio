'use strict';

function diagnose(text) {
  const cases = [
    [/permission denied|access is denied|EACCES/i, 'Port access denied', 'Close other serial applications. On Linux, check the device group and serial-port permissions.'],
    [/resource busy|access denied|could not open port|EBUSY|port.*in use/i, 'Serial port unavailable', 'Close other monitors or upload tools, reconnect the USB cable, then rescan ports.'],
    [/failed to connect|no serial data|wrong boot mode|download mode|packet header/i, 'Bootloader connection failed', 'Use a USB data cable. Hold BOOT, tap EN/RESET, then release BOOT. Try Manual boot at 115200 baud.'],
    [/checksum|digest mismatch|verification failed|hash.*mismatch/i, 'Integrity check failed', 'Check the firmware source and cable. Return the board to download mode and retry at 115200 baud.'],
    [/disconnected|device not configured|ENOENT|device.*not found/i, 'Device or file disappeared', 'Reconnect the device and rescan. Confirm that the selected firmware files still exist.'],
    [/timed out|timeout/i, 'Operation timed out', 'Check USB power and cable, close competing tools, and retry at 115200 baud.'],
    [/secure boot|encrypt|secure download|efuse/i, 'Protected device or firmware', 'Use the matching signed/encrypted firmware and the established provisioning workflow.'],
    [/partition|capacity|exceeds|outside.*layout/i, 'Flash layout needs attention', 'Use the partition table and exact offsets from this build. Confirm the partition-table offset and detected flash size.'],
    [/target chip|revision|does not match/i, 'Firmware compatibility mismatch', 'Select the correct board target or rebuild firmware for the connected chip and revision.'],
    [/invalid.*image|image header|segment|firmware.*header/i, 'Invalid firmware image', 'Choose a complete merged image, or import the build manifest for separate application and bootloader images.'],
  ];
  const match = cases.find(([pattern]) => pattern.test(text));
  return match ? { title: match[1], advice: match[2] }
    : { title: 'Operation failed', advice: 'Review the error and session log. Check the selected files, port, chip and settings before retrying.' };
}

function levelFor(line) {
  if (/error|failed|fatal|mismatch/i.test(line)) return 'error';
  if (/warn|may overwrite|affected|cancel/i.test(line)) return 'warning';
  if (/^Writing at |^Read |^SHA-256|^esptool /i.test(line)) return 'debug';
  return 'info';
}

class ProgressTracker {
  constructor(regions, now = Date.now) {
    this.regions = regions;
    this.now = now;
    this.started = null;
    this.index = 0;
    this.completed = 0;
    this.total = regions.reduce((sum, row) => sum + row.size, 0);
    this.lastBytes = 0;
    this.verified = 0;
  }
  accept(line) {
    let phase;
    let percent = null;
    const writing = line.match(/^Writing at .*?(\d+(?:\.\d+)?)\s*%/i);
    if (writing) { phase = 'write'; percent = Math.max(0, Math.min(100, Number(writing[1]))); }
    else if (/^Wrote\s+\d+/i.test(line)) {
      this.completed += this.regions[this.index]?.size ?? 0;
      this.index = Math.min(this.index + 1, this.regions.length);
      phase = 'verify';
    } else if (/Hash of data verified/i.test(line)) { phase = 'verify'; this.verified++; }
    else if (/hard resetting|^resetting/i.test(line)) phase = 'reset';
    else return null;
    if (this.started === null && writing) this.started = this.now();
    const elapsed = this.started === null ? 0 : (this.now() - this.started) / 1000;
    const bytes = Math.min(this.total, Math.max(this.lastBytes,
      this.completed + (percent === null ? 0 : (this.regions[this.index]?.size ?? 0) * percent / 100)));
    this.lastBytes = bytes;
    const speed = elapsed > 0.5 && bytes > 0 ? bytes / elapsed : null;
    return { phase, regionPercent: percent, overallPercent: this.total ? bytes / this.total * 100 : 0,
      region: Math.min(phase === 'write' ? this.index + 1 : Math.max(1, this.index), this.regions.length), regionCount: this.regions.length,
      bytes: Math.floor(bytes), totalBytes: this.total, elapsed,
      bytesPerSecond: speed, eta: speed && bytes < this.total ? (this.total - bytes) / speed : null,
      verified: this.verified };
  }
}

module.exports = { diagnose, levelFor, ProgressTracker };
