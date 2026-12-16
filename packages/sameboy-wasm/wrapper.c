#include <stdlib.h>
#include "../sameboy/Core/gb.h"

// One live console per Wasm module. Handles are generations, never C pointers.
static GB_gameboy_t *console;
static uint32_t generation;
static uint32_t *pixels;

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

uint32_t sb_create(void)
{
    if (console) {
        error = "A console is already open.";
        return 0;
    }
    console = GB_init(GB_alloc(), GB_MODEL_CGB_E);
    if (++generation == 0) generation++;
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
    uint8_t code = data[0x148];
    size_t expected = 0;
    if (code <= 8) expected = 32768u << code;
    else if (code >= 0x52 && code <= 0x54) {
        const unsigned banks[] = {72, 80, 96};
        expected = banks[code - 0x52] * 16384u;
    }
    if (size != expected) return reject("ROM size does not match the cartridge header.");

    uint8_t checksum = 0;
    for (size_t i = 0x134; i <= 0x14c; ++i) checksum -= data[i] + 1;
    if (checksum != data[0x14d]) return reject("Invalid ROM header checksum.");

    GB_load_rom_from_buffer(console, data, size);
    const bool color = (data[0x143] & 0x80) != 0;
    GB_switch_model_and_reset(console, color ? GB_MODEL_CGB_E : GB_MODEL_DMG_B);
    GB_set_rgb_encode_callback(console, rgba);
    if (!color) GB_set_palette(console, &GB_PALETTE_DMG);

    // Start at the cartridge entry point without requiring a proprietary BIOS.
    GB_registers_t *cpu = GB_get_registers(console);
    cpu->pc = 0x100;
    cpu->sp = 0xfffe;
    cpu->af = color ? 0x1180 : 0x01b0;
    cpu->bc = color ? 0 : 0x0013;
    cpu->de = color ? 0xff56 : 0x00d8;
    cpu->hl = color ? 0x000d : 0x014d;
    GB_write_memory(console, 0xff50, 1);    // Unmap boot ROM
    GB_write_memory(console, 0xff47, 0xfc); // Background palette
    GB_write_memory(console, 0xff40, 0x91); // LCD on

    const size_t count = GB_get_screen_width(console) * GB_get_screen_height(console);
    uint32_t *output = calloc(count, sizeof(*output));
    if (!output) return reject("Could not allocate the display.");
    GB_set_pixels_output(console, output);
    free(pixels);
    pixels = output;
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

const uint32_t *sb_frame(uint32_t handle)
{
    if (!ready(handle)) return NULL;
    GB_run_frame(console);
    return pixels;
}

void sb_set_key(uint32_t handle, unsigned key, bool pressed)
{
    if (ready(handle) && key < GB_KEY_MAX) GB_set_key_state(console, (GB_key_t)key, pressed);
}
