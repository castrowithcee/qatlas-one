import { expect, sql, test } from "./fixtures";

test("a task linked in a comment shows its card, which Escape closes", async ({
  page,
  member,
}) => {
  const target = member.addTask("Wartung");
  const source = member.addTask("Bericht");
  sql(`BEGIN;
SELECT set_config('buketz.acting_account', '${member.userId}', true);
UPDATE app.task SET description = 'Filter tauschen' WHERE workspace_id = '${member.workspace.id}' AND title = 'Wartung';
INSERT INTO app.task_comment (task_id, workspace_id, body)
  SELECT id, workspace_id, 'Siehe [die Wartung](${target})' FROM app.task
   WHERE workspace_id = '${member.workspace.id}' AND title = 'Bericht';
COMMIT;`);
  await member.signIn();
  await page.goto(source);

  const link = page.getByRole("link", { name: "die Wartung" });
  await expect(link).toBeVisible();
  const card = page.getByRole("group", { name: "Aufgabe" });
  // While the sheet still fills, its form can move over the link, away from the mouse.
  await expect(async () => {
    await page.mouse.move(1, 1);
    await link.hover();
    await expect(card).toContainText("Offen", { timeout: 3000 });
    await expect(card).toContainText("Filter tauschen", { timeout: 1000 });
    await card.getByText("Filter tauschen").hover({ timeout: 1000 });
  }).toPass();
  // Longer than a card stays once the mouse has left it.
  await page.waitForTimeout(400);
  await expect(card).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${source}$`));
});
