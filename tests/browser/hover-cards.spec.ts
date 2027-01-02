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
  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/hover-card")) asked.push(request.url());
  });
  await member.signIn();
  await page.goto(source);

  const link = page.getByRole("link", { name: "die Wartung" });
  await expect(link).toBeVisible();
  // A mouse that only passes asks for nothing.
  for (let pass = 0; pass < 5; pass++) {
    await link.hover();
    await page.mouse.move(1, 1);
  }
  const card = page.getByRole("group", { name: "Aufgabe" });
  await expect(card).toBeHidden();
  expect(asked).toHaveLength(0);

  await link.hover();
  await expect(card).toContainText("Offen");
  await expect(card).toContainText("Filter tauschen");
  await card.getByText("Filter tauschen").hover();
  await expect(card).toBeVisible();
  expect(asked).toHaveLength(1);

  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${source}$`));
});
