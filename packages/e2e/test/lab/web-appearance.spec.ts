import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { docker, secret, until } from "../../scripts/lab/command.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { productionBuild } from "../../scripts/lab/production.ts";
import type { LabRun } from "../../scripts/lab/run.ts";

test.use({ trace: "off" });

async function startCenter(run: LabRun, options: string[] = []) {
  const { image } = await productionBuild();
  const token = secret(randomBytes(32).toString("base64url"));
  const name = await run.start("center", image, [
    "-p",
    "127.0.0.1::3000",
    "-e",
    `ENOKI_ADMIN_TOKEN=${token}`,
    ...options,
  ]);
  const url = `http://${await docker("port", name, "3000/tcp")}`;
  await until(
    "appearance center ready",
    async () =>
      (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) }))
        .ok,
    Boolean,
  );
  return { url, name, token };
}

const icons = [
  {
    format: "svg",
    type: "image/svg+xml",
    bytes: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="teal"/></svg>',
    ),
  },
  {
    format: "png",
    type: "image/png",
    bytes: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQaWj4DwAENAIspBXPHgAAAABJRU5ErkJggg==",
      "base64",
    ),
  },
  {
    format: "ico",
    type: "image/x-icon",
    bytes: Buffer.from(
      "AAABAAEAAQEAAAEAIAAwAAAAFgAAACgAAAABAAAAAgAAAAEAIAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAACAgCz/AAAAAA==",
      "base64",
    ),
  },
];

for (const { format, type, bytes } of icons) {
  test(`the first document carries the configured title and ${format} favicon`, async ({
    page,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "enoki-appearance-"));
    const title =
      format === "svg"
        ? 'Homelab <Lab> & "主网" ' + "家庭网络".repeat(85)
        : 'Homelab <Lab> & "主网"';
    const path = `/run/enoki-favicon.${format}`;
    const file = join(directory, `favicon.${format}`);
    try {
      await writeFile(file, bytes);
      await withLab(async (run) => {
        const { url } = await startCenter(run, [
          "-e",
          `ENOKI_WEB_TITLE=${title}`,
          "-e",
          `ENOKI_WEB_FAVICON=${path}`,
          "--mount",
          `type=bind,src=${file},dst=${path},readonly`,
        ]);
        await page.route("**/assets/*.js", (route) => route.abort());
        for (const route of ["/", "/nodes/appearance-check"]) {
          await page.goto(url + route);
          await expect(page).toHaveTitle(title);
          const favicon = page.locator('link[rel="icon"]');
          await expect(favicon).toHaveCount(1);
          await expect(favicon).toHaveAttribute(
            "href",
            `data:${type};base64,${bytes.toString("base64")}`,
          );
          await favicon.evaluate(async (link: HTMLLinkElement) => {
            const image = new Image();
            image.src = link.href;
            await image.decode();
          });
        }
        expect((await page.request.post(url)).status()).toBe(404);
        if (format === "svg") {
          await page.unroute("**/assets/*.js");
          await page.setViewportSize({ width: 390, height: 844 });
          await page.reload();
          const unlock = page.getByRole("dialog", {
            name: `解锁 ${title}`,
            exact: true,
          });
          await expect(unlock.getByLabel("访问密钥")).toBeVisible();
          expect(
            await unlock.evaluate(
              (dialog) => dialog.scrollWidth <= dialog.clientWidth,
            ),
          ).toBe(true);
          const header = await page.locator("header").boundingBox();
          const heading = await unlock.getByRole("heading").boundingBox();
          expect(
            header && heading && heading.y >= header.y + header.height,
          ).toBe(true);
        }
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const [description, content] of [
  ["missing", undefined],
  ["malformed", '<svg xmlns="http://www.w3.org/2000/svg"><g></svg>'],
] as const) {
  test(`a ${description} favicon falls back without losing the title`, async ({
    page,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "enoki-appearance-"));
    const path = "/run/enoki-favicon.svg";
    const options = [
      "-e",
      "ENOKI_WEB_TITLE=Fallback preview",
      "-e",
      `ENOKI_WEB_FAVICON=${path}`,
    ];
    try {
      if (content !== undefined) {
        const file = join(directory, "favicon.svg");
        await writeFile(file, content);
        options.push("--mount", `type=bind,src=${file},dst=${path},readonly`);
      }
      await withLab(async (run) => {
        const { url, name } = await startCenter(run, options);
        await page.route("**/assets/*.js", (route) => route.abort());
        await page.goto(url);
        await expect(page).toHaveTitle("Fallback preview");
        const favicon = page.locator('link[rel="icon"]');
        await expect(favicon).toHaveCount(1);
        await expect(favicon).toHaveAttribute("href", /^data:image\/svg\+xml/u);
        const logs = await docker("logs", name);
        expect(
          logs.match(
            /"event":"internal_error"[^\n]*"errorCode":"invalid_web_favicon"/gu,
          ),
        ).toHaveLength(1);
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("system and remembered themes are visible before the application starts", async ({
  browser,
}) => {
  await withLab(async (run) => {
    const { url, token } = await startCenter(run);
    const context = await browser.newContext({
      colorScheme: "dark",
      isMobile: true,
      hasTouch: true,
      viewport: { width: 390, height: 844 },
    });
    try {
      const page = await context.newPage();
      await page.route("**/assets/*.js", (route) => route.abort());
      await page.goto(url);
      await expect(page).toHaveTitle("enoki");
      await expect(page.locator('link[rel="icon"]')).toHaveAttribute(
        "href",
        /^data:image\/svg\+xml/u,
      );
      await expect(page.locator("#app")).toBeEmpty();
      await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
      const beforeMount = await page.locator("html").evaluate((element) => {
        const background = getComputedStyle(element).backgroundColor;
        const pixel = document.createElement("canvas").getContext("2d")!;
        pixel.fillStyle = background;
        pixel.fillRect(0, 0, 1, 1);
        const [red, , , alpha] = pixel.getImageData(0, 0, 1, 1).data;
        return { background, red, alpha, width: window.innerWidth };
      });
      expect(beforeMount.width).toBe(390);
      expect(beforeMount.alpha, beforeMount.background).toBe(255);
      expect(beforeMount.background).toBe("rgb(23, 23, 23)");

      await page.emulateMedia({ colorScheme: "light" });
      await page.reload();
      await expect(page.locator("#app")).toBeEmpty();
      await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
      await expect(page.locator("html")).toHaveCSS(
        "background-color",
        "rgb(247, 247, 247)",
      );
      await page.emulateMedia({ colorScheme: "dark" });
      await page.unroute("**/assets/*.js");
      await page.reload();
      const theme = page.getByRole("button", { name: "主题" });
      const unlock = page.getByRole("dialog", { name: "解锁 enoki" });
      await expect(unlock.getByLabel("访问密钥")).toBeFocused();
      await expect(page.locator("#app > div")).toHaveCSS(
        "background-color",
        beforeMount.background,
      );
      await page.keyboard.press("Shift+Tab");
      await expect(theme).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(
        page.getByRole("menuitemradio", { name: "跟随系统" }),
      ).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
      await expect(theme).toBeFocused();

      await page.route("**/assets/*.js", (route) => route.abort());
      await page.reload();
      await expect(page.locator("#app")).toBeEmpty();
      await expect(page.locator("html")).toHaveCSS("color-scheme", "light");

      await page.unroute("**/assets/*.js");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.reload();
      await theme.click();
      await page.getByRole("menuitemradio", { name: "跟随系统" }).click();
      await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
      await page.emulateMedia({ colorScheme: "light" });
      await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
      await theme.click();
      await page.getByRole("menuitemradio", { name: "暗色" }).click();
      await page.route("**/assets/*.js", (route) => route.abort());
      await page.reload();
      await expect(page.locator("#app")).toBeEmpty();
      await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");

      await page.unroute("**/assets/*.js");
      const at = Date.now() - 1000;
      await page.goto(`${url}/?at=${at}`);
      await unlock.getByLabel("访问密钥").fill(token);
      await unlock.getByRole("button", { name: "解锁", exact: true }).click();
      await expect(unlock).toHaveCount(0);
      const nav = page.getByRole("navigation", { name: "主导航" });
      const timeline = page.getByRole("button", { name: "时间线" });
      const time = new Date(at).toISOString();
      for (const viewport of [
        {
          width: 390,
          height: 844,
          link: "节点",
          path: "/nodes",
          choice: "亮色",
          scheme: "light",
        },
        {
          width: 1280,
          height: 800,
          link: "主页",
          path: "/",
          choice: "暗色",
          scheme: "dark",
        },
      ]) {
        await page.setViewportSize({
          width: viewport.width,
          height: viewport.height,
        });
        await nav
          .getByRole("link", { name: viewport.link, exact: true })
          .click();
        const history = `${url}${viewport.path}?at=${at}`;
        await expect(page).toHaveURL(history);
        await timeline.click();
        const drawer = page.getByRole("dialog", { name: "观察时间线" });
        await expect(drawer).toBeVisible();
        await drawer.getByRole("button", { name: "关闭" }).click();
        await theme.click();
        await page
          .getByRole("menuitemradio", { name: viewport.choice })
          .click();
        await expect(page.locator("html")).toHaveCSS(
          "color-scheme",
          viewport.scheme,
        );
        await expect(page).toHaveURL(history);
        await expect(timeline.locator("time")).toHaveAttribute(
          "datetime",
          time,
        );
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(viewport.width);
      }
    } finally {
      await context.close();
    }
  });
});
