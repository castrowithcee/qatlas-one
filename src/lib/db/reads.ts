import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool, PoolClient } from "pg";
import type { Actor } from "@/lib/auth/actor";
import { actingStatements } from "./acting";
import { PLAN_ONCE, preparing } from "./prepared";
import { sharedTransaction, type SharedTransaction } from "./shared";

/**
 * How many connections the reads of one actor take at the same time. A second one, so that a slow query does not hold
 * up everything behind it, and no more, so that one page leaves the pool to the others.
 */
const LANES = 2;

type Turn = {
  /** Settles what the caller waits for, and never fails itself. */
  take: (client: PoolClient) => Promise<void>;
  refuse: (error: unknown) => void;
};
export type Reads = {
  waiting: Turn[];
  /** Connections that are taken or on their way. */
  lanes: number;
  /** Of these the ones in the middle of a turn. */
  busy: number;
  answers: Map<string, Promise<unknown>>;
};

const readsOf = new WeakMap<Actor, Reads>();

/**
 * The same actor for everything that one page reads. Its operations take turns in a few read-only transactions instead
 * of opening one each, whoever asks for them and in whatever order: nothing has to be passed on but this actor. They
 * may wait for each other, a page may ask for many at once. Each turn is undone at its end, so a failed one fails
 * alone, and no setting of one reaches the next. A transaction ends as soon as nobody waits for a turn.
 *
 * Never for an operation that writes: the database refuses that, see outsideReads. Only this very object counts, not a
 * copy of it. Given to this function again, it comes back as it is.
 */
export function readTogether(actor: Actor): Actor {
  if (readsOf.has(actor)) return actor;
  const reader = { ...actor };
  readsOf.set(reader, {
    waiting: [],
    lanes: 0,
    busy: 0,
    answers: new Map(),
  });
  return reader;
}

/** The same actor in a transaction of its own, for an operation that locks or notes something while it reads. */
export const outsideReads = (actor: Actor): Actor => ({ ...actor });

/** The reads that the actor shares, if it came from readTogether. */
export const sharedReads = (actor: Actor) => readsOf.get(actor);

/**
 * What ask finds out. The reads of one page, see readTogether, ask it once for all of them, everything else each time.
 * Only for what every operation asks anew about the actor, and that depends on nothing but the key.
 */
export function askOnce<T>(key: string, ask: () => Promise<T>): Promise<T> {
  const shared = sharedTransaction.getStore();
  const answers = shared?.open ? shared.answers : undefined;
  const known = answers?.get(key) as Promise<T> | undefined;
  if (known) return known;
  const asked = ask();
  if (answers) {
    answers.set(key, asked);
    asked.catch(() => answers.delete(key));
  }
  return asked;
}

export function takeTurn<T>(
  reads: Reads,
  actor: Actor,
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, refuse) => {
    reads.waiting.push({
      // The lane was begun by somebody else, but fn expects what belongs to its own caller.
      take: AsyncLocalStorage.bind(async (client: PoolClient) => {
        const shared: SharedTransaction = {
          actor,
          client,
          open: true,
          atEnd: [],
          answers: reads.answers,
        };
        let settle: () => void;
        reads.busy += 1;
        try {
          const result = await sharedTransaction.run(shared, () => fn(client));
          settle = () => resolve(result);
        } catch (error) {
          settle = () => refuse(error);
        }
        shared.open = false;
        // Before the caller goes on, and perhaps asks for the next turn.
        reads.busy -= 1;
        settle();
      }),
      refuse,
    });
    addLane(reads, actor, pool);
  });
}

/** The lanes that are not busy take one turn each in a moment, so only more than these need another one. */
function addLane(reads: Reads, actor: Actor, pool: Pool): void {
  if (reads.lanes < LANES && reads.waiting.length > reads.lanes - reads.busy) {
    void serve(reads, actor, pool);
  }
}

/** Takes one connection and gives turns on it until nobody waits. */
async function serve(reads: Reads, actor: Actor, pool: Pool): Promise<void> {
  reads.lanes += 1;
  let client: PoolClient | undefined;
  let served = false;
  let ended = false;
  try {
    client = await pool.connect();
    await client.query(`BEGIN READ ONLY; ${PLAN_ONCE}`);
    const prepared = preparing(client);
    for (const { text, values } of actingStatements(actor)) {
      await client.query(text, values);
    }
    await client.query("SAVEPOINT turn");
    for (let turn = reads.waiting.shift(); turn; turn = reads.waiting.shift()) {
      served = true;
      await turn.take(prepared);
      await client.query("ROLLBACK TO SAVEPOINT turn");
    }
    // Before the commit: who comes during it gets another lane.
    ended = true;
    reads.lanes -= 1;
    await client.query("COMMIT");
    client.release();
  } catch (error) {
    client?.release(true);
    if (ended) return;
    reads.lanes -= 1;
    // As with a transaction for each: a failed attempt costs one of them.
    if (!served) reads.waiting.shift()?.refuse(error);
    addLane(reads, actor, pool);
  }
}
