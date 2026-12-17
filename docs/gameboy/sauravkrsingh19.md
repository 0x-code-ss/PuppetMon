# Unmasking the Game Boy Hardware Architecture — A SameBoy Field Guide

**Author:** sauravkrsingh19
**Reference codebase:** [LIJI32/SameBoy](https://github.com/LIJI32/SameBoy) @ `ea667ad` (`Core/`)
**Scope:** DMG + CGB memory map, SM83 CPU, PPU pipeline, APU, joypad — as actually implemented in SameBoy, not as described in a datasheet.

> **Layman version first:** the Game Boy is a tiny computer where every chip — CPU, graphics, sound, cartridge — shares one 64 KB address bus. SameBoy doesn't simulate chips; it simulates *the bus*. One giant `GB_gameboy_t` struct holds all state, `GB_read_memory`/`GB_write_memory` route every access through page-granular dispatch tables, and everything else (CPU stepping, PPU modes, APU mixing) hangs off that single memory-access path. Once you see the bus, the rest is bookkeeping.

---

## 1. The System Bus & Memory Map (`0x0000–0xFFFF`)

### 1.1 The 16-bit address space

The SM83 CPU can only emit 16-bit addresses, giving a flat 64 KiB window. On real hardware this window is shared between ROM, RAM, memory-mapped I/O, and a handful of hardware quirks (echo RAM, OAM corruption, open bus). SameBoy mirrors this exactly:

| Range | Region | What lives there |
|---|---|---|
| `0x0000–0x00FF` | Boot ROM (when enabled) | SameBoy maps the boot ROM only until it is disabled by the classic `0x0100` write trick |
| `0x0100–0x013F` | Boot ROM tail / interrupt vectors | Post-boot, `0x0000–0x00FF` holds the interrupt vectors: VBlank `0x40`, STAT `0x48`, Timer `0x50`, Serial `0x58`, Joypad `0x60` |
| `0x0100–0x7FFF` | Cartridge ROM (banked) | Up to 8 KiB fixed at `0x0000` + 8 KiB switchable at `0x4000` via MBC |
| `0x8000–0x9FFF` | VRAM | 8 KiB (16 KiB on CGB, banked in two 4 KiB halves via `VBK`) |
| `0xA000–0xBFFF` | External SRAM | Cartridge save RAM, 8 KiB window; real size depends on MBC (`has_battery`, `has_ram` flags in `cartridge_type`) |
| `0xC000–0xCFFF` | WRAM | 4 KiB work RAM; CGB has 8 KiB total, second bank at `0xD000–0xDFFF` switched via `SVBK` |
| `0xC000–0xDFFF` (echo) | Echo RAM | `0xE000–0xFDFF` mirrors WRAM; writes to echo range alias back to `0xC000` |
| `0xFE00–0xFE9F` | OAM | 160 bytes of sprite attribute table — one entry per sprite |
| `0xFEA0–0xFEFF` | Unusable / OAM corruption zone | Reads return `0xFF`/`0x00` depending on mode; writes here can corrupt OAM on hardware, which SameBoy models |
| `0xFF00–0xFF7F` | I/O registers | The hardware control panel: `P1` joypad, `SC`/`DIV` timer, `TIMA`/`TMA`/`TAC`, `IF`/`IE`, `LCDC`/`STAT`/`SCY`/`SCX`/`LY`/`LYC`, `BGP`/`OBP0`/`OBP1`, `SVBK`/`VBK` on CGB, APU regs `NR10`–`NR52`, `HDMA`/`GPI` etc. SameBoy keeps a flat `io_registers[]` array indexed by `GB_IO_*` enum in `gb.h` |
| `0xFF80–0xFFFE` | HRAM | 127 bytes of high RAM — the Game Boy's "cache", fast scratch space |
| `0xFFFF` | IE | Interrupt Enable register, memory-mapped at the top of the bus |

### 1.2 How SameBoy routes accesses — the page dispatch tables

This is the part that makes SameBoy interesting. In `Core/memory.c`:

```c
static read_function_t *const read_map[] = { ... };   // memory.c:758
static write_function_t *const write_map[] = { ... }; // memory.c:1803
```

Both are **4 KiB-page dispatch tables** — 16 entries covering `0x0000–0xFFFF`. Every memory access is:

```c
uint8_t data = read_map[addr >> 12](gb, addr);   // memory.c:803
```

`addr >> 12` extracts the page number, and the function pointer for that page handles the low 12 bits however it wants. This is much faster than a giant `switch` and it mirrors how the real bus decodes address ranges — the "chip select" lines on the PCB literally work the same way.

`GB_read_memory` (memory.c:776) does more than dispatch, though. Before the page handler even runs it:

1. **Watchpoint check** — `GB_debugger_test_read_watchpoint` if any are armed (skipped entirely in `GB_DISABLE_DEBUGGER` builds — nice touch for the WASM port PuppetMon uses).
2. **DMA address redirection** — `is_addr_in_dma_use()` detects whether the CPU is reading an address that an active OAM DMA or HDMA is currently stealing cycles from, and *rewrites `addr`* to what the DMA unit would actually present. This is the kind of cycle-level fidelity that makes SameBoy accurate: during DMA, the bus is contested, and SameBoy models the contention rather than pretending the CPU has exclusive access.
3. **Cheat application** — `GB_apply_cheat(gb, addr, &data)` lets cheat codes intercept reads.
4. **Open-bus decay** — for main-bus reads below `0xFF00`, SameBoy tracks `gb->data_bus` and `data_bus_decay_countdown`: the value a floating bus "remembers" decays over time, matching real hardware where reading an unconnected bus returns the last driven value with capacitive decay.

Writes (`GB_write_memory`, memory.c:1821) go through `write_map[addr >> 12]` (memory.c:1871) after a `write_memory_callback` hook — used by the debugger and by features that need to observe/intercept writes (e.g. the printer accessory, cheat engine writes).

`GB_safe_read_memory` (memory.c:823) is the "don't touch anything" variant used by the emulator core when it needs a peek without side effects — it even force-handles `0xFF00` (joypad) specially because reading that register has hardware side effects on real silicon.

### 1.3 MBCs — how cartridge banking actually works

The mask ROM in a cartridge is far bigger than 32 KiB, but the CPU only sees 16 KiB of ROM space (`0x0000–0x7FFF`). The **Memory Bank Controller** is a tiny state machine inside the cartridge that translates CPU addresses into physical ROM/RAM locations. SameBoy detects the MBC type from the cartridge header byte at `0x147–0x149` via a lookup table in `mbc.c`:

```c
{ GB_MBC1, true, true, false, false},  // 0x03h  MBC1+RAM+BATTERY
{ GB_MBC3, false, true, true, false},  // 0x0Fh  MBC3+TIMER+BATTERY
{ GB_MBC5, true, true, false, true },  // 0x1Dh  MBC5+RUMBLE+RAM+BATTERY
```

Each entry encodes: MBC family, `has_ram`, `has_battery`, `has_rtc` (real-time clock), `has_rumble`. `GB_MBC1/2/3/5/7` plus special-cases `GB_HUC3`, `GB_CAMERA`, `GB_TAMA5` — SameBoy supports some pretty exotic carts.

How banking works mechanically:

- **MBC1** is the quirky one — it has two banking *modes*. In mode 0, `0x2000–0x3FFF` selects the upper 5 bits of the ROM bank and `0x4000–0x5FFF` selects the RAM bank (or upper ROM bits in mode 1). Mode 1 (`0x6000` write) remaps `0x0000–0x3FFF` too, giving access to ROM banks 0x00, 0x20, 0x40, 0x60 — which is how MBC1 carts expose >2 MiB. SameBoy's `mbc.c` keeps `current_rom_bank` / `current_ram_bank` style state and `GB_update_mbc_mappings()` re-points the `read_map`/`write_map` page handlers (or adjusts bank offsets) whenever a bank register changes.
- **MBC3** adds a real-time clock: `0x6000–0x7FFF` writes select among `RAM bank / RTC register S, M, H, DL, DH` and `0x08–0x0C` latch the RTC. `has_rtc` carts get a `GB_RTC` state block ticked by the divider.
- **MBC5** is the modern workhorse — 8-bit ROM bank at `0x2000–0x3FFF`, 4-bit RAM bank at `0x4000–0x5FFF`, and on `0x1C–0x1E` carts a rumble motor input via `has_rumble`.
- **MBC7** (accelerometer, e.g. Kirby Tilt 'n' Tumble) gets its own path entirely.

The key SameBoy design decision: **bank switching is just another memory-mapped I/O write**. When the game writes `0x01` to `0x2000`, the write handler for that page (installed by the MBC reset code) latches the bank number; subsequent reads through `read_map` for `0x4000–0x7FFF` transparently resolve to `rom + bank*0x4000`. No CPU involvement, no traps — the illusion is complete because the bus *is* the interface.

---

## 2. The SM83 CPU & Cycle-Accurate Timing

### 2.1 Registers

The Sharp SM83 is a Z80/8080 hybrid (Game Boy's actual die is a modified Sharp SM83, not an 8080 clone like early docs claimed). SameBoy's `GB_gameboy_t` holds registers as a union array — see `GB_REGISTER_ORDER` in `gb.h`:

```c
#define GB_REGISTER_ORDER a, f, b, c, d, e, h, l
```

with `GB_REGISTER_AF, GB_REGISTER_BC, GB_REGISTER_DE, GB_REGISTER_HL, GB_REGISTER_SP, GB_REGISTER_PC` indexing them. Note the **`AF` flag layout quirk**: the register pair is stored `a, f` (or `f, a` depending on `__BYTE_ORDER__` — there are literally `#if __BYTE_ORDER__ == __ORDER_BIG_ENDIAN__` swaps in gb.h) because the Z80-inherited flags live in the *high* byte of `AF` on the real bus.

The flag register `F` uses the standard Z80-ish layout: `Z` (zero), `N` (subtract), `H` (half-carry), `C` (carry), plus two unused bits — but the SM83 also borrows Z80's undocumented behavior in a few ALU paths, which SameBoy reproduces because it implements the actual instruction semantics, not an approximation.

### 2.1.1 Interrupts

Two registers gate interrupts: `IE` at `0xFFFF` (memory-mapped!) and `IF` at `0xFF0F`. The five sources:

| Vector | Source | Trigger |
|---|---|---|
| `0x40` | VBlank | LY wraps 153→0 |
| `0x48` | STAT | Mode 1/2 set, LYC==LY match, or writing STAT with bits 3–5 armed |
| `0x50` | Timer | TIMA overflows |
| `0x58` | Serial | SIO transfer complete |
| `0x60` | Joypad | P1 pin transition (edge-triggered) |

`IME` (interrupt master enable) is the CLI-equivalent flag — SameBoy stores it on the CPU state and the instruction stepper checks `IME && (IE & IF)` after every instruction boundary. On accept, the CPU pushes `PC` to the stack and vectors to the fixed address; the handler ends with `EI` + `RETI`.

### 2.2 T-cycles vs M-cycles — the timing model

This is where "cycle-accurate" earns its name. The SM83's master clock runs at **4.194304 MHz** (CGB doubles to 8.388608 MHz via `cgb_double_speed`). Every instruction takes an integer number of **T-cycles** (clock ticks), and T-cycles group into **M-cycles** of 4 T-cycles each — one M-cycle is one memory bus access.

SameBoy's `timing.c` doesn't run a naive "one instruction = N ticks" loop. It keeps a **pending-events scheduler**: the CPU, PPU, timer, APU, and serial unit all post events at specific T-cycle offsets, and `GB_run_frame`/the tick loop fires whichever event is due next. Consequences you can actually see in the code:

- `gb->double_speed_alignment` — CGB speed-switch writes (`0xFF4D` bit 0) don't take effect mid-instruction; SameBoy aligns the switch to the next M-cycle boundary, matching hardware.
- `gb->apu.apu_cycles += 1 << !gb->cgb_double_speed` — the APU is clocked in *audio* time, which runs at half rate in double-speed mode, so SameBoy literally shifts the cycle accumulator rather than fixing it up later.
- DMA stealing: when OAM DMA (`0xFF46`) fires, it owns the bus for ~160 M-cycles (640 T-cycles); the CPU is stalled and — per §1.2 — memory reads during that window get redirected. This is why slow games exist: it's not emulation overhead, it's the hardware being slow.

For PuppetMon's WASM build this matters practically: `GB_run_frame` steps the machine one frame (70224 T-cycles ≈ 16.74 ms at DMG speed) and the JS/WASM boundary only crosses once per frame — the entire cycle-accurate interior never leaves native code.

---

## 3. The PPU Pipeline

SameBoy doesn't have a `ppu.c` — the PPU is woven through `memory.c` (register side effects), `display.c` (rendering/color), and `timing.c` (the scanline clock). That fusion *is* the architecture: on hardware the PPU and CPU literally share the bus, so modeling them as cooperating state machines on one tick loop is the honest approach.

### 3.1 The display timeline

One frame = **154 scanlines × 456 T-cycles** ≈ 70224 T-cycles:

- **LY 0–143**: visible scanlines. Each line passes through the four PPU modes.
- **LY 144–153**: VBlank — the PPU is idle-ish; this is when games do logic, audio updates, and OAM DMA for the *next* frame.
- **LY 153**: the "extra" line real hardware has; STAT can flag it.

`gb->ly_for_comparison` vs `gb->io_registers[GB_IO_LYC]` drives the LYC coincidence flag (STAT bit 2) — visible in `GB_STAT_update` (display.c:523), which also masks STAT mode bits while DMA owns mode-2 time (`if (GB_is_dma_active(gb) && (STAT & 3) == 2)` — DMA literally rewrites the mode field, a beautiful hardware-accurate hack).

### 3.2 The four modes per scanline

| Mode | Name | Duration | What happens |
|---|---|---|---|
| 2 | OAM Scan | ~80 T-cycles | The PPU reads sprite data from OAM (`0xFE00–0xFE9F`) into its internal 8-sprite scan buffer, checking X/Y ranges against the *next* scanline |
| 3 | Drawing (Pixel Transfer) | variable ~172–289 T | Background/window tiles are fetched and shifted through the **FIFO** — 8 pixels at a time — while sprites are fetched in parallel; the pipeline is famously 3 tiles deep on real hardware |
| 0 | HBlank | ~204 T-cycles | The finished scanline is pushed to the LCD controller; CPU can touch VRAM/OAM freely |
| 1 | VBlank | lines 144–153 | No rendering; STAT mode = 1, VBlank interrupt fires once on entry |

The mode number lives in STAT bits 0–1. Mode transitions themselves are events on the timing scheduler — entering Mode 2/1 can raise the STAT interrupt if the corresponding enable bit (STAT bit 3/4/5) is set, which is exactly what `gb->mode_for_interrupt` and `stat_interrupt_line` (display.c:545+) model.

### 3.3 Tile pipeline & layers

- **Background**: tilemap at `0x9800–0x9BFF` or `0x9C00–0x9FFF` (SCX/SCY scroll, `LCDC` bit 3 selects the map, bits 4–6 the tile data area at `0x8000`/`0x8800`/`0x9000`).
- **Window**: same tile system, positioned by `WX`/`WY`, layered over BG.
- **Sprites**: 40 entries × 8 bytes in OAM (`0xFE00`), 8×8 or 8×16 (`LCDC` bit 2), priorities resolved per-scanline in Mode 2 — earlier OAM index wins ties; `OBP0`/`OBP1` palettes; CGB adds 10×10/8×8 sprite variants and per-sprite palette+bank+priority attributes in the high OAM byte (`gb->oam` corruption quirks aside).
- **CGB**: two 8 KiB VRAM banks (`VBK` at `0xFF4F`), 64-color palettes in `BCPS`/`BCPD` (`0xFF68/0xFF69`), and `color_correction_mode` post-processing in `display.c` — SameBoy even ships Agb-border and SGB border `.inc` files in `Core/graphics/` for hardware-accurate borders.

The **FIFO** is the crucial microarchitectural detail: the PPU doesn't draw pixels, it draws *tiles* — 8-pixel slices pushed through a shift register, mixing BG/window/sprite streams by priority each pixel. SameBoy reproduces this in its scanline renderer because games *depend* on mid-scanline effects (status bars, raster splits) that only work if the pipeline timing is right.

---

## 4. APU, Joypad & the Remaining I/O

### 4.1 APU — four channels, one frame sequencer

`apu.h` models the DMG/CGB audio chip faithfully — including the register-level quirks:

- **CH1/CH2 — Pulse**: `square_channels[2]` with sweep (CH1 only, `NR10–NR12`), duty cycles, length counters, envelopes. `channel_1_restart_hold`, `channel1_completed_addend` — SameBoy tracks the sweep's weird "completed" state because games glitch on it.
- **CH3 — Wave**: `wave_channel` — 32-sample 4-bit wave RAM at `NR30–NR34`, volume shift, and the famous "wave RAM access corrupts output" hardware bug which SameBoy reproduces.
- **CH4 — Noise**: `noise_channel` with LFSR (`locked`/`clock`/`should_lock` flags model the FYNO/FOSY taps) — the width-mode bit that famously inverts the LFSR feedback.
- **Frame sequencer**: 64-step sequence clocking length counters, sweeps, and envelopes at 256 Hz — `lf_div` exists because the APU runs at 2 MHz while channels 1/2/4 effectively tick at 1 MHz.
- **Mixer**: `MAX_CH_AMP 0xFF0`, `CH_STEP` — the 4-bit-per-channel → 8-bit-mixed DAC model with per-channel mute (`channel_muted[GB_N_CHANNELS]`) — that's how SameBoy implements the pan bits on CGB.

### 4.2 Joypad — `0xFF00` (`P1`)

The pad is a **2×2 matrix scanned by the PPU's sibling I/O**, not buttons:

- Upper nibble of `P1` selects the row group: bits 4–5 = `00` buttons (Right/Left/Up/Down), `01` = A/B/Select/Start; `10`/`11` are unused.
- Lower nibble = column inputs; a pressed button pulls its column low.
- `joypad.c` polls the matrix and — critically — can raise the **`0x60` joypad interrupt** on pin transitions, which is how games do responsive input without busy-polling.

### 4.3 The rest of the I/O page

`gb->io_registers[]` is indexed by the `GB_IO_*` enum — `GB_IO_JOYP`, `GB_IO_SC`, `GB_IO_DIV`, `GB_IO_TIMA`, `GB_IO_LCDC`, `GB_IO_STAT`, `GB_IO_SCX`, `GB_IO_SCY`, `GB_IO_LY`, `GB_IO_LYC`, `GB_IO_IF`, `GB_IO_NR10`… `GB_IO_PCM12/PCM34` (the PCM debug outputs at `0x76/0x77` — real registers games can use to leak audio state!). Serial (`SB`/`SC` at `0xFF01/0xFF02`) and the CGB extras (`KEY1` at `0xFF4D` for double-speed, `RP` at `0xFF56` for CGB infrared) round out the page.

---

## 5. Why this architecture matters for PuppetMon

PuppetMon compiles SameBoy's `Core/` to WASM and streams frames to a React frontend. The design pays off directly:

- **One tick loop**: CPU + PPU + APU + timers all advance inside `GB_run_frame` — the JS side never sees sub-frame state, so the WASM boundary stays at 60 Hz.
- **Memory callbacks are the cheat/modding surface**: `read_memory_callback`/`write_memory_callback` + `GB_apply_cheat` are exactly the hooks an effect-proposal system (like `roms/sameboy` text proposals) would use to inject RAM watches without patching CPU emulation.
- **The `GB_gameboy_t` monolith is serializable**: `save_state.c` exists precisely because all machine state lives in one struct — that's how PuppetMon can snapshot/resume sessions, rewind, or run deterministic replays for spectating.

**TL;DR for the next contributor:** SameBoy is a bus emulator, not a chip emulator. `read_map`/`write_map` page tables + `GB_gameboy_t` + a T-cycle event scheduler = a Game Boy. Everything else — MBC banking, PPU modes, APU channels, DMA bus contention — is a consequence of taking the memory map seriously.

---

### References (SameBoy source, commit `ea667ad`)

- `Core/memory.c` — `GB_read_memory` (L776), `GB_write_memory` (L1821), `read_map`/`write_map` (L758/L1803), DMA redirection, open-bus decay
- `Core/mbc.c` / `mbc.h` — cartridge type table, `GB_update_mbc_mappings`
- `Core/gb.h` — `GB_gameboy_t` state struct, `GB_REGISTER_ORDER`, `GB_IO_*` enum, `cartridge_type`
- `Core/sm83_cpu.c` / `.h` — SM83 instruction execution
- `Core/timing.c` — T-cycle scheduler, double-speed alignment, APU cycle accumulation
- `Core/display.c` — `GB_STAT_update` (L523), LCD status callbacks, color correction
- `Core/apu.c` / `apu.h` — 4-channel APU, frame sequencer, mixer (`MAX_CH_AMP`, `CH_STEP`)
- `Core/joypad.c` — matrix scanning, `0x60` interrupt
