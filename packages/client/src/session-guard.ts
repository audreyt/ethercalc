/**
 * Session guard — keeps sheet edits from being lost silently when the
 * WebSocket can no longer deliver them.
 *
 * The RoomDO closes a signed-in socket with 1008 "Session expired" or
 * "Session invalid" and discards the frame that triggered the check, and
 * the server never acknowledges `execute` back to its sender. Without a
 * guard the adapter kept retrying a socket the server refuses, queued every
 * later edit in memory, and showed nothing, so a reload lost all of them.
 *
 * The guard therefore:
 *   1. Reads the session's remaining lifetime from `/_auth/whoami` and holds
 *      outbound frames shortly before it ends, asking the user to sign in
 *      again; a successful sign-in reconnects and flushes the held edits.
 *   2. Treats a session close as signed-out (the backstop for revocation or
 *      a missed deadline) and says the most recent edit may be gone.
 *   3. Surfaces a lost connection and a reconnect give-up, and lets the page
 *      warn before unload while edits are still queued.
 *   4. Reports an edit that was too large to send. The grid has applied it
 *      and the server never will, so both the notice and the unload warning
 *      last until the page is reloaded.
 *   5. Tells the user when the server, too busy to authorize an edit, threw
 *      it away, and keeps telling them until they dismiss the notice: the
 *      edit does not come back with the reconnect.
 *
 * DOM-free: `boot.ts` supplies whoami/sign-in/timers and renders the view.
 */
import type { WhoamiState } from './passkey/logic.ts';
import type { WsAdapter, WsStatus } from './ws-adapter.ts';

/** Hold edits this long before the session ends. */
export const EXPIRY_LEAD_MS = 2 * 60 * 1000;
/** After the deadline, wait this long before retrying without the old session. */
export const EXPIRY_GRACE_MS = 5 * 1000;
/** Re-check whoami at least this often (also keeps setTimeout in range). */
export const MAX_CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** Retry a whoami that failed before any session lifetime was known. */
export const WHOAMI_RETRY_MS = 5 * 60 * 1000;
/** Reconnect attempt (500 ms apart) at which a dropped connection is shown. */
export const RECONNECTING_NOTICE_ATTEMPT = 3;
/**
 * A socket keeps the session it was admitted with, while whoami renews the
 * cookie at most daily. Rolling the socket this often keeps its session
 * within about a day of the cookie's, so it never ends before the hold.
 */
export const SOCKET_ROLL_MS = 24 * 60 * 60 * 1000;

const SESSION_CLOSE_CODE = 1008;
const SESSION_CLOSE_REASON = /^Session (?:expired|invalid)$/;

export type SessionGuardView =
  | {
      readonly kind: 'sign-in';
      readonly reason: 'expiring' | 'signed-out';
      readonly signInFailed: boolean;
    }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'unsaved' }
  | { readonly kind: 'reconnecting' }
  | { readonly kind: 'edit-too-large' };

export interface SessionGuardHost {
  readonly whoami: () => Promise<WhoamiState>;
  readonly signIn: () => Promise<unknown>;
  readonly setTimeout: (fn: () => void, ms: number) => number;
  readonly clearTimeout: (id: number) => void;
  readonly now: () => number;
  readonly render: (view: SessionGuardView | null) => void;
}

export interface SessionGuard {
  onStatus(status: WsStatus): void;
  /** Re-read the session lifetime and (re)schedule the expiry hold. */
  refresh(): Promise<void>;
  /** Passkey sign-in from the banner; reconnects and flushes on success. */
  signIn(): Promise<void>;
  retry(): void;
  dismiss(): void;
  /** True while this tab displays edits the server may not hold. */
  shouldWarnOnUnload(): boolean;
}

export type SessionGuardAdapter = Pick<WsAdapter, 'hold' | 'reconnectNow' | 'queuedEditCount'>;

export function createSessionGuard(
  adapter: SessionGuardAdapter,
  host: SessionGuardHost,
): SessionGuard {
  let signInReason: 'expiring' | 'signed-out' | null = null;
  let signInFailed = false;
  let unreachable = false;
  let unsaved = false;
  let reconnecting = false;
  let editTooLarge = false;
  let timer: number | null = null;
  // When the session ends, on the client clock, per the last whoami that
  // reported it. A failed whoami keeps it, so monitoring and the hold
  // continue through an outage; only a definitive sign-out clears it.
  let deadline: number | null = null;
  let openedAt: number | null = null;

  function render(): void {
    if (signInReason !== null) {
      host.render({ kind: 'sign-in', reason: signInReason, signInFailed });
    } else if (unreachable) {
      host.render({ kind: 'unreachable' });
    } else if (unsaved) {
      host.render({ kind: 'unsaved' });
    } else if (reconnecting) {
      host.render({ kind: 'reconnecting' });
    } else if (editTooLarge) {
      host.render({ kind: 'edit-too-large' });
    } else {
      host.render(null);
    }
  }

  function clearTimer(): void {
    if (timer === null) return;
    host.clearTimeout(timer);
    timer = null;
  }

  function holdForSignIn(expiresInMs: number): void {
    adapter.hold();
    signInReason ??= 'expiring';
    render();
    // Once the old session is certainly over, retry without it: a public
    // room accepts the anonymous socket and flushes the held edits, while a
    // private room keeps refusing and the sign-in prompt stays up.
    timer = host.setTimeout(() => {
      timer = null;
      adapter.reconnectNow();
    }, expiresInMs + EXPIRY_GRACE_MS);
  }

  async function refresh(): Promise<void> {
    const state = await host.whoami();
    clearTimer();
    const now = host.now();
    if (state.uid !== null && state.expiresInMs !== undefined) {
      deadline = now + state.expiresInMs;
    } else if (state.unavailable !== true && state.uid === null) {
      deadline = null;
    }
    // A deadline already behind us is a session that has ended: its sockets
    // are closed (1008) or held behind the sign-in prompt, so holding again on
    // stale information would only loop.
    if (deadline !== null && now > deadline) deadline = null;
    if (deadline !== null) {
      schedule(now, deadline);
    } else if (state.unavailable === true) {
      timer = host.setTimeout(() => {
        timer = null;
        void refresh();
      }, WHOAMI_RETRY_MS);
    }
  }

  function schedule(now: number, ends: number): void {
    const untilHold = ends - EXPIRY_LEAD_MS - now;
    if (untilHold <= 0) {
      holdForSignIn(Math.max(0, ends - now));
      return;
    }
    if (openedAt !== null && now - openedAt >= SOCKET_ROLL_MS) {
      openedAt = null;
      adapter.reconnectNow();
    }
    // Wake no later than the socket's roll time, not just the hourly check.
    const untilRoll = openedAt === null ? Infinity : openedAt + SOCKET_ROLL_MS - now;
    timer = host.setTimeout(() => {
      timer = null;
      void refresh();
    }, Math.min(untilHold, MAX_CHECK_INTERVAL_MS, untilRoll));
  }

  function onStatus(status: WsStatus): void {
    switch (status.type) {
      case 'open':
        openedAt = host.now();
        signInReason = null;
        signInFailed = false;
        unreachable = false;
        reconnecting = false;
        // The post-expiry reconnect left nothing scheduled: learn what this
        // connection is (signed in again, or anonymous on a public sheet).
        if (timer === null && deadline !== null) void refresh();
        break;
      case 'close':
        if (status.code !== SESSION_CLOSE_CODE || !SESSION_CLOSE_REASON.test(status.reason ?? '')) {
          return;
        }
        signInReason = 'signed-out';
        break;
      case 'edit_refused':
        unsaved = true;
        break;
      case 'reconnecting':
        if (status.attempt < RECONNECTING_NOTICE_ATTEMPT) return;
        reconnecting = true;
        break;
      case 'reconnect_failed':
        unreachable = true;
        break;
      case 'edit_too_large':
        editTooLarge = true;
        break;
      case 'error':
        return;
    }
    render();
  }

  async function signIn(): Promise<void> {
    try {
      await host.signIn();
    } catch {
      signInFailed = true;
      render();
      return;
    }
    signInFailed = false;
    adapter.reconnectNow();
    await refresh();
  }

  function retry(): void {
    unreachable = false;
    reconnecting = false;
    render();
    adapter.reconnectNow();
  }

  function dismiss(): void {
    unsaved = false;
    render();
  }

  return {
    onStatus,
    refresh,
    signIn,
    retry,
    dismiss,
    shouldWarnOnUnload: () => editTooLarge || unsaved || adapter.queuedEditCount > 0,
  };
}

export function describeSessionGuardView(view: SessionGuardView): {
  readonly message: string;
  readonly action: { readonly kind: 'sign-in' | 'retry' | 'dismiss'; readonly label: string } | null;
} {
  switch (view.kind) {
    case 'sign-in': {
      const base =
        view.reason === 'expiring'
          ? 'Your EtherCalc sign-in is about to expire. New changes are held in this tab until you sign in again.'
          : "You've been signed out, so changes are not being saved. Sign in again to save them, then check your most recent edit.";
      return {
        message: view.signInFailed ? `${base} Sign-in didn't complete; please try again.` : base,
        action: { kind: 'sign-in', label: 'Sign in again' },
      };
    }
    case 'unreachable':
      return {
        message: "Can't reach the EtherCalc server. Your changes are held in this tab; keep it open.",
        action: { kind: 'retry', label: 'Retry' },
      };
    case 'unsaved':
      return {
        message:
          'The server was busy and may not have saved some of your edits. Open this sheet in a new tab to check, and continue there.',
        action: { kind: 'dismiss', label: 'Dismiss' },
      };
    case 'reconnecting':
      return {
        message: "Connection lost. Reconnecting; your changes are held in this tab until it's back.",
        action: null,
      };
    case 'edit-too-large':
      return {
        message:
          'One of your changes was too large to save, so this tab is now out of step with the saved sheet. Copy what you need, then reload the page before making more edits.',
        action: null,
      };
  }
}
