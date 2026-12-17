# Game Boy Hardware and SameBoy Architecture

This document explains the Game Boy (DMG) and Game Boy Color (CGB) hardware
model used by SameBoy. It identifies the relevant `Core/` modules for Puppet Mon
integration and does not modify upstream emulator source.

> **In plain English:** the CPU can address only 64 KiB at once, so MBC
> hardware swaps larger cartridge ROM/RAM windows into that space. The PPU,
> APU, joypad, DMA, and timers are also registers in that same address space.

## System bus and memory map

The SM83 CPU exposes a 16-bit address bus and an 8-bit data bus. Its
`0x0000-0xFFFF` address space is memory-mapped: games do not use separate I/O
instructions.

| Address range | Hardware region | Puppet Mon relevance |
| --- | --- | --- |
| `0x0000-0x3FFF` | Fixed ROM bank, or boot ROM during startup | Read-only game code |
| `0x4000-0x7FFF` | Switchable cartridge ROM bank | Changes with the cartridge MBC |
| `0x8000-0x9FFF` | VRAM; CGB bank 0 or 1 selected by `VBK` | Display memory for effects |
| `0xA000-0xBFFF` | Cartridge RAM or RTC registers | Save data and cartridge state |
| `0xC000-0xDFFF` | Work RAM; CGB WRAM bank 1-7 can be selected | Runtime game variables |
| `0xE000-0xFDFF` | Echo RAM for part of work RAM | Avoid as normal state storage |
| `0xFE00-0xFE9F` | Sprite Attribute Table (OAM) | 40 sprite entries |
| `0xFEA0-0xFEFF` | Unusable address range | Do not read or write |
| `0xFF00-0xFF7F` | Memory-mapped I/O registers | P1, timer, PPU, APU, and DMA |
| `0xFF80-0xFFFE` | High RAM | Fast CPU scratch RAM |
| `0xFFFF` | Interrupt Enable register (`IE`) | Interrupt source masks |

SameBoy's main routing functions are `GB_read_memory()` and
`GB_write_memory()` in `Core/memory.c`. They dispatch reads and writes by
address and enforce hardware restrictions. `GB_safe_read_memory()` is intended
for debugger-style inspection without normal read side effects.

### Cartridge memory controllers

A Memory Bank Controller (MBC) translates writes to the ROM address window into
bank-selection state:

- **MBC1:** supports ROM and RAM banking modes; ROM bank `0` is remapped away
  from switchable bank `0` in normal operation. Its upper bank bits and banking
  mode can also shift RAM or fixed ROM mapping.
- **MBC3:** uses a 7-bit ROM-bank field, selects one of four SRAM banks or an
  RTC register, and latches RTC seconds/minutes/hours/day into stable reads.
- **MBC5:** uses eight low ROM-bank bits plus one high bit for 9-bit ROM
  indexing, plus four RAM-bank bits; selected RAM-banking state can also control
  rumble on rumble cartridges.

SameBoy implements these register-write rules in `Core/mbc.c`, then updates
its memory-page mappings used by `Core/memory.c`. The same cartridge state must
also be included in save-state serialization so an injected effect or loaded
save cannot resume with a stale bank mapping.

Puppet Mon effects must go through the emulator API rather than writing around
SameBoy's memory routing. Direct mutation can invalidate save state, take input
at the wrong frame, or alter a value while the CPU or PPU is in progress.

## SM83 CPU and timing

The Game Boy CPU is the Sharp SM83. It uses register pairs `AF`, `BC`, `DE`,
and `HL`, plus `SP` and `PC`. `F` contains Zero, Subtract, Half-Carry, and Carry
flags.

The CPU is interrupt-driven. `IME` is the master-enable flip-flop, `IE`
(`0xFFFF`) names enabled sources, and `IF` (`0xFF0F`) records pending sources.
Interrupt priority is VBlank, LCD STAT, Timer, Serial, and Joypad. Their vectors
are `0x0040`, `0x0048`, `0x0050`, `0x0058`, and `0x0060`.

SameBoy implements instruction and bus behavior in `Core/sm83_cpu.c`. Timing
logic and hardware-cycle coordination are spread across `Core/timing.c` and
other subsystem files. One M-cycle is four T-cycles. Normal DMG clock speed is
4,194,304 Hz (1,048,576 M-cycles per second); CGB double-speed mode doubles the
CPU and bus clock.

Effects should not be applied by repeatedly changing memory after each CPU
step. Timers, DMA, audio, serial transfer, and PPU state can advance within an
instruction. Queue an effect until a known frame boundary and apply it once.

## PPU and frame pipeline

The PPU outputs a `160x144` picture. A complete frame consists of 154 scanlines
at 456 T-cycles per scanline:

- Scanlines `0-143`: visible image
- Scanlines `144-153`: VBlank
- OAM scan and pixel drawing occur while the CPU may have restricted VRAM/OAM
  access

> **In plain English:** the PPU paints one scanline in a strict sequence. Mode
> 2 finds sprites, Mode 3 mixes tile/sprite pixels, and Mode 0 is the quiet
> line gap used for HBlank work. Mode 1 gives the CPU a frame-sized VBlank
> period to update graphics.

On each visible scanline, the PPU normally progresses through Mode 2
(OAM scan), Mode 3 (drawing), and Mode 0 (HBlank). VBlank uses Mode 1.
SameBoy tracks this work in `Core/display.c`.

The background and window use 8x8 tiles from VRAM. A tile is stored as a
two-bitplane, 16-byte image, and CGB palette/VRAM attributes can change how
the tile is displayed. Sprites use 4-byte OAM entries and may overlap
background pixels according to hardware priority rules.

SameBoy keeps pixel data in the background/window and sprite FIFOs in
`Core/display.c`. Background/window tiles are fetched into a FIFO, and sprite
pixels are overlaid according to CGB/DMG palette and priority rules. VBlank
begins at `LY=144`; `LY=153` ends one frame before the next `LY=0`.

Puppeteer effects that change graphics should:

1. Wait for VBlank or a safe HBlank callback.
2. Modify registered VRAM/palette state through emulator APIs.
3. Preserve frame state and reschedule the effect with a cooldown.
4. Restore temporary values instead of leaving inconsistent CGB tile banks.

## APU and audio

SameBoy models four channels in `Core/apu.c`:

1. Pulse channel 1 with frequency sweep
2. Pulse channel 2 with no sweep
3. Wave channel backed by 32 4-bit samples
4. Noise channel backed by a linear-feedback shift register

Each channel uses memory-mapped registers for trigger, length, duty/wave,
envelope or sweep, and master enable state. The 512 Hz frame sequencer advances
length, sweep, and envelope clocks at their smaller derived frequencies.
Effects that alter channel state should use short, bounded changes and restore
saved settings where appropriate.

## Joypad input

The D-pad and action buttons share an active-low 2x4 matrix in `0xFF00`
(`P1/JOYP`). The CPU selects an action or D-pad row, then reads button bits
from `P10-P13`. A `1` to `0` transition can request the Joypad interrupt.

SameBoy models this behavior in `Core/joypad.c`. Puppet Mon controller takeover
should inject button state through the emulator's joypad API and maintain
previous state. Hold duration, cooldown, and host authorization belong outside
the emulator core; the core presents the resulting button state to the ROM.

## Recommended Puppet Mon integration boundaries

- **Observe and emit:** expose frame, PPU, joypad, and timer events through
  the Wasm package without exposing raw C pointers to application code.
- **Apply effects:** queue them in the browser host and apply one bounded
  mutation at the next safe emulator callback.
- **Protect ROM state:** never treat arbitrary viewer text as memory addresses.
  Every effect should be declared and validated against an allowlist.
- **Persist safely:** keep save batteries and emulator save state as emulator
  assets; do not expose or store arbitrary ROM files.
- **Test timing:** verify effects at normal and double-speed clocks and across
  DMG/CGB compatibility differences.

## Core module map

| SameBoy module | Responsibility |
| --- | --- |
| `Core/memory.c` | 16-bit bus routing, memory maps, DMA, and memory callbacks |
| `Core/mbc.c` | Cartridge ROM/RAM/RTC memory-bank switching |
| `Core/sm83_cpu.c` | Registers, instruction execution, interrupts, and HALT/STOP behavior |
| `Core/timing.c` | M-cycle/T-cycle coordination and peripheral scheduling |
| `Core/display.c` | Scanlines, modes, tile/sprite FIFO, palettes, and framebuffer |
| `Core/apu.c` | Pulse, wave, noise, mixer, and frame sequencer |
| `Core/joypad.c` | Active-low button matrix and Joypad interrupt state |
