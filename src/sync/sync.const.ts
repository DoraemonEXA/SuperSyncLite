import { SUPER_SYNC_CLIENT_ID_REGEX, SUPER_SYNC_MAX_CLIENT_ID_LENGTH } from '../shared';

export {
  SUPER_SYNC_CLIENT_ID_REGEX as CLIENT_ID_REGEX,
  SUPER_SYNC_MAX_CLIENT_ID_LENGTH as MAX_CLIENT_ID_LENGTH,
} from '../shared';

/**
 * Type-guard for clientId validation. Order matters: cheap length check first
 * so an attacker passing a multi-megabyte clientId is rejected before the
 * regex scans it. The regex already requires `+` (≥1 char), so an explicit
 * non-empty check is redundant. Used by the WS route handler AND the
 * rate-limit keyGenerator — keep both call sites in sync via this helper.
 */
export const isValidClientId = (cid: unknown): cid is string =>
  typeof cid === 'string' &&
  cid.length <= SUPER_SYNC_MAX_CLIENT_ID_LENGTH &&
  SUPER_SYNC_CLIENT_ID_REGEX.test(cid);

// Fallback for payloads or clocks that cannot be serialized.
export const APPROX_BYTES_PER_OP = 1024;

/**
 * The quota gate estimates the JSON byte length of the payload and vector clock.
 * Recompute with the pruned clock when persisting operations.size. D1 triggers
 * add and subtract that exact stored value, including for snapshots.
 */
export const computeOpStorageBytes = (
  op: {
    payload: unknown;
    vectorClock: unknown;
  },
  cachedPayloadBytes?: number,
): { bytes: number; fallback: boolean } => {
  try {
    const payloadBytes =
      cachedPayloadBytes ?? Buffer.byteLength(JSON.stringify(op.payload ?? null), 'utf8');
    return {
      bytes: payloadBytes + Buffer.byteLength(JSON.stringify(op.vectorClock ?? {}), 'utf8'),
      fallback: false,
    };
  } catch {
    return { bytes: APPROX_BYTES_PER_OP, fallback: true };
  }
};
