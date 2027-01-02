import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";
import type { Actor } from "@/lib/auth/actor";

/** The transaction that withActingAccount and query take part in. Internal to this folder. */
export type SharedTransaction = {
  actor: Actor;
  client: PoolClient;
  open: boolean;
  atEnd: (() => Promise<void>)[];
  /** What askOnce has asked, only for the reads of one page. */
  answers?: Map<string, Promise<unknown>>;
};
export const sharedTransaction = new AsyncLocalStorage<
  SharedTransaction | undefined
>();
