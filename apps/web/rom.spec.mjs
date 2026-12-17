import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
});

test("the wrapper releases its console and rejects stale handles", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { default: init } = await import("/sameboy.js");
    const core = await init();
    const exports = Object.keys(core)
      .filter((key) => key.startsWith("_sb_"))
      .sort();
    const first = core._sb_create();
    core._sb_destroy(first);
    core._sb_destroy(first);
    const second = core._sb_create();
    core._sb_destroy(first);
    const stale = core._sb_load_rom(first, 0, 0);
    const error = core.UTF8ToString(core._sb_get_last_error());
    const duplicate = core._sb_create();
    core._sb_destroy(second);
    return { exports, first, second, stale, error, duplicate };
  });
  console.log("Wrapper exports", result.exports.join(", "));
  expect(result.exports).toEqual([
    "_sb_create",
    "_sb_destroy",
    "_sb_frame",
    "_sb_frame_rate",
    "_sb_get_last_error",
    "_sb_height",
    "_sb_load_rom",
    "_sb_set_key",
    "_sb_width",
  ]);
  expect(result.first).toBeTruthy();
  expect(result.second).toBeTruthy();
  expect(result.second).not.toBe(result.first);
  expect(result.stale).toBe(0);
  expect(result.error).toContain("closed");
  expect(result.duplicate).toBe(0);
});

test("loads and unloads local cartridges without network traffic", async ({
  page,
}) => {
  const requests = [];
  page.on("request", (request) => requests.push(request.url()));
  page.on("websocket", (socket) => requests.push(socket.url()));
  const picker = page.getByLabel("Local ROM");
  // Original 32 KiB ROM-only fixture. JR -2 loops at the entry point.
  const buffer = Buffer.alloc(32768);
  buffer.set([0x18, 0xfe], 0x100);
  buffer[0x14d] = 0xe7; // Header checksum for 25 zero bytes.
  for (const name of ["loop.gb", "loop.gbc", "loop.gbc"]) {
    await picker.setInputFiles({
      name,
      mimeType: "application/octet-stream",
      buffer,
    });
    await expect(page.getByRole("status")).toHaveText("Loaded " + name);
    await page.getByRole("button", { name: "Unload ROM" }).click();
    await expect(picker).toBeEnabled();
  }
  expect(requests).toEqual([]);
});

test("reports empty, rejected and unreadable files", async ({ page }) => {
  const picker = page.getByLabel("Local ROM");
  async function check(size, message) {
    await picker.setInputFiles({
      name: "test.gb",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(size),
    });
    await expect(page.getByRole("alert")).toContainText(message);
    await expect(picker).toBeEnabled();
  }
  await check(0, "empty");
  await check(10, "32 KiB");
  await check(32768, "checksum");
  await check(65536, "size does not match");
  await page.evaluate(() => {
    File.prototype.arrayBuffer = async () => {
      throw new Error("Read failed");
    };
  });
  await check(32768, "Read failed");
});
