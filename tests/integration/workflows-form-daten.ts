import { randomInt, randomUUID } from "node:crypto";
import { vi } from "vitest";
import {
  issueFormChallenge,
  makeAppPublic,
  previewPublicApp,
  sendPublicForm,
  type AppFormPlace,
} from "@/lib/apps";
import type { AppDocument } from "@/lib/apps/format";
import type { Actor } from "@/lib/auth/actor";
import type { AltchaChallenge } from "@/lib/bot-protection/challenge";
import { solveBotChallenge } from "@/lib/bot-protection/solve";
import { createBlockId } from "@/lib/pages/format/ids";
import { got } from "./bases-papierkorb-daten";

// An app with one form, for workflows that wait for one. Whoever makes it public needs a second factor.

/** An app that asks for these fields, and where its form is once it has an id. */
export function appWithForm(tableId: string, fieldIds: string[]) {
  const pageId = createBlockId();
  const blockId = createBlockId();
  const document = {
    version: 1,
    pages: [
      {
        ...{ id: pageId, name: "Melden", kind: "free" },
        blocks: [
          {
            ...{ id: blockId, x: 0, y: 0, w: 12, h: 1 },
            ...{ type: "form", tableId },
            fields: fieldIds.map((fieldId) => ({ fieldId })),
          },
        ],
      },
    ],
  } as unknown as AppDocument;
  return { document, formIn: (appId: string) => ({ appId, pageId, blockId }) };
}

export async function openToAll(
  who: Actor,
  baseId: string,
  appId: string,
): Promise<void> {
  const { preview } = got(await previewPublicApp(who, baseId, appId), "ok");
  got(
    await makeAppPublic(who, baseId, appId, { token: preview.token }),
    "public",
  );
}

export async function sendWithoutAccount(
  at: AppFormPlace,
  values: Record<string, unknown>,
) {
  let challenge: AltchaChallenge;
  // The form was opened some time ago, or it would be taken for one that a machine fills in.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 3_000 });
  try {
    challenge = got(await issueFormChallenge(at), "ok")
      .challenge as AltchaChallenge;
  } finally {
    vi.useRealTimers();
  }
  const proof = (await solveBotChallenge(challenge))!;
  const input = { values, proof, trap: "" };
  return sendPublicForm(at, input, {
    headers: new Headers({
      "x-forwarded-for": `10.${randomInt(100, 200)}.${randomInt(256)}.${randomInt(1, 255)}`,
    }),
    ...{ key: randomUUID(), body: JSON.stringify(input) },
  });
}
