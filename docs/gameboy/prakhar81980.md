# Game Boy (DMG / CGB) Hardware Architecture & SameBoy Core Pipeline

Low-level hardware reference grounded in the pinned **SameBoy v1.0.5** C core (`packages/sameboy`, commit `ea667ad7`: `Core/gb.h`, `Core/memory.c`, `Core/mbc.c`, `Core/sm83_cpu.c`, `Core/timing.c`, `Core/display.c`, `Core/apu.c`, `Core/joypad.c`) to support PuppetMon's WebAssembly emulator integration and deterministic RAM/input manipulation.

---

## 1. System Bus & Memory Map (`0x0000–0xFFFF`)

The Sharp SM83 drives a single 16-bit address bus (64 KiB total space) and an 8-bit data bus. Cartridge ROM, external save RAM, video RAM, internal work RAM, sprite memory, and every hardware control register are memory-mapped onto this flat address space.

### 16-Bit Address Space Layout

| Range | Size | Region | Hardware & Banking Behavior |
| :--- | :--- | :--- | :--- |
| `0x0000–0x3FFF` | 16 KiB | ROM Bank 00 (`ROM0`) | Fixed lower ROM bank (remappable via `mbc_rom0_bank` in MBC1 mode 1). The boot ROM overlays `0x0000–0x00FF` (DMG) or `0x0000–0x00FF` & `0x0200–0x08FF` (CGB) until a write to `0xFF50` unmaps it. |
| `0x4000–0x7FFF` | 16 KiB | Switchable ROM (`ROMX`) | Bank-switched cartridge window indexed by `gb->mbc_rom_bank`. Writes to `0x0000–0x7FFF` never alter ROM; they configure the MBC. |
| `0x8000–0x9FFF` | 8 KiB | Video RAM (`VRAM`) | Stores 2bpp tile patterns (`0x8000–0x97FF`) and two 32×32 tile maps (`0x9800–0x9BFF`, `0x9C00–0x9FFF`). CGB doubles this to 2 banks switched via `VBK` (`0xFF4F`). CPU access is blocked during PPU Mode 3. |
| `0xA000–0xBFFF` | 8 KiB | External Cartridge RAM (`SRAM`) | Optional battery-backed save RAM or MBC3 Real-Time Clock registers (`0x08–0x0C`), gated by `gb->mbc_ram_enable`. |
| `0xC000–0xCFFF` | 4 KiB | Work RAM Bank 0 (`WRAM0`) | Fixed 4 KiB internal system RAM (`gb->ram`). |
| `0xD000–0xDFFF` | 4 KiB | Work RAM Bank 1–7 (`WRAMX`) | Fixed bank 1 on DMG (8 KiB total); switchable banks 1–7 on CGB via `SVBK` (`0xFF70`, where writing `0` maps bank `1`) for 32 KiB total. |
| `0xE000–0xFDFF` | 7.5 KiB | Echo RAM | Direct hardware mirror of `0xC000–0xDDFF` because WRAM chip-select lines do not decode the upper bits cleanly. |
| `0xFE00–0xFE9F` | 160 B | Object Attribute Memory (`OAM`) | 40 sprite entries × 4 bytes (`Y`, `X`, `Tile Index`, `Attributes`). Locked during PPU Modes 2 and 3 and while OAM DMA (`0xFF46`) is active. |
| `0xFEA0–0xFEFF` | 96 B | Unusable / Prohibited | Unmapped space; reads return `0x00` on DMG (revision-dependent on CGB), and accessing it during Mode 2 triggers the DMG OAM corruption bug. |
| `0xFF00–0xFF7F` | 128 B | I/O Registers (`MMIO`) | Memory-mapped hardware controls (`gb->io_registers`): Joypad (`0xFF00`), Serial (`0xFF01–0xFF02`), Timer (`0xFF04–0xFF07`), `IF` (`0xFF0F`), APU (`0xFF10–0xFF3F`), PPU (`0xFF40–0xFF4B`), CGB speed/banking/HDMA (`0xFF4D`, `0xFF4F`, `0xFF51–0xFF55`, `0xFF70`). |
| `0xFF80–0xFFFE` | 127 B | High RAM (`HRAM`) | Fast on-chip scratchpad (`gb->hram`) accessed with compact `LDH` instructions; stays accessible to the CPU while OAM DMA occupies the main bus. |
| `0xFFFF` | 1 B | Interrupt Enable (`IE`) | 5-bit interrupt mask stored in `gb->interrupt_enable`. |

### Memory Bank Controllers (MBC1 / MBC3 / MBC5)

Commercial cartridges outgrow the 32 KiB ROM window, so an on-cartridge MBC chip intercepts writes to `0x0000–0x7FFF` and remaps higher ROM/RAM banks into the CPU's address space:

* **MBC1 (up to 2 MiB ROM / 32 KiB RAM):**
  * `0x0000–0x1FFF`: Enables SRAM when `(value & 0x0F) == 0x0A`.
  * `0x2000–0x3FFF`: Sets the 5-bit lower ROM bank (`gb->mbc1.bank_low`). If the lower 5 bits are `0`, `GB_update_mbc_mappings` increments the bank—so banks `0x00`, `0x20`, `0x40`, and `0x60` cannot be mapped to `0x4000–0x7FFF`.
  * `0x4000–0x5FFF`: Sets the 2-bit upper register (`gb->mbc1.bank_high`) used for either RAM bank `0–3` or ROM bank bits `5–6`.
  * `0x6000–0x7FFF`: Banking mode (`gb->mbc1.mode`). Mode `0` fixes `ROM0` and `SRAM` to bank 0; Mode `1` routes `bank_high` to `mbc_ram_bank` and shifts `bank_high << 5` into `mbc_rom0_bank` (SameBoy also supports `GB_MBC1M_WIRING` for multicarts).
* **MBC3 (up to 2 MiB ROM / 32 KiB RAM + Real-Time Clock):**
  * `0x0000–0x1FFF`: Enables SRAM and RTC registers when `(value & 0x0F) == 0x0A`.
  * `0x2000–0x3FFF`: 7-bit ROM bank (`gb->mbc3.rom_bank & 0x7F`, or 8-bit when `gb->is_mbc30` is set for 4 MiB carts). Only bank `0` translates to `1`.
  * `0x4000–0x5FFF`: Selects SRAM banks `0x00–0x03`, or maps RTC registers (`0x08–0x0C`) when `value & 8` sets `gb->mbc3.rtc_mapped`.
  * `0x6000–0x7FFF`: Latches the live clock (`memcpy` from `gb->rtc_real` into `gb->rtc_latched`) so games read a stable timestamp without rollover races.
* **MBC5 (up to 8 MiB ROM / 128 KiB RAM + optional Rumble):**
  * `0x0000–0x1FFF`: Stricter RAM enable—requires exact `value == 0x0A`.
  * `0x2000–0x2FFF` & `0x3000–0x3FFF`: Split 9-bit ROM bank (`rom_bank_low | (rom_bank_high << 8)`), supporting up to 512 banks with **no zero-to-one translation** (bank `0` can be mapped into `0x4000–0x7FFF`).
  * `0x4000–0x5FFF`: 4-bit RAM bank (`0x00–0x0F`); on rumble cartridges (`has_rumble`), bit 3 toggles `gb->rumble_strength` and the bank is masked to `value & 7`.

### SameBoy Memory Routing (`Core/memory.c` & `Core/mbc.c`)

Every CPU memory access passes through `GB_read_memory(GB_gameboy_t *gb, uint16_t addr)` and `GB_write_memory(GB_gameboy_t *gb, uint16_t addr, uint8_t value)` in `Core/memory.c`:

* **Nibble-indexed dispatch tables:** SameBoy indexes two 16-entry function-pointer tables (`read_map[addr >> 12]` and `write_map[addr >> 12]`), routing `0xF000–0xFFFF` into `read_high_memory` / `write_high_memory` for Echo RAM, OAM, MMIO, HRAM, and `IE`.
* **Bus contention & open-bus decay:** Before dispatching, `GB_read_memory` and `GB_write_memory` check debugger watchpoints, resolve active OAM DMA bus conflicts via `is_addr_in_dma_use(gb, addr)` (emulating DMG vs. CGB revision quirks), apply cheats (`GB_apply_cheat`), fire optional read/write callbacks, and track capacitive `gb->data_bus` decay.
* **MBC register handling:** Writes to `0x0000–0x7FFF` invoke `write_mbc()`, which updates the active MBC struct and calls `GB_update_mbc_mappings(gb)` in `Core/mbc.c` to recompute `mbc_rom0_bank`, `mbc_rom_bank`, and `mbc_ram_bank`.
* **Side-effect-free inspection:** `GB_safe_read_memory()` temporarily sets `gb->disable_oam_corruption = true` and returns `gb->io_registers[GB_IO_JOYP]` without re-polling the joypad, allowing external tools to inspect RAM without mutating hardware state.

**In plain English:** The Game Boy puts its cartridge, screen memory, working memory, and hardware switches on one shared 64 KB address map. Because larger games exceed 32 KB, a chip inside the cartridge (the MBC) swaps different 16 KB pages into the same address window whenever the CPU writes a bank number to ROM space. SameBoy's `GB_read_memory` and `GB_write_memory` route every access through fast lookup tables while enforcing real hardware locks and bus conflicts.

---

## 2. SM83 CPU & Cycle-Accurate Timing (`Core/sm83_cpu.c`, `Core/timing.c`)

### Sharp SM83 Core & Register File

The console runs a custom 8-bit **Sharp SM83** processor—architecturally between an Intel 8080 and a Zilog Z80 (lacking Z80's `IX`/`IY` and shadow registers, but adding `LDH`, `LD A, [HL+]`/`[HL-]`, and `STOP`). All CPU state lives inside `GB_gameboy_t` (`Core/gb.h`):

* **`AF`, `BC`, `DE`, `HL`:** Four 16-bit register pairs usable as eight 8-bit registers. `A` is the accumulator; `F` holds four hardware flags in its upper nibble (`bit 7: Z` Zero, `bit 6: N` Subtract, `bit 5: H` Half-Carry, `bit 4: C` Carry) with bits `3–0` permanently `0`. `HL` serves as the primary 16-bit memory pointer.
* **`SP`:** 16-bit Stack Pointer (decrements on push, increments on pop).
* **`PC`:** 16-bit Program Counter.

### Interrupt Architecture (`IME`, `IE`, `IF`)

Interrupts are gated by three pieces of state evaluated at the start of `GB_cpu_run()` (`Core/sm83_cpu.c`):

* **`IME` (`gb->ime`):** Internal 1-bit master switch controlled by `DI`, `EI`, and `RETI`. Executing `EI` sets `gb->ime_toggle = true` so interrupts actually enable *after* the following instruction completes.
* **`IE` (`0xFFFF`, `gb->interrupt_enable`):** 5-bit software mask selecting which interrupt lines are enabled.
* **`IF` (`0xFF0F`, `gb->io_registers[GB_IO_IF]`):** 5-bit hardware flag register set when peripheral events occur.

SameBoy computes `interrupt_queue = gb->interrupt_enable & gb->io_registers[GB_IO_IF] & 0x1F`. When `effective_ime` is true and `interrupt_queue != 0`, the lowest-numbered (highest-priority) bit is serviced:

| Bit | Source | Vector | Trigger Condition |
| :---: | :--- | :---: | :--- |
| 0 | VBlank | `0x0040` | PPU enters Mode 1 (`LY == 144`). |
| 1 | LCD STAT | `0x0048` | Rising edge of enabled STAT sources (`LY == LYC`, Mode 0, Mode 1, or Mode 2). |
| 2 | Timer | `0x0050` | `TIMA` (`0xFF05`) overflows `0xFF → 0x00` and reloads from `TMA` (`0xFF06`). |
| 3 | Serial | `0x0058` | 8-bit serial transfer on `SB` (`0xFF01`) completes. |
| 4 | Joypad | `0x0060` | High-to-low transition (`1 → 0`) on any selected `P1` (`0xFF00`) button line. |

Dispatching an interrupt takes **5 M-cycles (20 T-cycles)**: two internal wait cycles, two stack pushes for `PC` (high byte then low byte), and a jump to the vector address while clearing `IME` and the serviced `IF` bit. If `HALT` executes with `IME == 0` while `(IE & IF & 0x1F) != 0`, the **HALT bug** causes the CPU to resume without incrementing `PC` on the next opcode fetch.

### T-Cycles vs. M-Cycles & SameBoy Stepping

* **T-cycles (Master Clock):** `4.194304 MHz` on DMG (`8.388608 MHz` in CGB Double-Speed mode via `KEY1` `0xFF4D` + `STOP`).
* **M-cycles (Machine Cycles):** `1 M-cycle = 4 T-cycles` (`1.048576 MHz` base). Each memory read or write takes 1 M-cycle.
* **Lockstep advancement (`GB_advance_cycles` in `Core/timing.c`):** Rather than executing an entire opcode and catching peripherals up afterward, SameBoy calls `GB_advance_cycles()` inside every `cycle_read`, `cycle_write`, and `cycle_no_access` helper. Speed-scaled components (`timers_run` for the 16-bit `div_counter`/`TIMA` state machine, `camera_run`) step first; then, if `!gb->cgb_double_speed`, SameBoy runs `cycles <<= 1` to normalize all fixed-rate subsystems (`GB_joypad_run`, `GB_apu_run`, `GB_display_run`, `GB_dma_run`, `ir_run`, `rtc_run`) onto a unified 8.388608 MHz internal clock domain.

**In plain English:** The SM83 is an 8-bit CPU ticking \~4.2 million times per second (T-cycles), performing one memory access every 4 ticks (an M-cycle). Instead of running a whole instruction and updating the rest of the hardware afterward, SameBoy advances timers, graphics, audio, and DMA at every single memory step inside an instruction so hardware interrupts and bus checks happen on the exact right tick.

---

## 3. PPU (Pixel Processing Unit) Pipeline (`Core/display.c`)

The PPU renders a **160×144** pixel frame at **59.7275 Hz**: **154 scanlines** (`LY` at `0xFF44`, values `0–153`) × **456 dots** per scanline = **70,224 dots/frame** (1 dot = 1 T-cycle at 4.194304 MHz, unaffected by CGB Double-Speed).

### Scanline Timing & PPU Modes (`STAT` `0xFF41` bits 1–0)

| Mode | Name | `LY` Range | Duration (Dots) | Bus Access & Hardware Activity |
| :---: | :--- | :---: | :---: | :--- |
| **2** | OAM Scan | `0–143` | `80` | Evaluates all 40 OAM entries (2 dots each) to select up to 10 sprites intersecting `LY`. **OAM locked.** |
| **3** | Drawing Pixels | `0–143` | `172–289` (variable) | Runs the tile fetcher and dual pixel FIFOs to output 160 pixels. Length varies with `SCX % 8` fine-scroll discard, Window triggers, and sprite fetch stalls. **VRAM & OAM locked.** |
| **0** | HBlank | `0–143` | `87–204` (`456 - 80 - Mode3`) | Horizontal blanking remainder; CPU regains VRAM/OAM access. CGB HBlank HDMA transfers 16 bytes per line here. |
| **1** | VBlank | `144–153` | `4,560` (10 lines) | Vertical blanking period; raises VBlank interrupt (`IF` bit 0) at `LY == 144`. Primary safe window for VRAM/OAM updates. |

### Tile Data, Tile Maps & Dual Pixel FIFOs

* **2bpp Planar Tile Encoding:** Each 8×8 tile occupies **16 bytes** (2 bytes per row: low bitplane + high bitplane), producing 2-bit color indices (`0–3`). `LCDC` (`0xFF40`) bit 4 selects unsigned addressing from `0x8000` (`0..255`) or signed addressing from `0x9000` (`-128..127`) for Background/Window tiles; sprites (`OBJ`) always use `0x8000` unsigned.
* **Tile Maps & CGB Attributes:** Two 32×32-tile maps sit at `0x9800–0x9BFF` and `0x9C00–0x9FFF`, scrolled by `SCY`/`SCX` (`0xFF42–0xFF43`) and overlaid by the Window at `WY`/`WX` (`0xFF4A–0xFF4B`). On CGB, VRAM Bank 1 at the matching map offset stores per-tile attributes (palette `0–7`, VRAM bank, X/Y flip, and BG-to-OAM priority).
* **Dual Pixel FIFOs & Priority Mixing (`Core/display.c`):** SameBoy models the hardware's two circular 8-pixel queues (`gb->bg_fifo` and `gb->oam_fifo`), populated by `fifo_push_bg_row()` and `fifo_overlay_object_row()`. On each dot during Mode 3, `render_pixel_if_possible()` pops one pixel from each FIFO and resolves priority:
  1. Sprite color index `0` is always transparent.
  2. Sprite-vs-sprite overlap favors smaller `X` coordinate on DMG (ties broken by lower OAM index) and strictly lower OAM index on CGB.
  3. Sprite-vs-BG priority checks `LCDC` bit 0 (on DMG, `0` blanks BG/Window; on CGB, `0` disables master BG priority so sprites always win), plus OAM bit 7 and CGB BG attribute bit 7 (non-zero BG wins when set).
  4. The winning index is mapped through DMG palettes (`BGP`, `OBP0`, `OBP1`) or CGB RGB555 palettes (`gb->background_palettes_rgb` / `gb->object_palettes_rgb`) and written into `gb->screen` (`uint32_t *`), triggering `gb->vblank_callback` at VBlank so the frontend presents the frame.

**In plain English:** The PPU builds the 160×144 image one row at a time from 8×8 tiles. On each visible row it first picks up to 10 sprites on that line (Mode 2), then feeds background and sprite pixels through two mini conveyor belts—the Pixel FIFOs—to decide which pixel appears on top (Mode 3), then pauses at the end of the row (HBlank, Mode 0). After 144 visible rows, it rests for 10 invisible rows (VBlank, Mode 1), giving games a clean window to update graphics safely.

---

## 4. APU (Audio Processing Unit) & Joypad I/O (`Core/apu.c`, `Core/joypad.c`, `0xFF00`)

### APU: 4 Channels + Frame Sequencer (`0xFF10–0xFF3F`)

Driven by `GB_apu_run()` in `Core/apu.c`, the APU mixes four hardware channels into stereo Left/Right outputs controlled by `NR50` (master volume), `NR51` (channel panning), and `NR52` (`0xFF26`, master power):

* **Channel 1 — Pulse + Sweep (`gb->apu.square_channels[GB_SQUARE_1]`, `NR10–NR14`):** Square wave with 4 duty cycles (`12.5%`, `25%`, `50%`, `75%`), length counter, 4-bit volume envelope, and hardware frequency sweep (`NR10`).
* **Channel 2 — Pulse (`gb->apu.square_channels[GB_SQUARE_2]`, `NR21–NR24`):** Identical square-wave generator without the pitch sweep unit.
* **Channel 3 — Custom Wave (`gb->apu.wave_channel`, `NR30–NR34`):** Streams 32 4-bit samples from 16 bytes of Wave RAM (`0xFF30–0xFF3F`, high nibble first) with bit-shift volume scaling (`gb->apu.wave_channel.shift`: mute, 100%, 50%, 25%).
* **Channel 4 — Noise (`gb->apu.noise_channel`, `NR41–NR44`):** Synthesizes percussion and SFX via a 15-bit (or 7-bit metallic) Linear Feedback Shift Register (`gb->apu.noise_channel.lfsr`) paired with a volume envelope.
* **Frame Sequencer (512 Hz, `GB_apu_div_event`):** Clocked by falling edges of the internal `DIV` counter (bit 12 in normal speed, bit 13 in CGB Double-Speed), stepping `gb->apu.div_divider & 7` across 8 phases: **Length counters** tick at `256 Hz` (steps `0, 2, 4, 6`), **CH1 Sweep** ticks at `128 Hz` (steps `2, 6`), and **Volume Envelopes** tick at `64 Hz` (step `7`).

### Joypad Matrix Polling (`0xFF00` / `P1` / `JOYP`, `Core/joypad.c`)

All 8 buttons share a single **active-low** 2×4 matrix register at `0xFF00` (`gb->io_registers[GB_IO_JOYP]`, where `0` = selected/pressed and `1` = unselected/released; bits `7–6` always read `1`):

* **Select lines (CPU writes bits `5–4`):**
  * Clear bit 4 (`0x20`, `key_selection == 2`) → selects **D-Pad** (`Right`, `Left`, `Up`, `Down` on bits `0–3`). `GB_update_joyp()` blocks simultaneous opposing directions (`Right+Left`, `Up+Down`) unless `gb->illegal_inputs_allowed` is set.
  * Clear bit 5 (`0x10`, `key_selection == 1`) → selects **Action Buttons** (`A`, `B`, `Select`, `Start` on bits `0–3`).
* **Input lines & Interrupt (`GB_update_joyp`):** Games write a select line, read bits `0–3` (typically multiple times to debounce), and switch to the other half. Whenever any bit in `0–3` transitions from `1 → 0` (`previous_state & ~(new_state & 0xF)`), SameBoy sets `IF` bit 4 (`0x10`), waking the CPU from `STOP`/`HALT` and requesting vector `0x0060`.

**In plain English:** The APU is a 4-voice synth—two square waves for melodies, a custom wave player for bass/samples, and a noise generator for drums—kept on beat by a 512 Hz metronome driven by the CPU's divider clock. For controls, the 8 buttons are wired into two groups of 4 (D-Pad vs. Action buttons) behind register `0xFF00`; the game asks for one group at a time, and a `0` bit means that button is being pressed.

---

## 5. Relevance to PuppetMon

Mapping these exact SameBoy interfaces directly guides PuppetMon's `packages/sameboy-wasm` and `packages/effects` architecture:

* **Deterministic Effect Windows:** Applying crowd-control RAM mutations at the **VBlank boundary** (`LY == 144`, Mode 1) prevents mid-instruction races and PPU VRAM/OAM lock conflicts.
* **Safe State Reads & Banked Writes:** Polling game state (HP, inventory, coordinates in `WRAM` `0xC000–0xDFFF`) via `GB_safe_read_memory()` avoids OAM corruption and bus side effects, while routing mutations through `GB_write_memory()` (or `GB_set_write_memory_callback()`) respects CGB WRAM/VRAM banking (`SVBK`/`VBK`) and MBC state.
* **Controller Takeover:** Crowd-driven button overrides plug cleanly into SameBoy's key state API (`GB_update_joyp`), flowing naturally through the active-low `0xFF00` matrix and `IF` bit 4 interrupt path.