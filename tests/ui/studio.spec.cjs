const { test, expect, _electron } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
let application; let page; let root; let pageErrors;
async function launch(badFirmware = false) {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-electron-'));
  application = await _electron.launch({ args: [path.join(__dirname, '../helpers/electron-main.cjs')],
    env: { ...process.env, SB_TEST_DATA: root, ...(badFirmware ? { SB_TEST_BAD_FIRMWARE: '1' } : {}) } });
  page = await application.firstWindow(); pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await expect(page.locator('#engine-status')).toContainText('APP');
  await page.locator('#ports').selectOption('/dev/mock');
}
async function browse(filename = 'release.bin') {
  const chooserEvent = page.waitForEvent('filechooser');
  await page.locator('#browse').click();
  await (await chooserEvent).setFiles(path.join(root, filename));
}
test.afterEach(async () => {
  if (application) await application.close();
  if (root) await fs.rm(root, { recursive: true, force: true });
  expect(pageErrors ?? []).toEqual([]);
});
test('production UI prepares, reviews and flashes while reconnecting the serial monitor', async () => {
  await launch();
  const native = await application.evaluate(() => typeof require('@serialport/bindings-cpp').autoDetect().list);
  expect(native).toBe('function');
  await page.locator('#monitor-connect').click(); await expect(page.locator('#monitor-state')).toHaveText('CONNECTED');
  await browse(); await expect(page.locator('#file-name')).toHaveText('release.bin');
  await page.locator('.advanced summary').click(); await page.locator('#flash-mode').selectOption('dio');
  await page.locator('#flash').click(); await expect(page.locator('#flash-plan')).toBeVisible();
  await expect(page.locator('#plan-confirm')).toBeDisabled();
  await expect(page.locator('#plan-settings')).toContainText('Mode dio');
  await expect(page.locator('#plan-warnings')).toContainText('nvs');
  await expect(page.locator('#plan-hashes')).toContainText('release.bin');
  await expect(page.locator('#cancel')).toBeDisabled();
  await page.locator('#plan-ack').check(); await page.locator('#plan-confirm').click();
  await expect(page.locator('#status')).toContainText('Flash complete');
  await expect(page.locator('#monitor-state')).toHaveText('CONNECTED');
  await expect(page.locator('#progress-stats')).toContainText('Overall 100.0%');
  expect(await fs.readFile(path.join(root, 'writes.txt'), 'utf8')).toBe('write\n');
  await page.locator('#serial-message').fill('hello'); await page.locator('#serial-submit').click();
  await expect(page.locator('#serial-output')).toContainText('hello');
  await page.locator('#monitor-view').selectOption('hex'); await expect(page.locator('#serial-output')).toContainText('68 65 6C 6C 6F');
});

test('direct Flash programs HEX without a review dialog and restores the monitor', async () => {
  await launch();
  await expect(page.locator('#flash-direct')).toBeDisabled();
  await page.locator('#monitor-connect').click(); await expect(page.locator('#monitor-state')).toHaveText('CONNECTED');
  await browse('release.HEX');
  await expect(page.locator('#summary-file')).toHaveText('release.HEX');
  await page.locator('#flash-direct').click();
  await expect(page.locator('#status')).toContainText('Flash complete');
  await expect(page.locator('#flash-plan')).not.toBeVisible();
  await expect(page.locator('#monitor-state')).toHaveText('CONNECTED');
  expect(await fs.readFile(path.join(root, 'writes.txt'), 'utf8')).toBe('write\n');
  await page.locator('#clear-file').click();
  await expect(page.locator('#flash-direct')).toBeDisabled();
  await expect(page.locator('#flash-readiness')).toContainText('Choose firmware');
});
test('profiles roundtrip and log filters, copying and full export use the production services', async () => {
  await launch(); await browse();
  await page.locator('#profile-save').click(); await page.locator('#profile-name').fill('Bench');
  await page.locator('#profile-form button.primary').click(); await expect(page.locator('#profiles')).toHaveValue('Bench');
  await page.locator('#profile-export').click();
  expect(JSON.parse(await fs.readFile(path.join(root, 'project.esp32-profile.json'))).config.single).toBe('release.bin');
  await page.locator('#chip').selectOption('esp32c3'); await page.locator('#profile-load').click(); await expect(page.locator('#chip')).toHaveValue('auto');
  await page.locator('#identify').click(); await expect(page.locator('#status')).toHaveText('Device identified');
  await page.locator('#log-search').fill('Detected flash size'); await expect(page.locator('#log')).toContainText('4MB');
  await expect(page.locator('#log')).not.toContainText('Chip type');
  await page.locator('#copy-log').click();
  const copied = await application.evaluate(({ clipboard }) => clipboard.readText()); expect(copied).toContain('4MB');
  await page.locator('#clear-log').click(); await expect(page.locator('#log')).toHaveText('');
  await page.locator('#save-log').click();
  await expect.poll(async () => fs.readFile(path.join(root, 'sb-esp32-session.txt'), 'utf8').catch(() => '')).toContain('Chip type');
  await page.locator('#profile-import').click(); await expect(page.locator('#profiles')).toHaveValue('Bench');
});
test('bad firmware is blocked before any write and displays recovery guidance', async () => {
  await launch(true); await browse(); await page.locator('#flash').click();
  await expect(page.locator('#status')).toContainText('Operation failed');
  await expect(page.locator('#diagnostic')).toBeVisible();
  await expect(page.locator('#flash-plan')).not.toBeVisible();
  expect(await fs.access(path.join(root, 'writes.txt')).then(() => true, () => false)).toBe(false);
});
test('cancelling a plan never writes and releases the interface', async () => {
  await launch(); await browse(); await page.locator('#flash').click();
  await expect(page.locator('#flash-plan')).toBeVisible(); await expect(page.locator('#cancel')).toBeDisabled();
  await page.locator('#plan-close').click(); await expect(page.locator('#flash-plan')).not.toBeVisible();
  await expect(page.locator('#flash')).toBeEnabled();
  expect(await fs.access(path.join(root, 'writes.txt')).then(() => true, () => false)).toBe(false);
  await page.setViewportSize({ width: 800, height: 650 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('native file-input Browse selects HEX from the default BIN mode', async () => {
  await launch(); await browse('release.HEX');
  await expect(page.locator('#file-name')).toHaveText('release.HEX');
  await expect(page.locator('[data-mode=hex]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#flash').click(); await expect(page.locator('#flash-plan')).toBeVisible();
  await expect(page.locator('#plan-regions')).toContainText('0x10000');
  await expect(page.locator('#cancel')).toBeDisabled();
  await page.locator('#plan-close').click();
  await page.locator('.file-alternatives summary').click();
  await page.locator('#firmware-path').fill(path.join(root, 'release.bin')); await page.locator('#load-path').click();
  await expect(page.locator('#file-name')).toHaveText('release.bin');
  await expect(page.locator('[data-mode=merged]')).toHaveAttribute('aria-pressed', 'true');
});
