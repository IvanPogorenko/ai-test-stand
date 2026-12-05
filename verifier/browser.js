import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright';
import { sleep, writeJson } from '../shared/files.js';

export const categories = ['performance', 'accessibility', 'best-practices', 'seo'];
const base = process.env.INTERNAL_PREVIEW_ORIGIN || 'http://runner:4173';
const args = ['--disable-background-networking', '--no-proxy-server', '--disable-dev-shm-usage'];
const executablePath = process.env.INTERNAL_CHROMIUM_PATH || chromium.executablePath();

export function artifactUrl(runId) {
  return base + '/' + runId + '/';
}

export async function observeConsole(url, seconds) {
  const start = performance.now();
  const messages = [];
  const pageErrors = [];
  let errors = 0;
  let exceptions = 0;
  let browser;
  try {
    browser = await chromium.launch({ executablePath, args, timeout: 15000 });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort());
    const page = await context.newPage();
    let observation = performance.now();
    const onConsole = (entry) => {
      if (entry.type() !== 'error') return;
      errors += 1;
      if (messages.length < 10000) {
        messages.push({ seconds: (performance.now() - observation) / 1000, text: entry.text().slice(0, 4096), location: entry.location() });
      }
    };
    const onError = (error) => {
      exceptions += 1;
      if (pageErrors.length < 10000) {
        pageErrors.push({ seconds: (performance.now() - observation) / 1000, text: error.message.slice(0, 4096) });
      }
    };
    page.on('console', onConsole);
    page.on('pageerror', onError);
    observation = performance.now();
    const timer = sleep(seconds * 1000);
    const navigation = page.goto(url, { waitUntil: 'commit', timeout: seconds * 1000 }).then(
      (response) => ({ httpStatus: response?.status() ?? null }),
      (error) => ({ error: error.message }),
    );
    await timer;
    page.off('console', onConsole);
    page.off('pageerror', onError);
    const { httpStatus, error } = await navigation;
    const measured = httpStatus === 200;
    return {
      status: measured ? 'measured' : 'unavailable', reason: !measured ? (error || 'HTTP ' + httpStatus) : undefined,
      windowSeconds: seconds, totalSeconds: (performance.now() - start) / 1000, chromium: browser.version(),
      errorCount: measured ? errors : null, pageErrorCount: measured ? exceptions : null,
      messages, pageErrors, truncatedEvents: errors + exceptions - messages.length - pageErrors.length,
    };
  } catch (error) {
    return { status: 'unavailable', reason: error.message, messages, pageErrors };
  } finally { await browser?.close(); }
}

function callChrome(profile, timeout) {
  const child = spawn(executablePath, [
    ...args, '--headless=new', '--no-sandbox', '--no-first-run', '--disable-extensions', '--no-default-browser-check',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const port = new Promise((resolve, reject) => {
    let output = '';
    const onError = (error) => { clearTimeout(timer); reject(error); };
    const timer = setTimeout(() => onError(new Error('Chromium не открыл CDP')), timeout);
    child.once('error', onError);
    child.once('close', () => onError(new Error('Chromium завершил работу до аудита')));
    child.stderr.on('data', (chunk) => {
      output = (output + chunk.toString()).slice(-8192);
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(output);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
  return { port, close: async () => { child.kill('SIGKILL'); await closed; } };
}

export async function lighthouseAudit(url, seconds, file) {
  const start = performance.now();
  const profile = await mkdtemp(join(tmpdir(), 'stand-chrome-'));
  const browser = callChrome(profile, seconds * 1000);
  let timer;
  let expired = false;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(new Error('Истёк лимит Lighthouse')); }, seconds * 1000);
    });
    const execute = async () => {
      const port = await browser.port;
      const { default: lighthouse } = await import('lighthouse');
      return lighthouse(url, { port, hostname: '127.0.0.1', output: 'json', logLevel: 'error', onlyCategories: categories });
    };
    const report = await Promise.race([execute(), deadline]);
    await writeJson(file, report.lhr);
    if (report.lhr.runtimeError) throw new Error(report.lhr.runtimeError.message);
    const scores = Object.fromEntries(categories.map((name) => {
      const score = report.lhr.categories?.[name]?.score;
      return [name, Number.isFinite(score) ? score * 100 : null];
    }));
    return { status: Object.values(scores).every(Number.isFinite) ? 'measured' : 'partial', scores,
      seconds: (performance.now() - start) / 1000, lighthouse: report.lhr.lighthouseVersion };
  } catch (error) {
    return { status: expired ? 'timeout' : 'unavailable', reason: error.message, seconds: (performance.now() - start) / 1000 };
  } finally {
    clearTimeout(timer);
    await browser.close();
    await rm(profile, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 });
  }
}
