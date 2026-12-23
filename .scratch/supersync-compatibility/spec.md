# SuperSync Lite compatibility

Run a multi-user SuperSync service on Cloudflare Workers with Cloudflare D1, usable from an unmodified Super Productivity client. The verified release is pinned in [upstream.json](../../upstream.json).

## Accounts and device setup

- The deployment operator uses a local command to provision or recover the administrator. Administrators use a web interface to create users and hand each user their authenticator enrollment QR code.
- Both roles sign in with a username and a six-digit TOTP on hosted Workers. The local Wrangler launcher permits username-only sign-in for a provisioned administrator. Public registration and email delivery are outside the service. The admin interface is limited to account management. Each user's devices share only that user's dataset.
- Standard device setup starts in the client. The app opens `/?r=<requestId>` on the server. The user signs in, checks the match code and approves the device. The app receives its access token on its next successful poll. Also support entering the Server URL and Access Token in client settings. The enrollment QR code is for the user's authenticator.
- Replacing a lost authenticator keeps that user's data and invalidates the old authenticator, web sessions and device authorizations. The user's other devices must reconnect. Other users continue syncing.
- Users can revoke all their sync devices, including approved pairings awaiting collection. Their portal sessions and Capture authorizations continue working. They can manually generate a new token or approve a fresh pairing to reconnect to their dataset.

The optional upstream Capture, MCP and OAuth routes are part of the implementation and follow the upstream feature switch.

## Compatibility evidence

- Compare each implemented endpoint with the route handler and schema from the pinned commit. Record authentication, request and response encoding, optional fields, errors and status codes. Include HTTP and WebSocket behavior.
- Exercise the Worker with locally migrated D1. Upload from device A, download on B, repeat A's upload and resume from B's cursor. Exercise concurrent edits, duplicate operation IDs, snapshot upload and restore, dataset deletion, and notifications. Use a second account to verify isolation for reads, writes and notifications.
- Run device setup, manual token entry and a two-device sync with the released client. Report exactly which clients and environments were exercised alongside the upstream commit.
- Test binary gzip and base64-wrapped gzip uploads from the released client transports. Compare encrypted restore behavior with the upstream response. Keep sequence allocation monotonic across a dataset reset and test a reconnecting device with an old cursor.

## Local acceptance for v20.4.0

Verified commit `a675fd10994a5ebf259a026057a16590a153a584`. The shared HTTP contract, constants and entity types match this release after formatting and import path normalization. The server handlers define the following additions.

- Public `GET /api/server-info` returns HTTP 200 with JSON `{"plainspaceUrl":null}` or the configured HTTPS origin. An invalid origin fails the route without including the setting in the response.
- `POST /api/sync/ws-ticket?clientId=…` accepts a device Bearer token and the client's JSON `{}`. HTTP 200 returns `{ticket, expiresInMs: 30000}` with `Cache-Control: no-store`. Missing or invalid credentials return 401. Invalid client IDs return 400 with `{"error":"Invalid clientId"}`. Ticket requests and upgrades have independent rate limits.
- `GET /api/sync/ws?ticket=…&clientId=…` upgrades to a WebSocket. A valid ticket receives `connected`. Invalid, expired, mismatched or replayed tickets close with 4001. A token revoked between issue and upgrade closes with 4003. The account's Durable Object records used tickets in SQLite to survive eviction. Tests exercised concurrent use and replay after eviction. Legacy `?token=…` connections still work.
- Capture MCP `create_task` accepts an optional trimmed project name of 1 to 200 characters. Tests checked the tool schema, errors, encrypted payload, case-insensitive retries and deduplication against receipts written before the upgrade.

The upstream ticket service accepted a Worker-issued ticket and the Worker verified one issued by upstream using the same test secret. The Worker accepted a ticket at 29,999 ms and rejected it at 30,000 ms.

### D1 read comparison

In a temporary local D1 database under Wrangler 4.166.0, every even sequence edited the same task and each odd sequence edited a distinct task. A request for the repeatedly edited task returned the same latest operation with both queries. The counts below are D1 `meta.rows_read` for individual queries. Production counts depend on data and the query planner.

| Retained operations | Original entity query | Indexed entity query | Retained bounds | Account usage |
| ---: | ---: | ---: | ---: | ---: |
| 1,000 | 2,501,000 | 4 | 2 | 1 |
| 10,000 | 250,010,000 | 4 | 2 | 1 |

The original plan searched both tables by user ID alone. The new plan seeks the latest entity sequence by account, type and ID, then looks up operation metadata by account and sequence. The usage counter adds one account row write per inserted or deleted operation.

### Released client

The [official release](https://github.com/super-productivity/super-productivity/releases/tag/v20.4.0) supplied `app-play-release.apk`, SHA-256 `b628704d300bf6bb3b0439c6e178c28567e035292f70367279465c4c8f980ccf`. In isolated Edge sessions, its browser code exchanged encrypted tasks in both directions with another v20.4.0 client and with v20.1.0. Both runs checked browser pairing, socket authentication mode, portal revocation and manual reconnection with a new token. The Worker and migrated D1 ran locally. Native app shells and production Cloudflare traffic were outside this check.

## Local acceptance for v20.1.0

Verified commit `93d5249d51f4fcfb9ccaab14a89438ae52925a10`.

The official release asset `app-play-release.apk`, SHA-256 `cc509b8d8db6587aa4f90bf9f293bdb7b9afeb4456a7865e4dff887ba5f496a3`, supplied the unmodified browser code. Two isolated Microsoft Edge sessions approved the browser pairing and exchanged encrypted tasks in both directions. After portal revocation, a third session entered the URL and a newly generated token through Configure Sync and decrypted the same tasks. Run `npm run test:client` to repeat this against a local Worker and D1.

The local Worker tests cover full-size operation batches, cursors and request receipts, concurrent edits, account boundaries, snapshot chunking, repair and replacement fences, WebSocket fan-out and revocation, OAuth refresh and Capture delivery. Both the enabled and default-disabled Capture configurations were exercised. Separate CLI checks initialized one administrator, rejected a second initialization, and generated a fresh recovery QR. Remote Cloudflare infrastructure, native device runtimes and a scheduled run on GitHub are outside this local acceptance.

## Following new releases

GitHub Actions checks the upstream stable release every Monday at 01:17 UTC and on manual dispatch. It reports changes relative to the verified baseline. A maintainer initiates each upgrade.

## References

- [Upstream server](https://github.com/super-productivity/super-productivity/tree/a675fd10994a5ebf259a026057a16590a153a584/packages/super-sync-server/src)
- [Shared HTTP contract](https://github.com/super-productivity/super-productivity/blob/a675fd10994a5ebf259a026057a16590a153a584/packages/shared-schema/src/supersync-http-contract.ts)
- [WebSocket routes](https://github.com/super-productivity/super-productivity/blob/a675fd10994a5ebf259a026057a16590a153a584/packages/super-sync-server/src/sync/websocket.routes.ts)
- [Client device setup](https://github.com/super-productivity/super-productivity/blob/a675fd10994a5ebf259a026057a16590a153a584/src/app/imex/sync/super-sync-connect/super-sync-connect.api.ts)
- [Account provisioning decision](../../docs/adr/0001-provision-private-sync-accounts.md)
- [Upstream tracking decision](../../docs/adr/0002-pin-the-upstream-compatibility-baseline.md)
