import { expect, test } from "@playwright/test";
import { computeHeaderChecksum } from "./test-cartridge.mjs";

function makeRom({ size = 32768, cgbFlag = 0x00, cartType = 0x00 } = {}) {
  const buffer = Buffer.alloc(size);
  buffer.set([0x18, 0xfe], 0x100); // JR -2
  buffer[0x143] = cgbFlag;
  buffer[0x147] = cartType;
  computeHeaderChecksum(buffer);
  return buffer;
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.getByLabel("Local ROM")).toBeEnabled();
});

test("the wrapper releases its console, exposes timing/model APIs, and rejects stale handles", async ({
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

    const rom = new Uint8Array(32768);
    rom.set([0x18, 0xfe], 0x100);
    rom[0x14d] = 0xe7;
    const ptr = core._malloc(rom.length);
    core.HEAPU8.set(rom, ptr);
    const loaded = core._sb_load_rom(second, ptr, rom.length);
    core._free(ptr);
    const rate = core._sb_frame_rate(second);
    core._sb_frame(second);
    const frameMs = core._sb_frame_duration_ms(second);
    const coreVersion = core.UTF8ToString(core._sb_core_version());
    const stateSize = core._sb_get_save_state_size(second);
    const statePtr = core._malloc(stateSize);
    const savedState = core._sb_save_state_to_buffer(second, statePtr, stateSize);
    const loadedState = core._sb_load_state_from_buffer(second, statePtr, stateSize);
    core._free(statePtr);

    core._sb_destroy(second);
    return {
      exports,
      first,
      second,
      stale,
      error,
      duplicate,
      loaded,
      rate,
      frameMs,
      coreVersion,
      stateSize,
      savedState,
      loadedState,
    };
  });
  console.log("Wrapper exports", result.exports.join(", "));
  expect(result.exports).toEqual([
    "_sb_cgb_flag",
    "_sb_clear_battery_dirty",
    "_sb_core_version",
    "_sb_create",
    "_sb_destroy",
    "_sb_detected_model",
    "_sb_frame",
    "_sb_frame_duration_ms",
    "_sb_frame_rate",
    "_sb_get_battery_dirty",
    "_sb_get_last_error",
    "_sb_get_save_state_size",
    "_sb_height",
    "_sb_is_cgb",
    "_sb_load_battery_from_buffer",
    "_sb_load_rom",
    "_sb_load_state_from_buffer",
    "_sb_model",
    "_sb_reset",
    "_sb_save_battery_size",
    "_sb_save_battery_to_buffer",
    "_sb_save_state_to_buffer",
    "_sb_set_key",
    "_sb_set_model",
    "_sb_width",
  ]);
  expect(result.first).toBeTruthy();
  expect(result.second).toBeTruthy();
  expect(result.second).not.toBe(result.first);
  expect(result.stale).toBe(0);
  expect(result.error).toContain("closed");
  expect(result.duplicate).toBe(0);
  expect(result.loaded).toBe(1);
  expect(result.rate).toBeGreaterThan(59);
  expect(result.rate).toBeLessThan(60.5);
  expect(result.frameMs).toBeGreaterThan(16);
  expect(result.frameMs).toBeLessThan(17.5);
  expect(result.coreVersion).toBe("1.0.5");
  expect(result.stateSize).toBeGreaterThan(0);
  expect(result.savedState).toBe(1);
  expect(result.loadedState).toBe(1);
});

test("detects DMG and CGB models from ROM headers, shows model in UI, and supports model override", async ({
  page,
}, testInfo) => {
  const requests = [];
  page.on("request", (request) => requests.push(request.url()));
  page.on("websocket", (socket) => requests.push(socket.url()));
  const picker = page.getByLabel("Local ROM");

  // 1. DMG ROM (0x143 = 0x00)
  await picker.setInputFiles({
    name: "dmg_game.gb",
    mimeType: "application/octet-stream",
    buffer: makeRom({ cgbFlag: 0x00 }),
  });
  await expect(page.getByRole("status")).toHaveText("Loaded dmg_game.gb");
  await expect(page.getByTestId("detected-model")).toContainText(
    "DMG (Game Boy)",
  );
  const overrideSelect = page.getByLabel("Model override");
  await expect(overrideSelect).toHaveValue(String(0x002));
  await overrideSelect.selectOption(String(0x205));
  await expect(overrideSelect).toHaveValue(String(0x205));
  await page.getByRole("button", { name: "Unload ROM" }).click();

  // 2. Dual DMG/CGB ROM (0x143 = 0x80)
  await picker.setInputFiles({
    name: "dual_game.gbc",
    mimeType: "application/octet-stream",
    buffer: makeRom({ cgbFlag: 0x80 }),
  });
  await expect(page.getByTestId("detected-model")).toContainText(
    "CGB (Game Boy Color)",
  );
  await expect(page.getByTestId("detected-model")).toContainText(
    "Dual DMG/CGB",
  );
  await expect(overrideSelect).toHaveValue(String(0x205));
  await overrideSelect.selectOption(String(0x002));
  await expect(overrideSelect).toHaveValue(String(0x002));
  await page.getByRole("button", { name: "Unload ROM" }).click();

  // 3. CGB-only ROM (0x143 = 0xC0)
  await picker.setInputFiles({
    name: "cgb_only.gbc",
    mimeType: "application/octet-stream",
    buffer: makeRom({ cgbFlag: 0xc0 }),
  });
  await expect(page.getByTestId("detected-model")).toContainText(
    "CGB (Game Boy Color)",
  );
  await expect(page.getByTestId("detected-model")).toContainText("CGB only");
  await expect(
    overrideSelect.locator(`option[value="${0x002}"]`),
  ).toBeDisabled();

  await testInfo.attach("Detected CGB model UI", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  await page.getByRole("button", { name: "Unload ROM" }).click();
  await expect(picker).toBeEnabled();
  expect(requests).toEqual([]);
});

test("reports empty, malformed, unsupported header, and unreadable files", async ({
  page,
}) => {
  const picker = page.getByLabel("Local ROM");
  async function check(buffer, message, name = "test.gb") {
    await picker.setInputFiles({
      name,
      mimeType: "application/octet-stream",
      buffer,
    });
    await expect(page.getByRole("alert")).toContainText(message);
    await expect(picker).toBeEnabled();
  }
  await check(Buffer.alloc(0), "empty");
  await check(Buffer.alloc(10), "32 KiB");
  await check(Buffer.alloc(32768), "checksum");
  await check(Buffer.alloc(65536), "size does not match");
  await check(makeRom({ cartType: 0xaa }), "Unsupported cartridge type");
  await check(makeRom({ cgbFlag: 0x81 }), "Unsupported CGB flag");
  await page.evaluate(() => {
    File.prototype.arrayBuffer = async () => {
      throw new Error("Read failed");
    };
  });
  await check(Buffer.alloc(32768), "Read failed");
});
