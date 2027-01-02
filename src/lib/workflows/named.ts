import type { PoolClient } from "pg";
import type { Named, Reference, StepData } from "./handler";
import { isReference } from "./handler";
import { WORKFLOW_HANDLERS } from "./handlers";

/** The objects that a run has to do with, as somebody who reads its log may see them. */

/** hidden: this account cannot read it, or it is gone. new: a test would have made it. */
export type ShownObject = { type: string } & (
  | ({ state: "visible"; id: string } & Named)
  | { state: "new"; id: null; title: string }
  | { state: "hidden"; id: null; title: null }
);
/** Of a list only the first ones. */
export type ShownList = { count: number; items: ShownObject[] };
export type ShownData = Record<string, unknown>;
const MAX_LISTED = 20;

/** Finds the names of many at once: first all are asked for, then each is shown. */
export function createNaming() {
  const wanted = new Map<string, Set<string>>();
  const named = new Map<string, Map<string, Named>>();
  const listed = (value: unknown): Reference[] =>
    [value].flat().slice(0, MAX_LISTED).filter(isReference);
  const show = ({ type, id }: Reference): ShownObject => {
    const found = named.get(type)?.get(id);
    return found
      ? { type, state: "visible", id, ...found }
      : { type, state: "hidden", id: null, title: null };
  };
  return {
    want(data: StepData | Record<string, Reference>): void {
      for (const { type, id } of Object.values(data).flatMap(listed)) {
        if (!wanted.has(type)) wanted.set(type, new Set());
        wanted.get(type)!.add(id);
      }
    },
    /** With the rights of the acting account. */
    async find(client: PoolClient): Promise<void> {
      for (const [type, ids] of wanted) {
        const handler = WORKFLOW_HANDLERS.object(type);
        if (handler) named.set(type, await handler.name(client, [...ids]));
      }
    },
    show,
    /** Every object in it as show does, lists cut off, and other values as they are. */
    showAll: (data: StepData | Record<string, Reference>): ShownData =>
      Object.fromEntries(
        Object.entries(data).map(([name, value]) => [
          name,
          isReference(value)
            ? show(value)
            : Array.isArray(value)
              ? { count: value.length, items: listed(value).map(show) }
              : value,
        ]),
      ),
  };
}
export type Naming = ReturnType<typeof createNaming>;
