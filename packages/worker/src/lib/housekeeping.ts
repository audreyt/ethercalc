/**
 * One queue for the housekeeping alarms of all rooms, used where a single
 * workerd process serves every room (`lib/live-rooms.ts`).
 *
 * workerd starts every overdue alarm at the same time and has opened all
 * of their objects before the first handler runs. After a stall or an
 * outage every room that fell due would therefore be awake at once, past
 * any budget, and a process that dies of it finds the same alarms waiting
 * on the next boot. So a room sets no alarm of its own there. It registers
 * with this queue, kept in one RoomDO under a name that no room can have,
 * whose single alarm visits the rooms that are due a few at a time.
 *
 * A visit does not go through the live-room budget, so that filling the
 * budget cannot hold expiry back. That stays cheap because a room woken
 * only for its visit unloads right after it, not ten idle seconds later.
 *
 * Storage keys:
 *   - `due:<padSeq(at)>:<id>` — the room's object id, earliest first
 *   - `room:<id>` — present while the room has an entry
 */
import { padSeq } from '@ethercalc/shared/storage-keys';

import { lendRoom, liveRoomLimit, noteRoomAwake } from './live-rooms.ts';
import type { Env } from '../env.ts';

/**
 * Cadence (ms) at which the housekeeping alarm re-fires while a room stays
 * active. One hour keeps chat-trim/TTL checks cheap without a tight loop.
 */
export const ALARM_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Rooms visited per batch. A batch can still be unloading when the next
 * one opens, which makes about 50 descriptors: inside the tenth of the
 * usual 1024 that the live-room budget does not claim.
 */
export const HOUSEKEEPING_BATCH = 8;

/** Not a room: `encodeRoom` escapes the space in every client-chosen name. */
const QUEUE_NAME = 'housekeeping queue';

const DUE_PREFIX = 'due:';
const dueKey = (at: number, id: string): string => `${DUE_PREFIX}${padSeq(at)}:${id}`;
const roomKey = (id: string): string => `room:${id}`;

/** True where rooms register with the queue instead of setting an alarm. */
export function queuesHousekeeping(env: Env): boolean {
  return liveRoomLimit(env) !== null;
}

export function isHousekeepingQueue(env: Env, id: DurableObjectId): boolean {
  return queuesHousekeeping(env) && env.ROOM.idFromName(QUEUE_NAME).toString() === id.toString();
}

/** Ask for a visit to room `id` within `ALARM_INTERVAL_MS`. Never refused. */
export async function queueHousekeeping(env: Env, id: DurableObjectId): Promise<void> {
  const queue = env.ROOM.get(env.ROOM.idFromName(QUEUE_NAME));
  await queue.fetch('https://do.local/_do/housekeeping-queue', {
    method: 'POST',
    body: id.toString(),
  });
}

export class HousekeepingQueue {
  readonly #storage: DurableObjectStorage;
  readonly #env: Env;
  /** Rooms of the running batch that have not registered again. */
  readonly #visiting = new Set<string>();

  constructor(storage: DurableObjectStorage, env: Env) {
    this.#storage = storage;
    this.#env = env;
  }

  async add(id: string): Promise<void> {
    this.#visiting.delete(id);
    const at = Date.now() + ALARM_INTERVAL_MS;
    if ((await this.#storage.get(roomKey(id))) === undefined) {
      await this.#storage.put<unknown>({ [dueKey(at, id)]: id, [roomKey(id)]: true });
    }
    if ((await this.#storage.getAlarm()) === null) await this.#storage.setAlarm(at);
  }

  /** The queue's alarm: visit one batch of the rooms that are due. */
  async run(): Promise<void> {
    const now = Date.now();
    const due = await this.#storage.list<string>({
      prefix: DUE_PREFIX,
      end: dueKey(now + 1, ''),
      limit: HOUSEKEEPING_BATCH,
    });
    // The batch moves an interval ahead before any room is woken, so a room
    // that fails, or that kills the process, waits its turn again instead
    // of blocking the others. Issued together, the two writes commit as one.
    const again = now + ALARM_INTERVAL_MS;
    const ids = Array.from(due.values());
    await Promise.all([
      this.#storage.delete(Array.from(due.keys())),
      this.#storage.put(Object.fromEntries(ids.map((id) => [dueKey(again, id), id]))),
    ]);
    const [next] = (await this.#storage.list({ prefix: DUE_PREFIX, limit: 1 })).keys();
    if (next !== undefined) {
      // Must be later than the alarm now running, or the runtime sets none.
      await this.#storage.setAlarm(Math.max(Number(next.split(':')[1]), now + 1));
    }
    for (const id of ids) this.#visiting.add(id);
    const done = await Promise.all(ids.map((id) => this.#visit(this.#env.ROOM.idFromString(id))));
    const finished = ids.filter((id, n) => this.#visiting.delete(id) && done[n]);
    await this.#storage.delete(finished.flatMap((id) => [dueKey(again, id), roomKey(id)]));
  }

  /** Have the room do its housekeeping; false when that failed. */
  async #visit(id: DurableObjectId): Promise<boolean> {
    lendRoom(id);
    const ok = await this.#env.ROOM.get(id)
      .fetch('https://do.local/_do/housekeep', { method: 'POST' })
      .then(
        (res) => res.ok,
        () => false,
      );
    // After a failed visit the room is still loaded, so it counts.
    if (!ok) noteRoomAwake(this.#env, id);
    return ok;
  }
}
