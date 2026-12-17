import { expect, test } from "@playwright/test";
import { counterCartridge, testCartridge } from "./test-cartridge.mjs";

// Read the first contrasting pixel in the top scanline, in native pixels.
function marker(page) {
  return page.locator("canvas").evaluate((canvas) => {
    const row = canvas
      .getContext("2d")
      .getImageData(0, 0, canvas.width, 1).data;
    for (let i = 4; i < row.length; i += 4)
      if (Math.abs(row[i] - row[0]) > 80) return i / 4;
    return -1;
  });
}

test.describe("screen and input", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await expect(page.getByLabel("Local ROM")).toBeEnabled();
    await page.getByLabel("Local ROM").setInputFiles(testCartridge());
    await expect.poll(() => marker(page)).toBe(144);
  });

  test("native framebuffer stays stable, shows detected model, and stays proportional across resizes", async ({
    page,
  }, testInfo) => {
    await expect(page.getByTestId("detected-model")).toContainText(
      "DMG (Game Boy)",
    );
    const canvas = page.locator("canvas");
    const pixels = () =>
      canvas.evaluate((c) =>
        Array.from(
          c
            .getContext("2d")
            .getImageData(0, 0, c.width, c.height)
            .data.filter((_, i) => i % 4 === 0),
          (v) => v >> 5,
        ).join(""),
      );
    const initial = await pixels();
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 960 });
      const info = await canvas.evaluate((c) => ({
        width: c.width,
        height: c.height,
        ratio: c.clientWidth / c.clientHeight,
        rendering: getComputedStyle(c).imageRendering,
        smoothing: c.getContext("2d").imageSmoothingEnabled,
        fits: document.documentElement.scrollWidth <= innerWidth,
      }));
      console.log("Canvas", width, info);
      expect(info).toMatchObject({
        width: 160,
        height: 144,
        rendering: "pixelated",
        smoothing: false,
        fits: true,
      });
      expect(info.ratio).toBeCloseTo(160 / 144, 2);
      expect(await pixels()).toBe(initial);
    }
    await testInfo.attach("SameBoy screen with detected model", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
  });

  test("every mapped key reaches the Game Boy on press and release", async ({
    page,
  }) => {
    for (const [button, key, mask] of [
      ["Right", "ArrowRight", 1],
      ["Left", "ArrowLeft", 2],
      ["Up", "ArrowUp", 4],
      ["Down", "ArrowDown", 8],
      ["A", "z", 16],
      ["B", "x", 32],
      ["Select", "Backspace", 64],
      ["Start", "Enter", 128],
    ]) {
      await page.keyboard.down(key);
      await expect
        .poll(() => marker(page), { message: button + " down" })
        .toBe(144 - mask);
      await page.keyboard.up(key);
      await expect
        .poll(() => marker(page), { message: button + " up" })
        .toBe(144);
    }
  });

  for (const action of ["blur", "pause"]) {
    test(action + " releases all held buttons", async ({ page }) => {
      await page.keyboard.down("ArrowRight");
      await page.keyboard.down("z");
      await expect.poll(() => marker(page)).toBe(127);
      if (action === "blur")
        await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      else {
        await page.getByRole("button", { name: "Pause" }).click();
        await page.keyboard.press("x");
        await expect.poll(() => marker(page)).toBe(127);
        await page.getByRole("button", { name: "Resume" }).click();
      }
      await expect.poll(() => marker(page)).toBe(144);
    });
  }
});

test("pause freezes game state, resume continues it, and reset restarts the ROM", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
  await page
    .getByLabel("Local ROM")
    .setInputFiles(counterCartridge({ name: "Counter.gb", cgbFlag: 0x00 }));

  // Wait until the frame counter has advanced past 12 pixels.
  await expect.poll(() => marker(page)).toBeGreaterThan(12);

  // Pause must freeze the displayed frame without destroying state.
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
  const pausedAt = await marker(page);
  await page.waitForTimeout(250);
  expect(await marker(page)).toBe(pausedAt);

  // Resume must continue from the paused state (marker moves past pausedAt).
  await page.getByRole("button", { name: "Resume" }).click();
  await expect.poll(() => marker(page)).toBeGreaterThan(pausedAt);

  // Wait a bit more, then Reset must restart the ROM back near the beginning.
  await expect.poll(() => marker(page)).toBeGreaterThan(20);
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByRole("button", { name: "Reset" }).click();
  const afterPausedReset = await marker(page);
  expect(afterPausedReset).toBeLessThanOrEqual(3);

  // Resuming after reset continues cleanly from the restarted ROM.
  await page.getByRole("button", { name: "Resume" }).click();
  await expect.poll(() => marker(page)).toBeGreaterThan(8);
});
