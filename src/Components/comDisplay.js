import { useEffect, useState } from 'react';

// ── Settings (saved on this computer) ─────────────────────────────────
const LS_KEY = 'comDisplaySettings';
const DEFAULTS = {
  baud: 921600,                       // must match the ESP32 firmware
  welcomeUpiId: 'paytm.s2uj4tn@pty',  // shown on the welcome screen
  successSeconds: 4                   // how long the success page stays
};

// Baud rates offered in the dropdown (same list as the HTML tool)
export const BAUD_RATES = [
  300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400,
  250000, 460800, 500000, 921600, 1000000, 2000000
];

export const loadComSettings = () => {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(LS_KEY) || '{}') }; }
  catch { return { ...DEFAULTS }; }
};
export const saveComSettings = (patch) => {
  try { localStorage.setItem(LS_KEY, JSON.stringify({ ...loadComSettings(), ...patch })); } catch { /* ignore */ }
};

// ── Internal state ────────────────────────────────────────────────────
const LS_PORT = 'comDisplayPortIds';
const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let port = null;
let writer = null;
let reader = null;
let readTask = null;
let keepReading = false;
const withTimeout = (promise, ms, what) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} timed out`)), ms))
]);
let queue = Promise.resolve();       // commands are sent one after another
let welcomeTimer = null;
let connecting = false;
const listeners = new Set();

const supported = () => typeof navigator !== 'undefined' && 'serial' in navigator;
const notify = () => listeners.forEach((fn) => fn());

// The device uses "**" as a separator and "\n" as the end of a command,
// so neither may appear inside a value.
const clean = (v) => String(v ?? '').replace(/\*\*/g, '*').replace(/[\r\n]+/g, ' ').trim();

const today = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()}`;   // DD-MM-YYYY
};
const money = (a) => Number(a || 0).toFixed(2);

// ── Port handling ─────────────────────────────────────────────────────
async function openPort(p) {
  await p.open({
    baudRate: loadComSettings().baud,
    dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none'
  });
  port = p;
  writer = p.writable.getWriter();
  startReading();
  notify();
  await sendLine(`WelcomeScreen**${clean(loadComSettings().welcomeUpiId)}`);
}

// Always read, otherwise the device replies pile up in the buffer.
function startReading() {
  keepReading = true;
  readTask = (async () => {
    let fails = 0;
    while (keepReading && port && port.readable) {
      reader = port.readable.getReader();
      try {
        while (keepReading) {
          const { done } = await reader.read();
          if (done) break;
          fails = 0;
        }
      } catch { fails += 1; /* framing error (wrong baud), cable pulled, port closed */ }
      finally { try { reader.releaseLock(); } catch { /* gone */ } reader = null; }
      if (!keepReading) break;
      // Always give the browser a breather. A read that keeps failing or
      // finishing instantly must never be able to lock up the page.
      await sleep(Math.min(1000, 50 * (fails + 1)));
      if (fails >= 20) break;       // give up: the port is not usable
    }
    if (port && keepReading) await cleanup();   // ended on its own: device unplugged
  })();
}

async function cleanup() {
  keepReading = false;
  const p = port;
  port = null;
  try { writer?.releaseLock(); } catch { /* ignore */ }
  writer = null;
  try { if (p) await withTimeout(p.close(), 2000, 'close'); } catch { /* ignore */ }
  notify();
}

async function connect() {
  if (!supported() || port || connecting) return !!port;
  connecting = true; notify();
  try {
    // Must be called from a click (browser rule)
    const p = await navigator.serial.requestPort();
    const info = p.getInfo();
    localStorage.setItem(LS_PORT, JSON.stringify(info));
    await openPort(p);
    return true;
  } catch (e) {
    if (e?.name !== 'NotFoundError') console.warn('COM display connect failed:', e);
    return false;
  } finally { connecting = false; notify(); }
}

// Re-open the port the cashier approved earlier. No click needed.
async function autoConnect() {
  if (!supported() || port || connecting) return !!port;
  connecting = true; notify();
  try {
    const ports = await navigator.serial.getPorts();
    if (!ports.length) return false;
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(LS_PORT) || '{}'); } catch { /* ignore */ }
    const match = ports.find((p) => {
      const i = p.getInfo();
      return i.usbVendorId === saved.usbVendorId && i.usbProductId === saved.usbProductId;
    }) || (ports.length === 1 ? ports[0] : null);
    if (!match) return false;
    await openPort(match);
    return true;
  } catch (e) {
    console.warn('COM display auto-connect failed:', e);
    return false;
  } finally { connecting = false; notify(); }
}

async function disconnect() {
  clearTimeout(welcomeTimer);
  keepReading = false;
  try { await withTimeout(Promise.resolve(reader?.cancel()), 1500, 'cancel'); } catch { /* ignore */ }
  try { await withTimeout(Promise.resolve(readTask), 1500, 'read loop'); } catch { /* ignore */ }
  await cleanup();
}

// ── Sending ───────────────────────────────────────────────────────────
function sendLine(text) {
  queue = queue.then(async () => {
    if (!writer) return false;
    try {
      await withTimeout(writer.write(enc.encode(text + '\n')), 3000, 'write');
      await sleep(150);               // give the device time to draw the screen
      return true;
    } catch (e) {
      console.warn('COM display send failed:', e);
      return false;
    }
  });
  return queue;
}

// ── Screens ───────────────────────────────────────────────────────────
function showWelcome() {
  clearTimeout(welcomeTimer);
  return sendLine(`WelcomeScreen**${clean(loadComSettings().welcomeUpiId)}`);
}

function showQr({ qrString, amount }) {
  clearTimeout(welcomeTimer);         // a new payment cancels a pending "back to welcome"
  return sendLine(
    `DisplayQRCodeScreen**${clean(qrString)}**${money(amount)}**${clean(loadComSettings().welcomeUpiId)}`
  );
}

function showSuccess({ reference, orderNumber, amount }) {
  clearTimeout(welcomeTimer);
  return sendLine(
    `DisplaySuccessQRCodeScreen**${clean(reference)}**${clean(orderNumber)}**${today()}**${money(amount)}`
  );
}

// Success page, then back to the welcome page. The timer lives here (not in a
// React component), so it still fires after the payment window has closed.
function showSuccessThenWelcome(data, seconds) {
  showSuccess(data);
  const s = seconds ?? loadComSettings().successSeconds;
  welcomeTimer = setTimeout(showWelcome, s * 1000);
}

// The baud rate is chosen before connecting and saved on this computer.
// It cannot change while the port is open.
function setBaud(rate) {
  const n = Number(rate);
  if (port || !BAUD_RATES.includes(n)) return;
  saveComSettings({ baud: n });
  notify();
}

export const comDisplay = {
  supported, connect, autoConnect, disconnect, sendLine, setBaud,
  showWelcome, showQr, showSuccess, showSuccessThenWelcome,
  isConnected: () => !!port && !!writer,
  isConnecting: () => connecting
};

// ── React hook ────────────────────────────────────────────────────────
export function useComDisplay() {
  const read = () => ({
    supported: supported(),
    connected: comDisplay.isConnected(),
    connecting: comDisplay.isConnecting(),
    baud: loadComSettings().baud
  });
  const [state, setState] = useState(read);
  useEffect(() => {
    const fn = () => setState(read());
    listeners.add(fn);
    fn();
    return () => { listeners.delete(fn); };
  }, []);
  return state;
}

// Unplugging the cable
if (supported()) {
  navigator.serial.addEventListener('disconnect', (e) => { if (e.target === port) cleanup(); });
}