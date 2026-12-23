import test from 'node:test';
import assert from 'node:assert/strict';
import {
  randomBytes,
  createHash,
  createHmac,
  createECDH,
  createDecipheriv,
  generateKeyPairSync,
} from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import wrangler from 'wrangler';
import { newEnrollment } from '../src/credentials.ts';

import { currentCode } from './totp.mjs';
import {
  captureAad,
  deriveCaptureKey,
  parseCapturePublicKey,
  sealCapture,
  SEAL_HEADER_BYTES,
} from '../src/capture/capture-seal.ts';

import * as contract from '../src/shared/supersync-http-contract.ts';
import { issueWsTicket, verifyWsTicket } from '../src/sync/ws-ticket.ts';
import {
  latestEntityOpsSql,
  retainedBoundsSql,
  storageUsageSql,
} from '../src/sync/operation-queries.ts';

const { createTestHarness, experimental_readRawConfig, unstable_splitSqlQuery } = wrangler;
const responseContracts = {
  'POST /api/sync/ops': contract.SuperSyncUploadOpsResponseSchema,
  'GET /api/sync/ops': contract.SuperSyncDownloadOpsResponseSchema,
  'POST /api/sync/snapshot': contract.SuperSyncSnapshotUploadResponseSchema,
  'GET /api/sync/status': contract.SuperSyncStatusResponseSchema,
  'GET /api/sync/devices': contract.SuperSyncDevicesResponseSchema,
  'GET /api/sync/restore-points': contract.SuperSyncRestorePointsResponseSchema,
  'DELETE /api/sync/data': contract.SuperSyncDeleteAllDataResponseSchema,
  'POST /api/replace-token': contract.SuperSyncReplaceTokenResponseSchema,
  'POST /api/capture/claim': contract.SuperSyncCaptureClaimResponseSchema,
  'GET /api/capture/grants': contract.SuperSyncCaptureGrantsResponseSchema,
  'POST /api/capture/tokens': contract.SuperSyncCaptureTokenResponseSchema,
  'POST /api/capture/connect-code': contract.SuperSyncCaptureConnectCodeResponseSchema,
};

test('v20.4.0 through the Worker and migrated D1', async (t) => {
  const secret = randomBytes(32).toString('hex'),
    origin = 'http://sync.example';
  const harness = createTestHarness({
    workers: [
      {
        configPath: 'wrangler.jsonc',
        vars: {
          PUBLIC_URL: origin,
          CAPTURE_CONNECTOR_ENABLED: 'true',
          PLAINSPACE_URL: ' https://team.example.com/ ',
        },
        secrets: { AUTH_SECRET: secret },
      },
    ],
  });
  t.after(() => harness.close());
  await harness.listen();
  const worker = harness.getWorker();
  await worker.applyD1Migrations('DB');
  const { DB } = await worker.getEnv();
  async function call(
    path,
    { method = 'GET', body, token, cookie, headers = {}, expected = 200 } = {},
  ) {
    const r = await harness.fetch(origin + path, {
      method,
      headers: {
        origin,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...headers,
      },
      body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    const text = await r.text();
    assert.equal(r.status, expected, path + ' ' + text.slice(0, 500));
    const responseBody =
      text && (r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text);
    if (r.ok) responseContracts[method + ' ' + path.split('?')[0]]?.parse(responseBody);
    return {
      body: responseBody,
      headers: r.headers,
      cookie: r.headers.get('set-cookie')?.split(';')[0],
    };
  }
  const login = async (name, admin = 0) => {
    const { sealed, uri } = newEnrollment(name, secret);
    await DB.prepare('INSERT INTO users(username,admin,otp_secret) VALUES(?,?,?)')
      .bind(name, admin, sealed)
      .run();
    const code = currentCode(uri);
    const { cookie } = await call('/web/login', { method: 'POST', body: { username: name, code } });
    await call('/web/login', { method: 'POST', body: { username: name, code }, expected: 401 });
    const {
      body: { token },
    } = await call('/web/token', { method: 'POST', cookie, body: {} });
    return { token, cookie, uri };
  };
  const admin = await login('admin', 1),
    alice = await login('alice'),
    bob = await login('bob');
  const post = (path, token, body, extra = {}) =>
    call(path, { method: 'POST', token, body, ...extra });
  const get = (path, token) => call(path, { token });
  const usedBytes = async (token) => (await get('/api/sync/status', token)).body.storageUsedBytes;
  const opBytes = ({ payload, vectorClock }) =>
    Buffer.byteLength(JSON.stringify(payload)) + Buffer.byteLength(JSON.stringify(vectorClock));
  const getTicket = async (token, clientId) => {
    const { body, headers } = await post('/api/sync/ws-ticket?clientId=' + clientId, token, {});
    assert.equal(headers.get('cache-control'), 'no-store');
    assert.equal(body.expiresInMs, 30000);
    assert.ok(body.ticket && !body.ticket.includes(token));
    return body.ticket;
  };
  await t.test('server-info advertises the configured HTTPS origin without sign-in', async () => {
    assert.deepEqual((await get('/api/server-info')).body, {
      plainspaceUrl: 'https://team.example.com',
    });
  });
  await t.test(
    'socket tickets are client-bound, single-use and revoked with the device token',
    async () => {
      const { token, cookie } = await login('socket-tickets');
      const path = '/api/sync/ws-ticket?clientId=phone';
      await post(path, undefined, {}, { cookie, expected: 401 });
      await post(path, 'invalid', {}, { expected: 401 });
      for (const query of [
        '',
        '?clientId=bad!',
        '?clientId=' + 'a'.repeat(256),
        '?clientId=a&clientId=b',
      ]) {
        const { body } = await post('/api/sync/ws-ticket' + query, token, {}, { expected: 400 });
        assert.deepEqual(body, { error: 'Invalid clientId' });
      }
      for (const [raw, code] of [
        ['', 'FST_ERR_CTP_EMPTY_JSON_BODY'],
        ['{', 'FST_ERR_CTP_INVALID_JSON_BODY'],
      ]) {
        const { body } = await post(path, token, raw, { expected: 400 });
        assert.equal(body.code, code);
      }
      const handshake = async (query) => {
        const response = await harness.fetch(
          origin + '/api/sync/ws?' + new URLSearchParams(query),
          {
            headers: { Upgrade: 'websocket' },
          },
        );
        assert.equal(response.status, 101);
        const socket = response.webSocket;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Handshake timed out')), 5000);
          socket.addEventListener(
            'message',
            (event) => {
              clearTimeout(timer);
              resolve(JSON.parse(event.data).type);
              socket.close(1000);
            },
            { once: true },
          );
          socket.addEventListener(
            'close',
            (event) => {
              clearTimeout(timer);
              resolve(event.code);
            },
            { once: true },
          );
          socket.accept();
        });
      };
      const ticket = await getTicket(token, 'phone');
      const claims = verifyWsTicket(secret, ticket, 'phone');
      assert.ok(claims);
      await get('/api/sync/status', token);
      await call('/api/sync/status', { token: ticket, expected: 401 });
      assert.equal(await handshake({ ticket, clientId: 'laptop' }), 4001);
      assert.equal(await handshake({ ticket: 'invalid', token, clientId: 'phone' }), 4001);
      const expired = issueWsTicket(secret, claims, 'phone', Date.now() - 30000);
      assert.equal(await handshake({ ticket: expired, clientId: 'phone' }), 4001);
      const attempt = () => handshake({ ticket, clientId: 'phone' });
      const simultaneous = await Promise.all([attempt(), attempt()]);
      assert.deepEqual(simultaneous.sort(), [4001, 'connected']);
      assert.equal(await attempt(), 4001);
      await worker.evictDurableObject('ACCOUNTS', {
        name: String(claims.userId),
        webSockets: 'close',
      });
      assert.ok(Date.now() < claims.expires, 'Replaying the ticket before expiry');
      assert.equal(await attempt(), 4001);

      const lastTicket = await getTicket(token, 'limited');
      await DB.prepare(
        "UPDATE limits SET attempts=120 WHERE key LIKE 'ws-ticket-client:%:limited'",
      ).run();
      const blocked = await post(
        '/api/sync/ws-ticket?clientId=limited',
        token,
        {},
        { expected: 429 },
      );
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
      assert.equal(await handshake({ ticket: lastTicket, clientId: 'limited' }), 'connected');

      const pending = await getTicket(token, 'laptop');
      await post('/web/token/revoke', undefined, {}, { cookie });
      assert.equal(await handshake({ ticket: pending, clientId: 'laptop' }), 4003);
      await post(path, token, {}, { expected: 401 });
    },
  );
  await t.test('OTP account management and one-time browser device claim', async () => {
    assert.deepEqual((await get('/web/login-options')).body, { localAdminLogin: false });
    for (const username of ['admin', 'alice']) {
      await post('/web/login', undefined, { username, code: '' }, { expected: 401 });
    }
    const { body: account } = await call('/web/users', {
      method: 'POST',
      cookie: admin.cookie,
      body: { username: 'charlie' },
      expected: 201,
    });
    assert.ok(account.qr.includes('<svg'));
    await call('/web/users', {
      method: 'POST',
      cookie: alice.cookie,
      body: { username: 'denied' },
      expected: 403,
    });
    const { body: req } = await post('/api/connect/requests', undefined, {
      deviceName: 'Laptop',
      platform: 'windows',
    });
    const path = '/api/connect/requests/' + req.requestId;
    assert.equal((await get(path, alice.token)).body.matchCode, req.matchCode);
    assert.equal(
      (await post(path + '/poll', undefined, { pollSecret: req.pollSecret })).body.status,
      'pending',
    );
    await post(path + '/approve', alice.token);
    const responses = await Promise.all(
      [1, 2].map(() => post(path + '/poll', undefined, { pollSecret: req.pollSecret })),
    );
    assert.deepEqual(responses.map((r) => r.body.status).sort(), ['approved', 'expired']);
    await get('/api/sync/status', responses.find((r) => r.body.token).body.token);
    await call('/api/sync/status', { expected: 401 });

    const cancelled = (
      await post('/api/connect/requests', undefined, {
        deviceName: 'Tablet',
        platform: 'web',
      })
    ).body;
    const page = '/web/connect/' + cancelled.requestId;
    await call(page, { token: alice.token, expected: 401 });
    await post(page + '/cancel', undefined, {}, { cookie: alice.cookie });
    assert.equal(
      (
        await post('/api/connect/requests/' + cancelled.requestId + '/poll', undefined, {
          pollSecret: cancelled.pollSecret,
        })
      ).body.status,
      'denied',
    );
  });
  const payload = randomBytes(140).toString('base64');
  const makeOp = (client, id, clock, entity = 'task') => ({
    id,
    clientId: client,
    actionType: '[Task] Update Task',
    opType: 'UPD',
    entityType: 'TASK',
    entityId: entity,
    payload,
    vectorClock: clock,
    schemaVersion: 1,
    timestamp: Date.now(),
    isPayloadEncrypted: true,
  });
  await t.test(
    'mobile/desktop upload, retry, cursor, conflict, account boundaries and snapshot restore',
    async () => {
      const op = makeOp('A', 'first', { A: 1 });
      const upload = { ops: [op], clientId: 'A', requestId: 'attempt-1', lastKnownServerSeq: 0 };
      const mobile = gzipSync(JSON.stringify(upload)).toString('base64');
      const r = await post('/api/sync/ops', alice.token, mobile, {
        headers: { 'Content-Encoding': 'gzip', 'Content-Transfer-Encoding': 'base64' },
      });
      assert.deepEqual(r.body.results, [{ opId: 'first', accepted: true, serverSeq: 1 }]);
      const repeated = await post('/api/sync/ops', alice.token, upload);
      assert.equal(repeated.body.latestSeq, 1);
      assert.equal(repeated.body.deduplicated, true);
      assert.deepEqual(repeated.body.results, r.body.results);
      assert.equal(await usedBytes(alice.token), opBytes(op));
      assert.equal(await usedBytes(bob.token), 0);
      assert.equal(
        (await get('/api/sync/ops?sinceSeq=0&excludeClient=B', alice.token)).body.ops[0].op.payload,
        payload,
      );
      assert.equal(
        (await get('/api/sync/ops?sinceSeq=1&excludeClient=B', alice.token)).body.ops.length,
        0,
      );
      assert.equal((await get('/api/sync/ops?sinceSeq=0', bob.token)).body.ops.length, 0);
      const editA = makeOp('A', 'editA', { A: 2 });
      const editB = makeOp('B', 'editB', { A: 1, B: 1 });
      const edits = await Promise.all(
        [editA, editB].map((op) =>
          post(
            '/api/sync/ops',
            alice.token,
            gzipSync(JSON.stringify({ clientId: op.clientId, ops: [op] })),
            { headers: { 'Content-Encoding': 'gzip' } },
          ),
        ),
      );
      assert.deepEqual(edits.map((r) => r.body.results[0].accepted).sort(), [false, true]);
      assert.equal(
        edits.find((r) => !r.body.results[0].accepted).body.results[0].errorCode,
        'CONFLICT_CONCURRENT',
      );
      const winningEdit = [editA, editB][
        edits.findIndex((response) => response.body.results[0].accepted)
      ];
      const receivedByB = (await get('/api/sync/ops?sinceSeq=1&excludeClient=B', alice.token)).body
        .ops;
      assert.deepEqual(
        receivedByB.map(({ op }) => op.id),
        winningEdit.clientId === 'B' ? [] : [winningEdit.id],
      );
      const duplicate = await post('/api/sync/ops', alice.token, { ops: [op], clientId: 'A' });
      assert.equal(duplicate.body.results[0].errorCode, 'DUPLICATE_OPERATION');
      assert.equal(await usedBytes(alice.token), opBytes(op) + opBytes(winningEdit));
      const snap = {
        opId: crypto.randomUUID(),
        state: randomBytes(1700000).toString('base64'),
        clientId: 'A',
        reason: 'initial',
        vectorClock: { A: 3, B: 2 },
        isPayloadEncrypted: true,
        schemaVersion: 1,
      };
      const snapshot = await post(
        '/api/sync/snapshot',
        alice.token,
        gzipSync(JSON.stringify(snap)),
        { headers: { 'Content-Encoding': 'gzip' } },
      );
      assert.deepEqual(snapshot.body, { accepted: true, serverSeq: 3 });
      assert.deepEqual((await post('/api/sync/snapshot', alice.token, snap)).body, snapshot.body);
      assert.equal(
        (await get('/api/sync/ops?sinceSeq=0&excludeClient=B', alice.token)).body.ops[0].op.payload,
        snap.state,
      );
      assert.equal(
        (await get('/api/sync/restore-points', alice.token)).body.restorePoints[0].serverSeq,
        3,
      );
      assert.equal(
        (await call('/api/sync/restore/3', { token: alice.token, expected: 400 })).body.errorCode,
        'ENCRYPTED_OPS_NOT_SUPPORTED',
      );
      await call('/api/sync/data', { method: 'DELETE', token: alice.token });
      assert.equal(await usedBytes(alice.token), 0);
      const empty = (await get('/api/sync/ops?sinceSeq=3', alice.token)).body;
      assert.equal(empty.latestSeq, 0);
      assert.equal(empty.gapDetected, true);
      assert.equal(
        (await post('/api/sync/ops', alice.token, { clientId: 'A', ops: [op] })).body.results[0]
          .serverSeq,
        4,
      );
    },
  );
  await t.test('conflict checks use the latest operation for each user and entity', async () => {
    const { token } = await login('conflicts');
    const upload = async (...ops) =>
      (await post('/api/sync/ops', token, { clientId: ops[0].clientId, ops })).body.results;
    const batch = (client, id, clock, entityId, entityIds) => ({
      ...makeOp(client, id, clock, entityId),
      actionType: '[Task] Update Multiple Tasks',
      opType: 'BATCH',
      entityIds,
    });

    const seeded = await upload(
      batch('A', 'older', { A: 1 }, 'older-only', ['shared']),
      batch('A', 'newer', { A: 2 }, 'newer-only', ['shared', 'shared']),
    );
    assert.deepEqual(
      seeded.map((op) => op.serverSeq),
      [1, 2],
    );

    // Only the newer edit conflicts, and the shared key is on the second lookup page.
    const missing = Array.from({ length: 260 }, (_, i) => 'missing-' + i);
    const [conflict, allowed] = await upload(
      batch('B', 'paged-probe', { A: 1, B: 1 }, 'other', [...missing, 'shared']),
      makeOp('B', 'older-successor', { A: 1, B: 2 }, 'older-only'),
    );
    assert.equal(conflict.errorCode, 'CONFLICT_CONCURRENT');
    assert.deepEqual(conflict.existingClock, { A: 2 });
    assert.equal(allowed.serverSeq, 3);

    const [first, second] = await upload(
      makeOp('A', 'in-batch-first', { A: 3, left: 1 }, 'new-task'),
      makeOp('A', 'in-batch-second', { A: 3, right: 1 }, 'new-task'),
    );
    assert.equal(first.serverSeq, 4);
    assert.equal(second.errorCode, 'CONFLICT_CONCURRENT');
    assert.deepEqual(second.existingClock, { A: 3, left: 1 });

    const other = await login('other-conflicts');
    const isolated = await post('/api/sync/ops', other.token, {
      clientId: 'C',
      ops: [makeOp('C', 'other-account', { C: 1 }, 'shared')],
    });
    assert.equal(isolated.body.results[0].serverSeq, 1);

    const [tasks] = await upload({
      ...makeOp('A', 'tasks-config', { A: 4 }, 'tasks'),
      entityType: 'GLOBAL_CONFIG',
      schemaVersion: 2,
    });
    assert.equal(tasks.accepted, true);
    const [legacy] = await upload({
      ...makeOp('B', 'legacy-misc', { B: 3 }, 'misc'),
      entityType: 'GLOBAL_CONFIG',
      schemaVersion: 1,
    });
    assert.equal(legacy.errorCode, 'CONFLICT_CONCURRENT');
    assert.deepEqual(legacy.existingClock, { A: 4 });
  });
  await t.test('full batches, pagination, stale repair and state replacement fences', async () => {
    const { token } = await login('repair-test');
    const ops = Array.from({ length: 100 }, (_, i) =>
      makeOp('P', 'page-' + i, { P: i + 1 }, 'item-' + i),
    );
    const r = await post('/api/sync/ops', token, { clientId: 'P', ops });
    assert.equal(r.body.results.filter((op) => op.accepted).length, 100);
    assert.equal(r.body.latestSeq, 100);
    const page = (await get('/api/sync/ops?sinceSeq=0&limit=7&excludeClient=Q', token)).body;
    assert.equal(page.ops.length, 7);
    assert.equal(page.hasMore, true);
    assert.equal((await get('/api/sync/ops?sinceSeq=7&limit=7', token)).body.ops[0].serverSeq, 8);
    const snapshot = {
      clientId: 'P',
      state: payload,
      opId: crypto.randomUUID(),
      isPayloadEncrypted: true,
      reason: 'recovery',
      snapshotOpType: 'REPAIR',
      vectorClock: { P: 101 },
      repairBaseServerSeq: 99,
    };
    const stale = await post('/api/sync/snapshot', token, snapshot);
    assert.equal(stale.body.errorCode, 'REPAIR_STALE');
    snapshot.repairBaseServerSeq = 100;
    const repair = await post('/api/sync/snapshot', token, snapshot);
    assert.deepEqual(repair.body, { accepted: true, serverSeq: 101 });
    assert.deepEqual((await post('/api/sync/snapshot', token, snapshot)).body, repair.body);
    const prefix = (await get('/api/sync/ops?sinceSeq=98', token)).body.ops;
    assert.deepEqual(
      prefix.map((o) => o.serverSeq),
      [99, 100, 101],
    );
    const clean = {
      ...snapshot,
      opId: crypto.randomUUID(),
      snapshotOpType: 'BACKUP_IMPORT',
      isCleanSlate: true,
      repairBaseServerSeq: undefined,
      vectorClock: { P: 102 },
    };
    assert.equal((await post('/api/sync/snapshot', token, clean)).body.serverSeq, 102);
    assert.equal(
      await usedBytes(token),
      opBytes({ payload: clean.state, vectorClock: clean.vectorClock }),
    );
    const fenced = (
      await post('/api/sync/ops', token, {
        clientId: 'P',
        ops: [makeOp('P', 'late', { P: 103 })],
        lastKnownServerSeq: 100,
      })
    ).body;
    assert.equal(fenced.results[0].accepted, false);
    assert.equal(fenced.latestSeq, 102);
  });
  await t.test('quota enforcement charges retained operations after cleanup', async () => {
    const { token } = await login('quota');
    const { storageQuotaBytes } = (await get('/api/sync/status', token)).body;
    const id = await DB.prepare("SELECT id FROM users WHERE username='quota'").first('id');
    const op = makeOp('A', 'after-cleanup', { A: 1 });
    // Removing the oldest restore point frees exactly enough space for one edit.
    await DB.batch([
      DB.prepare(
        `INSERT INTO operations VALUES
        ('quota-old',?1,1,'{}',1,?2,'BACKUP_IMPORT',1,'{}'),
        ('quota-new',?1,2,'{}',2,?3,'BACKUP_IMPORT',1,'{}')`,
      ).bind(id, opBytes(op), storageQuotaBytes - opBytes(op)),
      DB.prepare('UPDATE users SET last_seq=2 WHERE id=?').bind(id),
    ]);
    const accepted = await post('/api/sync/ops', token, { clientId: 'A', ops: [op] });
    assert.equal(accepted.body.results[0].serverSeq, 3);
    assert.equal(await usedBytes(token), storageQuotaBytes);
    const rejected = await post(
      '/api/sync/ops',
      token,
      { clientId: 'A', ops: [makeOp('A', 'over-limit', { A: 2 })] },
      { expected: 413 },
    );
    assert.equal(rejected.body.errorCode, 'STORAGE_QUOTA_EXCEEDED');
    assert.equal(rejected.body.storageUsedBytes, storageQuotaBytes);
    assert.equal(await usedBytes(token), storageQuotaBytes);
  });
  await t.test('D1 lookup costs stay bounded with a long retained history', async () => {
    const id = await DB.prepare(
      "INSERT INTO users(username,otp_secret,last_seq) VALUES('history','unused',10000) RETURNING id",
    ).first('id');
    await DB.batch([
      DB.prepare(
        `WITH RECURSIVE history(n) AS (
        VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<10000
      )
      INSERT INTO operations SELECT 'history-'||n, ?1, n, json_object('vectorClock',json_object('A',n)),
        n, 200, 'UPD', 0, NULL FROM history`,
      ).bind(id),
      DB.prepare(
        `INSERT INTO entities SELECT user_id,'TASK',
        CASE WHEN seq%2=0 THEN 'hot' ELSE id END,seq FROM operations WHERE user_id=?`,
      ).bind(id),
      DB.prepare("INSERT INTO entities VALUES(?,'TASK','shared',10000)").bind(id),
    ]);

    const keys = [
      ['TASK', 'hot'],
      ['TASK', 'missing'],
      ['TASK', 'shared'],
      ['TASK', 'history-1'],
    ];
    const [heads, bounds, usage] = await DB.batch([
      DB.prepare(latestEntityOpsSql).bind(id, JSON.stringify(keys)),
      DB.prepare(retainedBoundsSql).bind(id),
      DB.prepare(storageUsageSql).bind(id),
    ]);
    assert.equal(heads.results.length, 2);
    const clocks = new Map();
    for (const { positions, meta } of heads.results) {
      for (const index of JSON.parse(positions)) clocks.set(index, JSON.parse(meta).vectorClock.A);
    }
    assert.deepEqual(
      clocks,
      new Map([
        [0, 10000],
        [2, 10000],
        [3, 1],
      ]),
    );
    assert.deepEqual(bounds.results, [{ lo: 1, hi: 10000 }]);
    assert.deepEqual(usage.results, [{ bytes: 2000000 }]);
    // Use D1 scan counts, allowing small planner differences without relying on timing.
    assert.ok(heads.meta.rows_read <= 6 * keys.length, JSON.stringify(heads.meta));
    assert.ok(bounds.meta.rows_read <= 4, JSON.stringify(bounds.meta));
    assert.ok(usage.meta.rows_read <= 2, JSON.stringify(usage.meta));

    const prune = DB.prepare('DELETE FROM operations WHERE user_id=? AND seq<=100').bind(id);
    await assert.rejects(
      DB.batch([prune, DB.prepare('INSERT INTO write_guard VALUES(0)')]),
      /stale_revision/,
    );
    assert.equal(await DB.prepare(storageUsageSql).bind(id).first('bytes'), 2000000);
    await prune.run();
    assert.equal(await DB.prepare(storageUsageSql).bind(id).first('bytes'), 1980000);
    assert.deepEqual(await DB.prepare(retainedBoundsSql).bind(id).first(), { lo: 101, hi: 10000 });
  });
  await t.test('Capture OAuth PKCE, rotating refresh, MCP task and device lease', async () => {
    const captureKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const key = captureKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const userPoint = parseCapturePublicKey(key);
    const privateJwk = captureKeys.privateKey.export({ format: 'jwk' });
    const captureEcdh = createECDH('prime256v1');
    captureEcdh.setPrivateKey(Buffer.from(privateJwk.d, 'base64url'));
    const openCapture = ({ itemId, ciphertext }) => {
      const bytes = Buffer.from(ciphertext, 'base64');
      const ephemeralEnd = 66;
      const ephemeral = bytes.subarray(1, ephemeralEnd);
      const iv = bytes.subarray(ephemeralEnd, SEAL_HEADER_BYTES);
      const tag = bytes.subarray(-16);
      const decipher = createDecipheriv(
        'aes-256-gcm',
        deriveCaptureKey(captureEcdh.computeSecret(ephemeral), ephemeral, userPoint),
        iv,
      );
      decipher.setAAD(captureAad(itemId));
      decipher.setAuthTag(tag);
      return JSON.parse(
        Buffer.concat([
          decipher.update(bytes.subarray(SEAL_HEADER_BYTES, -16)),
          decipher.final(),
        ]).toString('utf8'),
      );
    };
    await call('/api/capture/key', { method: 'PUT', token: bob.token, body: { publicKey: key } });
    const {
      body: { code },
    } = await post('/api/capture/connect-code', bob.token, {});
    await post('/web/token/revoke', undefined, {}, { cookie: bob.cookie });
    bob.token = (await post('/web/token', undefined, {}, { cookie: bob.cookie })).body.token;
    const verifier = randomBytes(32).toString('base64url');
    const client_id = 'https://chatgpt.com/oauth/client.json',
      redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect',
      resource = origin + '/mcp';
    const query = new URLSearchParams({
      client_id,
      redirect_uri,
      resource,
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      scope: 'tasks:capture offline_access',
      state: 'test',
    });
    assert.equal((await call('/.well-known/oauth-authorization-server')).body.issuer, origin);
    const html = (await call('/oauth/authorize?' + query)).body;
    const authId = html.match(/data-auth-id="([^"]+)"/)[1];
    const {
      body: { redirect },
    } = await post('/oauth/authorize/approve', undefined, { authId, code });
    const oauthCode = new URL(redirect).searchParams.get('code');
    const form = (body) =>
      post('/oauth/token', undefined, new URLSearchParams(body).toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
    const tokens = (
      await form({
        grant_type: 'authorization_code',
        client_id,
        redirect_uri,
        resource,
        code_verifier: verifier,
        code: oauthCode,
      })
    ).body;
    const refresh = {
      grant_type: 'refresh_token',
      client_id,
      resource,
      refresh_token: tokens.refresh_token,
    };
    const fresh = (await form(refresh)).body;
    await post('/api/capture/connect-code', bob.token, {});
    assert.equal((await form(refresh)).body.refresh_token, fresh.refresh_token);
    const list = await post('/mcp', fresh.access_token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    const tool = list.body.result.tools[0];
    const name = tool.name;
    assert.deepEqual(
      {
        type: tool.inputSchema.properties.project.type,
        minLength: tool.inputSchema.properties.project.minLength,
        maxLength: tool.inputSchema.properties.project.maxLength,
      },
      { type: 'string', minLength: 1, maxLength: 200 },
    );
    const callTool = (id, args) =>
      post('/mcp', fresh.access_token, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
    for (const [id, project] of [
      [2, 42],
      [3, '   '],
      [4, 'x'.repeat(201)],
    ]) {
      const invalid = await callTool(id, { title: 'Invalid project', project });
      assert.equal(invalid.body.result.isError, true);
      assert.equal(invalid.body.result.content[0].text, 'project must be 1 to 200 characters');
    }

    const added = await callTool(5, { title: 'Capture test' });
    assert.equal(added.body.result.isError ?? false, false);
    assert.equal(
      added.body.result.content[0].text,
      'Saved. It will appear in your Super Productivity Inbox the next time the app syncs.',
    );
    await callTool(6, { title: 'Capture test' });

    const grantId = await DB.prepare(
      'SELECT id FROM capture_grants WHERE client_id=? AND revoked_at IS NULL',
    )
      .bind(client_id)
      .first('id');
    const legacyDigest = createHmac('sha256', secret)
      .update('capture-receipt\0')
      .update(JSON.stringify(['Legacy retry', null, null, null, null, null, null, null]))
      .digest('hex');
    await DB.prepare('INSERT INTO capture_receipts VALUES(?,?,?)')
      .bind(grantId, legacyDigest, Date.now() + 600000)
      .run();
    const beforeLegacy = await DB.prepare(
      'SELECT (SELECT count(*) FROM capture_items) AS items, count AS daily FROM capture_daily WHERE grant_id=?',
    )
      .bind(grantId)
      .first();
    const legacyRetry = await callTool(7, { title: 'Legacy retry' });
    assert.equal(legacyRetry.body.result.isError ?? false, false);
    assert.deepEqual(
      await DB.prepare(
        'SELECT (SELECT count(*) FROM capture_items) AS items, count AS daily FROM capture_daily WHERE grant_id=?',
      )
        .bind(grantId)
        .first(),
      beforeLegacy,
    );

    const projectSavedText =
      'Saved. It will appear in that Super Productivity project the next time the ' +
      'app syncs, or in the Inbox if no single eligible project has this name.';
    const projectAdded = await callTool(8, {
      title: 'Project capture',
      project: '  Caf\u00e9  ',
    });
    assert.equal(projectAdded.body.result.content[0].text, projectSavedText);
    const projectRetry = await callTool(9, {
      title: 'Project capture',
      project: 'CAFE\u0301',
    });
    assert.equal(projectRetry.body.result.content[0].text, projectSavedText);
    const otherProject = await callTool(10, {
      title: 'Project capture',
      project: 'Other',
    });
    assert.equal(otherProject.body.result.content[0].text, projectSavedText);
    assert.equal(
      await DB.prepare('SELECT count(*) AS count FROM capture_items WHERE grant_id=?')
        .bind(grantId)
        .first('count'),
      3,
    );
    const fingerprint = (await DB.prepare('SELECT fingerprint FROM capture_keys').first())
      .fingerprint;
    const {
      body: { items },
    } = await post('/api/capture/claim', bob.token, { deviceId: 'phone', fingerprint });
    assert.equal(items.length, 3);
    const payloads = items.map(openCapture);
    assert.deepEqual(payloads.map(({ title, project }) => [title, project]).sort(), [
      ['Capture test', undefined],
      ['Project capture', 'Caf\u00e9'],
      ['Project capture', 'Other'],
    ]);
    assert.ok(payloads.every(({ v }) => v === 1));
    assert.equal(
      (await post('/api/capture/claim', bob.token, { deviceId: 'tablet', fingerprint })).body.items
        .length,
      0,
    );
    assert.equal(
      (
        await post('/api/capture/ack', bob.token, {
          deviceId: 'phone',
          acks: items.map(({ itemId, taskId }) => ({ itemId, taskId })),
        })
      ).body.deleted,
      3,
    );
  });
  await t.test(
    'Capture key, personal token, grant revocation and HTTP route contracts',
    async () => {
      const {
        body: { grant, token },
      } = await post('/api/capture/tokens', bob.token, { clientName: 'Desktop integration' });
      await post('/web/token/revoke', undefined, {}, { cookie: bob.cookie });
      bob.token = (await post('/web/token', undefined, {}, { cookie: bob.cookie })).body.token;
      const grants = (await get('/api/capture/grants', bob.token)).body.grants;
      assert.ok(grants.some((g) => g.id === grant.id));
      const path = '/api/capture/grants/' + grant.id;
      await call(path, { token: alice.token, method: 'DELETE', expected: 404 });
      await post('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      await call(path, { token: bob.token, method: 'DELETE' });
      await post('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { expected: 401 });
      const { public_key, fingerprint } = await DB.prepare(
        'SELECT public_key,fingerprint FROM capture_keys',
      ).first();
      const id = crypto.randomUUID();
      const item = {
        id,
        fingerprint,
        ciphertext: sealCapture(parseCapturePublicKey(public_key), id, {
          title: 'Shared from a device',
        }),
      };
      for (let retry = 0; retry < 2; retry++)
        assert.equal((await post('/api/capture/items', bob.token, item)).body.status, 'queued');
      const {
        body: { items },
      } = await post('/api/capture/claim', bob.token, { deviceId: 'phone', fingerprint });
      assert.equal(items.length, 1);
      assert.equal(items[0].ciphertext, item.ciphertext);
      await post('/api/capture/items', bob.token, {}, { expected: 400 });
      await call('/api/capture/key', { token: bob.token, method: 'DELETE' });
      assert.equal((await get('/health')).body.db, 'connected');
      assert.equal((await get('/live')).body.status, 'ok');
      const devices = (await get('/api/sync/devices', alice.token)).body.devices;
      assert.ok(devices.some((d) => d.clientId === 'A' && Number.isInteger(d.lastSeenAt)));
      assert.equal(
        (
          await post(
            '/api/sync/ops',
            alice.token,
            {
              ops: [makeOp('A', 'clear', { A: 1 })].map((op) => ({
                ...op,
                isPayloadEncrypted: false,
              })),
              clientId: 'A',
            },
            { expected: 400 },
          )
        ).body.errorCode,
        'E2EE_REQUIRED',
      );
      await call('/api/register', { method: 'POST', body: {}, expected: 404 });
      await call('/api/sync/restore-points?limit=0', { token: alice.token, expected: 400 });
      const transient = await login('temporary');
      await call('/api/account', { token: transient.token, method: 'DELETE' });
      await call('/api/sync/status', { token: transient.token, expected: 401 });
    },
  );
  await t.test(
    'WebSocket fan-out, encrypted presence, token revocation and isolation',
    async () => {
      const open = async (token, client, useTicket = false) => {
        const auth = useTicket ? { ticket: await getTicket(token, client) } : { token };
        const res = await harness.fetch(
          origin + '/api/sync/ws?' + new URLSearchParams({ ...auth, clientId: client }),
          { headers: { Upgrade: 'websocket' } },
        );
        assert.equal(res.status, 101);
        const ws = res.webSocket,
          frames = [];
        ws.addEventListener('message', (e) => frames.push(JSON.parse(e.data)));
        ws.accept();
        return { ws, frames };
      };
      function closeCode(ws) {
        return new Promise((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error('WebSocket revocation timed out')),
            25000,
          );
          ws.addEventListener(
            'close',
            (event) => {
              clearTimeout(timeout);
              resolve(event.code);
            },
            { once: true },
          );
        });
      }
      async function approvePairing() {
        const { body: request } = await post('/api/connect/requests', undefined, {
          deviceName: 'Device B',
          platform: 'web',
        });
        const page = '/web/connect/' + request.requestId;
        const poll = () =>
          post('/api/connect/requests/' + request.requestId + '/poll', undefined, {
            pollSecret: request.pollSecret,
          });
        assert.equal(
          (await call(page, { cookie: alice.cookie })).body.matchCode,
          request.matchCode,
        );
        assert.deepEqual((await poll()).body, { status: 'pending' });
        await post(page + '/approve', undefined, {}, { cookie: alice.cookie });
        return poll;
      }
      const claim = await approvePairing();
      const paired = (await claim()).body.token;
      const unclaimed = await approvePairing();
      const a = await open(alice.token, 'A'),
        b = await open(paired, 'B', true),
        other = await open(bob.token, 'B');
      try {
        a.ws.send(JSON.stringify({ type: 'presence_state', payload: 'opaque-presence' }));
        await post('/api/sync/ops', alice.token, {
          clientId: 'A',
          ops: [makeOp('A', 'ws-write', { A: 10 }, 'new-task')],
        });
        for (let i = 0; i < 50 && !b.frames.some((f) => f.type === 'new_ops'); i++)
          await new Promise((r) => setTimeout(r, 20));
        assert.ok(
          b.frames.some(
            (f) =>
              f.type === 'presence_state' && f.payload === 'opaque-presence' && f.ordinal === 1,
          ),
        );
        assert.ok(b.frames.some((f) => f.type === 'new_ops' && f.latestSeq === 5));
        assert.ok(!a.frames.some((f) => f.type === 'new_ops' && f.latestSeq === 5));
        assert.ok(!other.frames.some((f) => f.type === 'new_ops' || f.type === 'presence_state'));
        await post('/web/token/revoke', alice.token, {}, { expected: 401 });
        await post(
          '/web/token/revoke',
          undefined,
          {},
          {
            cookie: alice.cookie,
            headers: { origin: 'https://other.example' },
            expected: 403,
          },
        );
        const closing = Promise.all([closeCode(a.ws), closeCode(b.ws)]);
        assert.deepEqual(
          (await post('/web/token/revoke', undefined, {}, { cookie: alice.cookie })).body,
          { ok: true },
        );
        assert.deepEqual(await closing, [4003, 4003]);
        await call('/api/sync/status', { token: alice.token, expected: 401 });
        await call('/api/sync/status', { token: paired, expected: 401 });
        assert.deepEqual((await unclaimed()).body, { status: 'expired' });
        assert.equal((await call('/web/me', { cookie: alice.cookie })).body.username, 'alice');
        assert.equal(other.ws.readyState, 1);
        await get('/api/sync/status', bob.token);
        const replacement = (await post('/web/token', undefined, {}, { cookie: alice.cookie })).body
          .token;
        const newClaim = await approvePairing();
        const newPaired = (await newClaim()).body.token;
        for (const fresh of [replacement, newPaired]) {
          const downloaded = await get('/api/sync/ops?sinceSeq=4', fresh);
          assert.equal(downloaded.body.ops[0].op.id, 'ws-write');
        }
        const rotated = await open(replacement, 'C');
        const rotatedClose = closeCode(rotated.ws);
        const { body } = await post('/api/replace-token', replacement, {});
        assert.equal(await rotatedClose, 4003);
        await call('/web/me', { cookie: alice.cookie, expected: 401 });
        await call('/api/sync/status', { token: newPaired, expected: 401 });
        alice.token = body.token;
        await get('/api/sync/status', alice.token);
      } finally {
        for (const c of [a, b, other]) if (c.ws.readyState === 1) c.ws.close(1000);
      }
    },
  );
  await t.test('reset invalidates web and device access without erasing data', async () => {
    const before = await DB.prepare('SELECT COUNT(*) AS n FROM operations').first('n');
    const { cookie } = await post('/web/login', undefined, {
      username: 'alice',
      code: currentCode(alice.uri, 1),
    });
    await call('/web/reset', { method: 'POST', cookie: admin.cookie, body: { username: 'alice' } });
    await call('/web/me', { cookie, expected: 401 });
    await call('/api/sync/status', { token: alice.token, expected: 401 });
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM operations').first('n'), before);
    await get('/api/sync/status', bob.token);
  });
});

test('local admin sign-in on an upgraded database', async (t) => {
  const secret = randomBytes(32).toString('hex');
  const origin = 'http://192.168.1.10:8787';
  const { rawConfig } = experimental_readRawConfig({ config: 'wrangler.jsonc' });
  const harness = createTestHarness({
    workers: [
      {
        config: {
          ...rawConfig,
          define: { 'import.meta.localAdminLogin': 'true' },
        },
        secrets: { AUTH_SECRET: secret },
      },
    ],
  });
  t.after(() => harness.close());
  await harness.listen();
  const { DB } = await harness.getWorker().getEnv();
  async function migrate(name) {
    const sql = await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8');
    await DB.batch(unstable_splitSqlQuery(sql).map((part) => DB.prepare(part)));
  }
  await migrate('0001_initial.sql');
  const admin = newEnrollment('operator', secret);
  const member = newEnrollment('member', secret);
  await DB.prepare(
    'INSERT INTO users(username,admin,otp_secret,token_version) VALUES(?,1,?,7),(?,0,?,2)',
  )
    .bind('operator', admin.sealed, 'member', member.sealed)
    .run();
  const userId = await DB.prepare("SELECT id FROM users WHERE username='operator'").first('id');
  function legacyToken(purpose, tokenVersion) {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const iat = Math.floor(Date.now() / 1000);
    const claims = {
      userId,
      email: 'operator',
      tokenVersion,
      purpose,
      iat,
      exp: iat + 3600,
      jti: crypto.randomUUID(),
    };
    const signed = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims);
    return signed + '.' + createHmac('sha256', secret).update(signed).digest('base64url');
  }
  const prior = [6, 7].map((version) => ({
    cookie: 'ss_session=' + legacyToken('web', version),
    authorization: 'Bearer ' + legacyToken('device', version),
    expected: version === 7 ? 200 : 401,
  }));
  await migrate('0002_device_revocation.sql');
  await DB.prepare(
    `INSERT INTO operations VALUES
      ('before-1',?1,1,'{}',1,71,'UPD',0,NULL),
      ('before-2',?1,2,'{}',2,19,'UPD',0,NULL)`,
  )
    .bind(userId)
    .run();
  await migrate('0003_storage_usage.sql');
  assert.deepEqual(
    (await DB.prepare('SELECT storage_used_bytes AS bytes FROM users ORDER BY id').all()).results,
    [{ bytes: 90 }, { bytes: 0 }],
  );
  for (const { cookie, authorization, expected } of prior) {
    assert.equal(
      (await harness.fetch(origin + '/web/me', { headers: { cookie } })).status,
      expected,
    );
    assert.equal(
      (await harness.fetch(origin + '/api/sync/status', { headers: { authorization } })).status,
      expected,
    );
  }
  const login = (username, code) =>
    harness.fetch(origin + '/web/login', {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, code }),
    });
  assert.deepEqual(await (await harness.fetch(origin + '/web/login-options')).json(), {
    localAdminLogin: true,
  });
  const signedIn = await login('operator', '');
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];
  assert.equal((await harness.fetch(origin + '/web/users', { headers: { cookie } })).status, 200);
  assert.equal((await login('operator')).status, 200);
  assert.equal((await login('unknown')).status, 401);
  assert.equal((await login('member', '')).status, 401);
  assert.equal((await login('operator', 'invalid')).status, 401);
  for (const [name, enrollment] of [
    ['operator', admin],
    ['member', member],
  ]) {
    const code = currentCode(enrollment.uri);
    assert.equal((await login(name, code)).status, 200);
    assert.equal((await login(name, code)).status, 401);
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.equal((await login('rate-limited', '')).status, 401);
  }
  assert.equal((await login('rate-limited', '')).status, 429);
});

test('default deployment leaves optional Capture routes disabled', async (t) => {
  const harness = createTestHarness({
    workers: [
      { configPath: 'wrangler.jsonc', secrets: { AUTH_SECRET: randomBytes(32).toString('hex') } },
    ],
  });
  t.after(() => harness.close());
  await harness.listen();
  await harness.getWorker().applyD1Migrations('DB');
  const info = await harness.fetch('http://sync.example/api/server-info');
  assert.equal(info.status, 200);
  assert.deepEqual(await info.json(), { plainspaceUrl: null });
  for (const [method, path] of [
    ['GET', '/.well-known/oauth-authorization-server'],
    ['POST', '/mcp'],
    ['GET', '/api/capture/grants'],
  ]) {
    assert.equal((await harness.fetch('http://sync.example' + path, { method })).status, 404, path);
  }
});
