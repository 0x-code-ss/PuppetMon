#include <stdlib.h>
#include "../sameboy/Core/gb.h"

// One live console per Wasm module. Handles are generations, never C pointers.
static GB_gameboy_t *console;
static uint32_t generation;
static uint32_t *pixels;
static uint64_t last_frame_ns;
static uint8_t rom_cgb_flag;
static GB_model_t detected_model = GB_MODEL_DMG_B;

static uint32_t rgba(GB_gameboy_t *gb, uint8_t r, uint8_t g, uint8_t b)
{
    // Wasm is little endian. ImageData reads consecutive R, G, B, A bytes.
    (void)gb;
    return 0xff000000u | ((uint32_t)b << 16) | ((uint32_t)g << 8) | r;
}

static bool ready(uint32_t handle)
{
    return console && handle == generation && pixels;
}

static const char *error = "";

static bool is_supported_cart_type(uint8_t type)
{
    switch (type) {
        case 0x00: case 0x01: case 0x02: case 0x03:
        case 0x05: case 0x06:
        case 0x08: case 0x09:
        case 0x0B: case 0x0C: case 0x0D:
        case 0x0F: case 0x10: case 0x11: case 0x12: case 0x13:
        case 0x19: case 0x1A: case 0x1B: case 0x1C: case 0x1D: case 0x1E:
        case 0x22:
        case 0xFC: case 0xFE: case 0xFF:
            return true;
        default:
            return false;
    }
}

static void init_console_state(void)
{
    const bool hw_cgb = GB_is_cgb(console);
    const bool rom_cgb = (rom_cgb_flag & 0x80) != 0;

    GB_set_rgb_encode_callback(console, rgba);
    if (!hw_cgb || !rom_cgb) GB_set_palette(console, &GB_PALETTE_DMG);
    if (pixels) GB_set_pixels_output(console, pixels);

    // Start at the cartridge entry point without requiring a proprietary BIOS.
    GB_registers_t *cpu = GB_get_registers(console);
    cpu->pc = 0x100;
    cpu->sp = 0xfffe;
    cpu->af = hw_cgb ? 0x1180 : 0x01b0;
    cpu->bc = hw_cgb ? 0x0000 : 0x0013;
    cpu->de = hw_cgb ? 0xff56 : 0x00d8;
    cpu->hl = hw_cgb ? 0x000d : 0x014d;
    if (hw_cgb && !rom_cgb) {
        GB_write_memory(console, 0xff4c, 0x04); // Lock KEY0 to DMG compatibility mode
    }
    GB_write_memory(console, 0xff50, 1);    // Unmap boot ROM
    GB_write_memory(console, 0xff47, 0xfc); // Background palette
    GB_write_memory(console, 0xff40, 0x91); // LCD on
    last_frame_ns = 0;
}

uint32_t sb_create(void)
{
    if (console) {
        error = "A console is already open.";
        return 0;
    }
    console = GB_init(GB_alloc(), GB_MODEL_CGB_E);
    if (++generation == 0) generation++;
    last_frame_ns = 0;
    rom_cgb_flag = 0;
    detected_model = GB_MODEL_DMG_B;
    error = "";
    return generation;
}

void sb_destroy(uint32_t handle)
{
    if (!console || handle != generation) return;
    GB_dealloc(console); // Also calls GB_free for an initialized console.
    free(pixels);
    pixels = NULL;
    console = NULL;
    last_frame_ns = 0;
    rom_cgb_flag = 0;
    detected_model = GB_MODEL_DMG_B;
    error = "";
}

const char *sb_get_last_error(void)
{
    return error;
}

static int reject(const char *message)
{
    error = message;
    return 0;
}

int sb_load_rom(uint32_t handle, const uint8_t *data, size_t size)
{
    if (!console || handle != generation) return reject("The console is closed.");
    if (!data || !size) return reject("The ROM is empty.");
    if (size < 32768 || size > 8388608) return reject("Expected a 32 KiB to 8 MiB ROM.");

    // The core copies the buffer and returns void. Validate the cartridge first.
    if (!is_supported_cart_type(data[0x147])) {
        return reject("Unsupported cartridge type in ROM header.");
    }

    uint8_t code = data[0x148];
    size_t expected = 0;
    if (code <= 8) expected = 32768u << code;
    else if (code >= 0x52 && code <= 0x54) {
        const unsigned banks[] = {72, 80, 96};
        expected = banks[code - 0x52] * 16384u;
    } else {
        return reject("Unsupported ROM size code in cartridge header.");
    }
    if (size != expected) return reject("ROM size does not match the cartridge header.");

    uint8_t checksum = 0;
    for (size_t i = 0x134; i <= 0x14c; ++i) checksum -= data[i] + 1;
    if (checksum != data[0x14d]) return reject("Invalid ROM header checksum.");

    uint8_t cgb_flag = data[0x143];
    if ((cgb_flag & 0x80) != 0 && cgb_flag != 0x80 && cgb_flag != 0xC0) {
        return reject("Unsupported CGB flag in ROM header.");
    }

    rom_cgb_flag = cgb_flag;
    detected_model = ((cgb_flag & 0x80) != 0) ? GB_MODEL_CGB_E : GB_MODEL_DMG_B;

    GB_load_rom_from_buffer(console, data, size);
    GB_switch_model_and_reset(console, detected_model);

    const size_t count = GB_get_screen_width(console) * GB_get_screen_height(console);
    uint32_t *output = calloc(count, sizeof(*output));
    if (!output) return reject("Could not allocate the display.");
    free(pixels);
    pixels = output;

    init_console_state();
    error = "";
    return 1;
}

int sb_reset(uint32_t handle)
{
    if (!ready(handle)) return reject("The console is closed.");
    GB_switch_model_and_reset(console, GB_get_model(console));
    const size_t count = GB_get_screen_width(console) * GB_get_screen_height(console);
    for (size_t i = 0; i < count; ++i) pixels[i] = 0xff000000u;
    init_console_state();
    error = "";
    return 1;
}

int sb_model(uint32_t handle)
{
    return ready(handle) ? (int)GB_get_model(console) : 0;
}

int sb_detected_model(uint32_t handle)
{
    return ready(handle) ? (int)detected_model : 0;
}

int sb_is_cgb(uint32_t handle)
{
    return ready(handle) ? (GB_is_cgb(console) ? 1 : 0) : 0;
}

int sb_cgb_flag(uint32_t handle)
{
    return ready(handle) ? (int)rom_cgb_flag : -1;
}

int sb_set_model(uint32_t handle, uint32_t model)
{
    if (!ready(handle)) return reject("The console is closed.");
    if (model != GB_MODEL_DMG_B && model != GB_MODEL_CGB_E) {
        return reject("Unsupported Game Boy model.");
    }
    if (rom_cgb_flag == 0xC0 && model == GB_MODEL_DMG_B) {
        return reject("CGB-only cartridges cannot run in DMG mode.");
    }
    GB_switch_model_and_reset(console, (GB_model_t)model);
    init_console_state();
    error = "";
    return 1;
}

unsigned sb_width(uint32_t handle)
{
    return ready(handle) ? GB_get_screen_width(console) : 0;
}

unsigned sb_height(uint32_t handle)
{
    return ready(handle) ? GB_get_screen_height(console) : 0;
}

double sb_frame_rate(uint32_t handle)
{
    return ready(handle) ? GB_get_usual_frame_rate(console) : 0;
}

double sb_frame_duration_ms(uint32_t handle)
{
    if (!ready(handle)) return 0;
    if (last_frame_ns > 0) return (double)last_frame_ns / 1000000.0;
    double rate = GB_get_usual_frame_rate(console);
    return rate > 0 ? 1000.0 / rate : 0;
}

const uint32_t *sb_frame(uint32_t handle)
{
    if (!ready(handle)) return NULL;
    last_frame_ns = GB_run_frame(console);
    return pixels;
}

void sb_set_key(uint32_t handle, unsigned key, bool pressed)
{
    if (ready(handle) && key < GB_KEY_MAX) GB_set_key_state(console, (GB_key_t)key, pressed);
}

const char *sb_core_version(void)
{
    return GB_VERSION;
}

int sb_save_battery_size(uint32_t handle)
{
    return ready(handle) ? GB_save_battery_size(console) : 0;
}

int sb_get_battery_dirty(uint32_t handle)
{
    return (ready(handle) && GB_get_battery_dirty(console)) ? 1 : 0;
}

void sb_clear_battery_dirty(uint32_t handle)
{
    if (ready(handle)) GB_clear_battery_dirty(console);
}

int sb_save_battery_to_buffer(uint32_t handle, uint8_t *buffer, size_t size)
{
    if (!ready(handle)) return reject("The console is closed.");
    int expected = GB_save_battery_size(console);
    if (expected <= 0) return reject("This cartridge has no battery-backed RAM.");
    if (!buffer || size < (size_t)expected) {
        return reject("Battery buffer is smaller than the cartridge RAM size.");
    }
    if (GB_save_battery_to_buffer(console, buffer, size) != 0) {
        return reject("Could not read cartridge battery RAM.");
    }
    GB_clear_battery_dirty(console);
    error = "";
    return 1;
}

int sb_load_battery_from_buffer(uint32_t handle, const uint8_t *buffer, size_t size)
{
    if (!ready(handle)) return reject("The console is closed.");
    int expected = GB_save_battery_size(console);
    if (expected <= 0) return reject("This cartridge has no battery-backed RAM.");
    if (!buffer || !size) return reject("Battery save data is empty.");
    if (size > (size_t)expected + 64) {
        return reject("Battery save size does not match this cartridge.");
    }
    GB_load_battery_from_buffer(console, buffer, size);
    GB_clear_battery_dirty(console);
    error = "";
    return 1;
}

size_t sb_get_save_state_size(uint32_t handle)
{
    return ready(handle) ? GB_get_save_state_size(console) : 0;
}

int sb_save_state_to_buffer(uint32_t handle, uint8_t *buffer, size_t size)
{
    if (!ready(handle)) return reject("The console is closed.");
    size_t required = GB_get_save_state_size(console);
    if (!required || !buffer || size < required) {
        return reject("Save-state buffer is too small.");
    }
    GB_save_state_to_buffer(console, buffer);
    error = "";
    return 1;
}

int sb_load_state_from_buffer(uint32_t handle, const uint8_t *buffer, size_t length)
{
    if (!ready(handle)) return reject("The console is closed.");
    if (!buffer || length < sizeof(uint32_t)) {
        return reject("Save state is empty or invalid.");
    }
    GB_model_t state_model = 0;
    if (GB_get_state_model_from_buffer(buffer, length, &state_model) != 0) {
        return reject("Invalid or corrupted save-state data.");
    }
    uint32_t magic = 0;
    __builtin_memcpy(&magic, buffer, sizeof(magic));
    if (magic == GB_state_magic() && length < GB_get_save_state_size_no_bess(console)) {
        return reject("Truncated or incompatible SameBoy save state.");
    }
    if (GB_load_state_from_buffer(console, buffer, length) != 0) {
        return reject("Incompatible or corrupted save state for this console.");
    }
    GB_set_rgb_encode_callback(console, rgba);
    GB_set_pixels_output(console, pixels);
    last_frame_ns = 0;
    error = "";
    return 1;
}
