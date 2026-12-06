import { expect, it } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";
import { defineComponent, h } from "vue";

import IconTooltip from "../src/ui/IconTooltip.vue";

const Harness = defineComponent({
  setup() {
    return () =>
      h(IconTooltip, { label: "导出" }, () =>
        h("button", { type: "button", "aria-label": "导出" }, "×"),
      );
  },
});

it("shows an icon tooltip on keyboard focus and pointer hover", async () => {
  await render(Harness);
  const button = page.getByRole("button", { name: "导出" });
  expect(button.element().getAttribute("title")).toBeNull();

  await userEvent.tab();
  expect(document.activeElement).toBe(button.element());
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("导出");

  button.element().blur();
  await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();

  await button.hover();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("导出");
});
