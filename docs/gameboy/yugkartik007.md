# Game Boy Hardware Architecture — a SameBoy-source-grounded breakdown

*Author: @yugkartik007 · Pinned core: SameBoy v1.0.5 @ `ea667ad79aa28409f034b1fd6da7304e1844750d`*

This is not a Pan Docs rewrite. Every section below maps to code that actually
exists in the pinned `Core/` tree (`memory.c`, `sm83_cpu.c`, `display.c`,
`apu.c`, `joypad.c`, `mbc.c`, `timing.c`), because PuppetMon ships that exact
core in `packages/sameboy/`. Where I quote behavior, it's behavior you can find
in those files at the pinned commit.

---

## 1. The machine at 60 fps: what a frame actually is

Before the memory map, the mental model that makes everything else click:

- The DMG/CGB CPU (Sharp **SM83**) runs off the same oscillator as the PPU.
  One **T-cycle** = one 4.19 MHz tick (DMG). **M-cycle** = 4 T-cycles.
  CGB in double-speed mode (KEY1 bit 7) halves all of this.
- The PPU draws one **scanline** per **456 T-cycles** (`display.c`'s
  line-cycle budget), 154 lines per frame (`LY` = 0..153) →
  456 × 154 = 70,224 T-cycles/frame ≈ 59.7275 Hz.
- SameBoy does **not** tick the CPU "then" the PPU. `timing.c` interleaves
  everything onto one cycle stream: the CPU asks for N cycles to execute an
  instruction, and SameBoy advances the PPU, APU, timers, and DMA units by
  those same N cycles *inside* that window. This is what "cycle accurate"
  means in practice — not "fast", just *ordered correctly* relative to
  hardware events.

That single idea explains 90% of SameBoy's structure: one time domain,
every subsystem a consumer of it.

---

## 2. Memory map (`0x0000–0xFFFF`) and how SameBoy routes it

The 16-bit address space, from the perspective of the SM83's bus:

| Range | Region | Notes |
|---|---|---|
| `0x0000–0x3FFF` | ROM bank 00 | first 16 KiB; boot ROM overlays it until `GB_IO_BANK` (0x50) write unmasks it |
| `0x4000–0x7FFF` | ROM bank NN | MBC-switchable |
| `0x8000–0x9FFF` | VRAM | 8 KiB DMG / 16 KiB CGB (two banks via `VBK` 0x4F) |
| `0xA000–0xBFFF` | External (cart) RAM | 8 KiB window, MBC-gated |
| `0xC000–0xDFFF` | WRAM | 8 KiB DMG / 32 KiB CGB (8 banks via `SVBK` 0x70) |
| `0xE000–0xFDFF` | Echo RAM | mirror of WRAM 0xC000– |
| `0xFE00–0xFE9F` | OAM | 40 sprite slots × 4 bytes |
| `0xFEA0–0xFEFF` | prohibited | reads return garbage on real HW |
| `0xFF00–0xFF7F` | I/O registers | the `GB_IO_*` enum in `gb.h` |
| `0xFF80–0xFFFE` | HRAM | 127 bytes; where the DMA routine must live |
| `0xFFFF` | IE | interrupt enable |

### How SameBoy actually implements this

There is no "address decoder" table. `memory.c` decomposes the space into
static handler functions — `read_rom`, `read_mbc_rom`, `read_vram`,
`read_mbc_ram`, `read_banked_ram`, `read_ram` — and `GB_read_memory` /
`GB_write_memory` select between them by address range. The IO tail
(`0xFF00–0xFF7F`) is a giant `switch` over the `GB_IO_*` enum, and the
*behavioral* detail lives in each case:

- `GB_IO_DIV` (0x04) doesn't return a stored register; it returns
  `gb->div_counter >> 8` — the upper byte of a free-running 16-bit counter.
  That's why DIV "resets" on writes and keeps ticking otherwise.
- `GB_IO_TIMA` (0x05) returns 0 while `gb->tima_reload_state ==
  GB_TIMA_RELOADING` — emulating the hardware quirk where TIMA reads as 0
  during the 4-cycle reload window after overflow. Most emulators miss this.
- `GB_IO_HDMA5` (0x55) reads `((hdma_steps_left - 1) & 0x7F) | (hdma_on ? 0 : 0x80)`
  — the transfer-length/format register is *live state*, not storage.
- `GB_IO_PCM12`/`GB_IO_PCM34` (0x76/0x77) call `GB_apu_run()` *at read time*
  and return the mixer's current sample amplitudes — the CPU can literally
  spy on the audio output, which some games use for timing.
- `GB_IO_JOYP` (0x00) sets `gb->joyp_accessed = true` and calls
  `GB_timing_sync()` — reads have side effects on the PPU/APU pipeline
  because the joypad matrix changes take effect mid-line.

### Bus conflicts are emulated, not abstracted

The `bitwise_glitch_*` and `oam_bug_*` function families in `memory.c`
(secondary/tertiary/quaternary variants per DMG/MGB/SGB2 revision) exist
because on real hardware, writing to OAM while the PPU is also reading it
produces *bitwise-corrupted* results, and the exact corruption pattern
differs per hardware revision. SameBoy models these instead of pretending
memory is always coherent. This matters for the crowd-streaming use case:
games that abuse OAM timing will *not* silently break under load.

### The opaque core object

`gb.h` defines a public `GB_gameboy_s` that is just
`uint8_t __internal[sizeof(GB_gameboy_internal_s)]` — deliberate PIMPL.
The emulator embedding PuppetMon can never reach into PPU internals; it gets
`GB_get_direct_access()` handles (see the `GB_DIRECT_ACCESS_BGTILEMAP_*`,
`GB_DIRECT_ACCESS_OAM`… enum) for the few regions where raw pointer access
is legitimately faster than the API. This is exactly the discipline our
`sameboy-wasm` wrapper keeps: opaque handle in, function calls out.

---

## 3. SM83 CPU — the Sharp core

File: `sm83_cpu.c` (~2,800 lines at the pinned commit).

### Registers

Six 16-bit registers, exposed in `gb.h` as the `GB_REGISTER_AF/BC/DE/HL/SP/PC`
enum. The pairs are real 16-bit values, but the A/F, B/C, D/E, H/L halves are
individually addressable in the ISA. `F` is not a normal register — only four
bits exist, defined in `gb.h`:

```
GB_CARRY_FLAG      = 0x10  (C)
GB_HALF_CARRY_FLAG = 0x20  (H)  — BCD adjust uses this
GB_SUBTRACT_FLAG   = 0x40  (N)
GB_ZERO_FLAG       = 0x80  (Z)
```

The half-carry flag is the one that trips people up: it's set by carries out
of bit 3 (low nibble), and the `DAA` instruction reads both H and N to decide
how to adjust — which is why `DAA` is famously the trickiest opcode to make
pass-blit tests on.

### Interrupts: the three-register dance

- **IF** (0x0F) — interrupt *flag* register: 5 bits for VBlank/STAT/Timer/
  Serial/Joypad. It's *not* a latch in hardware — it's an open-drain line
  that stays asserted as long as the condition persists.
- **IE** (0xFFFF) — mask.
- **IME** — the master switch, flipped only by EI/DI/RETI.

SameBoy's interrupt sequence respects the *halt* behavior: `HALT` with IME=0
doesn't sleep — it does a "halt bug" PC desync on some revisions (a real DMG
bug emulated in `sm83_cpu.c`), and interrupt dispatch takes 20 T-cycles,
pushing PC and vectoring to the fixed handler addresses:
`0x40` VBlank, `0x48` STAT, `0x50` Timer, `0x58` Serial, `0x60` Joypad.

### T-cycles vs M-cycles

Every SM83 instruction costs a whole number of M-cycles (4, 8, 12…, up to 24
for some interrupt-ish sequences). What makes SameBoy cycle-*accurate* rather
than cycle-*counting* is that each internal M-cycle boundary is a point where
memory bus effects can surface: `GB_read_memory` may observe PPU-modified OAM
mid-instruction, `DIV` may tick between two reads of the same instruction,
and so on. SameBoy's CPU loop yields to `timing.c` *per M-cycle*, not per
instruction.

---

## 4. PPU — the Pixel Processing Unit

File: `display.c`. Register surface: LCDC (0x40), STAT (0x41), SCY/SCX
(0x42/43), LY (0x44), LYC (0x45), BGP/OBP0/OBP1 (0x47–49), WY/WX (0x4A/4B),
and the CGB palette indirection registers (BGPI/BGPD/OBPI/OBPD at 0x68–0x6B).

### The four modes, per scanline

Each of the 154 lines is 456 T-cycles, split:

| Mode | Name | Duration (DMG, nominal) | What happens |
|---|---|---|---|
| 2 | OAM scan | 80 T-cycles | PPU scans OAM, picks up to 10 sprites for this line |
| 3 | Drawing | 168–291 T-cycles (**variable**) | pixel FIFO churns; length depends on sprite count, window, scrolling |
| 0 | HBlank | 456 − (mode 2 + mode 3) | nothing draws; HBlank DMA (CGB) can run |
| 1 | VBlank | lines 144–153 | 10 lines of nothing; VBlank interrupt fires once at LY=144 |

The critical non-obvious fact: **mode 3 is variable-length**. A naive
emulator gives it a constant 168 T-cycles; SameBoy models the actual
sprite-fetch penalty, window-start penalty, and scroll-penalty so that
raster-effect games (preloading SCX writes mid-line) display exactly like
hardware. The `LY` register reads back the *current* line; `LYC` compare
fires the STAT interrupt on match (a separate bit in STAT controls which
STAT sources are enabled).

### The pixel FIFO — why it's hard

SameBoy implements the PPU as two synchronized FIFOs (background + sprite),
each 16 pixels deep, fed by fetchers that run at a fixed 2-T-cycle-per-step
cadence. Sprites don't "draw" — they *inject* pixels into the sprite FIFO
when the fetcher reaches their X position, and priority is resolved
per-pixel: BG-vs-OBJ (LCDC bit 0), OBJ-vs-OBJ (lowest X wins; on CGB,
lowest OAM index if OPRI (0x6C) is set), palette bit 0 transparency, and
BG color 0 wins over OBJ in "BG priority" OBJ attribute bit 7.

Getting this wrong is why so many hobby emulators have one-frame-late sprite
glitches. SameBoy's `display.c` is unapologetically the biggest, hairiest
file in `Core/` for exactly this reason.

### CGB additions

- Two VRAM banks (`VBK` 0x4F): bank 0 tiles/maps, bank 0/1 map *attributes*
  (palette, bank, X/Y flip, priority) live in bank 1.
- 8 BG palettes + 8 OBJ palettes (BGPD/OBPD via index registers, auto-increment
  bit 7), readable at any time unless `cgb_palettes_blocked` (SameBoy tracks
  the IR/PSM block signal).
- HDMA: general-purpose or HBlank-triggered DMA (HDMA1–5, 0x51–0x55), which
  the `read_high_memory` path honors on each HBlank boundary.

---

## 5. APU — four channels and a frame sequencer

File: `apu.c`. Register surface: NR10–NR52, plus wave RAM at 0x30–0x3F.

| Channel | Type | Register block | Quirk |
|---|---|---|---|
| 1 | Pulse + sweep | NR10–14 | frequency sweep unit (NR10) can overflow and kill the channel |
| 2 | Pulse | NR21–24 | duty cycle (12.5/25/50/75%) via NR21 bits 6–7 |
| 3 | Wave | NR30–34 | plays 32 4-bit samples from wave RAM; on DMG, reading wave RAM while ch3 is fetching returns the byte currently being played (SameBoy models this) |
| 4 | Noise | NR41–44 | LFSR; NR43's divisor + width bit set the "pitch" of the noise |

**The frame sequencer is the beat keeper**: a 512 Hz clock (derived by
dividing the 4.19 MHz main clock by 8192) that steps length counters,
envelopes, and sweeps on alternating ticks. It does not run off its own
oscillator — SameBoy advances it from `timing.c` alongside everything else.

**Everything is mixed in analog, sort of**: NR50 (master volume + channel
pan L/R) and NR51 (per-channel enable per side) feed a simple 4-input DAC
per side. SameBoy's mixer also exposes PCM12/PCM34 as live reads (see §2)
because games like *Mario Paint*-era titles used them as a poor-man's
audio-timebase.

---

## 6. Joypad I/O — the matrix, the switch, the interrupt

File: `joypad.c`. One register: JOYP (0x00).

The Game Boy has 8 buttons wired as a 2×4 matrix. Writing bit 4 (0x10) low
selects the direction group (Right/Left/Up/Down); writing bit 5 (0x20) low
selects the action group (A/B/Select/Start). The low nibble then reads the
selected group, *active-low* (0 = pressed).

SameBoy models a few hardware behaviors people usually skip:

- **The "both selected" mode** (bits 4 and 5 both low) ANDs the two groups —
  which is why games that poll this mode (e.g. for the SGB border-management
  trick) behave differently.
- **`joyp_switching_delay` / `joyp_switch_value`**: after a write to JOYP,
  the result isn't valid until a few T-cycles later — the read returns the
  old group selection with the new one masked in. This is modeled in the
  `GB_IO_JOYP` read case and matters for extremely tight poll loops.
- **The Joypad interrupt** (IF bit 4) fires on a *button press edge* —
  specifically when any selected-button line goes from high to low while
  that group is selected. Games using it for wake-from-stop rely on this
  exact edge behavior.

For PuppetMon this is the surface Crowd Control hooks: we don't need to fake
key events into a browser input stack — we call the same JOYP write/read
path the real CPU would, through the wrapper API, and the core's interrupt
logic takes care of the rest.

---

## 7. Putting it together: the frame pipeline end-to-end

One VBlank interval, in SameBoy execution order:

1. `timing.c` advances the global cycle counter.
2. At LY=144, PPU enters mode 1 → VBlank interrupt (IF bit 0) latches.
3. CPU (if IME=1) vectors to 0x40; the game's handler typically:
   - reads JOYP (`joypad.c` matrix poll),
   - uploads OAM via OAM DMA (0x46) — `memory.c`'s DMA engine copies 160
     bytes from any source to OAM in 160 M-cycles while the PPU is in
     VBlank (safe),
   - prepares scroll/palette/window registers for the next frame.
4. Lines 144–153 tick by; CGB HDMA is inactive in VBlank unless re-armed.
5. LY wraps to 0, mode 2 OAM scan starts, and the next frame's 456-T-cycle
   × 144-line pipeline churns through modes 2→3→0 with all the bus-side
   effects from §2/§4 playing out in exact order.

Everything a stream effect can *do* to a running game is a perturbation of
this pipeline: force a WRAM/HRAM byte (cheat-style), inject a JOYP press
(input-style), or mask ROM bank reads (ROM-hack style). Understanding the
pipeline order is what tells you *when* each perturbation is safe.

---

## 8. Quick-reference cheat sheet

- **Frame**: 70,224 T-cycles ≈ 59.7275 Hz; 154 lines × 456 T-cycles.
- **Mode 3 is variable** (168–291 T-cycles) — never hard-code it.
- **OAM is unsafe during modes 2/3** — OAM DMA must run in mode 0/1.
- **DIV ticks at all times**; writes reset it (edge case: no reset on CGB
  double-speed, it also pauses TIMA briefly).
- **TIMA overflows → 4-cycle reload window where it reads 0**.
- **CGB WRAM/VRAM banks** are per-frame current context, not global.
- **JOYP is active-low and edge-interrupts** — poll loops need debounce.
- **HALT bug**: on DMG, HALT with IME=0 desyncs PC by one byte.
- **OAM corruption patterns differ per hardware revision** (DMG vs MGB vs
  SGB2) — SameBoy's `bitwise_glitch_*` family encodes all of them.

---

*No upstream SameBoy files were modified for this document — it is a
reverse-engineering write-up against the pinned commit. If you want to
verify any claim, the relevant files are `Core/memory.c`, `Core/display.c`,
`Core/sm83_cpu.c`, `Core/apu.c`, `Core/joypad.c`, and the `GB_IO_*` /
flag enums in `Core/gb.h` at `ea667ad`.*
