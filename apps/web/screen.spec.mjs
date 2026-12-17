import { expect, test } from "@playwright/test";
import { testCartridge } from "./test-cartridge.mjs";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
  await page.getByLabel("Local ROM").setInputFiles(testCartridge());
  await expect.poll(() => marker(page)).toBe(144);
});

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

test("native framebuffer stays stable and proportional across resizes", async ({
  page,
}, testInfo) => {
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
  await testInfo.attach("SameBoy screen", {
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
