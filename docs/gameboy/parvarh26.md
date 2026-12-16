# Game Boy (DMG/CGB) & SameBoy Core Hardware Architecture Breakdown

> **Author:** Parv Arhatia (`@parvarh26` | Discord: `parvarhatia_00728`)  
> **Reference Codebase:** Pinned `packages/sameboy/Core/` (`gb.h`, `memory.c`, `sm83_cpu.c`, `timing.c`, `display.c`, `apu.c`, `joypad.c`)

This document maps the Nintendo Game Boy (DMG & CGB) hardware subsystems directly to the cycle-accurate C structures and dispatch pipelines inside the pinned SameBoy core in `packages/sameboy/Core/`. Every section pairs systems-level hardware detail (registers, buses, cycle timing, and SameBoy symbols) with a plain-English mental model of why the silicon works that way.

---

## 1. System Bus & 16-Bit Memory Map (`0x0000–0xFFFF`)

### Plain-English Mental Model
The Game Boy uses **memory-mapped I/O**: the SM83 CPU only sees a single 64 KB address space (`0x0000–0xFFFF`). Reading or writing a specific address doesn't just touch RAM—it may talk to cartridge ROM, Video RAM, Audio registers, Joypad pins, or cartridge bank-switching logic (MBCs).

### Address Space Dispatch in SameBoy (`packages/sameboy/Core/memory.c`)
SameBoy divides the 16-bit address space into 16 4 KB pages and indexes a static function-pointer table `read_map[addr >> 12]` (and `write_map[addr >> 12]`):

| Address Range | Region | Size | SameBoy `read_map` Target / Notes |
| :--- | :--- | :--- | :--- |
| `0x0000–0x3FFF` | Fixed ROM Bank `0` (ROM0) | 16 KB | `read_rom` — permanent vectors/header (`mbc_rom0_bank` for multicarts). |
| `0x4000–0x7FFF` | Switchable ROM Bank (`1..N`) | 16 KB | `read_mbc_rom` — addressed via active `mbc_rom_bank` register. |
| `0x8000–0x9FFF` | Video RAM (VRAM) | 8 KB (×2 CGB banks) | `read_vram` — tile sets (`0x8000–0x97FF`) & BG/Window tile maps (`0x9800–0x9FFF`); CGB bank via `GB_IO_VBK` (`0xFF4F`). |
| `0xA000–0xBFFF` | External Cartridge RAM / RTC | 8 KB window | `read_mbc_ram` — gated by `gb->mbc_ram_enable` (`(value & 0xF) == 0xA`) & `mbc_ram_bank` (or MBC3 RTC when `rtc_mapped`). |
| `0xC000–0xCFFF` | Work RAM (WRAM Bank `0`) | 4 KB | `read_ram` — fixed internal system RAM. |
| `0xD000–0xDFFF` | Work RAM (WRAM Bank `1..7`) | 4 KB | `read_banked_ram` — always bank 1 on DMG; selectable `cgb_ram_bank` via `GB_IO_SVBK` (`0xFF70`) on CGB. |
| `0xE000–0xFDFF` | Echo RAM | ~7.5 KB | `read_ram` — mirrors `0xC000–0xDDFF` internally. |
| `0xFE00–0xFE9F` | OAM (Object Attribute Memory) | 160 B | `read_high_memory` — 40 sprite slots × 4 bytes (`y, x, tile, flags`); locked during Mode 2/3 & OAM DMA. |
| `0xFEA0–0xFEFF` | Unusable / Extra OAM | 96 B | `gb->extra_oam[0xFF00 - 0xFEA0]` — hardware-revision open/zero quirks modeled in SameBoy. |
| `0xFF00–0xFF7F` | I/O Registers | 128 B | `read_high_memory` — Joypad, Timer, Serial, APU (`NR10–NR52` & Wave RAM), PPU, DMA/HDMA, CGB speed/palette regs. |
| `0xFF80–0xFFFE` | HRAM (High RAM) | 127 B | `gb->hram[addr - 0xFF80]` — fast internal SRAM reachable during OAM DMA (`$FFxx` via `LDH`). |
| `0xFFFF` | Interrupt Enable (`IE`) | 1 B | `gb->interrupt_enable` — bitmask controlling which interrupts can vector the CPU. |

### `GB_read_memory` / `GB_write_memory` & Bus Conflicts
In `memory.c`, `GB_read_memory(GB_gameboy_t *gb, uint16_t addr)` and `GB_write_memory(GB_gameboy_t *gb, uint16_t addr, uint8_t value)` model real hardware bus hazards before dispatching through `read_map`/`write_map`:
1. **OAM DMA Bus Interception (`is_addr_in_dma_use`):** When OAM DMA (`0xFF46`) actively streams 160 bytes from `dma_current_src` into OAM over 160 M-cycles, CPU reads/writes on the conflicted bus (`GB_BUS_MAIN` vs `GB_BUS_RAM`) are redirected to `dma_current_src` or trigger CGB/DMG OAM corruption rather than touching HRAM cleanly.
2. **Open-Bus Data Decay:** Reads on `GB_BUS_MAIN` below `0xFF00` latch `gb->data_bus` and reset `gb->data_bus_decay_countdown`, whereas floating/unmapped reads decay to `0xFF` (`Timing` advances decay in `GB_advance_cycles`).

### Memory Bank Controllers (`write_mbc` in `memory.c`, `gb.h`)
Writes into read-only ROM (`0x0000–0x7FFF`) are intercepted by `write_mbc()` based on `gb->cartridge_type->mbc_type`:
- **MBC1 (`mbc1` union struct):** `0x0000–0x1FFF` enables RAM (`(value & 0xF) == 0xA`), `0x2000–0x3FFF` sets 5-bit `bank_low` (`0 -> 1` translation in bank decoding), `0x4000–0x5FFF` sets 2-bit `bank_high` (ROM bits 5–6 or RAM bank), and `0x6000–0x7FFF` toggles `mode` (`0` simple ROM mode vs `1` advanced ROM/RAM banking).
- **MBC3 (`mbc3` struct):** Supports up to 2 MB ROM (`rom_bank` 8-bit) + 32 KB SRAM (`ram_bank`) plus an integrated Real-Time Clock (`rtc_mapped = value & 8`); writing `0x6000–0x7000` latches `rtc_real` into `rtc_latched` and marks `gb->battery_dirty = true`.
- **MBC5 (`mbc5` struct):** Expands ROM banks to 9 bits (`0x2000` writes `rom_bank_low`, `0x3000` writes bit 8 `rom_bank_high`) cleanly allowing bank `0` and supporting 128 KB RAM + cartridge rumble bit (`value & 8` toggles `gb->rumble_strength`).

---

## 2. Sharp SM83 CPU & Cycle-Accurate Stepping (`sm83_cpu.c`, `timing.c`, `gb.h`)

### Plain-English Mental Model
The SM83 CPU sits between an Intel 8080 and a Zilog Z80 (~4.19 MHz T-clock / ~1.05 MHz M-cycles in single speed, doubled to 8.38 MHz in CGB double-speed via `KEY1`). Most emulators run one instruction and lump cycles together afterward; SameBoy ticks peripherals *inside* every memory access so mid-instruction hardware effects (like STAT IRQ timing and OAM corruption) match real silicon.

### Register File & State (`struct GB_gameboy_s` in `gb.h`)
- **Six 16-bit / paired 8-bit registers:** `AF` (`A` Accumulator + `F` Flags `Z N H C`), `BC`, `DE`, `HL`, `SP` (Stack Pointer), and `PC` (Program Counter).
- **Interrupt & Halt Control:** `ime` (`uint8_t`), `ime_toggle` (models the 1-instruction delayed activation of `EI`), `interrupt_enable` (`0xFFFF` IE), `io_registers[GB_IO_IF]` (`0xFF0F` IF), `halted`, `stopped`, and `halt_bug`.

### Cycle Stepping Pipeline (`GB_cpu_run` -> `GB_advance_cycles`)
Inside `sm83_cpu.c`, `GB_cpu_run(GB_gameboy_t *gb)` uses an opcode dispatch table (`opcodes[256]`) plus CB-prefix sub-table (`0xCB`):
1. **T-cycles vs M-cycles:** 1 M-cycle equals **4 T-cycles** in normal speed (SameBoy converts M-cycles passed to `GB_advance_cycles` into an 8 MHz unified internal tick via `cycles <<= 1` when `!gb->cgb_double_speed`, handling both DMG and CGB 2× speed through one timeline).
2. **Per-Access Synchronization:** Helper wrappers `cycle_read()` / `cycle_write()` advance `gb->pending_cycles` and flush them with `GB_advance_cycles()` *right around* `GB_read_memory` / `GB_write_memory`. `GB_advance_cycles()` steps `timers_run`, `GB_joypad_run`, `GB_apu_run`, `GB_display_run`, `GB_dma_run`, `ir_run`, and `rtc_run` in strict lockstep.
3. **Interrupt Vectoring (`0x40–0x60`) & `HALT` Bug:**
   When `interrupt_queue = gb->interrupt_enable & gb->io_registers[GB_IO_IF] & 0x1F` is non-zero:
   - Priority bit `0..4` maps directly to hardware vectors `0x0040` (**VBlank**, bit 0), `0x0048` (**STAT/LCD**, bit 1), `0x0050` (**Timer**, bit 2), `0x0058` (**Serial**, bit 3), and `0x0060` (**Joypad**, bit 4) via `gb->pc = interrupt_bit * 8 + 0x40`.
   - SameBoy models edge cases faithfully: pushing `PC` onto `SP` over two discrete `cycle_write`s (checking mid-dispatch writes to `IF` when `SP == 0xFF10`), triggering `GB_trigger_oam_bug` on `PC`/`SP`, and executing the **HALT bug** (`gb->pc--` if `HALT` wakes when `ime == 0` with pending interrupts).

---

## 3. PPU (Pixel Processing Unit) Pipeline (`display.c`)

### Plain-English Mental Model
The PPU draws a `160 × 144` screen scanline by scanline, racing the CPU. Every visible line performs an **OAM scan** for up to 10 sprites, streams pixels out through two **8-pixel FIFOs** (Background/Window + Object), and rests during **HBlank** before starting **VBlank** on lines `144–153`.

### Frame Timing & PPU Modes (`display.c`)
- **Frame Geometry:** `154` total scanlines (`VIRTUAL_LINES = 154`), `456` T-cycles per line (`LINE_LENGTH = 456`), `70,224` T-cycles per frame (~59.7 Hz).
- **State-Machine Driven Rendering:** `GB_display_run(GB_gameboy_t *gb, unsigned cycles, bool force)` executes a batchable state machine (`GB_BATCHABLE_STATE_MACHINE`) advancing `STAT` (`GB_IO_STAT` bits `0–1`) through four modes:
  - **Mode 2 (`OAM Scan`, `80` T-cycles, `LY 0–143`):** Scans the 40 `object_t` entries (`y, x, tile, flags` in OAM) and latches up to 10 visible sprites per scanline into `gb->visible_objs[]`, `objects_x[]`, `objects_y[]`. OAM reads return `0xFF` to the CPU.
  - **Mode 3 (`Drawing / Pixel Transfer`, ~`172+` variable T-cycles):** Fetches BG/Window tiles + sprites; variable length increases with `SCX & 7` scroll discard, Window activation (`wy_check`), and sprite fetches.
  - **Mode 0 (`HBlank`, `~87–204` T-cycles):** Remainder of `456` cycles; VRAM & OAM become accessible, and CGB HBlank HDMA transfers 16 bytes when `hdma_on_hblank` is armed.
  - **Mode 1 (`VBlank`, `LY 144–153`, `4,560` T-cycles):** Fires VBlank interrupt (`IF |= 1`) on transition into line `144`; safe window for full tilemap/OAM updates (`GB_display_vblank`).

### Tile Decoding, Dual Pixel FIFOs & Priority Mixing
- Each `8 × 8` tile occupies `16` bytes (`2` bytes per row: bitplane `lower` and `upper`, forming 2-bit color indices `0–3`).
- `GB_fifo_t bg_fifo` and `oam_fifo` act as 8-entry circular queues (`fifo_push_bg_row`, `fifo_overlay_object_row`, `fifo_pop`). During `render_pixel_if_possible()`, SameBoy pauses BG scrolling/rendering whenever an enabled sprite at `x == 0` is pending in `n_visible_objs`, pops one BG/Window pixel and one OAM pixel simultaneously, drops leading `SCX & 7` fine-scroll pixels, and resolves **BG-over-OBJ priority** (`bg_priority`, `LCDC_BG_EN`, `LCDC_OBJ_EN`, and DMG `BGP`/`OBP0`/`OBP1` or CGB RGB555 `background_palettes_data`/`object_palettes_data`) before writing the ARGB pixel into `gb->screen[lcd_x + current_line * WIDTH]`.

---

## 4. APU (Audio Processing Unit) & Joypad Matrix I/O (`apu.c`, `apu.h`, `joypad.c`)

### Plain-English Mental Model
The Game Boy generates sound procedurally using four dedicated hardware synthesizers driven by a 512 Hz "conductor" (Frame Sequencer) derived from the `DIV` timer, while controller buttons share only 4 input lines wired into a 2×4 diode matrix.

### APU Channels & Frame Sequencer (`apu.c`, `apu.h`)
- **4 Channels (`GB_channel_t`):**
  1. `GB_SQUARE_1` (Pulse A): Variable duty wave (`12.5%`, `25%`, `50%`, `75%`) + length counter + volume envelope + hardware **frequency sweep** (`NR10–NR14`).
  2. `GB_SQUARE_2` (Pulse B): Same pulse generator + envelope without frequency sweep (`NR21–NR24`).
  3. `GB_WAVE` (Programmable 4-bit Wave): Streams 32 4-bit PCM samples from 16-byte Wave RAM (`GB_IO_WAV_START`, `0xFF30–0xFF3F`, `NR30–NR34`), including SameBoy's DMG wave RAM read/retrigger quirks.
  4. `GB_NOISE` (LFSR Noise): 7-bit or 15-bit Linear Feedback Shift Register + polynomial divisor (`NR41–NR44`) for percussion/SFX.
- **DIV-Clocked Frame Sequencer:** `gb->apu.div_divider` increments at **512 Hz** on falling edges of bit 4 of system `DIV` (bit 5 in CGB double speed), dispatching:
  - **256 Hz** (`(div_divider & 1) == 1`): Length counter clocks (`pulse_length` auto-silences channel in `is_active[]`).
  - **128 Hz** (`(div_divider & 3) == 3`): Channel 1 frequency sweep (`square_sweep_countdown`).
  - **64 Hz** (`(div_divider & 7) == 7`): Volume envelope steps (`tick_square_envelope`, `tick_noise_envelope`).
- **Master Control & Mixing:** `NR52` (`GB_IO_NR52`) toggles `apu.global_enable`, while `NR50`/`NR51` pan channels left/right into `GB_sample_t { left, right }` inside `GB_apu_run()`.

### Joypad Matrix Polling (`0xFF00` / `JOYP`, `joypad.c`)
- The 8 buttons share 4 low active-low input pins (`bits 0–3`), multiplexed by 2 output select lines (`bits 4–5` of `GB_IO_JOYP` at `0xFF00`):
  - **Bit 4 = `0` (`key_selection == 2`):** Polls D-Pad (**Right, Left, Up, Down** into bits `0–3`). `GB_update_joyp()` also clears illegal simultaneous Left+Right or Up+Down states unless `illegal_inputs_allowed` is enabled.
  - **Bit 5 = `0` (`key_selection == 1`):** Polls Action buttons (**A, B, Select, Start** into bits `0–3`).
  - **`0` means pressed (active-low)**, unused bits `6–7` return `1` (`|= 0xC0`), and any high-to-low transition (`previous_state & ~(new_state & 0xF)`) sets bit `4` (`0x10`) in `GB_IO_IF` to raise a **Joypad interrupt**, waking the CPU from `STOP`/`HALT`. SameBoy also emulates physical switch contact bounce via `key_bounce_timing[key]`.
