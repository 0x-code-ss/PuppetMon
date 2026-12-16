# SameBoy WebAssembly build experiment

The Git submodule at `packages/sameboy` pins SameBoy v1.0.5 to
`ea667ad79aa28409f034b1fd6da7304e1844750d`. The build uses Emscripten 4.0.23.

## Reproduce

In an [emsdk](https://emscripten.org/docs/getting_started/downloads.html) shell with
4.0.23 installed and activated, run these commands from the PuppetMon root.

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
- `--no-entry` links without a C `main`. `-sEXPORTED_FUNCTIONS=_GB_alloc,_GB_init,_GB_run,_GB_free,_GB_dealloc` keeps the core reachable from the module, including the execution path through `GB_run`. All five declarations are in `Core/gb.h`.
- `-sEXPORT_ES6 -o dist/sameboy.js` generates an ES module loader and its companion WebAssembly binary.

## Result

On Windows x64, `emcc` 4.0.23 compiled and linked the core with exit code 0
and no diagnostics. Both `dist/sameboy.wasm` and `dist/sameboy.js` are
generated locally and excluded by the repository's existing `dist/` rule.

To verify the loader from the same directory with Node.js, run:

```sh
node --input-type=module -e "import load from './dist/sameboy.js'; const core = await load(); for (const name of ['_GB_alloc', '_GB_init', '_GB_run', '_GB_free', '_GB_dealloc']) if (typeof core[name] !== 'function') throw Error(name); console.log('SameBoy loaded. All five exports are present.');"
```

The check printed `SameBoy loaded. All five exports are present.` It instantiates
the module without running a game or requiring a ROM.
