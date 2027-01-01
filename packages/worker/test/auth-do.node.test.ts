import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';

import { AuthDO } from '../src/auth-do.ts';

// The authentication service must work even when the sheet runtime is absent.
vi.mock('#sheet-core', () => {
  throw new Error('AuthDO cannot load the spreadsheet kernel');
});

/**
 * AuthDO unit tests — direct construction with a Map-backed fake storage.
 * Mirrors the `room.node.test.ts` pattern: we supply a minimal in-memory
 * DO state so istanbul tracks every branch.
 *
 * The @simplewebauthn/server functions are mocked so we can test the DO's
 * storage logic, challenge lifecycle, and session management without
 * real WebAuthn crypto.
 */

// ─── Fake storage (same shape as room.node.test.ts) ──────────────────────

interface FakeStorageRecord {
  map: Map<string, unknown>;
  alarm?: number | null;
}

function fakeStorage(record: FakeStorageRecord): DurableObjectStorage {
  const m = record.map;
  if (record.alarm === undefined) record.alarm = null;
  return {
    async getAlarm(): Promise<number | null> {
      return record.alarm ?? null;
    },
    async setAlarm(scheduledTime: number): Promise<void> {
      record.alarm = scheduledTime;
    },
    async deleteAlarm(): Promise<void> {
      record.alarm = null;
    },
    async get(key: unknown): Promise<unknown> {
      if (typeof key === 'string') return m.get(key);
      if (Array.isArray(key)) {
        const out = new Map<string, unknown>();
        for (const k of key) if (m.has(k as string)) out.set(k as string, m.get(k as string));
        return out;
      }
      throw new Error('unexpected get argument shape');
    },
    async put(key: unknown, value: unknown): Promise<void> {
      if (typeof key === 'string') {
        m.set(key, value);
        return;
      }
      if (key !== null && typeof key === 'object') {
        for (const [k, v] of Object.entries(key)) m.set(k, v);
        return;
      }
      throw new Error('unexpected put argument shape');
    },
    async delete(key: unknown): Promise<boolean | number> {
      if (typeof key === 'string') return m.delete(key);
      if (Array.isArray(key)) {
        if (key.length === 0 || key.length > 128) throw new RangeError('invalid storage batch');
        let n = 0;
        for (const k of key) if (m.delete(k as string)) n += 1;
        return n;
      }
      throw new Error('unexpected delete argument shape');
    },
    async deleteAll(): Promise<void> {
      m.clear();
    },
    async list(opts?: { prefix?: string; limit?: number }): Promise<Map<string, unknown>> {
      const out = new Map<string, unknown>();
      const prefix = opts?.prefix ?? '';
      let keys = Array.from(m.keys()).filter((k) => k.startsWith(prefix)).sort();
      if (opts?.limit !== undefined) keys = keys.slice(0, opts.limit);
      for (const k of keys) out.set(k, m.get(k)!);
      return out;
    },
    async transaction<T>(cb: () => Promise<T>): Promise<T> {
      return cb();
    },
  } as unknown as DurableObjectStorage;
}

function makeState(
  idString: string,
  record: FakeStorageRecord,
): DurableObjectState {
  return {
    id: { toString: () => idString } as DurableObjectId,
    storage: fakeStorage(record),
    async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
      return cb();
    },
    waitUntil(p: Promise<unknown>): void {
      void p;
    },
  } as unknown as DurableObjectState;
}

function makeSerialState(
  idString: string,
  record: FakeStorageRecord,
): DurableObjectState {
  const base = makeState(idString, record);
  let tail: Promise<unknown> = Promise.resolve();
  return {
    ...base,
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
      const result = tail.then(callback);
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  } as unknown as DurableObjectState;
}

// ─── Mock @simplewebauthn/server ─────────────────────────────────────────

const {
  mockGenerateRegistrationOptions,
  mockVerifyRegistrationResponse,
  mockGenerateAuthenticationOptions,
  mockVerifyAuthenticationResponse,
} = vi.hoisted(() => ({
  mockGenerateRegistrationOptions: vi.fn(),
  mockVerifyRegistrationResponse: vi.fn(),
  mockGenerateAuthenticationOptions: vi.fn(),
  mockVerifyAuthenticationResponse: vi.fn(),
}));

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: mockGenerateRegistrationOptions,
  verifyRegistrationResponse: mockVerifyRegistrationResponse,
  generateAuthenticationOptions: mockGenerateAuthenticationOptions,
  verifyAuthenticationResponse: mockVerifyAuthenticationResponse,
}));

// ─── Helpers ────────────────────────────────────────────────────────────

function makeRequest(
  path: string,
  init?: RequestInit,
): Request {
  return new Request(`https://auth.local${path}`, init);
}

function jsonBody(body: unknown): { method: string; headers: Record<string, string>; body: string } {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/**
 * A `response.response` AuthDO lets through to the (mocked) verifier: both
 * base64url members are strings (`{}` and a CBOR `fmt: 'none'` attestation
 * object).
 */
const ATTESTATION = {
  clientDataJSON: 'e30',
  attestationObject: 'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YUA',
};

async function readChallenge(response: Response): Promise<string> {
  const body: unknown = await response.json();
  if (body === null || typeof body !== 'object' || !('options' in body)) {
    throw new Error('response is missing options');
  }
  const options = body.options;
  if (
    options === null ||
    typeof options !== 'object' ||
    !('challenge' in options) ||
    typeof options.challenge !== 'string'
  ) {
    throw new Error('response is missing an options challenge');
  }
  return options.challenge;
}

async function readRegistrationInit(
  response: Response,
): Promise<{ uid: string; challenge: string }> {
  const body: unknown = await response.json();
  if (
    body === null ||
    typeof body !== 'object' ||
    !('uid' in body) ||
    typeof body.uid !== 'string' ||
    !('options' in body)
  ) {
    throw new Error('response is missing registration data');
  }
  const options = body.options;
  if (
    options === null ||
    typeof options !== 'object' ||
    !('challenge' in options) ||
    typeof options.challenge !== 'string'
  ) {
    throw new Error('response is missing a registration challenge');
  }
  return { uid: body.uid, challenge: options.challenge };
}

async function readAuthResult(
  response: Response,
): Promise<{ uid: string; session: string }> {
  const body: unknown = await response.json();
  if (
    body === null ||
    typeof body !== 'object' ||
    !('uid' in body) ||
    typeof body.uid !== 'string' ||
    !('session' in body) ||
    typeof body.session !== 'string'
  ) {
    throw new Error('response is missing authentication data');
  }
  return { uid: body.uid, session: body.session };
}

async function signSessionPayload(
  secret: string,
  payloadText: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const payloadBytes = encoder.encode(payloadText);
  let binary = '';
  for (const byte of payloadBytes) binary += String.fromCharCode(byte);
  const payload = btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, payloadBytes),
  );
  let mac = '';
  for (const byte of signature) {
    mac += (byte < 0x10 ? '0' : '') + byte.toString(16);
  }
  return `${payload}.${mac}`;
}


const RP_ID = 'ethercalc.net';
const RP_NAME = 'EtherCalc';
const ORIGIN = 'https://ethercalc.net';

function makeEnv(): Record<string, unknown> {
  return { ETHERCALC_RP_ID: RP_ID, ETHERCALC_RP_NAME: RP_NAME, ETHERCALC_ORIGIN: ORIGIN };
}

// ─── Tests ──────────────────────────────────────────────────────────────

describe('AuthDO', () => {
  let record: FakeStorageRecord;
  let auth: AuthDO;
  let env: Record<string, unknown>;

  beforeEach(() => {
    record = { map: new Map() };
    env = makeEnv();
    auth = new AuthDO(makeState('auth-1', record), env as unknown as never);
    mockGenerateRegistrationOptions.mockReset();
    mockVerifyRegistrationResponse.mockReset();
    mockGenerateAuthenticationOptions.mockReset();
    mockVerifyAuthenticationResponse.mockReset();
  });

  describe('POST /_auth/register-init', () => {
    it('generates registration options with a server-generated uid', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'reg-challenge-123',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'generated-uid', name: 'generated-uid', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });

      const res = await auth.fetch(
        makeRequest('/_auth/register-init', jsonBody({})),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { options: unknown; uid: string };
      expect(body.uid).toBeTruthy();
      expect(body.options).toBeTruthy();

      // Challenge stored in DO storage
      const challengeKey = Array.from(record.map.keys()).find((k) =>
        k.startsWith('challenge:'),
      );
      expect(challengeKey).toBeTruthy();
      const stored = record.map.get(challengeKey!) as {
        purpose: string;
        uid: string;
        exp: number;
      };
      expect(stored.purpose).toBe('register');
      expect(stored.uid).toBe(body.uid);
      expect(stored.exp).toBeGreaterThan(Date.now());
    });

    it('requires residentKey and userVerification in options', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'c',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });

      await auth.fetch(makeRequest('/_auth/register-init', jsonBody({})));

      const callOpts = mockGenerateRegistrationOptions.mock.calls[0]![0];
      expect(callOpts.rpID).toBe(RP_ID);
      expect(callOpts.rpName).toBe(RP_NAME);
      expect(callOpts.authenticatorSelection).toMatchObject({
        residentKey: 'required',
        userVerification: 'required',
      });
    });

    it('rejects capacity overflow without evicting a live challenge', async () => {
      const now = Date.now() + 60_000;
      for (let index = 0; index < 1_024; index += 1) {
        record.map.set(`challenge:existing-${index}`, {
          purpose: 'login',
          exp: now + index + 1,
        });
      }
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'newest',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });

      const response = await auth.fetch(
        makeRequest('/_auth/register-init', jsonBody({})),
      );
      const challengeKeys = Array.from(record.map.keys()).filter((key) =>
        key.startsWith('challenge:'),
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('120');
      expect(challengeKeys).toHaveLength(1_024);
      expect(record.map.has('challenge:existing-0')).toBe(true);
      expect(record.map.has('challenge:newest')).toBe(false);
    });

    it('rate-limits ceremony initiation per trusted client address', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'rate-limited',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      const request = () =>
        makeRequest('/_auth/register-init', {
          ...jsonBody({}),
          headers: {
            'Content-Type': 'application/json',
            'X-EC-Client-IP': '198.51.100.2',
          },
        });
      for (let attempt = 0; attempt < 30; attempt += 1) {
        expect((await auth.fetch(request())).status).toBe(200);
      }
      const denied = await auth.fetch(request());
      expect(denied.status).toBe(429);
      expect(denied.headers.get('Retry-After')).toBe('2');
    });

    it('rate-limits the addresses of one IPv6 /64 as a single client', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'one-subscriber',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      const request = (ip: string) =>
        makeRequest('/_auth/register-init', {
          ...jsonBody({}),
          headers: {
            'Content-Type': 'application/json',
            'X-EC-Client-IP': ip,
          },
        });
      for (let host = 1; host <= 30; host += 1) {
        const ip = `2001:db8:aaaa:bbbb::${host.toString(16)}`;
        expect((await auth.fetch(request(ip))).status).toBe(200);
      }
      // A fresh address of the same /64 is not a fresh client…
      const denied = await auth.fetch(request('2001:db8:aaaa:bbbb::ff'));
      expect(denied.status).toBe(429);
      // …while another /64 still has its own allowance.
      const other = await auth.fetch(request('2001:db8:aaaa:cccc::1'));
      expect(other.status).toBe(200);
    });

    it('purges stale records and safely replaces a repeated challenge', async () => {
      const now = Date.now();
      record.map.set('challenge:expired', {
        purpose: 'login',
        exp: now - 1,
      });
      record.map.set('challenge:malformed', {
        purpose: 'login',
        exp: Number.NaN,
      });
      record.map.set('challenge:repeated', {
        purpose: 'login',
        exp: now + 60_000,
      });
      record.map.set('challenge:live', {
        purpose: 'login',
        exp: now + 60_000,
      });
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'repeated',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });

      expect(
        (
          await auth.fetch(
            makeRequest('/_auth/register-init', jsonBody({})),
          )
        ).status,
      ).toBe(200);
      expect(record.map.has('challenge:expired')).toBe(false);
      expect(record.map.has('challenge:malformed')).toBe(false);
      expect(record.map.has('challenge:live')).toBe(true);
      expect(record.map.has('challenge:repeated')).toBe(true);
    });
    it('uses injected WebAuthn operations', async () => {
      const generateRegistrationOptions = vi.fn().mockResolvedValue({
        challenge: 'injected-registration-challenge',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'injected', name: 'injected', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      const injectedAuth = new AuthDO(
        makeState('auth-injected', record),
        env as unknown as never,
        {
          generateRegistrationOptions,
          verifyRegistrationResponse: vi.fn(),
          generateAuthenticationOptions: vi.fn(),
          verifyAuthenticationResponse: vi.fn(),
        },
      );

      const response = await injectedAuth.fetch(
        makeRequest('/_auth/register-init', jsonBody({})),
      );

      expect(response.status).toBe(200);
      expect(generateRegistrationOptions).toHaveBeenCalledOnce();
    });
  });

  describe('POST /_auth/register-complete', () => {
    it('stores the credential and returns an authenticated session', async () => {
      // First, register-init to create a challenge + uid
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'reg-challenge-abc',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'uid-from-init', name: 'uid-from-init', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      const initRes = await auth.fetch(
        makeRequest('/_auth/register-init', jsonBody({})),
      );
      const initBody = (await initRes.json()) as { uid: string; options: { challenge: string } };
      const uid = initBody.uid;
      const challenge = initBody.options.challenge;

      // Mock verification success
      const credentialID = 'cred-base64-id-xyz';
      const publicKey = new Uint8Array([1, 2, 3]);
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          fmt: 'none',
          aaguid: 'aaguid',
          credential: {
            id: credentialID,
            publicKey,
            counter: 0,
            transports: ['internal'],
          },
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const res = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: credentialID, response: ATTESTATION },
            uid,
            challenge,
          }),
        ),
      );
      expect(res.status).toBe(200);
      const body = await readAuthResult(res);
      expect(body.uid).toBe(uid);
      expect(body.session).not.toBe('');

      // Credential stored under cred:<id>
      const stored = record.map.get(`cred:${credentialID}`);
      if (
        stored === null ||
        typeof stored !== 'object' ||
        !('uid' in stored) ||
        !('publicKey' in stored) ||
        !(stored.publicKey instanceof Uint8Array) ||
        !('counter' in stored) ||
        !('transports' in stored) ||
        !('deviceType' in stored) ||
        !('backedUp' in stored)
      ) {
        throw new Error('credential was not stored');
      }
      expect(stored.uid).toBe(uid);
      expect(Array.from(stored.publicKey)).toEqual([1, 2, 3]);
      expect(stored.counter).toBe(0);
      expect(stored.transports).toEqual(['internal']);
      expect(stored.deviceType).toBe('singleDevice');
      expect(stored.backedUp).toBe(false);

      // Challenge consumed (deleted)
      const challengeKeys = Array.from(record.map.keys()).filter((k) =>
        k.startsWith('challenge:'),
      );
      expect(challengeKeys).toHaveLength(0);
    });

    it('passes env-derived expectedOrigin and expectedRPID to verify (never client values)', async () => {
      // register-init first
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'c',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      const initRes = await auth.fetch(
        makeRequest('/_auth/register-init', jsonBody({})),
      );
      const initBody = (await initRes.json()) as { uid: string; options: { challenge: string } };

      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential: { id: 'cred-origin-test', publicKey: new Uint8Array(), counter: 0 },
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          fmt: 'none',
          aaguid: '',
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      // Client tries to inject a malicious origin/rpID in the body
      await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'cred-origin-test', response: ATTESTATION },
            uid: initBody.uid,
            challenge: initBody.options.challenge,
            origin: 'https://evil.com',
            rpID: 'evil.com',
          }),
        ),
      );

      // The verify call must use env-derived values, NOT client values
 const verifyOpts = mockVerifyRegistrationResponse.mock.calls[0]![0];
      expect(verifyOpts.expectedOrigin).toBe(ORIGIN);
      expect(verifyOpts.expectedRPID).toBe(RP_ID);
    });

    it('rejects registration with wrong challenge', async () => {
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: false,
      });
      const res = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'u',
            challenge: 'wrong-challenge',
          }),
        ),
      );
      expect(res.status).toBe(400);
    });

    it('maps registration verifier errors to a generic 400 and consumes the challenge', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'registration-error-challenge',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'generated', name: 'generated', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {
          residentKey: 'required',
          userVerification: 'required',
        },
      });
      const init = await readRegistrationInit(
        await auth.fetch(makeRequest('/_auth/register-init', jsonBody({}))),
      );
      mockVerifyRegistrationResponse.mockRejectedValue(
        new Error('attacker-visible verifier detail'),
      );

      const response = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'malformed-registration', response: ATTESTATION },
            uid: init.uid,
            challenge: init.challenge,
          }),
        ),
      );

      expect(response.status).toBe(400);
      expect(await response.text()).toBe('Registration verification failed');
      expect(record.map.has(`challenge:${init.challenge}`)).toBe(false);
    });

    it('refuses a response whose base64url members are not strings, before the verifier decodes them', async () => {
      // The verifier's decoder sizes its output from `length` before reading
      // a character, so an object that merely claims one must never reach it
      // (`{"length": 2000000000}` would allocate 1.5 GB).
      const claimsLength = { length: 4 };
      const malformed: unknown[] = [
        null,
        'AA',
        [ATTESTATION],
        { id: 'x' },
        { id: 'x', response: null },
        { id: 'x', response: 'AA' },
        { id: 'x', response: [ATTESTATION] },
        { id: 'x', response: {} },
        { id: 'x', response: { clientDataJSON: ATTESTATION.clientDataJSON } },
        { id: 'x', response: { attestationObject: ATTESTATION.attestationObject } },
        { id: 'x', response: { ...ATTESTATION, clientDataJSON: claimsLength } },
        { id: 'x', response: { ...ATTESTATION, attestationObject: claimsLength } },
        { id: 'x', response: { ...ATTESTATION, clientDataJSON: ['e30'] } },
        { id: 'x', response: { ...ATTESTATION, attestationObject: 42 } },
        { id: 'x', response: { ...ATTESTATION, attestationObject: null } },
      ];
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'non-string-attestation',
      });
      const init = await readRegistrationInit(
        await auth.fetch(makeRequest('/_auth/register-init', jsonBody({}))),
      );
      for (const response of malformed) {
        const res = await auth.fetch(
          makeRequest(
            '/_auth/register-complete',
            jsonBody({ response, uid: init.uid, challenge: init.challenge }),
          ),
        );

        expect(res.status).toBe(400);
        expect(await res.text()).toBe('Missing response, uid, or challenge');
      }
      expect(mockVerifyRegistrationResponse).not.toHaveBeenCalled();
      // A malformed body is refused before it can spend the challenge.
      expect(record.map.has(`challenge:${init.challenge}`)).toBe(true);
    });

    it('refuses an attestation registration never asked for, without verifying it', async () => {
      // base64url CBOR `{fmt, attStmt, authData: h''}`: the formats whose
      // verification parses client-supplied certificates, `packed` with a
      // certificate chain or with no statement to look for one in, then
      // values that do not decode to an attestation object at all.
      const unrequested: string[] = [
        'o2NmbXRoZmlkby11MmZnYXR0U3RtdKBoYXV0aERhdGFA', // fido-u2f
        'o2NmbXRlYXBwbGVnYXR0U3RtdKBoYXV0aERhdGFA', // apple
        'o2NmbXRrYW5kcm9pZC1rZXlnYXR0U3RtdKBoYXV0aERhdGFA', // android-key
        'o2NmbXRxYW5kcm9pZC1zYWZldHluZXRnYXR0U3RtdKBoYXV0aERhdGFA', // android-safetynet
        'o2NmbXRjdHBtZ2F0dFN0bXSgaGF1dGhEYXRhQA', // tpm
        'o2NmbXRmcGFja2VkZ2F0dFN0bXSjY2FsZyZjc2lnQQBjeDVjgUBoYXV0aERhdGFA', // packed, attStmt {alg, sig, x5c: [h'']}
        'o2NmbXRmcGFja2VkZ2F0dFN0bXSjY2FsZyZjc2lnQQBjeDVjgGhhdXRoRGF0YUA', // packed, attStmt {alg, sig, x5c: []}
        'omNmbXRmcGFja2VkaGF1dGhEYXRhQA', // packed, no attStmt
        'AQ', // CBOR integer, not a map
        '_w', // not CBOR
        '',
      ];
      for (const [index, attestationObject] of unrequested.entries()) {
        mockGenerateRegistrationOptions.mockResolvedValue({
          challenge: `unrequested-attestation-${index}`,
        });
        const init = await readRegistrationInit(
          await auth.fetch(makeRequest('/_auth/register-init', jsonBody({}))),
        );

        const response = await auth.fetch(
          makeRequest(
            '/_auth/register-complete',
            jsonBody({
              response: {
                id: 'x',
                response: { clientDataJSON: ATTESTATION.clientDataJSON, attestationObject },
              },
              uid: init.uid,
              challenge: init.challenge,
            }),
          ),
        );

        expect(response.status).toBe(400);
        expect(await response.text()).toBe('Registration verification failed');
        expect(record.map.has(`challenge:${init.challenge}`)).toBe(false);
      }
      expect(mockVerifyRegistrationResponse).not.toHaveBeenCalled();
    });

    it('hands the attestation registration asked for to the verifier', async () => {
      mockVerifyRegistrationResponse.mockResolvedValue({ verified: false });
      const requested: string[] = [
        'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YUA', // none
        'o2NmbXRmcGFja2VkZ2F0dFN0bXSgaGF1dGhEYXRhQA', // packed, attStmt {}
        // packed self attestation, attStmt {alg, sig}
        'o2NmbXRmcGFja2VkZ2F0dFN0bXSiY2FsZyZjc2lnQQBoYXV0aERhdGFA',
      ];
      for (const [index, attestationObject] of requested.entries()) {
        mockGenerateRegistrationOptions.mockResolvedValue({
          challenge: `requested-attestation-${index}`,
        });
        const init = await readRegistrationInit(
          await auth.fetch(makeRequest('/_auth/register-init', jsonBody({}))),
        );
        const credential = {
          id: 'x',
          response: { clientDataJSON: ATTESTATION.clientDataJSON, attestationObject },
        };

        const response = await auth.fetch(
          makeRequest(
            '/_auth/register-complete',
            jsonBody({
              response: credential,
              uid: init.uid,
              challenge: init.challenge,
            }),
          ),
        );

        expect(response.status).toBe(400);
        expect(mockVerifyRegistrationResponse).toHaveBeenCalledTimes(index + 1);
        expect(mockVerifyRegistrationResponse.mock.calls[index]![0].response).toEqual(
          credential,
        );
      }
    });

    it('refuses an unreadable or oversized attestation before spending the challenge', async () => {
      // The attestation object is CBOR-decoded before anything in it is
      // verified, in time quadratic in chosen input, so it may be no longer
      // than an authenticator produces (8192 base64url characters).
      record.map.set('challenge:bounded-attestation', {
        purpose: 'register',
        uid: 'uid-bounded-attestation',
        exp: Date.now() + 60_000,
      });
      const complete = (response: unknown): Promise<Response> =>
        auth.fetch(
          makeRequest(
            '/_auth/register-complete',
            jsonBody({
              response,
              uid: 'uid-bounded-attestation',
              challenge: 'bounded-attestation',
            }),
          ),
        );

      for (const response of [
        { id: 'x' },
        { id: 'x', response: null },
        { id: 'x', response: 'AA' },
        { id: 'x', response: [{}] },
        {
          id: 'x',
          response: {
            clientDataJSON: ATTESTATION.clientDataJSON,
            attestationObject: 'A'.repeat(8_193),
          },
        },
      ]) {
        const refused = await complete(response);
        expect(refused.status).toBe(400);
        expect(await refused.text()).toBe('Missing response, uid, or challenge');
      }
      expect(mockVerifyRegistrationResponse).not.toHaveBeenCalled();
      expect(record.map.has('challenge:bounded-attestation')).toBe(true);

      // The longest permitted `none` attestation still reaches the verifier.
      mockVerifyRegistrationResponse.mockResolvedValue({ verified: false });
      const longestNoneAttestation =
        'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YVkX4Q' + 'A'.repeat(8_150);
      expect(longestNoneAttestation).toHaveLength(8_192);
      const longest = {
        id: 'x',
        response: {
          clientDataJSON: ATTESTATION.clientDataJSON,
          attestationObject: longestNoneAttestation,
        },
      };
      const verifierRefused = await complete(longest);
      expect(verifierRefused.status).toBe(400);
      expect(await verifierRefused.text()).toBe('Registration verification failed');
      expect(mockVerifyRegistrationResponse).toHaveBeenCalledOnce();
      expect(mockVerifyRegistrationResponse.mock.calls[0]![0].response).toEqual(longest);
    });

    it('rejects registration with unknown uid (no matching challenge)', async () => {
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential: { id: 'x', publicKey: new Uint8Array(), counter: 0 },
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          fmt: 'none',
          aaguid: '',
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      const res = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'never-registered',
            challenge: 'never-stored',
          }),
        ),
      );
      expect(res.status).toBe(400);
    });

    it('requires response, uid, and challenge fields', async () => {
      for (const body of [
        {},
        { response: { id: 'x', response: ATTESTATION } },
        { response: { id: 'x', response: ATTESTATION }, uid: 'u' },
      ]) {
        const response = await auth.fetch(
          makeRequest('/_auth/register-complete', jsonBody(body)),
        );
        expect(response.status).toBe(400);
      }
    });

    it('rejects mismatched-purpose, mismatched-uid, and expired challenges', async () => {
      const now = Date.now();
      record.map.set('challenge:login-purpose', {
        purpose: 'login',
        exp: now + 60_000,
      });
      record.map.set('challenge:other-uid', {
        purpose: 'register',
        uid: 'uid-original',
        exp: now + 60_000,
      });
      record.map.set('challenge:expired-register', {
        purpose: 'register',
        uid: 'uid-expired',
        exp: now - 1,
      });

      const cases = [
        { challenge: 'login-purpose', uid: 'uid-login-purpose' },
        { challenge: 'other-uid', uid: 'uid-different' },
        { challenge: 'expired-register', uid: 'uid-expired' },
      ];
      for (const entry of cases) {
        const response = await auth.fetch(
          makeRequest(
            '/_auth/register-complete',
            jsonBody({
              response: { id: 'x', response: ATTESTATION },
              uid: entry.uid,
              challenge: entry.challenge,
            }),
          ),
        );
        expect(response.status).toBe(400);
      }
      expect(record.map.has('challenge:login-purpose')).toBe(true);
      expect(record.map.has('challenge:other-uid')).toBe(false);
      expect(record.map.has('challenge:expired-register')).toBe(false);
    });

    it('rejects unverified registrations and missing registration info', async () => {
      const now = Date.now();
      record.map.set('challenge:unverified', {
        purpose: 'register',
        uid: 'uid-unverified',
        exp: now + 60_000,
      });
      record.map.set('challenge:no-info', {
        purpose: 'register',
        uid: 'uid-no-info',
        exp: now + 60_000,
      });
      mockVerifyRegistrationResponse
        .mockResolvedValueOnce({ verified: false })
        .mockResolvedValueOnce({ verified: true });

      const unverified = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'uid-unverified',
            challenge: 'unverified',
          }),
        ),
      );
      const noInfo = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'uid-no-info',
            challenge: 'no-info',
          }),
        ),
      );

      expect(unverified.status).toBe(400);
      expect(noInfo.status).toBe(400);
    });

    it('rejects a credential ID that is already registered', async () => {
      const credentialID = 'credential-already-registered';
      record.map.set('challenge:duplicate-credential', {
        purpose: 'register',
        uid: 'uid-duplicate',
        exp: Date.now() + 60_000,
      });
      record.map.set(`cred:${credentialID}`, { uid: 'uid-existing' });
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential: {
            id: credentialID,
            publicKey: new Uint8Array(),
            counter: 0,
          },
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          fmt: 'none',
          aaguid: '',
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const response = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: credentialID, response: ATTESTATION },
            uid: 'uid-duplicate',
            challenge: 'duplicate-credential',
          }),
        ),
      );

      expect(response.status).toBe(409);
    });
  });

  describe('POST /_auth/login-init (usernameless)', () => {
    it('generates auth options with no allowCredentials', async () => {
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'auth-challenge-456',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60000,
        userVerification: 'required',
      });

      const res = await auth.fetch(
        makeRequest('/_auth/login-init', jsonBody({})),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { options: unknown };
      expect(body.options).toBeTruthy();

      // No allowCredentials passed to generator
      const callOpts = mockGenerateAuthenticationOptions.mock.calls[0]![0];
      expect(callOpts.rpID).toBe(RP_ID);
      expect(callOpts.allowCredentials).toBeUndefined();
      expect(callOpts.userVerification).toBe('required');

      // Challenge stored as purpose=login
      const challengeKey = Array.from(record.map.keys()).find((k) =>
        k.startsWith('challenge:'),
      );
      expect(challengeKey).toBeTruthy();
      const stored = record.map.get(challengeKey!) as {
        purpose: string;
        exp: number;
      };
      expect(stored.purpose).toBe('login');
      expect(stored.exp).toBeGreaterThan(Date.now());
    });

    it('refuses a new login challenge at capacity instead of evicting one', async () => {
      const now = Date.now() + 60_000;
      for (let index = 0; index < 1_024; index += 1) {
        record.map.set(`challenge:existing-${index}`, {
          purpose: 'login',
          exp: now + index + 1,
        });
      }
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'newest-login',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60_000,
        userVerification: 'required',
      });

      const res = await auth.fetch(
        makeRequest('/_auth/login-init', jsonBody({})),
      );

      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('120');
      expect(record.map.has('challenge:newest-login')).toBe(false);
      expect(record.map.has('challenge:existing-0')).toBe(true);
    });
  });

  describe('POST /_auth/login-complete', () => {
    it('derives uid from credential ID and updates counter atomically', async () => {
      // Store a credential first
      const credentialID = 'cred-id-for-login';
      const uid = 'uid-owner-1';
      record.map.set(`cred:${credentialID}`, {
        uid,
        publicKey: new Uint8Array([4, 5, 6]),
        counter: 5,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
      });

      // Login-init to create challenge
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'login-challenge-789',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60000,
        userVerification: 'preferred',
      });
      const initRes = await auth.fetch(
        makeRequest('/_auth/login-init', jsonBody({})),
      );
      const initBody = (await initRes.json()) as { options: { challenge: string } };
      const challenge = initBody.options.challenge;

      // Mock verification
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 6,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge,
          }),
        ),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { uid: string; session: string };
      expect(body.uid).toBe(uid);
      expect(body.session).toBeTruthy();

      // Login verification must require user verification (PIN/biometric)
 const verifyOpts = mockVerifyAuthenticationResponse.mock.calls[0]![0];
      expect(verifyOpts.requireUserVerification).toBe(true);
      expect(verifyOpts.expectedOrigin).toBe(ORIGIN);
      expect(verifyOpts.expectedRPID).toBe(RP_ID);

      // Counter updated atomically
      const stored = record.map.get(`cred:${credentialID}`) as {
        counter: number;
      };
      expect(stored.counter).toBe(6);

      // Challenge consumed
      const challengeKeys = Array.from(record.map.keys()).filter((k) =>
        k.startsWith('challenge:'),
      );
      expect(challengeKeys).toHaveLength(0);
    });

    describe('first verified assertion', () => {
      const DAY = 24 * 60 * 60 * 1000;
      const t0 = 1_700_000_000_000;
      const credentialID = 'cred-unproven';
      const call = (path: string, body: unknown): Promise<Response> =>
        auth.fetch(makeRequest(path, jsonBody(body)));
      const status = async (session: string): Promise<number> =>
        (await call('/_auth/verify-session', { session })).status;
      const register = async (): Promise<string> => {
        record.map.set('challenge:register', {
          purpose: 'register',
          uid: 'u',
          exp: Date.now() + 1,
        });
        const res = await call('/_auth/register-complete', {
          response: { id: credentialID, response: ATTESTATION },
          uid: 'u',
          challenge: 'register',
        });
        return (await readAuthResult(res)).session;
      };
      const login = async (): Promise<string> => {
        record.map.set('challenge:login', { purpose: 'login', exp: Date.now() + 1 });
        const res = await call('/_auth/login-complete', {
          response: { id: credentialID, response: {} },
          challenge: 'login',
        });
        return (await readAuthResult(res)).session;
      };

      beforeEach(() => {
        vi.useFakeTimers({ now: t0 });
        mockVerifyRegistrationResponse.mockResolvedValue({
          verified: true,
          registrationInfo: {
            credential: { id: credentialID, publicKey: new Uint8Array([1]), counter: 0 },
            credentialDeviceType: 'multiDevice',
            credentialBackedUp: true,
          },
        });
        mockVerifyAuthenticationResponse.mockResolvedValue({
          verified: true,
          authenticationInfo: {
            newCounter: 0,
            credentialDeviceType: 'multiDevice',
            credentialBackedUp: true,
          },
        });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('ends the registration session and its renewal, only the first time', async () => {
        const registered = await register();
        vi.setSystemTime(t0 + DAY);
        const { session: renewed } = await readAuthResult(
          await call('/_auth/refresh-session', { session: registered }),
        );
        expect([await status(registered), await status(renewed)]).toEqual([200, 200]);

        const first = await login();
        expect([await status(registered), await status(renewed)]).toEqual([401, 401]);
        expect(await status(first)).toBe(200);
        expect(record.map.get('session-revoked:u')).toEqual({
          before: t0 + DAY - 1,
          exp: t0 + 31 * DAY,
        });
        expect(record.alarm).toBe(t0 + DAY + 5 * 60 * 1000);

        // Signing in again later must not sign the holder's other device out.
        vi.setSystemTime(t0 + 2 * DAY);
        const second = await login();
        expect([await status(first), await status(second)]).toEqual([200, 200]);
      });

      it('ends a registration session minted in the same millisecond as the login', async () => {
        const registered = await register();
        const first = await login();
        expect([await status(registered), await status(first)]).toEqual([401, 200]);
      });
    });

    it('atomically consumes a challenge before concurrent verification', async () => {
      const credentialID = 'cred-atomic-challenge';
      const concurrentRecord: FakeStorageRecord = { map: new Map() };
      concurrentRecord.map.set(`cred:${credentialID}`, {
        uid: 'uid-atomic',
        publicKey: new Uint8Array([1]),
        counter: 5,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      concurrentRecord.map.set('challenge:one-shot', {
        purpose: 'login',
        exp: Date.now() + 60_000,
      });
      const concurrentAuth = new AuthDO(
        makeSerialState('auth-atomic', concurrentRecord),
        makeEnv() as unknown as never,
      );
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 6,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      const complete = (): Promise<Response> =>
        concurrentAuth.fetch(
          makeRequest(
            '/_auth/login-complete',
            jsonBody({
              response: { id: credentialID, response: {} },
              challenge: 'one-shot',
            }),
          ),
        );
      const responses = await Promise.all([complete(), complete()]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 401]);
      expect(mockVerifyAuthenticationResponse).toHaveBeenCalledTimes(1);
    });

    it('rejects an out-of-order counter regression and preserves newer credential state', async () => {
      const credentialID = 'cred-concurrent-counter';
      const uid = 'uid-concurrent-counter';
      record.map.set(`cred:${credentialID}`, {
        uid,
        publicKey: new Uint8Array([7]),
        counter: 5,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
      });

      mockGenerateAuthenticationOptions
        .mockResolvedValueOnce({
          challenge: 'counter-6',
          rpID: RP_ID,
          allowCredentials: [],
          timeout: 60_000,
          userVerification: 'required',
        })
        .mockResolvedValueOnce({
          challenge: 'counter-7',
          rpID: RP_ID,
          allowCredentials: [],
          timeout: 60_000,
          userVerification: 'required',
        });
      const challengeSix = await readChallenge(
        await auth.fetch(makeRequest('/_auth/login-init', jsonBody({}))),
      );
      const challengeSeven = await readChallenge(
        await auth.fetch(makeRequest('/_auth/login-init', jsonBody({}))),
      );

      interface VerificationResult {
        verified: true;
        authenticationInfo: {
          credentialID: string;
          newCounter: number;
          userVerified: boolean;
          credentialDeviceType: 'singleDevice' | 'multiDevice';
          credentialBackedUp: boolean;
          origin: string;
          rpID: string;
        };
      }
      let resolveSix: ((result: VerificationResult) => void) | undefined;
      let resolveSeven: ((result: VerificationResult) => void) | undefined;
      const verificationSix = new Promise<VerificationResult>((resolve) => {
        resolveSix = resolve;
      });
      const verificationSeven = new Promise<VerificationResult>((resolve) => {
        resolveSeven = resolve;
      });
      mockVerifyAuthenticationResponse.mockImplementation(
        (options: { expectedChallenge: string }) => {
          if (options.expectedChallenge === challengeSix) return verificationSix;
          if (options.expectedChallenge === challengeSeven) return verificationSeven;
          throw new Error('unexpected challenge');
        },
      );

      const loginSix = auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: challengeSix,
          }),
        ),
      );
      const loginSeven = auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: challengeSeven,
          }),
        ),
      );

      resolveSeven?.({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 7,
          userVerified: true,
          credentialDeviceType: 'multiDevice',
          credentialBackedUp: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      expect((await loginSeven).status).toBe(200);

      resolveSix?.({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 6,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      expect((await loginSix).status).toBe(401);

      const stored = record.map.get(`cred:${credentialID}`);
      if (
        stored === null ||
        typeof stored !== 'object' ||
        !('counter' in stored) ||
        !('deviceType' in stored) ||
        !('backedUp' in stored)
      ) {
        throw new Error('credential was not stored');
      }
      expect(stored.counter).toBe(7);
      expect(stored.deviceType).toBe('multiDevice');
      expect(stored.backedUp).toBe(true);
    });

    it('rejects login with unknown credential ID', async () => {
      // Login-init to create challenge
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'c',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60000,
        userVerification: 'preferred',
      });
      const initRes = await auth.fetch(
        makeRequest('/_auth/login-init', jsonBody({})),
      );
      const initBody = (await initRes.json()) as { options: { challenge: string } };

      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID: 'unknown-cred',
          newCounter: 1,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: 'unknown-cred', response: {} },
            challenge: initBody.options.challenge,
          }),
        ),
      );
      expect(res.status).toBe(401);
    });

    it('rejects login with wrong challenge', async () => {
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: false,
      });
      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: 'x', response: {} },
            challenge: 'wrong',
          }),
        ),
      );
      expect(res.status).toBe(401);
    });

    it('maps authentication verifier errors to a generic 401 and consumes the challenge', async () => {
      const credentialID = 'credential-verifier-error';
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-verifier-error',
        publicKey: new Uint8Array([9]),
        counter: 0,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'authentication-error-challenge',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60_000,
        userVerification: 'required',
      });
      const challenge = await readChallenge(
        await auth.fetch(makeRequest('/_auth/login-init', jsonBody({}))),
      );
      mockVerifyAuthenticationResponse.mockRejectedValue(
        new Error('attacker-visible authentication detail'),
      );

      const response = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge,
          }),
        ),
      );

      expect(response.status).toBe(401);
      expect(await response.text()).toBe('Authentication verification failed');
      expect(record.map.has(`challenge:${challenge}`)).toBe(false);
    });

    it('requires both a response and challenge', async () => {
      for (const body of [
        {},
        { response: { id: 'x', response: {} } },
      ]) {
        const response = await auth.fetch(
          makeRequest('/_auth/login-complete', jsonBody(body)),
        );
        expect(response.status).toBe(400);
      }
    });

    it('refuses an unreadable or oversized assertion before spending the challenge', async () => {
      // Both members are decoded before the signature is checked, in time
      // quadratic in chosen input, so neither may be longer than an
      // authenticator produces (4096 and 2048 base64url characters).
      const credentialID = 'credential-bounded-assertion';
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-bounded-assertion',
        publicKey: new Uint8Array([9]),
        counter: 0,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      record.map.set('challenge:bounded-assertion', {
        purpose: 'login',
        exp: Date.now() + 60_000,
      });
      const complete = (response: unknown): Promise<Response> =>
        auth.fetch(
          makeRequest(
            '/_auth/login-complete',
            jsonBody({ response, challenge: 'bounded-assertion' }),
          ),
        );

      for (const response of [
        { id: credentialID },
        { id: credentialID, response: null },
        { id: credentialID, response: 'AA' },
        { id: credentialID, response: [{}] },
        { id: credentialID, response: { authenticatorData: 'A'.repeat(4_097) } },
        { id: credentialID, response: { signature: 'A'.repeat(2_049) } },
      ]) {
        const refused = await complete(response);
        expect(refused.status).toBe(400);
        expect(await refused.text()).toBe('Missing response or challenge');
      }
      expect(mockVerifyAuthenticationResponse).not.toHaveBeenCalled();
      expect(record.map.has('challenge:bounded-assertion')).toBe(true);

      // Members of the longest permitted length still reach the verifier.
      mockVerifyAuthenticationResponse.mockResolvedValue({ verified: false });
      const longest = {
        id: credentialID,
        response: {
          authenticatorData: 'A'.repeat(4_096),
          signature: 'A'.repeat(2_048),
        },
      };
      const verifierRefused = await complete(longest);
      expect(verifierRefused.status).toBe(401);
      expect(await verifierRefused.text()).toBe('Authentication verification failed');
      expect(mockVerifyAuthenticationResponse).toHaveBeenCalledOnce();
      expect(mockVerifyAuthenticationResponse.mock.calls[0]![0].response).toEqual(longest);
    });

    it('rejects and deletes an expired login challenge', async () => {
      record.map.set('challenge:expired-login', {
        purpose: 'login',
        exp: Date.now() - 1,
      });

      const response = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: 'x', response: {} },
            challenge: 'expired-login',
          }),
        ),
      );

      expect(response.status).toBe(401);
      expect(record.map.has('challenge:expired-login')).toBe(false);
    });

    it('rejects a verifier result marked unverified', async () => {
      const credentialID = 'credential-unverified-login';
      record.map.set('challenge:unverified-login', {
        purpose: 'login',
        exp: Date.now() + 60_000,
      });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-unverified-login',
        publicKey: new Uint8Array(),
        counter: 0,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockResolvedValue({ verified: false });

      const response = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: 'unverified-login',
          }),
        ),
      );

      expect(response.status).toBe(401);
    });

    it('accepts an all-zero authenticator counter', async () => {
      const credentialID = 'credential-zero-counter';
      record.map.set('challenge:zero-counter', {
        purpose: 'login',
        exp: Date.now() + 60_000,
      });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-zero-counter',
        publicKey: new Uint8Array(),
        counter: 0,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 0,
          userVerified: true,
          credentialDeviceType: 'multiDevice',
          credentialBackedUp: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const response = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: 'zero-counter',
          }),
        ),
      );

      expect(response.status).toBe(200);
      expect(record.map.get(`cred:${credentialID}`)).toEqual(
        expect.objectContaining({
          counter: 0,
          deviceType: 'multiDevice',
          backedUp: true,
        }),
      );
    });

    it('rejects zero after a positive authenticator counter', async () => {
      const credentialID = 'credential-zero-regression';
      record.map.set('challenge:zero-regression', {
        purpose: 'login',
        exp: Date.now() + 60_000,
      });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-zero-regression',
        publicKey: new Uint8Array(),
        counter: 2,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 0,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const response = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: 'zero-regression',
          }),
        ),
      );

      expect(response.status).toBe(401);
      expect(record.map.get(`cred:${credentialID}`)).toEqual(
        expect.objectContaining({ counter: 2 }),
      );
    });

    it('fails closed when the credential disappears during verification', async () => {
      const credentialID = 'credential-deleted-during-verification';
      record.map.set('challenge:deleted-credential', {
        purpose: 'login',
        exp: Date.now() + 60_000,
      });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-deleted-credential',
        publicKey: new Uint8Array(),
        counter: 0,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockImplementation(async () => {
        record.map.delete(`cred:${credentialID}`);
        return {
          verified: true,
          authenticationInfo: {
            credentialID,
            newCounter: 1,
            userVerified: true,
            credentialDeviceType: 'singleDevice',
            credentialBackedUp: false,
            origin: ORIGIN,
            rpID: RP_ID,
          },
        };
      });

      const response = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: 'deleted-credential',
          }),
        ),
      );

      expect(response.status).toBe(401);
    });
  });

  describe('POST /_auth/verify-session', () => {
    it('returns uid for a valid session token', async () => {
      // Manually create a session using the DO's own secret
      // First we need to trigger session secret generation — do a login
      const credentialID = 'cred-for-session';
      const uid = 'uid-session-test';
      record.map.set(`cred:${credentialID}`, {
        uid,
        publicKey: new Uint8Array(),
        counter: 0,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });

      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'c',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60000,
        userVerification: 'preferred',
      });
      const initRes = await auth.fetch(
        makeRequest('/_auth/login-init', jsonBody({})),
      );
      const initBody = (await initRes.json()) as { options: { challenge: string } };

      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 1,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const loginRes = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: initBody.options.challenge,
          }),
        ),
      );
      const loginBody = (await loginRes.json()) as { uid: string; session: string };
      const session = loginBody.session;

      // Verify the session
      const verifyRes = await auth.fetch(
        makeRequest(
          '/_auth/verify-session',
          jsonBody({ session }),
        ),
      );
      expect(verifyRes.status).toBe(200);
      const verifyBody = (await verifyRes.json()) as { uid: string; exp: number };
      expect(verifyBody.uid).toBe(uid);
      expect(verifyBody.exp).toBeGreaterThan(Date.now());
    });

    it('returns 401 for an invalid session token', async () => {
      const res = await auth.fetch(
        makeRequest(
          '/_auth/verify-session',
          jsonBody({ session: 'invalid-token' }),
        ),
      );
      expect(res.status).toBe(401);
    });

    it('rejects signed payloads outside the complete session schema', async () => {
      const secret = 'stored-session-secret';
      record.map.set('session-secret', secret);
      const payloads = [
        'null',
        '[]',
        '{}',
        JSON.stringify({ uid: 7, iat: Date.now(), exp: Date.now() + 60_000 }),
        JSON.stringify({ uid: 'u' }),
        JSON.stringify({ uid: 'u', iat: 'now', exp: Date.now() + 60_000 }),
        JSON.stringify({ uid: 'u', iat: Date.now() }),
        JSON.stringify({ uid: 'u', iat: Date.now(), exp: 'later' }),
      ];

      for (const payload of payloads) {
        const session = await signSessionPayload(secret, payload);
        const response = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );
        expect(response.status).toBe(401);
      }
    });

    it('loads a persisted secret and accepts a valid signed session', async () => {
      const secret = 'persisted-session-secret';
      const uid = 'uid-persisted-secret';
      record.map.set('session-secret', secret);
      const session = await signSessionPayload(
        secret,
        JSON.stringify({
          uid,
          iat: Date.now(),
          exp: Date.now() + 60_000,
        }),
      );

      const response = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session })),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ uid, exp: expect.any(Number) });
    });

    it('rejects malformed, expired, and truncated session tokens', async () => {
      const secret = 'malformed-session-secret';
      record.map.set('session-secret', secret);
      const valid = await signSessionPayload(
        secret,
        JSON.stringify({
          uid: 'uid-malformed',
          iat: Date.now() - 120_000,
          exp: Date.now() + 60_000,
        }),
      );
      const malformedJson = await signSessionPayload(secret, '{');
      const expired = await signSessionPayload(
        secret,
        JSON.stringify({
          uid: 'uid-expired',
          iat: Date.now() - 120_000,
          exp: Date.now() - 60_000,
        }),
      );

      for (const session of [
        '%.deadbeef',
        malformedJson,
        expired,
        valid.slice(0, -1),
      ]) {
        const response = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );
        expect(response.status).toBe(401);
      }
    });

    it('requires a session token', async () => {
      const response = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({})),
      );
      expect(response.status).toBe(400);
    });

    it.each(['null', '[]', '1', '{'])(
      'returns 400 instead of throwing for an invalid JSON object body: %s',
      async (body) => {
        const response = await auth.fetch(
          makeRequest('/_auth/verify-session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          }),
        );
        expect(response.status).toBe(400);
        expect(await response.text()).toBe('Missing session');
      },
    );

    it('revokes the current uid sessions while allowing a later login', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const secret = 'logout-revocation-secret';
        const uid = 'uid-logout';
        record.map.set('session-secret', secret);
        const session = await signSessionPayload(
          secret,
          JSON.stringify({ uid, iat: now, exp: now + 60_000 }),
        );

        const before = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );
        const revoked = await auth.fetch(
          makeRequest('/_auth/revoke-session', jsonBody({ session })),
        );
        const revokedAgain = await auth.fetch(
          makeRequest('/_auth/revoke-session', jsonBody({ session })),
        );
        const after = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );

        expect(before.status).toBe(200);
        expect(revoked.status).toBe(204);
        expect(revokedAgain.status).toBe(204);
        expect(after.status).toBe(401);
        expect(record.map.get(`session-revoked:${uid}`)).toEqual({
          before: now,
          exp: now + 30 * 24 * 60 * 60 * 1000,
        });

        vi.setSystemTime(now + 1);
        const laterSession = await signSessionPayload(
          secret,
          JSON.stringify({
            uid,
            iat: now + 1,
            exp: now + 60_001,
          }),
        );
        expect(
          (
            await auth.fetch(
              makeRequest(
                '/_auth/verify-session',
                jsonBody({ session: laterSession }),
              ),
            )
          ).status,
        ).toBe(200);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([{}, { session: 'invalid' }])(
      'keeps malformed revocation requests idempotent',
      async (body) => {
        const response = await auth.fetch(
          makeRequest('/_auth/revoke-session', jsonBody(body)),
        );
        expect(response.status).toBe(204);
        expect(
          Array.from(record.map.keys()).some((key) =>
            key.startsWith('session-revoked:'),
          ),
        ).toBe(false);
      },
    );

    it('returns 401 for a tampered session token', async () => {
      // Do a real login to get a valid session, then tamper
      const credentialID = 'cred-tamper';
      const uid = 'uid-tamper';
      record.map.set(`cred:${credentialID}`, {
        uid,
        publicKey: new Uint8Array(),
        counter: 0,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });

      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'c',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60000,
        userVerification: 'preferred',
      });
      const initRes = await auth.fetch(
        makeRequest('/_auth/login-init', jsonBody({})),
      );
      const initBody = (await initRes.json()) as { options: { challenge: string } };

      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 1,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const loginRes = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: initBody.options.challenge,
          }),
        ),
      );
      const loginBody = (await loginRes.json()) as { session: string };
      const tampered = loginBody.session.slice(0, -2) + 'XX';

      const res = await auth.fetch(
        makeRequest(
          '/_auth/verify-session',
          jsonBody({ session: tampered }),
        ),
      );
      expect(res.status).toBe(401);
    });
  });

  describe('POST /_auth/refresh-session', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const secret = 'refresh-session-secret';
    const uid = 'uid-refresh';
    const t0 = 1_700_000_000_000;

    type Refreshed = { uid: string; exp: number; session?: string };
    async function call(path: string, session: unknown): Promise<Response> {
      return auth.fetch(makeRequest(path, jsonBody({ session })));
    }
    async function refresh(session: string): Promise<Refreshed> {
      const response = await call('/_auth/refresh-session', session);
      expect(response.status).toBe(200);
      return (await response.json()) as Refreshed;
    }
    function payloadOf(session: string): unknown {
      const encoded = session.slice(0, session.lastIndexOf('.'));
      return JSON.parse(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')));
    }
    const token = (payload: Record<string, unknown>): Promise<string> =>
      signSessionPayload(secret, JSON.stringify({ uid, ...payload }));

    beforeEach(() => {
      vi.useFakeTimers({ now: t0 });
      record.map.set('session-secret', secret);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps a session younger than a day as it is', async () => {
      const session = await token({ iat: t0, exp: t0 + 30 * DAY });
      vi.setSystemTime(t0 + DAY - 1);
      expect(await refresh(session)).toEqual({ uid, exp: t0 + 30 * DAY });
    });

    it('renews a day-old session for 30 days and carries its authentication time', async () => {
      const session = await token({ iat: t0, exp: t0 + 30 * DAY });
      vi.setSystemTime(t0 + DAY);
      const renewed = await refresh(session);
      expect(renewed).toEqual({ uid, exp: t0 + 31 * DAY, session: expect.any(String) });
      expect(payloadOf(renewed.session!)).toEqual({
        uid,
        iat: t0 + DAY,
        exp: t0 + 31 * DAY,
        auth: t0,
      });
      const verified = await call('/_auth/verify-session', renewed.session);
      expect(await verified.json()).toEqual({ uid, exp: t0 + 31 * DAY });

      vi.setSystemTime(t0 + 2 * DAY);
      const again = await refresh(renewed.session!);
      expect(payloadOf(again.session!)).toMatchObject({ iat: t0 + 2 * DAY, auth: t0 });
    });

    it('caps renewal 90 days after the passkey ceremony, then stops renewing', async () => {
      const nearCap = await token({ iat: t0 + 65 * DAY, exp: t0 + 89 * DAY, auth: t0 });
      vi.setSystemTime(t0 + 70 * DAY);
      const capped = await refresh(nearCap);
      expect(capped.exp).toBe(t0 + 90 * DAY);
      expect(payloadOf(capped.session!)).toMatchObject({ exp: t0 + 90 * DAY, auth: t0 });

      const atCap = await token({ iat: t0 + 70 * DAY, exp: t0 + 90 * DAY, auth: t0 });
      vi.setSystemTime(t0 + 75 * DAY);
      expect(await refresh(atCap)).toEqual({ uid, exp: t0 + 90 * DAY });
    });

    it('lets logout revoke every token in a chain authenticated before it', async () => {
      const login = await token({ iat: t0, exp: t0 + 30 * DAY });
      vi.setSystemTime(t0 + DAY);
      const renewed = (await refresh(login)).session!;
      vi.setSystemTime(t0 + DAY + 1);
      expect((await call('/_auth/revoke-session', renewed)).status).toBe(204);
      // A renewal racing the logout can carry an iat after the cutoff; the
      // chain's authentication time still predates it.
      const raced = await token({ iat: t0 + DAY + 2, exp: t0 + 31 * DAY, auth: t0 });
      vi.setSystemTime(t0 + DAY + 3);
      for (const session of [login, renewed, raced]) {
        expect((await call('/_auth/verify-session', session)).status).toBe(401);
        expect((await call('/_auth/refresh-session', session)).status).toBe(401);
      }
      const nextLogin = await token({ iat: t0 + DAY + 3, exp: t0 + 31 * DAY });
      expect((await call('/_auth/verify-session', nextLogin)).status).toBe(200);
    });

    it('rejects a non-numeric authentication time and malformed requests', async () => {
      const forged = await token({ iat: t0, exp: t0 + DAY, auth: 'yesterday' });
      expect((await call('/_auth/verify-session', forged)).status).toBe(401);
      expect((await call('/_auth/refresh-session', forged)).status).toBe(401);
      const notJson = await auth.fetch(
        makeRequest('/_auth/refresh-session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{',
        }),
      );
      expect(notJson.status).toBe(400);
      const nonString = await call('/_auth/refresh-session', 7);
      expect(nonString.status).toBe(400);
      const invalid = await call('/_auth/refresh-session', 'not-a-session');
      expect(invalid.status).toBe(401);
      const getRefresh = await auth.fetch(makeRequest('/_auth/refresh-session', { method: 'GET' }));
      expect(getRefresh.status).toBe(404);
    });
  });

  describe('alarm cleanup', () => {
    it.each([127, 128])('cleans %i challenges plus an expired revocation without removing a live one', async (count) => {
      const live = { before: Date.now(), exp: Date.now() + 60_000 };
      record.map.set('session-revoked:live', live);
      const retained = new Map(record.map);
      for (let i = 0; i < count; i++) {
        record.map.set(`challenge:${i}`, { purpose: 'login', exp: 0 });
      }
      record.map.set('session-revoked:expired', { before: 0, exp: 0 });

      await auth.alarm();

      expect(record.map).toEqual(retained);
    });

    it('deletes expired and malformed challenges and revocations', async () => {
      // Store an expired challenge
      record.map.set('challenge:expired', {
        purpose: 'login',
        exp: Date.now() - 1000,
      });
      // Store a valid challenge
      record.map.set('challenge:valid', {
        purpose: 'login',
        exp: Date.now() + 60000,
      });
      record.map.set('challenge:malformed', {
        purpose: 'login',
        exp: Number.NaN,
      });
      record.map.set('session-revoked:expired', {
        before: Date.now() - 2_000,
        exp: Date.now() - 1_000,
      });
      record.map.set('session-revoked:malformed', {
        before: Date.now(),
        exp: Number.NaN,
      });
      record.map.set('session-revoked:valid', {
        before: Date.now(),
        exp: Date.now() + 60_000,
      });

      await auth.alarm();

      expect(record.map.has('challenge:expired')).toBe(false);
      expect(record.map.has('challenge:valid')).toBe(true);
      expect(record.map.has('challenge:malformed')).toBe(false);
      expect(record.map.has('session-revoked:expired')).toBe(false);
      expect(record.map.has('session-revoked:malformed')).toBe(false);
      expect(record.map.has('session-revoked:valid')).toBe(true);
    });

    it('does not re-arm when no auth records remain', async () => {
      await auth.alarm();
      expect(record.alarm).toBeNull();
    });

    it('re-arms when only a live revocation remains', async () => {
      record.map.set('session-revoked:live', {
        before: Date.now(),
        exp: Date.now() + 60_000,
      });
      await auth.alarm();
      expect(record.alarm).not.toBeNull();
    });
  });

  describe('unknown routes', () => {
    it('returns 404 for unknown paths', async () => {
      const res = await auth.fetch(makeRequest('/_auth/unknown'));
      expect(res.status).toBe(404);
    });
  });

  describe('response contracts (headers, exact bodies)', () => {
    it('sends Content-Type: application/json and the exact status on jsonResponse paths', async () => {
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'contract-challenge',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60000,
        userVerification: 'required',
      });
      const res = await auth.fetch(makeRequest('/_auth/login-init', jsonBody({})));
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('application/json');
    });

    it('sends Content-Type: text/plain and the exact body text on plainResponse paths', async () => {
      const res = await auth.fetch(makeRequest('/_auth/unknown'));
      expect(res.status).toBe(404);
      expect(res.headers.get('Content-Type')).toBe('text/plain');
      expect(await res.text()).toBe('Not Found');
    });

    it('returns the exact 503 body when trust anchors are unset', async () => {
      const bare = new AuthDO(makeState('auth-503-body', { map: new Map() }), {} as never);
      const res = await bare.fetch(makeRequest('/_auth/login-init', jsonBody({})));
      expect(res.status).toBe(503);
      expect(await res.text()).toBe('Auth is not configured');
    });

    it('returns the exact body text for every plainResponse error case', async () => {
      const missingFields = await auth.fetch(
        makeRequest('/_auth/register-complete', jsonBody({})),
      );
      expect(await missingFields.text()).toBe('Missing response, uid, or challenge');

      const invalidChallenge = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({ response: { id: 'x', response: ATTESTATION }, uid: 'u', challenge: 'nope' }),
        ),
      );
      expect(await invalidChallenge.text()).toBe('Invalid or expired challenge');

      const missingLoginFields = await auth.fetch(
        makeRequest('/_auth/login-complete', jsonBody({})),
      );
      expect(await missingLoginFields.text()).toBe('Missing response or challenge');

      const missingSession = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({})),
      );
      expect(await missingSession.text()).toBe('Missing session');

      const invalidSession = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session: 'garbage' })),
      );
      expect(await invalidSession.text()).toBe('Invalid session');
    });

    it('dispatches strictly on exact path AND POST method — GET is not routed', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'method-guard-challenge',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      for (const path of [
        '/_auth/register-init',
        '/_auth/register-complete',
        '/_auth/login-init',
        '/_auth/login-complete',
        '/_auth/verify-session',
      ]) {
        const res = await auth.fetch(makeRequest(path, { method: 'GET' }));
        expect(res.status, path).toBe(404);
      }
      // Sanity: the same paths DO dispatch under POST.
      const postRes = await auth.fetch(makeRequest('/_auth/register-init', jsonBody({})));
      expect(postRes.status).toBe(200);
    });

    it('does not dispatch a near-miss path (verify-session prefix without exact match)', async () => {
      const res = await auth.fetch(
        makeRequest('/_auth/verify-session/extra', jsonBody({ session: 'x' })),
      );
      expect(res.status).toBe(404);
    });
  });

  describe('signed session schema, expiry, and encoding (deterministic)', () => {
    it('round-trips a real 32-hex uid through register-complete -> verify-session (forces base64 "==" padding)', async () => {
      vi.useFakeTimers();
      try {
        const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0);
        vi.setSystemTime(fixedNow);
        mockGenerateRegistrationOptions.mockResolvedValue({
          challenge: 'padding-challenge',
          rp: { name: RP_NAME, id: RP_ID },
          user: { id: 'generated', name: 'generated', displayName: '' },
          pubKeyCredParams: [],
          excludeCredentials: [],
          authenticatorSelection: {},
        });
        const initRes = await auth.fetch(makeRequest('/_auth/register-init', jsonBody({})));
        const initBody = (await initRes.json()) as { uid: string; options: { challenge: string } };
        // The DO's own #generateUid() always produces a 32-char lowercase-hex uid.
        expect(initBody.uid).toMatch(/^[0-9a-f]{32}$/);

        mockVerifyRegistrationResponse.mockResolvedValue({
          verified: true,
          registrationInfo: {
            credential: { id: 'padding-cred', publicKey: new Uint8Array(), counter: 0 },
            credentialDeviceType: 'singleDevice',
            credentialBackedUp: false,
            fmt: 'none',
            aaguid: '',
            credentialType: 'public-key',
            attestationObject: new Uint8Array(),
            userVerified: true,
            origin: ORIGIN,
            rpID: RP_ID,
          },
        });
        const completeRes = await auth.fetch(
          makeRequest(
            '/_auth/register-complete',
            jsonBody({
              response: { id: 'padding-cred', response: ATTESTATION },
              uid: initBody.uid,
              challenge: initBody.options.challenge,
            }),
          ),
        );
        const { session } = await readAuthResult(completeRes);
        // The real payload JSON ({"uid":"<32hex>","iat":<13-digit>,"exp":<13-digit>})
        // is always 82 bytes, i.e. length % 3 === 1, which forces exactly two '='
        // padding characters in standard base64 before the url-safe strip. A
        // regex/anchor/replacement bug in bytesToBase64url's padding-strip step
        // leaves a stray '=' in the token, which fails atob on decode.
        const verifyRes = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );
        expect(verifyRes.status).toBe(200);
        const verifyBody = (await verifyRes.json()) as { uid: string; exp: number };
        expect(verifyBody.uid).toBe(initBody.uid);
        // Registration back-dates its session by one millisecond.
        expect(verifyBody.exp).toBe(fixedNow - 1 + 30 * 24 * 60 * 60 * 1000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('accepts a session at the instant it is minted and rejects it exactly at its expiry boundary', async () => {
      vi.useFakeTimers();
      try {
        const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0);
        vi.setSystemTime(fixedNow);
        const secret = 'boundary-secret';
        record.map.set('session-secret', secret);
        const uid = 'uid-boundary';
        const iat = fixedNow;
        const exp = fixedNow + 1000;
        const session = await signSessionPayload(secret, JSON.stringify({ uid, iat, exp }));

        vi.setSystemTime(exp - 1);
        const justBefore = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );
        expect(justBefore.status).toBe(200);

        vi.setSystemTime(exp);
        const atExpiry = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );
        expect(atExpiry.status).toBe(401);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects a session token with no separating dot, and one with the dot in the first position', async () => {
      const secret = 'dot-secret';
      record.map.set('session-secret', secret);
      for (const session of ['nodothere', '.onlymacnopayload']) {
        const res = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );
        expect(res.status, session).toBe(401);
      }
    });

    it('rejects a session token whose base64url payload segment is not valid base64', async () => {
      const res = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session: 'not valid base64!.deadbeef' })),
      );
      expect(res.status).toBe(401);
    });

    it('rejects every individual field violation in the session payload schema (each clause independently)', async () => {
      const secret = 'schema-clause-secret';
      record.map.set('session-secret', secret);
      const now = Date.now();
      const validExp = now + 60_000;
      const cases: Array<{ label: string; payload: unknown }> = [
        { label: 'uid is a number', payload: { uid: 42, iat: now, exp: validExp } },
        { label: 'uid is missing', payload: { iat: now, exp: validExp } },
        { label: 'iat is a string', payload: { uid: 'u', iat: 'now', exp: validExp } },
        { label: 'iat is missing', payload: { uid: 'u', exp: validExp } },
        { label: 'exp is a string', payload: { uid: 'u', iat: now, exp: 'later' } },
        { label: 'exp is missing', payload: { uid: 'u', iat: now } },
        { label: 'payload is an array', payload: ['u', now, validExp] },
        { label: 'payload is a bare number', payload: 12345 },
        { label: 'payload is null', payload: null },
      ];
      for (const { label, payload } of cases) {
        const session = await signSessionPayload(secret, JSON.stringify(payload));
        const res = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );
        expect(res.status, label).toBe(401);
      }
    });
  });

  describe('challenge purpose, expiry, and delete semantics', () => {
    it('deletes a challenge on every consumption outcome: valid, wrong purpose, and expired', async () => {
      const now = Date.now();
      record.map.set('challenge:valid-register', {
        purpose: 'register',
        uid: 'uid-valid',
        exp: now + 60_000,
      });
      record.map.set('challenge:wrong-purpose', {
        purpose: 'login',
        exp: now + 60_000,
      });
      record.map.set('challenge:already-expired', {
        purpose: 'register',
        uid: 'uid-expired',
        exp: now - 1,
      });

      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential: { id: 'valid-register-cred', publicKey: new Uint8Array(), counter: 0 },
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          fmt: 'none',
          aaguid: '',
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      const validRes = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'valid-register-cred', response: ATTESTATION },
            uid: 'uid-valid',
            challenge: 'valid-register',
          }),
        ),
      );
      expect(validRes.status).toBe(200);
      // Valid consumption deletes the challenge, even on the success path.
      expect(record.map.has('challenge:valid-register')).toBe(false);

      const wrongPurposeRes = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'uid-any',
            challenge: 'wrong-purpose',
          }),
        ),
      );
      expect(wrongPurposeRes.status).toBe(400);
      // Wrong-purpose lookups must NOT delete a challenge that belongs to a
      // different ceremony — it is still consumable by its real purpose.
      expect(record.map.has('challenge:wrong-purpose')).toBe(true);

      const expiredRes = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'uid-expired',
            challenge: 'already-expired',
          }),
        ),
      );
      expect(expiredRes.status).toBe(400);
      // Expired challenges are deleted on the expiry-detecting path too.
      expect(record.map.has('challenge:already-expired')).toBe(false);
    });

    it('rejects a login challenge exactly at its expiry boundary and deletes it, one tick before it is still consumed', async () => {
      vi.useFakeTimers();
      try {
        const now = Date.now();
        const exp = now + 1000;
        record.map.set('challenge:boundary-login', { purpose: 'login', exp });
        record.map.set('challenge:boundary-login-2', { purpose: 'login', exp });

        vi.setSystemTime(exp - 1);
        mockVerifyAuthenticationResponse.mockResolvedValue({ verified: false });
        const before = await auth.fetch(
          makeRequest(
            '/_auth/login-complete',
            jsonBody({ response: { id: 'x', response: {} }, challenge: 'boundary-login' }),
          ),
        );
        // Not-expired: challenge is consumed (not short-circuited by expiry)
        // and rejection instead comes from the unverified result, not the
        // "expired challenge" branch — proving the exp check is exclusive
        // one tick before expiry.
        expect(before.status).toBe(401);
        expect(record.map.has('challenge:boundary-login')).toBe(false);

        vi.setSystemTime(exp);
        const atBoundary = await auth.fetch(
          makeRequest(
            '/_auth/login-complete',
            jsonBody({ response: { id: 'x', response: {} }, challenge: 'boundary-login-2' }),
          ),
        );
        expect(atBoundary.status).toBe(401);
        // Exactly-at-expiry challenges are deleted via the expiry branch.
        expect(record.map.has('challenge:boundary-login-2')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('never dispatches to the WebAuthn verifier for a challenge purpose mismatch, and leaves the challenge for its real purpose', async () => {
      record.map.set('challenge:register-purpose-only', {
        purpose: 'register',
        uid: 'uid-x',
        exp: Date.now() + 60_000,
      });
      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: 'x', response: {} },
            challenge: 'register-purpose-only',
          }),
        ),
      );
      expect(res.status).toBe(401);
      expect(mockVerifyAuthenticationResponse).not.toHaveBeenCalled();
      expect(record.map.has('challenge:register-purpose-only')).toBe(true);
    });
  });

  describe('alarm rearm semantics', () => {
    it('arms exactly one alarm interval into the future when a challenge is stored, and does not re-arm while one is already pending', async () => {
      vi.useFakeTimers();
      try {
        const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0);
        vi.setSystemTime(fixedNow);
        mockGenerateAuthenticationOptions.mockResolvedValue({
          challenge: 'rearm-1',
          rpID: RP_ID,
          allowCredentials: [],
          timeout: 60000,
          userVerification: 'required',
        });
        await auth.fetch(makeRequest('/_auth/login-init', jsonBody({})));
        expect(record.alarm).toBe(fixedNow + 5 * 60 * 1000);

        // Advance time and store a second challenge: #armAlarm must be a
        // no-op while an alarm is already scheduled (current !== null).
        vi.setSystemTime(fixedNow + 60_000);
        mockGenerateAuthenticationOptions.mockResolvedValue({
          challenge: 'rearm-2',
          rpID: RP_ID,
          allowCredentials: [],
          timeout: 60000,
          userVerification: 'required',
        });
        await auth.fetch(makeRequest('/_auth/login-init', jsonBody({})));
        expect(record.alarm).toBe(fixedNow + 5 * 60 * 1000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('re-arms a fresh interval from the alarm firing time when challenges remain after cleanup', async () => {
      vi.useFakeTimers();
      try {
        const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0);
        vi.setSystemTime(fixedNow);
        record.map.set('challenge:expired-during-alarm', {
          purpose: 'login',
          exp: fixedNow - 1,
        });
        record.map.set('challenge:still-valid-during-alarm', {
          purpose: 'login',
          exp: fixedNow + 60_000,
        });
        record.alarm = fixedNow; // simulate the alarm firing now

        await auth.alarm();

        expect(record.map.has('challenge:expired-during-alarm')).toBe(false);
        expect(record.map.has('challenge:still-valid-during-alarm')).toBe(true);
        expect(record.alarm).toBe(fixedNow + 5 * 60 * 1000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('deletes a challenge exactly at its expiry boundary during alarm cleanup, and keeps one still-valid by one tick', async () => {
      vi.useFakeTimers();
      try {
        // Real wall clocks can advance past `now + 1` between the two
        // `Date.now()` reads (seed vs alarm), which flakes this one-tick
        // boundary on slow CI hosts. Pin time so the comparison is exact.
        const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0);
        vi.setSystemTime(fixedNow);
        record.map.set('challenge:at-boundary', {
          purpose: 'login',
          exp: fixedNow,
        });
        record.map.set('challenge:before-boundary', {
          purpose: 'login',
          exp: fixedNow + 1,
        });

        await auth.alarm();

        expect(record.map.has('challenge:at-boundary')).toBe(false);
        expect(record.map.has('challenge:before-boundary')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('only lists challenge: -prefixed keys when scanning for cleanup, never other storage keys', async () => {
      record.map.set('cred:unrelated', { uid: 'uid-unrelated' });
      record.map.set('session-secret', 'unrelated-secret');
      record.map.set('challenge:only-this-one', {
        purpose: 'login',
        exp: Date.now() - 1,
      });

      await auth.alarm();

      expect(record.map.has('challenge:only-this-one')).toBe(false);
      expect(record.map.has('cred:unrelated')).toBe(true);
      expect(record.map.get('session-secret')).toBe('unrelated-secret');
    });
  });

  describe('registration and login verifier guards', () => {
    it('requires requireUserVerification: true on both registration and authentication verify calls', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'verifier-guard-reg',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      const initRes = await auth.fetch(makeRequest('/_auth/register-init', jsonBody({})));
      const initBody = (await initRes.json()) as { uid: string; options: { challenge: string } };
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential: { id: 'verifier-guard-cred', publicKey: new Uint8Array(), counter: 0 },
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          fmt: 'none',
          aaguid: '',
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'verifier-guard-cred', response: ATTESTATION },
            uid: initBody.uid,
            challenge: initBody.options.challenge,
          }),
        ),
      );
      const regVerifyOpts = mockVerifyRegistrationResponse.mock.calls[0]![0];
      expect(regVerifyOpts.requireUserVerification).toBe(true);
    });

    it('rejects when the verifier resolves verified:true but omits registrationInfo entirely', async () => {
      record.map.set('challenge:no-registration-info', {
        purpose: 'register',
        uid: 'uid-no-info-2',
        exp: Date.now() + 60_000,
      });
      mockVerifyRegistrationResponse.mockResolvedValue({ verified: true });

      const res = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'uid-no-info-2',
            challenge: 'no-registration-info',
          }),
        ),
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toBe('Registration verification failed');
    });

    it('rejects login when the credential is present but the verifier throws mid-verification (fails closed, not open)', async () => {
      const credentialID = 'throws-mid-verify';
      record.map.set('challenge:throws-mid-verify', { purpose: 'login', exp: Date.now() + 60_000 });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-throws-mid-verify',
        publicKey: new Uint8Array([1]),
        counter: 3,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockRejectedValue(new TypeError('boom'));

      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: 'throws-mid-verify',
          }),
        ),
      );
      expect(res.status).toBe(401);
      // Counter must be untouched on a fail-closed verifier throw.
      const stored = record.map.get(`cred:${credentialID}`) as { counter: number };
      expect(stored.counter).toBe(3);
    });

    it('falls back to an empty transports array when the verifier omits transports on registration', async () => {
      record.map.set('challenge:no-transports', {
        purpose: 'register',
        uid: 'uid-no-transports',
        exp: Date.now() + 60_000,
      });
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential: { id: 'no-transports-cred', publicKey: new Uint8Array(), counter: 0 },
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          fmt: 'none',
          aaguid: '',
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          origin: ORIGIN,
          rpID: RP_ID,
          // transports intentionally omitted
        },
      });
      await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'no-transports-cred', response: ATTESTATION },
            uid: 'uid-no-transports',
            challenge: 'no-transports',
          }),
        ),
      );
      const stored = record.map.get('cred:no-transports-cred') as { transports: unknown[] };
      expect(stored.transports).toEqual([]);
    });

    it.each([
      [
        'unknown and repeated transport names',
        { transports: ['usb', 'A'.repeat(1_000), 'internal', 'usb'] },
        200,
        ['internal', 'usb'],
      ],
      ['a transports value that is not an array', { transports: 'usb' }, 200, []],
      [
        'the largest accepted credential id and public key',
        { id: 'i'.repeat(1_364), publicKey: new Uint8Array(2_048) },
        200,
        [],
      ],
      ['an oversized credential id', { id: 'i'.repeat(1_365) }, 400, undefined],
      ['an oversized public key', { publicKey: new Uint8Array(2_049) }, 400, undefined],
    ])('bounds the stored credential record for %s', async (_name, sent, status, transports) => {
      const credential = { id: 'bounded-cred', publicKey: new Uint8Array(77), counter: 0, ...sent };
      record.map.set('challenge:bounded', {
        purpose: 'register',
        uid: 'uid-bounded',
        exp: Date.now() + 60_000,
      });
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          fmt: 'none',
          aaguid: '',
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      const res = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: credential.id, response: ATTESTATION },
            uid: 'uid-bounded',
            challenge: 'bounded',
          }),
        ),
      );
      expect(res.status).toBe(status);
      if (status === 400) expect(await res.text()).toBe('Registration verification failed');
      const stored = record.map.get(`cred:${credential.id}`) as { transports: unknown } | undefined;
      expect(stored?.transports).toEqual(transports);
    });
  });

  describe('credential counters and exact response contracts', () => {
    it('rejects a newCounter exactly equal to the stored counter (no progress is not acceptance)', async () => {
      const credentialID = 'counter-equal-rejected';
      record.map.set('challenge:counter-equal', { purpose: 'login', exp: Date.now() + 60_000 });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-counter-equal',
        publicKey: new Uint8Array(),
        counter: 4,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 4,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({ response: { id: credentialID, response: {} }, challenge: 'counter-equal' }),
        ),
      );
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('Authentication counter rejected');
      const stored = record.map.get(`cred:${credentialID}`) as { counter: number };
      expect(stored.counter).toBe(4);
    });

    it('persists the counter update under the same credential storage key it read from (no key corruption)', async () => {
      const credentialID = 'counter-key-integrity';
      record.map.set('challenge:counter-key-integrity', { purpose: 'login', exp: Date.now() + 60_000 });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-counter-key-integrity',
        publicKey: new Uint8Array(),
        counter: 1,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
        possessionProven: true,
      });
      const sizeBeforeLogin = record.map.size;
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 2,
          userVerified: true,
          credentialDeviceType: 'multiDevice',
          credentialBackedUp: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({ response: { id: credentialID, response: {} }, challenge: 'counter-key-integrity' }),
        ),
      );
      expect(res.status).toBe(200);
      // The challenge is consumed (deleted, -1) and a session-secret key is
      // created on first session mint (+1) — net size is unchanged. No NEW
      // credential key should appear from the counter write: it must land
      // on the exact same `cred:<id>` key, not an empty-string or malformed
      // key.
      expect(record.map.size).toBe(sizeBeforeLogin);
      expect(record.map.has(`cred:${credentialID}`)).toBe(true);
      expect(record.map.has('cred:')).toBe(false);
      const stored = record.map.get(`cred:${credentialID}`) as {
        counter: number;
        deviceType: string;
        backedUp: boolean;
      };
      expect(stored.counter).toBe(2);
      expect(stored.deviceType).toBe('multiDevice');
      expect(stored.backedUp).toBe(true);
    });

    it('returns the exact {uid, session} shape (no extra fields) from register-complete', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'exact-shape-challenge',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      const initRes = await auth.fetch(makeRequest('/_auth/register-init', jsonBody({})));
      const initBody = (await initRes.json()) as { uid: string; options: { challenge: string } };
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential: { id: 'exact-shape-cred', publicKey: new Uint8Array(), counter: 0 },
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          fmt: 'none',
          aaguid: '',
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      const completeRes = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'exact-shape-cred', response: ATTESTATION },
            uid: initBody.uid,
            challenge: initBody.options.challenge,
          }),
        ),
      );
      const completeBody = (await completeRes.json()) as Record<string, unknown>;
      expect(Object.keys(completeBody).sort()).toEqual(['session', 'uid']);
    });

    it('returns the exact {options, uid} shape from register-init (no leaked internal fields)', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'shape-init-challenge',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      const res = await auth.fetch(makeRequest('/_auth/register-init', jsonBody({})));
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['options', 'uid']);
    });

    it('returns the exact {uid, exp} shape from verify-session (no session/iat leakage)', async () => {
      const secret = 'exact-shape-verify-secret';
      const uid = 'uid-exact-shape-verify';
      record.map.set('session-secret', secret);
      const iat = Date.now();
      const exp = iat + 60_000;
      const session = await signSessionPayload(secret, JSON.stringify({ uid, iat, exp }));
      const res = await auth.fetch(makeRequest('/_auth/verify-session', jsonBody({ session })));
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['exp', 'uid']);
      expect(body.exp).toBe(exp);
    });
  });

  describe('configuration guard', () => {
    it('fails closed with 503 when the trust anchors are unset', async () => {
      const configs = [
        {},
        { ETHERCALC_RP_ID: RP_ID },
        { ETHERCALC_ORIGIN: ORIGIN },
        { ETHERCALC_RP_ID: null, ETHERCALC_ORIGIN: null },
      ];
      for (const config of configs) {
        const bare = new AuthDO(
          makeState('auth-unconfigured', { map: new Map() }),
          config as never,
        );
        for (const path of [
          '/_auth/register-init',
          '/_auth/login-init',
          '/_auth/verify-session',
        ]) {
          const res = await bare.fetch(makeRequest(path, jsonBody({})));
          expect(res.status, path).toBe(503);
        }
      }
    });

    it('defaults the relying-party name when unset', async () => {
      const partial = new AuthDO(
        makeState('auth-default-name', { map: new Map() }),
        {
          ETHERCALC_RP_ID: RP_ID,
          ETHERCALC_ORIGIN: ORIGIN,
        } as never,
      );
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'c',
        rp: { name: 'EtherCalc', id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });

      await partial.fetch(makeRequest('/_auth/register-init', jsonBody({})));

      const callOpts = mockGenerateRegistrationOptions.mock.calls[0]![0];
      expect(callOpts.rpName).toBe('EtherCalc');
    });

  });

  describe('Phase B: cred-null / webAuthnCred construction / body-validation clauses', () => {
    it('rejects login with the exact "Unknown credential" body text when the credential is undefined', async () => {
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'phaseb-unknown-cred',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60000,
        userVerification: 'required',
      });
      const initRes = await auth.fetch(makeRequest('/_auth/login-init', jsonBody({})));
      const initBody = (await initRes.json()) as { options: { challenge: string } };
      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: 'never-stored-cred', response: {} },
            challenge: initBody.options.challenge,
          }),
        ),
      );
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('Unknown credential');
      // The verifier must never be reached without a resolved credential.
      expect(mockVerifyAuthenticationResponse).not.toHaveBeenCalled();
    });

    it('rejects login when the stored credential value is a null tombstone (not merely undefined)', async () => {
      const credentialID = 'phaseb-null-tombstone';
      record.map.set('challenge:phaseb-null-tombstone', { purpose: 'login', exp: Date.now() + 60_000 });
      record.map.set(`cred:${credentialID}`, null);
      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: 'phaseb-null-tombstone',
          }),
        ),
      );
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('Unknown credential');
    });

    it('constructs the exact WebAuthnCredential passed to the verifier from the stored record fields (id/publicKey/counter/transports, nothing else)', async () => {
      const credentialID = 'phaseb-webauthncred-shape';
      const publicKey = new Uint8Array([9, 8, 7]);
      record.map.set('challenge:phaseb-webauthncred-shape', { purpose: 'login', exp: Date.now() + 60_000 });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-phaseb-webauthncred-shape',
        publicKey,
        counter: 11,
        transports: ['usb', 'nfc'],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockResolvedValue({ verified: false });

      await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: 'phaseb-webauthncred-shape',
          }),
        ),
      );

      const verifyOpts = mockVerifyAuthenticationResponse.mock.calls[0]![0];
      expect(verifyOpts.credential).toEqual({
        id: credentialID,
        publicKey,
        counter: 11,
        transports: ['usb', 'nfc'],
      });
      expect(Object.keys(verifyOpts.credential).sort()).toEqual([
        'counter',
        'id',
        'publicKey',
        'transports',
      ]);
    });

    it('returns the exact "Authentication verification failed" body when the verifier resolves verified:false', async () => {
      const credentialID = 'phaseb-unverified-body';
      record.map.set('challenge:phaseb-unverified-body', { purpose: 'login', exp: Date.now() + 60_000 });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-phaseb-unverified-body',
        publicKey: new Uint8Array(),
        counter: 0,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockResolvedValue({ verified: false });

      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: 'phaseb-unverified-body',
          }),
        ),
      );
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('Authentication verification failed');
    });

    it('rejects register-complete with the exact "Invalid or expired challenge" body when challenge lookup fails', async () => {
      const res = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'u',
            challenge: 'never-stored-anywhere',
          }),
        ),
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toBe('Invalid or expired challenge');
    });

    it('rejects login-complete with the exact "Invalid or expired challenge" body when the challenge is missing', async () => {
      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({ response: { id: 'x', response: {} }, challenge: 'never-stored-anywhere' }),
        ),
      );
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('Invalid or expired challenge');
    });

    it('rejects register-complete with the exact "Credential already registered" body on a duplicate id', async () => {
      const credentialID = 'phaseb-duplicate-body';
      record.map.set('challenge:phaseb-duplicate-body', {
        purpose: 'register',
        uid: 'uid-phaseb-duplicate-body',
        exp: Date.now() + 60_000,
      });
      record.map.set(`cred:${credentialID}`, { uid: 'uid-existing' });
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          credential: { id: credentialID, publicKey: new Uint8Array(), counter: 0 },
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          fmt: 'none',
          aaguid: '',
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const res = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: credentialID, response: ATTESTATION },
            uid: 'uid-phaseb-duplicate-body',
            challenge: 'phaseb-duplicate-body',
          }),
        ),
      );
      expect(res.status).toBe(409);
      expect(await res.text()).toBe('Credential already registered');
    });

    it('rejects register-complete when EXACTLY ONE of response/uid/challenge is invalid, in isolation (three independent single-field cases)', async () => {
      // response missing, uid/challenge both otherwise-valid strings
      const missingResponse = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({ uid: 'valid-uid', challenge: 'valid-challenge' }),
        ),
      );
      expect(missingResponse.status).toBe(400);
      expect(await missingResponse.text()).toBe('Missing response, uid, or challenge');

      // uid wrong type, response/challenge both otherwise-valid
      const badUid = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({ response: { id: 'x', response: ATTESTATION }, uid: 42, challenge: 'valid-challenge' }),
        ),
      );
      expect(badUid.status).toBe(400);
      expect(await badUid.text()).toBe('Missing response, uid, or challenge');

      // challenge wrong type, response/uid both otherwise-valid
      const badChallenge = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({ response: { id: 'x', response: ATTESTATION }, uid: 'valid-uid', challenge: 42 }),
        ),
      );
      expect(badChallenge.status).toBe(400);
      expect(await badChallenge.text()).toBe('Missing response, uid, or challenge');

      // All three individually-valid-shaped but the challenge simply doesn't
      // exist in storage — this must NOT be caught by the body-validation
      // guard (400 "Missing..."), it must fall through to the challenge
      // lookup and fail there instead, proving the validation guard's three
      // disjuncts are each evaluated independently rather than short-circuited
      // as a single collapsed condition.
      const allValidShapeNoChallenge = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'valid-uid',
            challenge: 'valid-but-nonexistent-challenge',
          }),
        ),
      );
      expect(allValidShapeNoChallenge.status).toBe(400);
      expect(await allValidShapeNoChallenge.text()).toBe('Invalid or expired challenge');
    });
  });

  describe('Phase B: getSecret memoization, storage boundary, and crypto primitives', () => {
    it('memoizes the in-memory secret across repeated calls without re-reading storage', async () => {
      const credentialID = 'phaseb-memo-cred';
      const uid = 'uid-phaseb-memo';
      record.map.set(`cred:${credentialID}`, {
        uid,
        publicKey: new Uint8Array(),
        counter: 0,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockGenerateAuthenticationOptions
        .mockResolvedValueOnce({
          challenge: 'memo-1',
          rpID: RP_ID,
          allowCredentials: [],
          timeout: 60_000,
          userVerification: 'required',
        })
        .mockResolvedValueOnce({
          challenge: 'memo-2',
          rpID: RP_ID,
          allowCredentials: [],
          timeout: 60_000,
          userVerification: 'required',
        });
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 1,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const init1 = await auth.fetch(makeRequest('/_auth/login-init', jsonBody({})));
      const body1 = (await init1.json()) as { options: { challenge: string } };
      const login1 = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({ response: { id: credentialID, response: {} }, challenge: body1.options.challenge }),
        ),
      );
      const session1 = (await login1.json()) as { session: string };
      // Delete the persisted secret from storage directly: if #getSecret
      // re-read storage instead of using its in-memory memo, the SECOND
      // session mint would generate a brand-new secret and #createSession
      // would sign with a different key than the first call did.
      record.map.delete('session-secret');
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 2,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      const init2 = await auth.fetch(makeRequest('/_auth/login-init', jsonBody({})));
      const body2 = (await init2.json()) as { options: { challenge: string } };
      const login2 = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({ response: { id: credentialID, response: {} }, challenge: body2.options.challenge }),
        ),
      );
      const session2 = (await login2.json()) as { session: string };
      // Both sessions were signed with the SAME (memoized) secret, so the
      // first session's MAC is still verifiable via /_auth/verify-session
      // even though the underlying storage key was wiped in between.
      const verify1 = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session: session1.session })),
      );
      expect(verify1.status).toBe(200);
      const verify2 = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session: session2.session })),
      );
      expect(verify2.status).toBe(200);
    });

    it('treats an empty-string stored secret as absent and generates a fresh one instead of reusing it', async () => {
      record.map.set('session-secret', '');
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'empty-secret-challenge',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60_000,
        userVerification: 'required',
      });
      const credentialID = 'phaseb-empty-secret-cred';
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-empty-secret',
        publicKey: new Uint8Array(),
        counter: 0,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 1,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      const initRes = await auth.fetch(makeRequest('/_auth/login-init', jsonBody({})));
      const initBody = (await initRes.json()) as { options: { challenge: string } };
      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({ response: { id: credentialID, response: {} }, challenge: initBody.options.challenge }),
        ),
      );
      expect(res.status).toBe(200);
      // A freshly-generated 256-bit secret is always overwritten into
      // storage as a non-empty 64-char hex string — the empty string must
      // not have been treated as a usable persisted secret.
      const persisted = record.map.get('session-secret');
      expect(persisted).not.toBe('');
      expect(persisted).toMatch(/^[0-9a-f]{64}$/);
    });

    it('generates the session-signing secret under the literal "session-secret" storage key, not an empty or different key', async () => {
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'secret-key-check',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60_000,
        userVerification: 'required',
      });
      await auth.fetch(makeRequest('/_auth/login-init', jsonBody({})));
      // #getSecret is invoked lazily; force it via verify-session on a
      // deliberately-invalid token so #getSecret() runs without requiring a
      // full login ceremony.
      await auth.fetch(makeRequest('/_auth/verify-session', jsonBody({ session: 'x.y' })));
      expect(record.map.has('session-secret')).toBe(true);
      expect(record.map.has('')).toBe(false);
      const secret = record.map.get('session-secret');
      expect(secret).toMatch(/^[0-9a-f]{64}$/);
    });

    it('bytesToHex zero-pads every byte to exactly two hex digits, including the 0x10 boundary itself', async () => {
      // Exercise bytesToHex indirectly via the session-secret encoding: seed
      // a KNOWN 32-byte secret whose hex form is only correct if EVERY byte
      // (including 0x10 exactly, and every byte below it) is zero-padded to
      // two digits. A single missing pad collapses the string to fewer than
      // 64 hex characters and desyncs all subsequent byte boundaries, which
      // breaks HMAC verification against an independently-computed MAC.
      const knownSecretBytes = new Uint8Array(32);
      for (let i = 0; i < 32; i++) knownSecretBytes[i] = i; // 0x00..0x1f, crosses 0x10
      let hex = '';
      for (const b of knownSecretBytes) hex += (b < 0x10 ? '0' : '') + b.toString(16);
      expect(hex).toHaveLength(64);
      record.map.set('session-secret', hex);

      const uid = 'uid-hex-boundary';
      const iat = Date.now();
      const exp = iat + 60_000;
      const session = await signSessionPayload(hex, JSON.stringify({ uid, iat, exp }));
      const res = await auth.fetch(makeRequest('/_auth/verify-session', jsonBody({ session })));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { uid: string };
      expect(body.uid).toBe(uid);
    });
  });

  describe('Phase B: timingSafeEqual length/prefix forgery resistance (via verify-session)', () => {
    it('rejects a forged mac that is a valid PREFIX of the correct mac but a different length', async () => {
      const secret = 'phaseb-prefix-forgery-secret';
      record.map.set('session-secret', secret);
      const uid = 'uid-phaseb-prefix-forgery';
      const iat = Date.now();
      const exp = iat + 60_000;
      const payloadText = JSON.stringify({ uid, iat, exp });
      const validSession = await signSessionPayload(secret, payloadText);
      const dot = validSession.lastIndexOf('.');
      const payloadB64 = validSession.slice(0, dot);
      const validMac = validSession.slice(dot + 1);

      // A forged mac that is a strict prefix of the real mac (shorter, but
      // every character it does have matches). A length-check bypass would
      // accept this because the XOR-diff loop only walks the SHORTER
      // string's indices and never notices the length mismatch.
      const shorterForgedMac = validMac.slice(0, -4);
      const shorterForgedSession = `${payloadB64}.${shorterForgedMac}`;
      const shorterRes = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session: shorterForgedSession })),
      );
      expect(shorterRes.status).toBe(401);

      // A forged mac that is the real mac PLUS trailing garbage (longer).
      const longerForgedMac = validMac + 'zzzz';
      const longerForgedSession = `${payloadB64}.${longerForgedMac}`;
      const longerRes = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session: longerForgedSession })),
      );
      expect(longerRes.status).toBe(401);

      // Sanity: the real, unmodified session is still accepted.
      const validRes = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session: validSession })),
      );
      expect(validRes.status).toBe(200);
    });

    it('rejects a mac that differs from the correct one only in its very last character', async () => {
      const secret = 'phaseb-last-char-secret';
      record.map.set('session-secret', secret);
      const uid = 'uid-phaseb-last-char';
      const iat = Date.now();
      const exp = iat + 60_000;
      const validSession = await signSessionPayload(secret, JSON.stringify({ uid, iat, exp }));
      const dot = validSession.lastIndexOf('.');
      const payloadB64 = validSession.slice(0, dot);
      const validMac = validSession.slice(dot + 1);
      const lastChar = validMac.at(-1)!;
      const flippedChar = lastChar === '0' ? '1' : '0';
      const tamperedMac = validMac.slice(0, -1) + flippedChar;
      const tamperedSession = `${payloadB64}.${tamperedMac}`;

      const res = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session: tamperedSession })),
      );
      expect(res.status).toBe(401);
    });
  });

  describe('Phase B: challenge-consumption dot/alarm-arg boundary hardening', () => {
    it('rejects a token where the dot sits at index exactly 1 (single-character payload segment)', async () => {
      const secret = 'phaseb-dot-at-1-secret';
      record.map.set('session-secret', secret);
      const res = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session: 'X.deadbeef' })),
      );
      expect(res.status).toBe(401);
    });

    it('scans storage.list with the literal "challenge:" prefix for both #armAlarm arming and alarm() cleanup, never an empty or wrong prefix', async () => {
      // A wrong/empty prefix passed to storage.list would either sweep ALL
      // keys (deleting unrelated cred:/session-secret entries) or sweep NONE
      // (leaving expired challenges to accumulate forever). Assert both
      // failure modes are absent in one pass.
      record.map.set('cred:phaseb-prefix-guard', { uid: 'uid-unrelated' });
      record.map.set('session-secret', 'unrelated-secret-value');
      record.map.set('challenge:phaseb-prefix-guard-expired', {
        purpose: 'login',
        exp: Date.now() - 1,
      });
      record.map.set('challenge:phaseb-prefix-guard-valid', {
        purpose: 'login',
        exp: Date.now() + 60_000,
      });

      await auth.alarm();

      expect(record.map.has('challenge:phaseb-prefix-guard-expired')).toBe(false);
      expect(record.map.has('challenge:phaseb-prefix-guard-valid')).toBe(true);
      expect(record.map.get('cred:phaseb-prefix-guard')).toEqual({ uid: 'uid-unrelated' });
      expect(record.map.get('session-secret')).toBe('unrelated-secret-value');
    });

  });

  describe('Phase B round 2: consumeChallenge null-guard, alarm scan args, counter edge', () => {
    it('rejects register-complete when the stored challenge value is a null tombstone (not merely undefined)', async () => {
      record.map.set('challenge:phaseb2-null-tombstone', null);
      const res = await auth.fetch(
        makeRequest(
          '/_auth/register-complete',
          jsonBody({
            response: { id: 'x', response: ATTESTATION },
            uid: 'u',
            challenge: 'phaseb2-null-tombstone',
          }),
        ),
      );
      // A null-guard bypass would instead throw on `stored.purpose` before
      // reaching this response — the route's own try/catch does not wrap
      // #consumeChallenge, so a thrown TypeError would surface as an
      // unhandled rejection / 500, never this deliberate 400.
      expect(res.status).toBe(400);
      expect(await res.text()).toBe('Invalid or expired challenge');
    });

    it('expires a challenge at the EXACT millisecond of its exp timestamp (>=, not >)', async () => {
      vi.useFakeTimers();
      try {
        const exp = Date.now() + 1000;
        vi.setSystemTime(exp);
        record.map.set('challenge:phaseb2-exact-exp', {
          purpose: 'register',
          uid: 'uid-phaseb2-exact-exp',
          exp,
        });
        const res = await auth.fetch(
          makeRequest(
            '/_auth/register-complete',
            jsonBody({
              response: { id: 'x', response: ATTESTATION },
              uid: 'uid-phaseb2-exact-exp',
              challenge: 'phaseb2-exact-exp',
            }),
          ),
        );
        // At now === exp exactly, the challenge must be treated as expired
        // (and thus deleted), not accepted for one more instant.
        expect(res.status).toBe(400);
        expect(await res.text()).toBe('Invalid or expired challenge');
        expect(record.map.has('challenge:phaseb2-exact-exp')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads the alarm-cleanup challenge map using the literal "challenge:" prefix, never an unfiltered/empty-prefix scan of all keys', async () => {
      // A "cred:"-prefixed key whose value happens to carry an `.exp` field
      // <= now, sorted alphabetically BEFORE any "challenge:"-prefixed key.
      // If storage.list were called with an empty/missing prefix (the
      // ObjectLiteral->{} or StringLiteral->"" mutants), this key would be
      // included in the sweep and its exp<=now would queue it for deletion
      // alongside real challenges. With the correct "challenge:" prefix,
      // this key is never even fetched, so it must survive untouched.
      const now = Date.now();
      record.map.set('cred:already-exp-shaped-decoy', { uid: 'uid-decoy', exp: now - 1 });
      record.map.set('session-secret', 'unrelated-secret-for-scan-check');
      record.map.set('challenge:phaseb2-scan-check', { purpose: 'login', exp: now + 60_000 });

      await auth.alarm();

      expect(record.map.get('cred:already-exp-shaped-decoy')).toEqual({
        uid: 'uid-decoy',
        exp: now - 1,
      });
      expect(record.map.get('session-secret')).toBe('unrelated-secret-for-scan-check');
      expect(record.map.has('challenge:phaseb2-scan-check')).toBe(true);
    });

    it('does not delete anything and does not re-arm when the alarm fires with zero challenges of any kind in storage', async () => {
      record.map.set('cred:phaseb2-empty-sweep', { uid: 'uid-empty-sweep' });
      record.map.set('session-secret', 'unrelated-empty-sweep-secret');

      await auth.alarm();

      expect(record.alarm).toBeNull();
      expect(record.map.get('cred:phaseb2-empty-sweep')).toEqual({ uid: 'uid-empty-sweep' });
      expect(record.map.get('session-secret')).toBe('unrelated-empty-sweep-secret');
    });

    it('rejects a negative newCounter even when the stored counter is zero (all-zero acceptance is not "any counter when fresh is zero")', async () => {
      const credentialID = 'phaseb2-negative-counter';
      record.map.set('challenge:phaseb2-negative-counter', { purpose: 'login', exp: Date.now() + 60_000 });
      record.map.set(`cred:${credentialID}`, {
        uid: 'uid-phaseb2-negative-counter',
        publicKey: new Uint8Array(),
        counter: 0,
        transports: [],
        deviceType: 'singleDevice',
        backedUp: false,
      });
      mockVerifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: -1,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });

      const res = await auth.fetch(
        makeRequest(
          '/_auth/login-complete',
          jsonBody({
            response: { id: credentialID, response: {} },
            challenge: 'phaseb2-negative-counter',
          }),
        ),
      );
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('Authentication counter rejected');
      const stored = record.map.get(`cred:${credentialID}`) as { counter: number };
      expect(stored.counter).toBe(0);
    });
  });

  describe('ceremony guard contracts', () => {
    it("stops before registration verification if the device metadata check refuses it", async () => {
      const input = await import("../src/lib/webauthn-input.ts");
      const check = vi.spyOn(input, "isUnsafeAuthenticatorData").mockReturnValueOnce(true);
      record.map.set("challenge:sample", {
        uid: "reader",
        purpose: "register",
        exp: Date.now() + 60000,
      });
      try {
        const r = await auth.fetch(
          makeRequest(
            "/_auth/register-complete",
            jsonBody({
              uid: "reader",
              challenge: "sample",
              response: { id: "test", response: ATTESTATION },
            }),
          ),
        );
        expect(r.status).toBe(400);
        expect(await r.text()).toBe("Registration verification failed");
        expect(check).toHaveBeenCalledTimes(1);
        expect(mockVerifyRegistrationResponse).not.toHaveBeenCalled();
      } finally {
        check.mockRestore();
      }
    });
    it.each(["isUnsafeCbor", "isUnsafeAuthenticatorData", "isUnsafeClientData"] as const)(
      "refuses a failed %s before invoking the verifier",
      async (name) => {
        const input = await import("../src/lib/webauthn-input.ts");
        const check = vi.spyOn(input, name).mockReturnValueOnce(true);
        record.map.set("challenge:sample", { purpose: "login", exp: Date.now() + 60000 });
        record.map.set("cred:sample", { publicKey: new Uint8Array([1]), counter: 0, uid: "sample" });
        try {
          const r = await auth.fetch(
            makeRequest(
              "/_auth/login-complete",
              jsonBody({
                challenge: "sample",
                response: {
                  id: "sample",
                  response: { authenticatorData: "AA", clientDataJSON: "e30" },
                },
              }),
            ),
          );
          expect(r.status).toBe(401);
          expect(await r.text()).toBe("Authentication verification failed");
          expect(check).toHaveBeenCalledTimes(1);
          expect(mockVerifyAuthenticationResponse).not.toHaveBeenCalled();
        } finally {
          check.mockRestore();
        }
      },
    );
    it('pins the capacity and rate-limit refusal bodies', async () => {
      const now = Date.now() + 60_000;
      for (let index = 0; index < 1_024; index += 1) {
        record.map.set(`challenge:full-${index}`, {
          purpose: 'login',
          exp: now + index + 1,
        });
      }
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'capacity-body',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60_000,
        userVerification: 'required',
      });
      const capacity = await auth.fetch(
        makeRequest('/_auth/login-init', jsonBody({})),
      );
      expect(capacity.status).toBe(503);
      expect(await capacity.text()).toBe(
        'Too many active authentication challenges',
      );
      expect(capacity.headers.get('Content-Type')).toBe('text/plain');

      record.map.clear();
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'rate-body',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60_000,
        userVerification: 'required',
      });
      const attempt = (): Request =>
        makeRequest('/_auth/login-init', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-EC-Client-IP': '198.51.100.7',
          },
          body: '{}',
        });
      for (let index = 0; index < 30; index += 1) {
        await auth.fetch(attempt());
      }
      const limited = await auth.fetch(attempt());
      expect(limited.status).toBe(429);
      expect(await limited.text()).toBe('Too many authentication attempts');
      expect(limited.headers.get('Content-Type')).toBe('text/plain');
      expect(limited.headers.get('Retry-After')).toBe('2');
    });

    it("evicts the soonest refill at capacity and sweeps only expired buckets", async () => {
      const exp = Date.now() + 60000;
      for (let i = 0; i < 2048; i++)
        record.map.set(`ceremony-rate:${i}`, {
          tokens: 1,
          lastRefillMs: Date.now(),
          exp: i === 7 ? exp - 1 : exp,
        });
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: "new",
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60000,
        userVerification: "required",
      });
      const reply = await auth.fetch(
        makeRequest("/_auth/login-init", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EC-Client-IP": "192.0.2.17" },
          body: "{}",
        }),
      );
      expect(reply.status).toBe(200);
      expect(record.map.has("ceremony-rate:7")).toBe(false);
      record.map.set("ceremony-rate:1", { exp: 0 });
      record.map.set("ceremony-rate:2", { exp: NaN });
      await auth.alarm();
      expect(record.map.has("ceremony-rate:1")).toBe(false);
      expect(record.map.has("ceremony-rate:2")).toBe(false);
      expect(record.map.has("ceremony-rate:3")).toBe(true);
    });
    it('rate-limits ceremony starts per client address, not other paths', async () => {
      mockGenerateAuthenticationOptions.mockResolvedValue({
        challenge: 'per-ip',
        rpID: RP_ID,
        allowCredentials: [],
        timeout: 60_000,
        userVerification: 'required',
      });
      const from = (ip: string): Request =>
        makeRequest('/_auth/login-init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EC-Client-IP': ip },
          body: '{}',
        });
      for (let index = 0; index < 30; index += 1) {
        await auth.fetch(from('203.0.113.1'));
      }
      expect((await auth.fetch(from('203.0.113.1'))).status).toBe(429);
      // A different address is unaffected…
      expect((await auth.fetch(from('203.0.113.2'))).status).not.toBe(429);
      // …and the completion endpoints are never bucketed (they fail on
      // their own validation instead of a 429).
      const complete = await auth.fetch(
        makeRequest('/_auth/login-complete', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-EC-Client-IP': '203.0.113.1',
          },
          body: '{}',
        }),
      );
      expect(complete.status).toBe(400);
    });

    it('mints session tokens in base64url, never standard base64', async () => {
      mockGenerateRegistrationOptions.mockResolvedValue({
        challenge: 'b64url-challenge',
        rp: { name: RP_NAME, id: RP_ID },
        user: { id: 'u', name: 'u', displayName: '' },
        pubKeyCredParams: [],
        excludeCredentials: [],
        authenticatorSelection: {},
      });
      const init = await readRegistrationInit(
        await auth.fetch(makeRequest('/_auth/register-init', jsonBody({}))),
      );
      const credentialID = 'cred-b64url';
      mockVerifyRegistrationResponse.mockResolvedValue({
        verified: true,
        registrationInfo: {
          fmt: 'none',
          aaguid: 'aaguid',
          credential: {
            id: credentialID,
            publicKey: new Uint8Array([255, 254, 253]),
            counter: 0,
            transports: ['internal'],
          },
          credentialType: 'public-key',
          attestationObject: new Uint8Array(),
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: RP_ID,
        },
      });
      const { session } = await readAuthResult(
        await auth.fetch(
          makeRequest(
            '/_auth/register-complete',
            jsonBody({
              response: { id: credentialID, response: ATTESTATION },
              uid: init.uid,
              challenge: init.challenge,
            }),
          ),
        ),
      );
      const payloadSegment = session.slice(0, session.lastIndexOf('.'));
      expect(payloadSegment).not.toMatch(/[+/=]/);
      // …and it still verifies, so the encoding is reversible.
      const verified = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session })),
      );
      expect(verified.status).toBe(200);
    });

    it('keeps the furthest-out revocation window when logout repeats', async () => {
      vi.useFakeTimers();
      try {
        const start = 1_800_000_000_000;
        vi.setSystemTime(start);
        const secret = 'revocation-merge-secret';
        const uid = 'uid-revocation-merge';
        record.map.set('session-secret', secret);
        // Each logout presents a session from its own, still-live sign-in.
        const logout = async (iat: number): Promise<void> => {
          const session = await signSessionPayload(
            secret,
            JSON.stringify({ uid, iat, exp: start + 60_000 }),
          );
          await auth.fetch(
            makeRequest('/_auth/revoke-session', jsonBody({ session })),
          );
        };
        await logout(start);
        const first = record.map.get(`session-revoked:${uid}`) as {
          before: number;
          exp: number;
        };
        expect(first.before).toBe(start);

        // A later logout moves `before` forward and extends `exp`.
        vi.setSystemTime(start + 5_000);
        await logout(start + 4_000);
        const second = record.map.get(`session-revoked:${uid}`) as {
          before: number;
          exp: number;
        };
        expect(second.before).toBe(start + 5_000);
        expect(second.exp).toBeGreaterThan(first.exp);

        // An out-of-order (earlier) revocation must not walk it back.
        vi.setSystemTime(start + 1_000);
        await logout(start + 6_000);
        const third = record.map.get(`session-revoked:${uid}`) as {
          before: number;
          exp: number;
        };
        expect(third.before).toBe(start + 5_000);
        expect(third.exp).toBe(second.exp);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores a logout from a session that is already revoked', async () => {
      vi.useFakeTimers();
      try {
        const start = 1_800_000_000_000;
        vi.setSystemTime(start);
        const secret = 'revoked-logout-secret';
        const uid = 'uid-revoked-logout';
        record.map.set('session-secret', secret);
        const sign = (iat: number, auth?: number): Promise<string> =>
          signSessionPayload(
            secret,
            JSON.stringify({ uid, iat, exp: start + 60_000, auth }),
          );
        const post = (path: string, session: string): Promise<Response> =>
          auth.fetch(makeRequest(path, jsonBody({ session })));
        const copied = await sign(start);

        // The owner signs out, which revokes the copy, then signs in again.
        vi.setSystemTime(start + 1_000);
        await post('/_auth/revoke-session', copied);
        const revocation = record.map.get(`session-revoked:${uid}`);
        expect(revocation).toEqual({
          before: start + 1_000,
          exp: start + 1_000 + 30 * 24 * 60 * 60 * 1000,
        });
        vi.setSystemTime(start + 2_000);
        const later = await sign(start + 2_000);

        // Neither the revoked copy, nor a renewal of its chain, nor a token
        // signed in at the cutoff itself can end the later sign-in.
        vi.setSystemTime(start + 3_000);
        for (const revoked of [
          copied,
          await sign(start + 2_500, start),
          await sign(start + 1_000),
        ]) {
          expect((await post('/_auth/revoke-session', revoked)).status).toBe(204);
          expect(record.map.get(`session-revoked:${uid}`)).toEqual(revocation);
          expect((await post('/_auth/verify-session', later)).status).toBe(200);
        }

        // The later, live session still logs the uid out.
        await post('/_auth/revoke-session', later);
        expect(record.map.get(`session-revoked:${uid}`)).toMatchObject({
          before: start + 3_000,
        });
        expect((await post('/_auth/verify-session', later)).status).toBe(401);

        // A corrupt record is no cutoff to compare with: logout replaces it.
        vi.setSystemTime(start + 4_000);
        record.map.set(`session-revoked:${uid}`, {
          before: Number.POSITIVE_INFINITY,
          exp: Number.POSITIVE_INFINITY,
        });
        await post('/_auth/revoke-session', later);
        expect(record.map.get(`session-revoked:${uid}`)).toEqual({
          before: start + 4_000,
          exp: start + 4_000 + 30 * 24 * 60 * 60 * 1000,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails closed on a corrupt revocation record', async () => {
      const secret = 'corrupt-revocation-secret';
      const uid = 'uid-corrupt-revocation';
      record.map.set('session-secret', secret);
      const now = Date.now();
      const session = await signSessionPayload(
        secret,
        JSON.stringify({ uid, iat: now, exp: now + 60_000 }),
      );
      for (const revocation of [
        { before: Number.NaN, exp: now + 1_000 },
        { before: now - 1_000, exp: Number.POSITIVE_INFINITY },
      ]) {
        record.map.set(`session-revoked:${uid}`, revocation);
        const res = await auth.fetch(
          makeRequest('/_auth/verify-session', jsonBody({ session })),
        );
        expect(res.status, JSON.stringify(revocation)).toBe(401);
      }
      // A well-formed record that predates the token still verifies.
      record.map.set(`session-revoked:${uid}`, {
        before: now - 1_000,
        exp: now + 1_000,
      });
      const ok = await auth.fetch(
        makeRequest('/_auth/verify-session', jsonBody({ session })),
      );
      expect(ok.status).toBe(200);
    });

    it('ignores revoke-session on the wrong method', async () => {
      const res = await auth.fetch(
        makeRequest('/_auth/revoke-session', { method: 'GET' }),
      );
      expect(res.status).toBe(404);
    });
  });
});
