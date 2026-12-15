'use strict';

const api = window.studio;
const get = id => document.getElementById(id);
const modeButtons = [...document.querySelectorAll('[data-mode]')];
const phases = [...document.querySelectorAll('.phase-list span')];
const selectedFiles = { merged: null, hex: null };
const notes = {
  merged: 'Complete image exported for base 0x0. An app-only BIN goes in Addressed BINs.',
  hex: 'Flash addresses come from the records in the Intel HEX file.',
  addressed: 'Use the exact offsets from the firmware build or ESP-IDF manifest.',
};
let mode = 'merged';
let rows = [];
let manifestNote = '';
let busy = null;
let requesting = false;
let pending = false;
let scanning = false;
let engineReady = false;
let allPorts = [];
let logEntries = [];
let profileList = [];
let prepared = null;
let monitorState = 'disconnected';
let monitorPending = false;
let serialChunks = [];
let serialSize = 0;
let sendHistory = [];
let historyIndex = 0;
let sessionStarted = 0;
let lastStats = null;
let renderScheduled = false;
let detectedChip = null;
const learningCards = new Map();
const hex = value => `0x${value.toString(16)}`;
const option = (value, label = value) => new Option(label, value);
const bytes = size => !Number.isFinite(size) ? 'Size checked at preflight' : size < 1024 ? `${size} B`
  : size >= 1048576 ? `${(size / 1048576).toFixed(2)} MiB` : `${(size / 1024).toFixed(1)} KiB`;
const time = seconds => seconds < 60 ? `${Math.round(seconds)} s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;

function visibleLog() {
  const search = get('log-search').value.toLowerCase();
  const level = get('log-level').value;
  const source = get('log-source').value;
  return logEntries.filter(entry => (level === 'all' || entry.level === level) &&
    (source === 'all' || entry.source === source) && entry.message.toLowerCase().includes(search))
    .map(entry => `${get('log-timestamps').checked ? entry.timestamp + '  ' : ''}${entry.level.toUpperCase()}  [${entry.source}] ${entry.message}`).join('\n');
}
function renderLog() {
  const log = get('log');
  const bottom = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
  const previousTop = log.scrollTop;
  log.textContent = visibleLog();
  if (!get('log-pause').checked && bottom) log.scrollTop = log.scrollHeight;
  else log.scrollTop = previousTop;
}
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => { renderScheduled = false; renderLog(); renderSerial(); });
}
function append(message, entry) {
  logEntries.push(entry ?? { timestamp: new Date().toISOString(), level: 'info', source: 'studio', message });
  if (logEntries.length > 2000) logEntries = logEntries.slice(-2000);
  scheduleRender();
}
function message(error) {
  const value = String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  get('status').textContent = value;
  append(value, { timestamp: new Date().toISOString(), level: 'error', source: 'studio', message: value });
}
function inputSettings() {
  return { flash_mode: get('flash-mode').value || 'keep', flash_freq: get('flash-freq').value || 'keep', flash_size: get('flash-size').value || 'keep' };
}
function inputs() {
  return { port: get('ports').value, chip: get('chip').value, baud: Number(get('baud').value),
    manual: get('manual').checked, mode, single: selectedFiles[mode]?.path ?? '', rows,
    settings: inputSettings(), partitionOffset: get('partition-offset').value.trim() };
}
function updateControls() {
  const locked = Boolean(busy || requesting || pending || prepared);
  for (const id of ['ports', 'scan', 'chip', 'baud', 'manual', 'browse', 'browse-system', 'firmware-file', 'firmware-path', 'load-path', 'offset', 'add', 'import', 'demo',
    'flash-mode', 'flash-freq', 'flash-size', 'partition-offset', 'profiles', 'profile-load', 'profile-save', 'profile-delete', 'profile-import', 'profile-export']) get(id).disabled = locked;
  for (const button of [...modeButtons, ...get('images').querySelectorAll('button')]) button.disabled = locked;
  get('identify').disabled = locked || !engineReady || !get('ports').value;
  get('flash').disabled = locked || !engineReady || !get('ports').value || (mode === 'addressed' ? !rows.length : !selectedFiles[mode]);
  get('flash-direct').disabled = get('flash').disabled;
  get('clear-file').disabled = locked;
  get('clear-file').hidden = !selectedFiles[mode];
  get('browse').textContent = selectedFiles[mode] ? 'Change…' : 'Browse…';
  updateReadiness();
  get('export').disabled = locked || !engineReady || !rows.length;
  get('open-ota').disabled = locked;
  get('open-library').disabled = locked;
  get('cancel').disabled = !busy;
  get('profile-load').disabled ||= !get('profiles').value;
  get('profile-delete').disabled ||= !get('profiles').value;
  get('plan-confirm').disabled = Boolean(busy || requesting || pending || !prepared || !get('plan-ack').checked);
  const monitorLocked = Boolean(busy || requesting || pending || monitorPending || prepared);
  const connected = monitorState === 'connected';
  for (const id of ['monitor-baud', 'monitor-data', 'monitor-parity', 'monitor-stop', 'monitor-flow', 'monitor-dtr', 'monitor-rts']) get(id).disabled = monitorLocked || connected;
  get('monitor-connect').disabled = monitorLocked || connected || !get('ports').value;
  get('monitor-disconnect').disabled = monitorPending || ['disconnected'].includes(monitorState);
  get('serial-submit').disabled = monitorLocked || !connected;
}
function clearUsbDashboard(message = 'Select Identify to read the connected board.') {
  detectedChip = null;
  for (const id of ['usb-chip', 'usb-mac', 'usb-flash']) get(id).textContent = 'Unknown';
  get('usb-dashboard-status').textContent = message;
}
function clearNetworkDashboard(message = 'Enter the board endpoint, then read its details.') {
  for (const id of ['net-chip', 'net-mac', 'net-flash', 'net-ip', 'net-version']) get(id).textContent = 'Unknown';
  get('net-dashboard-status').textContent = message;
}
function updateReadiness() {
  const port = get('ports').value;
  const firmware = mode === 'addressed' ? (rows.length ? `${rows.length} image${rows.length === 1 ? '' : 's'} · Addressed BINs` : '') : selectedFiles[mode]?.name;
  get('summary-port').textContent = port || 'Choose a serial port';
  get('summary-file').textContent = firmware || 'Choose firmware';
  get('summary-file').title = mode === 'addressed' ? rows.map(row => `${row.offset} · ${row.path}`).join('\n') : selectedFiles[mode]?.path ?? '';
  get('summary-settings').textContent = `${get('chip').value && get('chip').value !== 'auto' ? get('chip').value.toUpperCase() : 'Auto-detect'} · ${get('baud').value || '—'} baud${get('manual').checked ? ' · Manual boot' : ''}`;
  const reason = busy || requesting ? 'Operation in progress. Wait for completion or use Cancel.'
    : prepared ? 'Review the open flash plan, or cancel it to change your selection.'
    : pending ? 'Loading your selection…'
    : !engineReady ? 'Flashing engine unavailable. Open a complete extracted release.'
    : !port && !firmware ? 'Choose a serial port and firmware to enable Flash.'
    : !port ? 'Choose a serial port. If none appear, connect a USB data cable and select Rescan.'
    : !firmware ? 'Choose firmware to enable Flash.'
    : 'Ready to check and flash. No separate Identify step is needed.';
  get('flash-readiness').textContent = reason;
  get('flash-readiness').dataset.ready = String(!get('flash-direct').disabled);
  get('flash-direct').title = get('flash-direct').disabled ? reason : 'Validate firmware and device, then write immediately';
  get('flash').title = get('flash').disabled ? reason : 'Validate and inspect the plan before writing';
  get('flash-direct').textContent = busy === 'flash' ? 'Flashing…' : 'Flash';
  get('flash').textContent = busy === 'prepare' ? 'Checking…' : 'Review flash plan';
  get('firmware-drop').setAttribute('aria-disabled', String(Boolean(busy || requesting || pending || prepared)));
}
function showRows() {
  get('images').replaceChildren();
  for (const [index, image] of rows.entries()) {
    const row = document.createElement('tr');
    for (const value of [image.offset, image.name, bytes(image.size)]) row.insertCell().textContent = value;
    row.cells[1].title = image.path;
    const remove = document.createElement('button');
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${image.name} at ${image.offset}`);
    remove.addEventListener('click', () => { rows.splice(index, 1); showRows(); });
    row.insertCell().append(remove);
    get('images').append(row);
  }
  get('empty-images').hidden = Boolean(rows.length);
  updateControls();
}
function setMode(next) {
  mode = next;
  modeButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)));
  get('mode-hint').textContent = notes[mode];
  get('single-mode').hidden = mode === 'addressed';
  get('addressed-mode').hidden = mode !== 'addressed';
  get('import-note').textContent = mode === 'addressed' ? manifestNote : '';
  const file = selectedFiles[mode];
  get('file-name').textContent = file?.name ?? 'No file selected';
  get('file-name').title = file?.path ?? '';
  get('file-meta').textContent = file ? `${bytes(file.size)} · ${file.path}` : 'Browse for a .bin or .hex file. The format is selected automatically.';
  showRows();
}
function selectFirmware(file) {
  if (!file) return;
  const selectedMode = file.mode ?? (/\.hex$/i.test(file.path) ? 'hex' : 'merged');
  selectedFiles[selectedMode] = file;
  setMode(selectedMode);
  get('status').textContent = `Selected ${file.name}. ${selectedMode === 'hex' ? 'Addresses will be read from the Intel HEX records.' : 'Use Addressed BINs if this is an application-only image.'}`;
}
async function scan() {
  if (scanning || busy || requesting || pending || prepared || !api) return;
  scanning = true;
  try {
    const list = await api.ports();
    if (busy || requesting || pending || prepared) return;
    if (JSON.stringify(list) !== JSON.stringify(allPorts)) {
      const selector = get('ports');
      const current = selector.value;
      allPorts = list;
      selector.replaceChildren(option('', 'Select a port'), ...list.map(port => option(port.path, [port.path, port.detail].filter(Boolean).join(' · '))));
      if (list.some(port => port.path === current)) selector.value = current;
      else if (current) clearUsbDashboard('Selected port is no longer available.');
    }
    get('port-status').textContent = list.length ? `${list.length} port${list.length === 1 ? '' : 's'} found` : 'No serial ports found';
  } catch (error) { get('port-status').textContent = 'Port scan failed'; if (get('scan') === document.activeElement) message(error); }
  finally { scanning = false; updateControls(); }
}
async function dialogAction(callback) {
  if (busy || requesting || pending || prepared) return;
  pending = true; updateControls();
  try { await callback(); } catch (error) { message(error); }
  finally { pending = false; updateControls(); }
}
async function action(name, value = inputs()) {
  if (busy || requesting || pending) return;
  requesting = true; updateControls();
  get('diagnostic').hidden = true;
  try { await api[name](value); } catch (error) { message(error); }
  finally { requesting = false; updateControls(); if (!busy) scan(); }
}
function progress(phase, percent = null) {
  const track = get('progress-track');
  track.classList.toggle('indeterminate', Boolean(busy) && percent === null);
  if (percent === null) track.removeAttribute('aria-valuenow');
  else track.setAttribute('aria-valuenow', String(Math.round(percent)));
  get('meter').style.width = `${percent ?? 0}%`;
  phases.forEach((item, index) => item.classList.toggle('active', phase !== -1 && index <= phase));
}
function renderStats() {
  if (!lastStats) return;
  const elapsed = (Date.now() - sessionStarted) / 1000;
  get('progress-stats').textContent = `Overall ${lastStats.overallPercent.toFixed(1)}% · Region ${lastStats.region}/${lastStats.regionCount}${lastStats.regionPercent === null ? '' : ' (' + lastStats.regionPercent.toFixed(1) + '%)'} · ${bytes(lastStats.bytes)} / ${bytes(lastStats.totalBytes)} · ${lastStats.bytesPerSecond ? bytes(lastStats.bytesPerSecond) + '/s payload estimate' : 'Measuring speed…'} · Elapsed ${time(elapsed)} · ${lastStats.eta === null ? 'ETA —' : 'Write ETA ' + time(lastStats.eta)}`;
}
function renderCommandParts(container, parts = []) {
  container.replaceChildren();
  const list = document.createElement('dl');
  list.className = 'learning-parts';
  for (const part of parts) {
    const row = document.createElement('div');
    const term = document.createElement('dt'); term.textContent = part.label;
    const description = document.createElement('dd'); description.textContent = part.explanation;
    row.append(term, description); list.append(row);
  }
  container.append(list);
}
function learningEvent(event) {
  if (event.type === 'learning-command') {
    const card = document.createElement('details'); card.className = 'learning-command';
    const heading = document.createElement('summary'); heading.textContent = `${event.operation} · running`;
    const command = document.createElement('pre'); command.textContent = event.command;
    const note = document.createElement('p'); note.className = 'hint'; note.textContent = 'Arguments are shown for inspection and are not formatted as a shell command.';
    const parts = document.createElement('div'); renderCommandParts(parts, event.parts);
    const outputs = document.createElement('details');
    const outputHeading = document.createElement('summary'); outputHeading.textContent = 'Output explanations';
    const list = document.createElement('ol'); list.className = 'learning-output';
    const limit = document.createElement('p'); limit.className = 'hint'; limit.textContent = 'Shows the latest 30 messages. See the session log for complete output.';
    outputs.append(outputHeading, limit, list); card.append(heading, command, note, parts, outputs);
    get('learning-commands').append(card);
    get('learning-empty').hidden = true;
    learningCards.set(event.id, { card, heading, list, operation: event.operation });
    if (learningCards.size > 30) { const first = learningCards.keys().next().value; learningCards.get(first).card.remove(); learningCards.delete(first); }
  } else {
    const entry = learningCards.get(event.id);
    if (!entry) return;
    if (event.type === 'learning-end') entry.heading.textContent = `${entry.operation} · ${event.status}`;
    if (event.type === 'learning-output') {
      const row = document.createElement('li');
      const raw = document.createElement('code'); raw.textContent = event.line;
      const explanation = document.createElement('p'); explanation.textContent = event.explanation;
      row.append(raw, explanation); entry.list.append(row);
      if (entry.list.children.length > 30) entry.list.firstElementChild.remove();
    }
  }
}
function renderPlan(plan) {
  prepared = plan;
  get('plan-ack').checked = false;
  get('plan-device').textContent = `${plan.device.description} · ${plan.device.mac} · ${bytes(plan.device.flashSize)} flash · ${plan.port}`;
  get('write-command').textContent = plan.writeArgs
    ? ['esptool', ...plan.writeArgs.map(arg => /[^a-z0-9_./:-]/i.test(arg) ? JSON.stringify(arg) : arg)].join(' ')
    : 'Command unavailable';
  renderCommandParts(get('plan-command-parts'), plan.writeLearning?.parts || []);
  get('plan-settings').textContent = `${plan.baud} baud · ${plan.manual ? 'Manual boot' : 'Automatic boot'} · Mode ${plan.settings.flash_mode} · Frequency ${plan.settings.flash_freq} · Size ${plan.settings.flash_size} · Partition table ${hex(plan.partitionOffset)} (${plan.partitionSource}) · ${bytes(plan.totalBytes)} to write`;
  get('plan-regions').replaceChildren();
  get('plan-map').replaceChildren();
  for (const region of plan.regions) {
    const row = document.createElement('tr');
    for (const value of [region.name, `${hex(region.offset)}–${hex(region.end - 1)} (${bytes(region.size)})`, `${hex(region.eraseStart)}–${hex(region.eraseEnd - 1)}`, [...new Set([...region.partitions, ...(region.existingPartitions ?? [])])].join(', ') || 'Bootloader / partition table']) row.insertCell().textContent = value;
    get('plan-regions').append(row);
    const track = document.createElement('div'); track.className = 'map-row';
    const label = document.createElement('span'); label.textContent = `${hex(region.offset)} · ${region.name}`;
    const lane = document.createElement('div'); lane.className = 'map-lane';
    const span = document.createElement('i');
    span.style.marginLeft = `${region.offset / plan.device.flashSize * 100}%`;
    span.style.width = `${Math.max(0.5, region.size / plan.device.flashSize * 100)}%`;
    lane.append(span); track.append(label, lane); get('plan-map').append(track);
  }
  get('plan-partitions').textContent = plan.partitions.map(entry => `${entry.label}: ${hex(entry.offset)} + ${bytes(entry.size)}`).join(' · ');
  get('plan-hashes').replaceChildren();
  for (const file of plan.files) {
    const p = document.createElement('p'); p.textContent = `${file.name} · ${bytes(file.size)}\n${file.sha256}`; get('plan-hashes').append(p);
  }
  get('plan-warnings').replaceChildren();
  for (const warning of plan.warnings) { const p = document.createElement('p'); p.textContent = warning; get('plan-warnings').append(p); }
  get('plan-warnings').hidden = !plan.warnings.length;
  if (!get('flash-plan').open) get('flash-plan').showModal();
  updateControls();
}
function handleSession(event) {
  if (event.type === 'start') {
    learningCards.clear(); get('learning-commands').replaceChildren(); get('learning-empty').hidden = false;
    if (['identify', 'prepare', 'flash'].includes(event.kind)) clearUsbDashboard('Reading device details…');
    busy = event.kind; sessionStarted = Date.now(); lastStats = null;
    get('session').dataset.state = 'active';
    get('session-tag').textContent = busy === 'demo' ? 'SIMULATION' : 'IN PROGRESS';
    get('processor-text').textContent = { demo: 'LINK', flash: 'LINK', prepare: 'CHECK', identify: 'SCAN', export: 'MERGE' }[busy];
    get('processor-label').textContent = busy === 'export' ? 'FIRMWARE' : 'ESP32';
    get('status').textContent = { demo: 'Demo · connecting…', flash: 'Checking firmware and the connected device before writing…', prepare: 'Validating firmware and reading the connected device…', identify: 'Reading chip and flash information…', export: 'Preparing export…' }[busy];
    get('progress-stats').textContent = 'Preparing…';
    progress(busy === 'flash' || busy === 'demo' || busy === 'prepare' ? 0 : -1);
  } else if (['learning-command', 'learning-output', 'learning-end'].includes(event.type)) {
    learningEvent(event);
  } else if (event.type === 'line') {
    append(event.line, event.entry);
    if (busy === 'demo') {
      const match = event.line.match(/^Writing at .*?(\d+(?:\.\d+)?)\s*%/i);
      if (match) { progress(1, Number(match[1])); get('processor-text').textContent = `${Math.round(Number(match[1]))}%`; get('status').textContent = 'Demo · simulated write'; }
    }
  } else if (event.type === 'progress') {
    lastStats = event;
    const phase = { write: 1, verify: 2, reset: 3 }[event.phase];
    progress(phase, event.overallPercent);
    get('processor-text').textContent = event.phase === 'write' ? `${Math.round(event.overallPercent)}%` : event.phase.toUpperCase();
    get('processor-label').textContent = `REGION ${event.region}/${event.regionCount}`;
    get('status').textContent = `${{ write: 'Writing', verify: 'Verifying', reset: 'Resetting' }[event.phase]} · region ${event.region}/${event.regionCount}`;
    renderStats();
  } else if (event.type === 'device') {
    detectedChip = event.device.chip || null;
    get('device-info').textContent = `${event.device.description} · ${bytes(event.device.flashSize)} flash · ${event.device.mac}`;
    get('usb-chip').textContent = event.device.description || 'Unknown';
    get('usb-mac').textContent = event.device.mac || 'Unknown';
    get('usb-flash').textContent = event.device.flashSize ? bytes(event.device.flashSize) : 'Unknown';
    get('usb-dashboard-status').textContent = `Read from ${get('ports').value} · ${new Date().toLocaleTimeString()}`;
  } else if (event.type === 'plan') {
    renderPlan(event.plan);
  } else if (event.type === 'monitor') {
    handleMonitor(event.event);
  } else if (event.type === 'journal-error') {
    get('log-note').textContent = event.message;
    get('log-note').classList.add('error-text');
  } else if (event.type === 'finish') {
    busy = null;
    const ok = event.status === 'ok';
    const stopped = event.status === 'cancelled';
    if (event.kind === 'identify' && !ok) clearUsbDashboard('Could not identify the board.');
    if (event.kind === 'prepare' && !ok) { prepared = null; get('flash-plan').close(); }
    const status = stopped ? 'Operation cancelled' : !ok ? 'Operation failed · see details and session log'
      : { flash: event.verification ? `Flash complete · ${event.verification} region verification result${event.verification === 1 ? '' : 's'}` : 'Flash complete · verification unreported; inspect the session log',
        prepare: 'Preflight complete · review the flash plan', demo: 'Demo complete · no hardware used', identify: 'Device identified', export: 'Firmware package exported' }[event.kind];
    get('session').dataset.state = ok ? 'done' : stopped ? 'idle' : 'error';
    get('session-tag').textContent = ok ? 'COMPLETE' : stopped ? 'STOPPED' : 'CHECK LOG';
    get('processor-text').textContent = ok ? 'DONE' : stopped ? 'STOP' : 'ERROR';
    get('processor-label').textContent = 'STUDIO';
    get('status').textContent = status;
    if (event.diagnostic) {
      get('diagnostic-title').textContent = event.diagnostic.title;
      get('diagnostic-advice').textContent = event.diagnostic.advice;
      get('diagnostic').hidden = false;
    }
    if (event.kind === 'flash' && !ok) append('A write may be incomplete. Return the board to download mode and prepare a new plan before reflashing.');
    if (lastStats) renderStats();
    progress(ok && ['flash', 'demo'].includes(event.kind) ? 3 : -1, ok && ['flash', 'demo'].includes(event.kind) ? 100 : 0);
  }
  updateControls();
}
async function refreshProfiles(selected = get('profiles').value) {
  profileList = await api.profiles();
  get('profiles').replaceChildren(option('', 'Unsaved project'), ...profileList.map(item => option(item.name)));
  if (profileList.some(item => item.name === selected)) get('profiles').value = selected;
  updateControls();
}
function currentProfile() {
  const name = get('profiles').value || 'Project';
  return { version: 1, name, config: inputs() };
}
function applyProfile(profile) {
  const config = profile.config;
  get('chip').value = config.chip;
  get('baud').value = String(config.baud);
  get('manual').checked = config.manual;
  get('partition-offset').value = config.partitionOffset;
  for (const [key, id] of [['flash_mode', 'flash-mode'], ['flash_freq', 'flash-freq'], ['flash_size', 'flash-size']]) get(id).value = config.settings[key] ?? 'keep';
  if (config.mode !== 'addressed') selectedFiles[config.mode] = config.single ? { path: config.single, name: config.single.split(/[\\/]/).at(-1) } : null;
  rows = config.rows;
  get('ports').value = allPorts.some(port => port.path === config.port) ? config.port : '';
  manifestNote = `Profile: ${profile.name}`;
  setMode(config.mode);
  append(`Loaded profile ${profile.name}. Firmware files and the connected device will be checked at preflight.`);
}
function renderSerial() {
  const view = get('serial-output');
  const bottom = view.scrollHeight - view.scrollTop - view.clientHeight < 30;
  const top = view.scrollTop;
  const isHex = get('monitor-view').value === 'hex';
  view.textContent = serialChunks.map(chunk => `${get('monitor-timestamps').checked ? '[' + chunk.timestamp + '] ' : ''}${isHex ? chunk.hex + '\n' : chunk.text}`).join('');
  if (!get('monitor-pause').checked && bottom) view.scrollTop = view.scrollHeight;
  else view.scrollTop = top;
}
function handleMonitor(event) {
  if (event.type === 'state') {
    monitorState = event.status;
    get('monitor-state').textContent = event.status.toUpperCase();
    get('monitor-status').textContent = event.message;
    if (event.status === 'connected' && event.options?.path) {
      const selector = get('ports');
      if (![...selector.options].some(item => item.value === event.options.path)) selector.append(option(event.options.path));
      selector.value = event.options.path;
    }
    updateControls();
  } else if (event.type === 'data') {
    const chunk = { ...event, timestamp: new Date().toLocaleTimeString('en-GB') };
    chunk.cost = chunk.text.length + chunk.hex.length;
    serialChunks.push(chunk); serialSize += chunk.cost;
    while (serialSize > 262144 && serialChunks.length > 1) serialSize -= serialChunks.shift().cost;
    scheduleRender();
  }
}
async function monitorAction(callback) {
  if (monitorPending) return;
  monitorPending = true; updateControls();
  try { await callback(); } catch (error) { message(error); get('monitor-status').textContent = error.message; }
  finally { monitorPending = false; updateControls(); }
}

const otaDialog = get('ota');
let otaRequest = null;
let otaWatch;
function stopWatch() {
  if (!otaWatch) return;
  clearTimeout(otaWatch.timer);
  otaWatch = null;
  get('ota-progress').hidden = get('ota-stop').hidden = true;
  otaDialog.querySelectorAll('input, select, #ota-review, #ota-bin, #ota-discover, #network-device-refresh').forEach(control => { control.disabled = false; });
}
get('ota-stop').onclick = () => {
  stopWatch();
  get('ota-status').textContent = 'Monitoring stopped. The board may still be updating.';
};
function watchUpdate(input, id) {
  const watch = otaWatch = { deadline: Date.now() + 600000 };
  const bar = get('ota-progress');
  bar.removeAttribute('value');
  bar.hidden = get('ota-stop').hidden = false;
  async function poll() {
    if (otaWatch !== watch) return;
    try {
      const { state, percent, version } = await api.otaStatus(input, id);
      if (otaWatch !== watch) return;
      if (percent == null) bar.removeAttribute('value');
      else bar.value = percent;
      get('ota-status').textContent = 'Board reports ' + state + (percent == null ? '' : ' · ' + percent + '%')
        + (version ? ' · ' + version : '');
      if (state === 'rolled_back') get('ota-status').textContent = 'Board reports rollback' + (version ? ' · running version ' + version : ' · check the running version');
      if (state === 'confirmed' || state === 'failed' || state === 'rolled_back') return stopWatch();
    } catch {
      if (otaWatch !== watch) return;
      get('ota-status').textContent = 'Waiting for the board to reconnect…';
    }
    if (Date.now() >= watch.deadline) {
      get('ota-status').textContent = 'Monitoring timed out. Check the board before retrying.';
      return stopWatch();
    }
    watch.timer = setTimeout(poll, 2000);
  }
  watch.timer = setTimeout(poll, 1000);
}
function resetOtaPreview() {
  stopWatch();
  otaRequest = null;
  get('ota-preview').hidden = true;
  get('ota-preview').textContent = '';
  get('ota-send').disabled = true;
  get('ota-status').textContent = '';
}
get('open-ota').onclick = () => otaDialog.showModal();
get('ota-close').onclick = () => otaDialog.close();
otaDialog.oncancel = event => { if (get('ota-close').disabled) event.preventDefault(); };
otaDialog.onclose = () => {
  resetOtaPreview();
  get('ota-token').value = get('ota-url').value = get('ota-info').textContent = '';
};
otaDialog.oninput = resetOtaPreview;
for (const id of ['ota-endpoint', 'ota-token']) get(id).addEventListener('input', () => clearNetworkDashboard('Endpoint changed. Read device details again.'));
get('ota-devices').onchange = () => {
  if (get('ota-devices').value) get('ota-endpoint').value = get('ota-devices').value;
  clearNetworkDashboard('Endpoint changed. Read device details again.');
  resetOtaPreview();
};
get('ota-discover').onclick = () => otaAction(async () => {
  resetOtaPreview();
  const selector = get('ota-devices');
  selector.replaceChildren(option('', 'Select a device'));
  get('ota-discovery-status').textContent = 'Searching the local network…';
  try {
    const devices = await api.discover();
    for (const device of devices) selector.append(option(device.endpoint, device.name + ' · ' + device.endpoint));
    get('ota-discovery-status').textContent = devices.length ? devices.length + ' device(s) found. Verify the endpoint before sending.' : 'No compatible devices found. You can enter the endpoint manually.';
  } catch {
    get('ota-discovery-status').textContent = 'Discovery failed. Check network access or enter the endpoint manually.';
  }
});
async function otaAction(callback) {
  const controls = otaDialog.querySelectorAll('input, select, button');
  controls.forEach(control => { control.disabled = true; });
  try { await callback(); }
  catch (error) { get('ota-status').textContent = error.message; }
  finally {
    controls.forEach(control => { control.disabled = Boolean(otaWatch && !['ota-close', 'ota-stop'].includes(control.id)); });
    get('ota-send').disabled = !otaRequest;
  }
}
get('network-device-refresh').onclick = () => otaAction(async () => {
  clearNetworkDashboard('Reading device details…');
  const endpoint = get('ota-endpoint').value.trim();
  try {
    const info = await api.deviceInfo({ endpoint, token: get('ota-token').value.trim() });
    for (const [id, value] of Object.entries({ 'net-chip': info.chip, 'net-mac': info.mac, 'net-ip': info.ip, 'net-version': info.version })) get(id).textContent = value || 'Unknown';
    get('net-flash').textContent = info.flashSize ? bytes(info.flashSize) : 'Unknown';
    get('net-dashboard-status').textContent = `Read from ${endpoint} · ${new Date().toLocaleTimeString()}`;
  } catch {
    clearNetworkDashboard('Could not read device details. Check the endpoint and board firmware.');
  }
});
get('ota-bin').onclick = () => otaAction(async () => {
  resetOtaPreview();
  get('ota-info').textContent = '';
  const info = await api.otaBin();
  if (info) get('ota-info').textContent = [info.project, info.version, info.chip, bytes(info.size),
    'SHA-256 ' + info.sha256, 'Local file only. Hosted file and board compatibility are unverified.'].join(' · ');
});
get('ota-review').onclick = () => otaAction(async () => {
  resetOtaPreview();
  const input = { endpoint: get('ota-endpoint').value.trim(), url: get('ota-url').value.trim(),
    token: get('ota-token').value.trim() };
  get('ota-preview').textContent = await api.otaPreview(input);
  get('ota-preview').hidden = false;
  otaRequest = input;
});
get('ota-send').onclick = () => otaAction(async () => {
  const input = otaRequest;
  otaRequest = null;
  get('ota-token').value = '';
  get('ota-status').textContent = 'Waiting for the board…';
  try {
    const result = await api.otaSend(input);
    if (result.ok && result.id) watchUpdate(input, result.id);
    get('ota-status').textContent = 'HTTP ' + result.status + (result.ok
      ? ' · Request accepted. Check the running version after reboot.'
      : ' · Request failed. Check the endpoint and authentication.');
  } catch {
    get('ota-status').textContent = 'No confirmed response. Check the board before retrying.';
  }
});

get('open-guide').addEventListener('click', () => get('guide').showModal());
const libraryDialog = get('library');
let libraryItems = [];
let libraryBusy = false;
function libraryDetails() {
  const item = libraryItems.find(entry => entry.id === get('library-list').value);
  get('library-use').disabled = libraryBusy || !item;
  get('library-remove').disabled = libraryBusy || !item;
  get('library-offset').disabled = libraryBusy || item?.mode !== 'addressed';
  get('library-details').textContent = item
    ? `${item.name} · ${item.mode} · ${bytes(item.size)}\nTarget: ${item.chip || 'Unknown'} · Version: ${item.version || 'Unknown'}\nSHA-256: ${item.sha256}\nImported: ${new Date(item.importedAt).toLocaleString()}`
    : 'No image selected.';
}
async function updateLibrary(selected = '') {
  libraryItems = await api.libraryList();
  get('library-list').replaceChildren(option('', 'Select an image'), ...libraryItems.map(item => option(item.id, `${item.name} · ${item.chip || 'Unknown target'} · ${item.mode}`)));
  if (libraryItems.some(item => item.id === selected)) get('library-list').value = selected;
  libraryDetails();
}
async function libraryAction(callback) {
  if (libraryBusy) return;
  libraryBusy = true;
  for (const id of ['library-import', 'library-list', 'library-close']) get(id).disabled = true;
  libraryDetails();
  get('library-status').textContent = '';
  try { await callback(); } catch (error) { get('library-status').textContent = String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''); }
  finally {
    libraryBusy = false;
    for (const id of ['library-import', 'library-list', 'library-close']) get(id).disabled = false;
    libraryDetails();
  }
}
get('open-library').onclick = () => { libraryDialog.showModal(); libraryAction(() => updateLibrary()); };
get('library-close').onclick = () => libraryDialog.close();
libraryDialog.oncancel = event => { if (libraryBusy) event.preventDefault(); };
get('library-list').onchange = libraryDetails;
get('library-import').onclick = () => libraryAction(async () => {
  const item = await api.libraryImport(mode);
  if (item) { await updateLibrary(item.id); get('library-status').textContent = 'Firmware saved to the library.'; }
});
get('library-use').onclick = () => libraryAction(async () => {
  const item = await api.librarySelect(get('library-list').value);
  const chosenChip = get('chip').value;
  if (item.chip && ((chosenChip && chosenChip !== 'auto' && chosenChip !== item.chip) || (detectedChip && detectedChip !== item.chip)))
    throw new Error(`This image targets ${item.chip}. Select a compatible chip and identify the correct board.`);
  if (item.mode === 'addressed') {
    const offset = get('library-offset').value.trim();
    if (!/^0x[0-9a-f]{1,8}$/i.test(offset) || Number(offset) % 4096) throw new Error('Enter the build-defined offset on a 4 KiB boundary.');
    if (rows.some(row => Number(row.offset) === Number(offset))) throw new Error('That offset is already in the list.');
    rows.push({ ...item, offset }); rows.sort((a, b) => Number(a.offset) - Number(b.offset));
    setMode('addressed');
  } else selectFirmware(item);
  libraryDialog.close();
});
get('library-remove').onclick = () => libraryAction(async () => {
  const item = libraryItems.find(entry => entry.id === get('library-list').value);
  if (!item) throw new Error('Select a library entry.');
  if ([...rows, ...Object.values(selectedFiles).filter(Boolean)].some(file => file.id === item.id || file.path === item.path)) throw new Error('Remove this image from the current flash selection first.');
  if (!window.confirm(`Remove ${item.name} from the library? Saved profiles that use it may no longer work.`)) return;
  await api.libraryRemove(item.id);
  await updateLibrary();
  get('library-status').textContent = 'Library entry removed.';
});
get('plan-ack').addEventListener('change', updateControls);
async function discardPlan() {
  if (busy || requesting) return;
  try { await api.discardPlan(); prepared = null; get('flash-plan').close(); updateControls(); }
  catch (error) { message(error); }
}
get('plan-close').addEventListener('click', discardPlan);
get('flash-plan').addEventListener('cancel', event => { event.preventDefault(); discardPlan(); });
get('plan-confirm').addEventListener('click', async () => {
  if (!prepared || !get('plan-ack').checked || busy || requesting) return;
  const id = prepared.id;
  prepared = null; get('flash-plan').close();
  await action('flash', id);
});
for (const id of ['log-search', 'log-level', 'log-source', 'log-timestamps']) get(id).addEventListener('input', renderLog);
for (const id of ['monitor-view', 'monitor-timestamps']) get(id).addEventListener('change', renderSerial);
get('clear-log').addEventListener('click', () => { logEntries = []; renderLog(); });
get('monitor-clear').addEventListener('click', () => { serialChunks = []; serialSize = 0; renderSerial(); });
get('profile-cancel').addEventListener('click', () => get('profile-editor').close());
setMode(mode);

if (api) {
  modeButtons.forEach(button => button.addEventListener('click', () => setMode(button.dataset.mode)));
  for (const name of ['identify', 'demo', 'export']) get(name).addEventListener('click', () => action(name));
  get('flash').addEventListener('click', () => action('prepare'));
  get('flash-direct').addEventListener('click', () => {
    if (!get('flash-direct').disabled) action('flashDirect');
  });
  for (const id of ['chip', 'baud', 'manual']) get(id).addEventListener('change', updateControls);
  get('scan').addEventListener('click', scan);
  get('ports').addEventListener('change', () => { get('device-info').textContent = 'Device selection changed. Prepare a plan to verify the board.'; clearUsbDashboard('Device selection changed. Identify the board again.'); updateControls(); });
  get('cancel').addEventListener('click', () => api.cancel().catch(message));
  get('save-log').addEventListener('click', () => api.saveLog().catch(message));
  get('copy-log').addEventListener('click', () => api.copy(visibleLog()).catch(message));
  get('monitor-copy').addEventListener('click', () => api.copy(get('serial-output').textContent).catch(message));
  get('browse').addEventListener('click', () => {
    if (busy || requesting || pending || prepared) return;
    get('firmware-file').value = '';
    get('firmware-file').click();
  });
  get('clear-file').addEventListener('click', () => {
    if (busy || requesting || pending || prepared) return;
    selectedFiles[mode] = null;
    get('firmware-file').value = '';
    get('firmware-path').value = '';
    setMode(mode);
    get('status').textContent = 'Firmware removed. Choose a file to continue.';
  });
  // Prevent dropped files from navigating away from the desktop app.
  document.addEventListener('dragover', event => event.preventDefault());
  document.addEventListener('drop', event => event.preventDefault());
  const dropZone = get('firmware-drop');
  dropZone.addEventListener('dragover', event => {
    event.preventDefault();
    const available = !busy && !requesting && !pending && !prepared;
    dropZone.classList.toggle('drag-over', available);
    if (event.dataTransfer) event.dataTransfer.dropEffect = available ? 'copy' : 'none';
  });
  dropZone.addEventListener('dragleave', event => {
    if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove('drag-over');
  });
  dropZone.addEventListener('drop', event => {
    event.preventDefault(); dropZone.classList.remove('drag-over');
    const files = [...(event.dataTransfer?.files ?? [])];
    dialogAction(async () => {
      if (files.length !== 1) throw new Error('Drop one BIN or HEX file. Use Addressed BINs to load multiple images with their offsets.');
      selectFirmware(await api.selectFirmware(files[0], mode));
    });
  });
  get('firmware-file').addEventListener('change', () => {
    const file = get('firmware-file').files[0];
    if (file) dialogAction(async () => selectFirmware(await api.selectFirmware(file, mode)));
  });
  get('browse-system').addEventListener('click', () => dialogAction(async () => selectFirmware(await api.pick(mode))));
  const loadPath = () => dialogAction(async () => {
    let filename = get('firmware-path').value.trim();
    if ((filename.startsWith('"') && filename.endsWith('"')) || (filename.startsWith("'") && filename.endsWith("'"))) filename = filename.slice(1, -1);
    selectFirmware(await api.selectFirmwarePath(filename, mode));
  });
  get('load-path').addEventListener('click', loadPath);
  get('firmware-path').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); loadPath(); } });
  get('add').addEventListener('click', () => dialogAction(async () => {
    const offset = get('offset').value.trim();
    if (!/^0x[0-9a-f]{1,8}$/i.test(offset) || Number(offset) % 4096) throw new Error('Enter a hexadecimal offset on a 4 KiB sector boundary.');
    if (rows.some(row => Number(row.offset) === Number(offset))) throw new Error('That offset is already in the list.');
    const file = await api.pick('addressed'); if (!file) return;
    rows.push({ ...file, offset }); rows.sort((a, b) => Number(a.offset) - Number(b.offset));
    get('offset').value = ''; showRows();
  }));
  get('import').addEventListener('click', () => dialogAction(async () => {
    const imported = await api.manifest(); if (!imported) return;
    rows = imported.rows; get('chip').value = imported.chip;
    for (const [key, id] of [['flash_mode', 'flash-mode'], ['flash_freq', 'flash-freq'], ['flash_size', 'flash-size']]) get(id).value = imported.settings[key] ?? 'keep';
    manifestNote = `${rows.length} regions imported for ${imported.chip}`;
    append(manifestNote); setMode('addressed');
  }));
  get('profiles').addEventListener('change', updateControls);
  get('profile-load').addEventListener('click', () => dialogAction(async () => {
    const profile = profileList.find(item => item.name === get('profiles').value); if (profile) applyProfile(profile);
  }));
  get('profile-save').addEventListener('click', () => { get('profile-name').value = get('profiles').value; get('profile-editor').showModal(); get('profile-name').focus(); });
  get('profile-form').addEventListener('submit', event => {
    event.preventDefault();
    dialogAction(async () => {
      const profile = { version: 1, name: get('profile-name').value.trim(), config: inputs() };
      await api.saveProfile(profile); await refreshProfiles(profile.name); get('profile-editor').close(); append(`Saved profile ${profile.name}.`);
    });
  });
  get('profile-delete').addEventListener('click', () => dialogAction(async () => {
    const name = get('profiles').value;
    if (name && window.confirm(`Delete profile “${name}”? Firmware files will remain on disk.`)) { await api.deleteProfile(name); await refreshProfiles(''); }
  }));
  get('profile-import').addEventListener('click', () => dialogAction(async () => {
    const profile = await api.importProfile(); if (profile) { await refreshProfiles(profile.name); applyProfile(profile); }
  }));
  get('profile-export').addEventListener('click', () => dialogAction(() => api.exportProfile(currentProfile())));
  get('monitor-connect').addEventListener('click', () => monitorAction(() => api.monitorStart({
    path: get('ports').value, baudRate: Number(get('monitor-baud').value), dataBits: Number(get('monitor-data').value),
    parity: get('monitor-parity').value, stopBits: Number(get('monitor-stop').value), rtscts: get('monitor-flow').checked,
    dtr: get('monitor-dtr').checked, rts: get('monitor-rts').checked,
  })));
  get('monitor-disconnect').addEventListener('click', () => monitorAction(() => api.monitorStop()));
  get('serial-send').addEventListener('submit', event => {
    event.preventDefault();
    const value = get('serial-message').value;
    if (!value) return;
    monitorAction(async () => {
      await api.monitorSend({ value, hex: get('serial-format').value === 'hex', ending: get('serial-ending').value });
      sendHistory = [...sendHistory.filter(item => item !== value), value].slice(-100); historyIndex = sendHistory.length;
      get('serial-message').value = '';
    });
  });
  get('serial-message').addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault(); historyIndex = Math.max(0, Math.min(sendHistory.length, historyIndex + (event.key === 'ArrowUp' ? -1 : 1)));
    get('serial-message').value = sendHistory[historyIndex] ?? '';
  });
  api.onSession(handleSession);
  api.config().then(async config => {
    config.chips.forEach(chip => get('chip').append(option(chip, chip === 'auto' ? 'Auto-detect' : chip.toUpperCase())));
    config.bauds.forEach(baud => get('baud').append(option(baud)));
    for (const [key, id] of [['flash_mode', 'flash-mode'], ['flash_freq', 'flash-freq'], ['flash_size', 'flash-size']]) {
      config.settings[key].forEach(value => get(id).append(option(value, value === 'keep' ? 'Keep image setting' : value)));
      get(id).value = 'keep';
    }
    engineReady = config.engine;
    get('engine-status').textContent = config.engine ? `ESPTOOL 5.3.0 / APP ${config.version}` : 'FLASHING ENGINE MISSING';
    get('log-note').title = config.journal;
    append('Ready. Connect an ESP32 board or try Demo.');
    await Promise.allSettled([
      refreshProfiles().catch(error => { message(new Error(`Saved profiles could not be loaded: ${error.message}`)); }),
      scan(),
    ]);
    updateControls();
  }).catch(message);
  setInterval(scan, 1700);
  setInterval(() => { if (busy && lastStats) renderStats(); }, 1000);
} else {
  get('engine-status').textContent = 'DESKTOP CONNECTION UNAVAILABLE';
  get('status').textContent = 'The desktop connection did not initialize. Close old copies of the app and open the newly extracted release.';
  document.querySelectorAll('button').forEach(button => { if (button.id !== 'open-guide') button.disabled = true; });
}
