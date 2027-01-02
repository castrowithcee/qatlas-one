import { getTranslations } from "next-intl/server";
import { gainKey, type TokenGain } from "@/lib/tokens/gains";
import { gainText } from "./words";

/** What the person confirms, each with the key that says so. */
export async function gainTexts(
  gains: TokenGain[],
  thing?: string,
): Promise<{ key: string; text: string }[]> {
  const t = await getTranslations("tokens");
  return gains.map((gain) => ({
    key: gainKey(gain),
    text:
      gain.kind === "area"
        ? t("gainArea", {
            ...{ area: gain.area, workspace: gain.name },
            personal: gain.personal ? "yes" : "no",
          })
        : gainText(gain, thing),
  }));
}
