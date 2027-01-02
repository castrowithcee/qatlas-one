import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ACCOUNT = "0b0c9a52-6f0e-4f0a-8f5b-3f1c2a7d9e10";

/** A pool whose statements are answered when the test says so. */
async function load() {
  vi.resetModules();
  const calls: string[] = [];
  const released: unknown[] = [];
  const held = new Map<string, () => void>();
  let connections = 0;
  const failing = { connect: 0, text: "" };
  vi.doMock("pg", () => ({
    Pool: class {
      on() {}
      async connect() {
        if (failing.connect > 0) {
          failing.connect -= 1;
          throw new Error("no connection");
        }
        const name = (connections += 1);
        return {
          async query(text: string) {
            calls.push(`${name} ${text.split("(")[0]}`);
            const fails = text.startsWith("FAIL") || text === failing.text;
            // An answer never comes at once.
            await new Promise(setImmediate);
            if (text.startsWith("HOLD")) {
              await new Promise<void>((resolve) => held.set(text, resolve));
            }
            if (fails) throw new Error(text);
            return { rows: [] };
          },
          release: (error?: unknown) => released.push(error),
        };
      }
    },
  }));
  const db = await import("@/lib/db");
  const reader = db.readTogether({ accountId: ACCOUNT });
  return {
    db,
    reader,
    calls,
    released,
    failing,
    read: (text: string) =>
      db.withActingAccount(reader, (client) => client.query(text)),
    /** Ends the statement that is held. */
    go: async (text: string) => {
      await vi.waitFor(() => expect(held.has(text)).toBe(true));
      held.get(text)!();
    },
  };
}

beforeEach(() => {
  vi.stubEnv("DB_HOST", "db");
  vi.stubEnv("DB_NAME", "qatlas-one");
  vi.stubEnv("DB_USER", "buketz_app");
  vi.stubEnv("DB_PASSWORD", "secret");
});
afterEach(() => {
  vi.doUnmock("pg");
  vi.unstubAllEnvs();
});

const BEGUN = ["BEGIN READ ONLY", "SELECT set_config", "SAVEPOINT turn"];
const UNDONE = "ROLLBACK TO SAVEPOINT turn";
const on = (lane: number, ...texts: string[]) =>
  texts.map((text) => `${lane} ${text}`);

it("reads one after the other in one transaction that ends with the last", async () => {
  const { read, calls, released } = await load();
  await read("ONE");
  await read("TWO");
  await vi.waitFor(() => expect(released).toEqual([undefined]));
  expect(calls).toEqual(
    on(1, ...BEGUN, "ONE", UNDONE, "TWO", UNDONE, "COMMIT"),
  );
  await read("LATER");
  await vi.waitFor(() => expect(released).toHaveLength(2));
  expect(calls.slice(8)).toEqual(on(2, ...BEGUN, "LATER", UNDONE, "COMMIT"));
});

it("takes two connections for many reads at once, and passes a slow one", async () => {
  const { read, calls, released, go } = await load();
  const all = [read("HOLD"), ...Array.from({ length: 8 }, () => read("ONE"))];
  await Promise.all(all.slice(1));
  await go("HOLD");
  await Promise.all(all);
  await vi.waitFor(() => expect(released).toHaveLength(2));
  expect(calls.filter((call) => call.endsWith("BEGIN READ ONLY"))).toEqual(
    on(1, "BEGIN READ ONLY").concat(on(2, "BEGIN READ ONLY")),
  );
  expect(calls.filter((call) => call.endsWith("ONE"))).toHaveLength(8);
});

it("lets a failed read fail alone", async () => {
  const { read, calls, released } = await load();
  const results = await Promise.allSettled([
    read("ONE"),
    read("FAIL"),
    read("TWO"),
    read("THREE"),
  ]);
  expect(results.map(({ status }) => status)).toEqual([
    "fulfilled",
    "rejected",
    "fulfilled",
    "fulfilled",
  ]);
  await vi.waitFor(() => expect(released).toEqual([undefined, undefined]));
  expect(calls.filter((call) => call.endsWith(UNDONE))).toHaveLength(4);
});

it("joins what an operation reads within its turn", async () => {
  const { db, reader, calls, released } = await load();
  await db.withActingAccount(reader, async () => {
    await db.withActingAccount({ accountId: ACCOUNT }, (client) =>
      client.query("INNER"),
    );
    await db.withActingAccount(reader, (client) => client.query("AGAIN"));
    await db.query("PLAIN");
  });
  await vi.waitFor(() => expect(released).toHaveLength(1));
  expect(calls).toEqual(
    on(1, ...BEGUN, "INNER", "AGAIN", "PLAIN", UNDONE, "COMMIT"),
  );
});

it("gives every read the context of its own caller", async () => {
  const { db, reader } = await load();
  const name = new AsyncLocalStorage<string>();
  const seen = await Promise.all(
    ["a", "b", "c"].map((who) =>
      name.run(who, () =>
        db.withActingAccount(reader, async () => name.getStore()),
      ),
    ),
  );
  expect(seen).toEqual(["a", "b", "c"]);
});

it("does not share with a copy of the actor, and comes back as it is", async () => {
  const { db, reader, calls } = await load();
  await db.withActingAccount({ ...reader }, (client) => client.query("ONE"));
  expect(calls).toEqual(on(1, "BEGIN", "SELECT set_config", "ONE", "COMMIT"));
  expect(db.readTogether(reader)).toBe(reader);
});

it("costs a lost connection one read", async () => {
  const { read, failing, released } = await load();
  failing.connect = 1;
  const first = await Promise.allSettled([read("ONE"), read("TWO")]);
  expect(first.map(({ status }) => status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  await vi.waitFor(() => expect(released).toEqual([undefined]));
  // It breaks between two turns: who had its turn keeps the answer, the others get another connection.
  failing.text = UNDONE;
  const second = [read("ONE"), read("TWO"), read("THREE")];
  await vi.waitFor(() => expect(released).toContain(true));
  failing.text = "";
  expect(await Promise.allSettled(second)).toMatchObject(
    second.map(() => ({ status: "fulfilled" })),
  );
});
