import { generalChannel, say, test } from "./chat";
import { expect, goTo, reload } from "./fixtures";

test("answers in a small window that stays while the work goes on", async ({
  page,
  member,
  colleague,
}) => {
  const other = member.addProject("Nebenan");
  say(
    colleague.userId,
    generalChannel(member.workspace.id),
    "Passt Freitag dir?",
  );
  await member.signIn();
  await goTo(page, member.project.path);
  await page
    .getByRole("button", { name: "Chat im kleinen Fenster öffnen" })
    .click();
  const chat = page.getByRole("region", { name: "Chat", exact: true });
  const field = chat.getByRole("textbox", { name: /^Nachricht an/ });
  const log = chat.getByRole("log", { name: /^Nachrichten in/ });
  await expect(log).toContainText("Passt Freitag dir?");
  await expect(field).toBeFocused();
  await field.fill("Ja, passt");
  await field.press("Enter");
  await expect(log).toContainText("Ja, passt");

  await field.fill("Und noch etwas");
  await page
    .getByRole("group", { name: "Seitenleiste" })
    .getByRole("link", { name: "Nebenan" })
    .click();
  await expect(page).toHaveURL(new RegExp(other.path));
  await expect(field).toHaveValue("Und noch etwas");
  await field.press("End");
  await field.pressSequentially(" dazu");

  await reload(page);
  await expect(field).toHaveValue("Und noch etwas dazu");
  await field.press("Enter");
  await expect(log).toContainText("Und noch etwas dazu");

  await field.press("Escape");
  await expect(chat).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Chat im kleinen Fenster öffnen" }),
  ).toBeFocused();
});
