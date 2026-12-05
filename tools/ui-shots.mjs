/**
 * Headless UI verification: log in against the deployed instance, walk every page,
 * capture screenshots and collect console errors / failed requests.
 *
 *   node tools/ui-shots.mjs --base http://127.0.0.1:8080 --password '<口令>'
 *
 * Requires a local Chrome/Edge (puppeteer-core, no bundled browser).
 */
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = arg('base', 'http://127.0.0.1:8080');
const password = arg('password', 'passwd123');
const outDir = path.resolve(arg('out', 'artifacts/screenshots'));

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const chrome = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chrome) throw new Error('no local Chrome/Edge found');

fs.mkdirSync(outDir, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars'],
  defaultViewport: { width: 1440, height: 960, deviceScaleFactor: 1 },
});

const page = await browser.newPage();
const problems = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') problems.push(`console.error: ${msg.text()}`);
});
page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
page.on('requestfailed', (req) => {
  if (!req.url().includes('favicon')) problems.push(`requestfailed: ${req.url()} ${req.failure()?.errorText ?? ''}`);
});
page.on('response', (res) => {
  if (res.status() >= 400 && res.url().startsWith(base)) problems.push(`HTTP ${res.status()} ${res.url()}`);
});

const shot = async (name, fullPage = true) => {
  const file = path.join(outDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage });
  console.log(`shot ${name}.png`);
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

await page.goto(`${base}/`, { waitUntil: 'networkidle2', timeout: 30000 });
await wait(400);
const loginTitle = await page.evaluate(() => document.body.innerText.slice(0, 200));
console.log('login page text:', JSON.stringify(loginTitle.slice(0, 80)));
await shot('01-login');

// --- log in -------------------------------------------------------------
const passwordField = await page.$('input[type=password]');
if (!passwordField) throw new Error('password input not found on login page');
await passwordField.type(password);
await page.keyboard.press('Enter');
await wait(1200);
const afterLogin = await page.evaluate(() => location.hash + ' | ' + document.body.innerText.slice(0, 120));
console.log('after login:', JSON.stringify(afterLogin));

// --- walk pages ---------------------------------------------------------
const pages = [
  ['02-subscriptions', '#/subscriptions'],
  ['03-catalog', '#/catalog'],
  ['04-profiles', '#/profiles'],
  ['05-settings', '#/settings'],
];
for (const [name, hash] of pages) {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
  await wait(900);
  await shot(name);
  const text = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 160));
  console.log(`${name}: ${JSON.stringify(text)}`);
}

// --- profile editor detail: open preview drawer -------------------------
await page.evaluate(() => {
  location.hash = '#/profiles';
});
await wait(800);
const clickedPreview = await page.evaluate(() => {
  const buttons = [...document.querySelectorAll('button')];
  const target = buttons.find((b) => /预览/.test(b.textContent ?? ''));
  if (target) {
    target.click();
    return true;
  }
  return false;
});
if (clickedPreview) {
  await wait(1500);
  await shot('06-preview');
  const previewText = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(-400));
  console.log('preview tail:', JSON.stringify(previewText));
}

// --- mobile viewport ----------------------------------------------------
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true });
await page.evaluate(() => {
  location.hash = '#/subscriptions';
});
await wait(900);
await shot('07-mobile', false);

const overflow = await page.evaluate(
  () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
);
console.log('mobile horizontal overflow px:', overflow);

console.log('\nproblems:', problems.length);
for (const problem of problems.slice(0, 15)) console.log('  -', problem);
await browser.close();
process.exit(problems.length === 0 ? 0 : 1);
