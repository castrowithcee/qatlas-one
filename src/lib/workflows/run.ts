import type { PoolClient } from "pg";
import { accountActor } from "@/lib/auth/actor";
import { query, withSharedTransaction } from "@/lib/db";
import { getInstanceSetting } from "@/lib/instance-settings";
import { errorFields, log } from "@/lib/log";
import { Refused } from "./handler";
import type { WorkflowLimits } from "./limits";
import { carryOut, noteFailure, seeNothing, type Begun } from "./step";

/**
 * Carrying out workflows, for the worker. Every step is one transaction with what it did, what it brought and what comes
 * next, so after a crash at any point a run goes on with the step that is not done yet. A run acts as the account that
 * its workflow acted for when it began, within the scope of the token, through the same operations as a person.
 * app.begin_automation_step names the workflow to the transaction, so that nothing it does sets off another one and the
 * histories know who it was.
 */

type Turn = {
  runId: string;
  account: string;
  limits: WorkflowLimits;
};

/** Runs work in the transaction of the step that is next. False when there is none for this worker. */
const inStep = (
  { runId, account, limits }: Turn,
  expected: number | null,
  work: (client: PoolClient, begun: Begun) => Promise<void>,
): Promise<boolean> =>
  withSharedTransaction(accountActor(account), async (client) => {
    const { rows } = await client.query<{ begun: Begun | null }>(
      "SELECT app.begin_automation_step($1, $2, $3) AS begun",
      [runId, limits.runs, expected],
    );
    const { begun } = rows[0]!;
    if (!begun) return false;
    await work(client, begun);
    return true;
  });

/** Carries out the step that is next. True when the run can go on with another one. */
async function carryOutStep(turn: Turn): Promise<boolean> {
  const { runId, limits } = turn;
  const seen = seeNothing();
  let tried: Begun | undefined;
  let goesOn = false;
  try {
    await inStep(turn, null, async (client, begun) => {
      tried = begun;
      const actor = accountActor(turn.account);
      const { next } = await carryOut(
        client,
        { actor, runId, limits, seen },
        begun,
      );
      goesOn = next !== null;
    });
    return goesOn;
  } catch (error) {
    const reason = error instanceof Refused ? error.reason : null;
    if (reason === null) {
      log("error", "workflow step failed", { runId, ...errorFields(error) });
    }
    // Not even begun: nothing tells yet which attempt it was.
    const revision = tried?.revision ?? null;
    if (revision === null) throw error;
    if (reason === null) {
      const { rows } = await query<{ again: boolean }>(
        "SELECT app.retry_automation_step($1, $2) AS again",
        [runId, revision],
      );
      if (rows[0]!.again) return false;
    }
    try {
      await inStep(turn, revision, async (client, begun) => {
        await noteFailure(client, runId, begun, {
          ...{ startedAt: tried!.now, reason: reason ?? "error", seen },
        });
      });
    } catch (error) {
      log("error", "workflow run ended", { runId, ...errorFields(error) });
      await query("SELECT app.end_automation_run($1, $2)", [runId, revision]);
    }
    return false;
  }
}

/**
 * Carries out one step of the run whose turn it is, with the trigger for one that begins. False when none is due. So a
 * long run gives way to others after each of its steps, and one that waits for its time holds nothing meanwhile.
 */
export async function carryOutNextStep(): Promise<boolean> {
  const limits = await getInstanceSetting("workflows.limits");
  const { rows } = await query<{
    run: string | null;
    account: string | null;
    begins: boolean;
  }>("SELECT run, account, begins FROM app.next_automation_run($1)", [
    limits.runs,
  ]);
  if (!rows[0]) return false;
  const { run, account, begins } = rows[0];
  // One was dropped instead.
  if (run === null || account === null) return true;
  const turn = { runId: run, account, limits };
  if ((await carryOutStep(turn)) && begins) await carryOutStep(turn);
  return true;
}
