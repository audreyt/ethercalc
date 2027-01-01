/**
 * `/_auth/*` — passkey ceremony routes (Phase A).
 *
 * Thin glue between the browser and the singleton AuthDO: ceremony
 * bodies are forwarded verbatim (the DO validates them), and the opaque
 * session token minted on completion becomes an HttpOnly `__Host-ec_sess`
 * cookie — it never appears in a response body, so page-level XSS
 * cannot lift it.
 *
 * Excluded from the Node coverage gate like every `routes/*.ts` file
 * (workerd istanbul cannot trace Hono's bundled dispatch); behavioral
 * coverage lives in `test/routes-auth.node.test.ts`.
 */
/* istanbul ignore file */
import type { Hono } from 'hono';

import { refreshAuthSession } from '../lib/auth-session.ts';
import { bufferedResponse } from '../lib/do-dispatch.ts';
import { clientIpFromHeaders } from '../lib/rate-limit.ts';
import { flagEnabled } from '../lib/room-index-access.ts';
import { getSessionPrincipal, identityCookie } from '../lib/session-middleware.ts';
import {
  SESSION_COOKIE_NAME,
  createSessionCookie,
  parseSessionCookie,
} from '../lib/session.ts';
import type { Env, EtherCalcHonoEnv } from '../env.ts';

const AUTH_DO_HOST = 'https://auth.local';

/**
 * Auth is live only when the feature flag, the DO binding, AND the
 * WebAuthn trust anchors are all configured — a partially configured
 * deployment must look like the feature does not exist.
 */
function authEnabled(env: Env): boolean {
  return (
    flagEnabled(env.ETHERCALC_AUTH) &&
    env.AUTH !== undefined &&
    typeof env.ETHERCALC_RP_ID === 'string' &&
    env.ETHERCALC_RP_ID.length > 0 &&
    typeof env.ETHERCALC_ORIGIN === 'string' &&
    env.ETHERCALC_ORIGIN.length > 0
  );
}

/** Forward one authentication operation to the singleton AuthDO. */
async function dispatchCeremony(
  env: Env,
  path: string,
  body: string,
  clientIp: string,
): Promise<Response> {
  const namespace = env.AUTH;
  /* istanbul ignore next -- guarded by authEnabled at every callsite */
  if (!namespace) return new Response('Not Found', { status: 404 });
  const stub = namespace.get(namespace.idFromName('auth'));
  return stub.fetch(`${AUTH_DO_HOST}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-EC-Client-IP': clientIp,
    },
    body,
  }).then(bufferedResponse);
}

export function registerAuth(app: Hono<EtherCalcHonoEnv>): void {
  app.use('/_auth/*', async (c, next) => {
    if (c.req.method === 'POST' && authEnabled(c.env)) {
      if (c.req.header('Origin') !== c.env.ETHERCALC_ORIGIN) {
        return c.text('Forbidden', 403);
      }
      if (
        c.req.path !== '/_auth/logout' &&
        c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !==
          'application/json'
      ) {
        return c.text('Unsupported Media Type', 415);
      }
    }
    await next();
    c.header('Cache-Control', 'no-store');
  });
  // Ceremony initiation — the DO's JSON (options + uid) passes through
  // untouched; there is no session yet, so no cookie.
  for (const step of ['register-init', 'login-init'] as const) {
    app.post(`/_auth/${step}`, async (c) => {
      if (!authEnabled(c.env)) return c.text('Not Found', 404);
      const res = await dispatchCeremony(
        c.env,
        `/_auth/${step}`,
        await c.req.text(),
        clientIpFromHeaders(c.req.raw.headers, c.env),
      );
      return new Response(res.body, res);
    });
  }
  // Ceremony completion — on success the DO returns `{uid, session}`;
  // the token is moved into the HttpOnly cookie and only `{uid}` is
  // echoed to the page.
  for (const step of ['register-complete', 'login-complete'] as const) {
    app.post(`/_auth/${step}`, async (c) => {
      if (!authEnabled(c.env)) return c.text('Not Found', 404);
      const res = await dispatchCeremony(
        c.env,
        `/_auth/${step}`,
        await c.req.text(),
        clientIpFromHeaders(c.req.raw.headers, c.env),
      );
      if (!res.ok) return new Response(res.body, res);
      const body: unknown = await res.json();
      if (
        body === null ||
        typeof body !== 'object' ||
        !('uid' in body) ||
        typeof body.uid !== 'string' ||
        !('session' in body) ||
        typeof body.session !== 'string'
      ) {
        return c.text('Auth ceremony failed', 502);
      }
      return new Response(JSON.stringify({ uid: body.uid }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': createSessionCookie(body.session),
        },
      });
    });
  }
  // Session state probe for the client UI. Always answers — `enabled`
  // tells the client whether to render passkey affordances at all, and
  // a disabled deployment simply reports anonymous.
  app.get('/_auth/whoami', async (c) => {
    const enabled = authEnabled(c.env);
    if (!enabled) return c.json({ uid: null, enabled });
    // Renew while in use (AuthDO decides: at most daily, capped 90 days after
    // the passkey ceremony). An AuthDO that cannot refresh — e.g. an older
    // version during a gradual rollout — falls back to plain verification,
    // so a signed-in visitor is never reported as anonymous.
    const session = parseSessionCookie(identityCookie(c));
    const refreshed = session === null ? null : await refreshAuthSession(c.env, session);
    const principal = refreshed ?? (session === null ? null : await getSessionPrincipal(c));
    if (principal === null) return c.json({ uid: null, enabled });
    // Relative lifetime, immune to client clock skew: the client holds edits
    // before RoomDO starts closing this session's sockets (and dropping the
    // frame that triggered the close).
    const expiresInMs = Math.max(0, principal.exp - Date.now());
    if (refreshed?.session !== undefined) {
      c.header(
        'Set-Cookie',
        createSessionCookie(refreshed.session, Math.floor(expiresInMs / 1000)),
        { append: true },
      );
    }
    return c.json({ uid: principal.uid, enabled, expiresInMs });
  });
  // Revoke every token issued to this uid at or before the current session,
  // then clear the browser cookie. A revocation failure must not claim that
  // logout succeeded while a copied bearer token remains usable.
  app.post('/_auth/logout', async (c) => {
    if (authEnabled(c.env)) {
      const session = parseSessionCookie(c.req.header('Cookie') ?? null);
      if (session !== null) {
        try {
          const response = await dispatchCeremony(
            c.env,
            '/_auth/revoke-session',
            JSON.stringify({ session }),
            clientIpFromHeaders(c.req.raw.headers, c.env),
          );
          if (!response.ok) return c.text('Logout unavailable', 503);
        } catch {
          return c.text('Logout unavailable', 503);
        }
      }
    }
    return new Response(null, {
      status: 204,
      headers: {
        'Set-Cookie': `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      },
    });
  });
}
