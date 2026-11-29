import { expect, it } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";

import UnlockDialog from "../src/UnlockDialog.vue";

it("focuses the key field and keeps a locked application modal", async () => {
  await render(UnlockDialog, {
    props: { open: true, pending: false, error: "" },
  });
  const dialog = page.getByRole("dialog", { name: "解锁 Enoki" });
  const key = dialog.getByLabelText("访问密钥");
  const unlock = dialog.getByRole("button", { name: "解锁" });
  await expect.element(key).toHaveFocus();
  await expect.element(unlock).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).toBeVisible();
  await key.fill("candidate-token");
  await expect.element(unlock).toBeEnabled();
});
