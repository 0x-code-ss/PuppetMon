#include "../sameboy/Core/gb.h"

// One live console per Wasm module. Handles are generations, never C pointers.
static GB_gameboy_t *console;
static uint32_t generation;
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
    error = "";
    return 1;
}
