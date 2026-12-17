# SameBoy WebAssembly display and ROM loader

The Git submodule at `packages/sameboy` pins SameBoy v1.0.5 to
`ea667ad79aa28409f034b1fd6da7304e1844750d`. The original build used Emscripten 4.0.23.

## Reproduce

In an [emsdk](https://emscripten.org/docs/getting_started/downloads.html) shell with
Emscripten installed and activated, run these commands from the PuppetMon root.

```sh
git submodule update --init -- packages/sameboy
git -C packages/sameboy rev-parse HEAD
emcc --version
cd packages/sameboy-wasm/wasm-spike
mkdir dist
emcc "@build.rsp"
```

Check that the printed commit matches the pin above. Skip `mkdir dist` if the
directory already exists. Run `emcc` from the spike directory because paths in
the response file are relative to the working directory.

## Build inputs

`build.rsp` passes the following 15 files from SameBoy's `Core/` to the compiler
and linker in one invocation.

```text
apu.c         camera.c  display.c   gb.c      joypad.c
mbc.c         memory.c  printer.c   random.c  rumble.c
save_state.c  sgb.c     sm83_cpu.c  timing.c  workboy.c
```

- `-std=gnu11 -D_GNU_SOURCE -DGB_INTERNAL` selects the core's C dialect and internal declarations.
- `-DGB_VERSION=\"1.0.5\"` supplies the version string used by `save_state.c`.
- `-DGB_DISABLE_DEBUGGER -DGB_DISABLE_CHEATS -DGB_DISABLE_REWIND` follows the optional source exclusions in SameBoy's Makefile. `Core/gb.h` also disables cheat search.
- `-DGB_DISABLE_TIMEKEEPING` skips host-side pacing while retaining emulated timing in `timing.c`.
- `../wrapper.c` keeps SameBoy structures private. The module exports
  `_sb_create`, `_sb_destroy`, `_sb_load_rom`, `_sb_get_last_error`, `_sb_width`, `_sb_height`,
  `_sb_frame_rate`, `_sb_frame` and `_sb_set_key`. Each frame call advances the
  console and returns a borrowed RGBA buffer. Copy it before the next frame.
  The picker uses `_malloc`, `_free`, `HEAPU8` and `UTF8ToString` for interop.
- Each module owns one console. Creation returns a nonzero handle or zero on
  failure. Loading returns 1 on success and 0 on rejection. Read the error
  string before destroying the console. SameBoy copies the bytes during the
  call, so the caller can immediately free the input buffer.
- Vite serves the generated JS and Wasm from `wasm-spike/dist`. Rebuild
  after changing C sources. Keep these files and all ROMs out of Git.

## Browser verification

After compiling, run from the repository root with Node 22.12 or newer.

```sh
npm install
npx playwright install chromium
npm test -w apps/web
npm run dev -w apps/web
```

Set `CHROMIUM_PATH` to use an existing Chromium executable instead.
The tests generate a 32 KiB loop cartridge in memory, exercise stale handles,
unload and reload, check file errors, and monitor requests during selection.
The picker accepts .gb and .gbc files with matching cartridge sizes and valid
header checksums. Loading starts execution at the cartridge entry point with
a minimal register setup. No boot ROM runs, so cartridges that depend on
additional boot state may behave differently.

Use the arrows for directions, Z for A, X for B, Enter for Start and Backspace
for Select. Pausing or leaving the window releases held buttons.

The screen tests build a second cartridge that scrolls a landscape according
to the joypad register. They check the resulting pixels, verify native dimensions
at two viewport sizes and attach a screenshot to the Playwright test result.
