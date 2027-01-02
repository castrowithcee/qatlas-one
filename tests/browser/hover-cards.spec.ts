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
  await link.hover();
  await expect(card).toContainText("Offen");
  await expect(card).toContainText("Filter tauschen");
  await card.getByText("Filter tauschen").hover();
  await expect(card).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${source}$`));
});
