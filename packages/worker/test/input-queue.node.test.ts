// not Bend: check the worker's asynchronous queue and promise cleanup.
import { expect, it } from 'vite-plus/test';
import { InputQueue, MAX_INPUT_CHARGE_CHARS } from '../src/lib/input-queue.ts';

it('releases pending input after a failed handler and keeps other queues usable', async () => {
  const input = new InputQueue();
  const other = new InputQueue();
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => { finish = resolve; });
  const pending = input.admit(MAX_INPUT_CHARGE_CHARS, async () => {
    await waiting;
    throw new Error('cancelled');
  });
  try {
    expect(input.admit(MAX_INPUT_CHARGE_CHARS, async () => 1)).toBeNull();
    expect(await other.admit(1, async () => 2)).toBe(2);
  } finally {
    finish();
    await expect(pending).rejects.toThrow('cancelled');
  }
  expect(await input.admit(MAX_INPUT_CHARGE_CHARS, async () => 3)).toBe(3);
});
