import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const WS_TICKET_TTL_MS = 30_000;

// Match the v20.4.0 ticket format. The derived key keeps these signatures
// separate from the account tokens signed with the same Worker secret.
function signature(secret: string, payload: string) {
  const key = createHmac('sha256', secret).update('supersync:ws-ticket:v1').digest();
  return createHmac('sha256', key).update(payload).digest();
}

export function issueWsTicket(
  secret: string,
  user: { userId: number; tokenVersion: number },
  clientId: string,
  now = Date.now(),
) {
  const claims = {
    u: user.userId,
    v: user.tokenVersion,
    c: clientId,
    e: now + WS_TICKET_TTL_MS,
    n: randomBytes(16).toString('base64url'),
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return payload + '.' + signature(secret, payload).toString('base64url');
}

export function verifyWsTicket(secret: string, ticket: string, clientId: string, now = Date.now()) {
  if (!secret || ticket.length > 1024) return null;
  const parts = ticket.split('.');
  if (parts.length !== 2) return null;
  const [payload, mac] = parts;
  const expected = signature(secret, payload);
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (
      !Number.isSafeInteger(claims?.u) ||
      !Number.isSafeInteger(claims.v) ||
      claims.c !== clientId ||
      !Number.isSafeInteger(claims.e) ||
      claims.e <= now ||
      typeof claims.n !== 'string'
    )
      return null;
    return {
      userId: claims.u as number,
      tokenVersion: claims.v as number,
      expires: claims.e as number,
      nonce: claims.n as string,
    };
  } catch {
    return null;
  }
}

// All upgrades for a user reach one SQLite-backed AccountHub. A unique insert
// there survives hibernation and concurrent handshakes without writing to D1.
export function consumeWsTicket(sql: SqlStorage, ticket: { expires: number; nonce: string }) {
  const now = Date.now();
  if (ticket.expires <= now) return false;
  sql.exec(`CREATE TABLE IF NOT EXISTS used_ws_tickets (
    expires INTEGER NOT NULL, nonce TEXT NOT NULL, PRIMARY KEY(expires, nonce)
  ) WITHOUT ROWID`);
  sql.exec('DELETE FROM used_ws_tickets WHERE expires<=?', now);
  return (
    sql.exec(
      'INSERT OR IGNORE INTO used_ws_tickets(expires,nonce) VALUES(?,?)',
      ticket.expires,
      ticket.nonce,
    ).rowsWritten === 1
  );
}
