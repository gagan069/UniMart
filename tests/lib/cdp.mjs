import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VIEWPORTS = [
  [320, 568],
  [360, 800],
  [390, 844],
  [430, 932],
  [600, 960],
  [768, 1024],
  [1024, 768],
  [1366, 768],
  [1920, 1080],
  [2560, 1080]
];

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function resolveBrowserBinary(preferredBrowser = process.env.UNIMART_BROWSER || 'auto') {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const chromeCandidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
        ]
      : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

  const edgeCandidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
        ]
      : process.platform === 'darwin'
      ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['/usr/bin/microsoft-edge'];

  const candidates =
    preferredBrowser === 'edge'
      ? [...edgeCandidates, ...chromeCandidates]
      : preferredBrowser === 'chrome'
      ? [...chromeCandidates, ...edgeCandidates]
      : [...chromeCandidates, ...edgeCandidates];

  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error('Could not find Chrome/Chromium/Edge binary. Set CHROME_PATH environment variable.');
  }
  return found;
}

export async function waitForHttp(url, attempts = 50, intervalMs = 200) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Retry until server binds
    }
    await wait(intervalMs);
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

export async function getPageWsUrl(port) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // Retry until DevTools socket is ready
    }
    await wait(250);
  }
  throw new Error(`Chrome DevTools Protocol endpoint unavailable on port ${port}`);
}

export class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.pageErrors = [];
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const desc = msg.params?.exceptionDetails?.text || 'Runtime exception';
        this.pageErrors.push(desc);
      } else if (msg.method === 'Page.javascriptDialogOpening') {
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
    });
    const rejectPending = (reason) => {
      for (const [, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };
    this.ws.addEventListener('close', () => rejectPending('CDP WebSocket closed'));
    this.ws.addEventListener('error', () => rejectPending('CDP WebSocket error'));
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('DOM.enable');
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout calling ${method}`));
      }, 25000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalExpr(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || 'Page evaluation failed');
    }
    return res.result?.value;
  }

  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width < 768
    });
  }

  async navigate(url, settleMs = 600) {
    await this.send('Page.navigate', { url });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const ready = await this.evalExpr(`document.readyState === 'complete' && Boolean(document.body)`).catch(() => false);
      if (ready) break;
      await wait(100);
    }
    if (settleMs > 0) await wait(settleMs);
  }

  async waitForCondition(expr, timeoutMs = 8000, intervalMs = 100) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.evalExpr(expr);
        if (val) return val;
      } catch {
        // Retry until page settles
      }
      await wait(intervalMs);
    }
    return false;
  }

  async waitForAuthSettled(timeoutMs = 8000) {
    return this.waitForCondition(
      `document.readyState === 'complete' && Boolean(document.body) && !/Loading UNIMART/i.test(document.body.innerText || '')`,
      timeoutMs,
      100
    );
  }

  async screenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  }

  close() {
    this.ws.close();
  }
}

export async function withBrowserSession(
  {
    preview = false,
    baseUrl,
    port = Number(process.env.CDP_PORT || 9245),
    previewPort = Number(process.env.UNIMART_PREVIEW_PORT || 4173),
    browser = process.env.UNIMART_BROWSER || 'auto'
  },
  runFn
) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unimart-e2e-'));
  let previewProc = null;
  let chromeProc = null;
  let client = null;

  try {
    let targetBaseUrl = baseUrl || process.env.UNIMART_URL || 'http://127.0.0.1:5173';
    if (preview) {
      targetBaseUrl = `http://127.0.0.1:${previewPort}`;
      if (process.platform === 'win32') {
        previewProc = spawn('cmd.exe', ['/c', 'npx', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort'], {
          cwd: process.cwd(),
          stdio: 'ignore'
        });
      } else {
        previewProc = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort'], {
          cwd: process.cwd(),
          stdio: 'ignore'
        });
      }
      await waitForHttp(targetBaseUrl);
    } else {
      await waitForHttp(targetBaseUrl, 15, 250);
    }

    const browserBin = resolveBrowserBinary(browser);
    chromeProc = spawn(
      browserBin,
      [
        '--headless=new',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${userDataDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--window-size=1366,768',
        'about:blank'
      ],
      { stdio: 'ignore' }
    );

    const wsUrl = await getPageWsUrl(port);
    client = new CdpClient(wsUrl);
    await client.connect();

    await runFn({ client, baseUrl: targetBaseUrl, browserBin });
  } finally {
    if (client) client.close();
    if (chromeProc) chromeProc.kill('SIGKILL');
    if (previewProc) {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/F', '/T', '/PID', String(previewProc.pid)], { stdio: 'ignore' });
      } else {
        previewProc.kill('SIGKILL');
      }
    }
    await wait(300);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Windows may briefly hold handle right after browser exit
    }
  }
}
