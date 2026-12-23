import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';
import { createTestHarness } from 'wrangler';
import { newEnrollment } from '../src/credentials.ts';
import { currentCode } from './totp.mjs';
import assert from 'node:assert/strict';
if (!process.env.SUPER_SYNC_CLIENT_DIR)
  throw new Error('Set SUPER_SYNC_CLIENT_DIR to the extracted v20.4.0 assets/public directory');
const root = resolve(process.env.SUPER_SYNC_CLIENT_DIR);
const legacyRoot = process.env.SUPER_SYNC_LEGACY_CLIENT_DIR
  ? resolve(process.env.SUPER_SYNC_LEGACY_CLIENT_DIR)
  : undefined;
await readFile(resolve(root, 'index.html'));
if (legacyRoot) await readFile(resolve(legacyRoot, 'index.html'));
const mime = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
const site = createServer(async (req, res) => {
  try {
    const useLegacy =
      legacyRoot &&
      (req.headers.cookie ?? '')
        .split(';')
        .some((part) => part.trim() === 'super-sync-legacy-client=1');
    const assetRoot = useLegacy ? legacyRoot : root;
    const file = resolve(
      assetRoot,
      '.' + decodeURIComponent(new URL(req.url, 'http://local').pathname),
    );
    if (file !== assetRoot && !file.startsWith(assetRoot + sep)) throw Error();
    const f = file === assetRoot ? resolve(assetRoot, 'index.html') : file;
    res.setHeader('Content-Type', mime[extname(f)] ?? 'application/octet-stream');
    res.end(await readFile(f));
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const appUrl = 'http://127.0.0.1:' + site.address().port;
const key = randomBytes(32).toString('hex');
const h = createTestHarness({
  workers: [
    { configPath: 'wrangler.jsonc', vars: { CORS_ORIGINS: appUrl }, secrets: { AUTH_SECRET: key } },
  ],
});
let browser;
try {
  const { url } = await h.listen();
  const addr = url.origin;
  const wh = h.getWorker();
  await wh.applyD1Migrations('DB');
  const { DB } = await wh.getEnv();
  const { sealed, uri } = newEnrollment('demo', key);
  await DB.prepare('INSERT INTO users(username,admin,otp_secret) VALUES(?,?,?)')
    .bind('demo', 1, sealed)
    .run();
  browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || 'msedge',
    headless: true,
  });
  const errors = [];
  let portalTokenRequests = 0;
  function observeSync(page, legacy = false) {
    const authModes = new Set();
    let issued = false;
    const connected = Promise.withResolvers();
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('response', (res) => {
      if (
        res.request().method() === 'POST' &&
        new URL(res.url()).pathname === '/api/sync/ws-ticket'
      )
        issued = res.status() === 200;
    });
    page.on('websocket', (socket) => {
      const url = new URL(socket.url());
      if (url.pathname !== '/api/sync/ws') return;
      const ticket = url.searchParams.has('ticket');
      const token = url.searchParams.has('token');
      authModes.add(ticket === token ? 'invalid' : ticket ? 'ticket' : 'token');
      socket.once('framereceived', ({ payload }) => connected.resolve(JSON.parse(payload).type));
    });
    return async () => {
      const timeout = setTimeout(() => connected.reject(new Error('No WebSocket greeting')), 15000);
      try {
        assert.equal(await connected.promise, 'connected');
        assert.deepEqual(authModes, new Set([legacy ? 'token' : 'ticket']));
        assert.equal(issued, !legacy);
      } finally {
        clearTimeout(timeout);
      }
    };
  }
  async function client({ legacy = false } = {}) {
    const context = await browser.newContext({ locale: 'en-US' });
    if (legacy) {
      await context.addCookies([{ name: 'super-sync-legacy-client', value: '1', url: appUrl }]);
    }
    context.on('request', (req) => {
      if (req.method() === 'POST' && req.url() === addr + '/web/token') portalTokenRequests++;
    });
    const page = await context.newPage();
    const checkSocket = observeSync(page, legacy);
    await page.goto(appUrl);
    await page.getByRole('button', { name: 'Sync!', exact: true }).click();
    await page.getByRole('button', { name: 'Change server', exact: true }).click();
    await page.locator('input[type=url]').fill(addr);
    const popup = context.waitForEvent('page');
    await page.getByRole('button', { name: 'Sign in with SuperSync', exact: true }).click();
    return { page, approval: await popup, checkSocket };
  }
  async function approve({ approval }, offset) {
    await approval.getByLabel('用户名', { exact: true }).fill('demo');
    await approval.getByLabel('身份验证器动态码').fill(currentCode(uri, offset));
    await approval.getByRole('button', { name: '登录', exact: true }).click();
    await approval.getByRole('button', { name: '批准连接', exact: true }).click();
    await approval.getByText('设备已获授权，可以返回 Super Productivity。').waitFor();
  }
  async function addTask(page, title) {
    const input = page.locator('textarea:visible').first();
    await input.fill(title);
    await input.press('Enter');
    await page.keyboard.press('Escape');
    await page.getByText(title, { exact: true }).first().waitFor();
  }
  const [a, b] = await Promise.all([client(), client({ legacy: !!legacyRoot })]);
  await approve(a, -1);
  await approve(b, 0);
  const pass = randomBytes(16).toString('hex');
  const passwords = a.page.locator('input[type=password]');
  await passwords.nth(0).fill(pass);
  await passwords.nth(1).fill(pass);
  await a.page.getByRole('button', { name: 'Set Password', exact: true }).click();
  await a.page.getByRole('button', { name: 'Back to my tasks' }).click();
  await a.page
    .getByRole('button', { name: /Add task/i })
    .last()
    .click();
  const first = 'From device A ' + crypto.randomUUID(),
    second = 'From device B ' + crypto.randomUUID();
  await addTask(a.page, first);
  const deadline = Date.now() + 60000;
  while (!(await DB.prepare('SELECT 1 AS present FROM operations LIMIT 1').first())) {
    assert.ok(Date.now() < deadline, 'First upload timed out');
    await new Promise((r) => setTimeout(r, 250));
  }
  await b.page.reload();
  await b.page.locator('input[type=password]').first().fill(pass, { timeout: 60000 });
  await b.page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await b.page.getByText(first, { exact: true }).first().waitFor({ timeout: 60000 });
  await b.page.keyboard.press('Shift+A');
  await addTask(b.page, second);
  await a.page.getByText(second, { exact: true }).first().waitFor({ timeout: 90000 });
  await Promise.all([a.checkSocket(), b.checkSocket()]);
  const portal = await a.page.context().newPage();
  await portal.goto(addr);
  const generate = portal.getByRole('button', { name: '生成 Access Token' });
  const revoke = portal.getByRole('button', { name: '撤销所有设备令牌' });
  await generate.waitFor();
  assert.equal(portalTokenRequests, 0, 'Opening the portal or pairing page issued a manual token');
  await generate.click();
  const access = portal.getByLabel('Access Token', { exact: true });
  await access.waitFor({ state: 'visible' });
  const oldToken = await access.inputValue();
  assert.ok(oldToken.length > 0);
  portal.once('dialog', (dialog) => dialog.dismiss());
  await revoke.click();
  assert.equal(await access.inputValue(), oldToken);
  portal.once('dialog', (dialog) => dialog.accept());
  await revoke.click();
  await access.waitFor({ state: 'hidden' });
  assert.equal(await access.inputValue(), '');
  const oldStatus = await portal.request.get(addr + '/api/sync/status', {
    headers: { Authorization: 'Bearer ' + oldToken },
  });
  assert.equal(oldStatus.status(), 401);
  await portal.reload();
  await generate.click();
  await access.waitFor({ state: 'visible' });
  const token = await access.inputValue();
  assert.ok(token.length > 0, 'Portal returned an empty token');
  assert.notEqual(token, oldToken);
  const manual = await browser.newPage({ locale: 'en-US' });
  const checkManualSocket = observeSync(manual);
  await manual.goto(appUrl);
  await manual.getByRole('button', { name: 'Sync!', exact: true }).click();
  await manual.getByRole('button', { name: 'Use WebDAV, Dropbox or a folder' }).click();
  await manual.getByRole('combobox', { name: /Sync provider/i }).click();
  await manual.getByRole('option', { name: /SuperSync/ }).click();
  await manual.locator('.e2e-accessToken input').fill(token);
  await manual
    .getByText(/Advanced (config|settings)/i)
    .first()
    .click();
  await manual.locator('.e2e-baseUrl input:visible').fill(addr);
  await manual.locator('.e2e-baseUrl input:visible').press('Tab');
  const save = manual.getByRole('button', { name: /Save & Enable Sync/ });
  await save.click();
  await manual.locator('input[type=password]').first().fill(pass, { timeout: 60000 });
  await manual.getByRole('button', { name: 'Unlock', exact: true }).click();
  await manual.getByText(second, { exact: true }).first().waitFor({ timeout: 60000 });
  await checkManualSocket();
  assert.deepEqual(errors, []);
  console.log(
    `Verified two TOTP pairings, bidirectional encrypted sync${legacyRoot ? ' across v20.4.0 and v20.1.0' : ''}, WebSocket authentication, portal token revocation, and manual reconnection with a regenerated token in the released web client.`,
  );
} finally {
  await browser?.close();
  await h.close();
  site.closeAllConnections();
  await new Promise((r) => site.close(r));
}
