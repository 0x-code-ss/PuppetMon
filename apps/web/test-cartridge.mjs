export function computeHeaderChecksum(rom) {
  let checksum = 0;
  for (let i = 0x134; i <= 0x14c; i++) {
    checksum = (checksum - rom[i] - 1) & 0xff;
  }
  rom[0x14d] = checksum;
  return rom;
}

// Original ROM-only cartridge. No game or boot ROM files are required.
// The joypad's eight bits drive SCX, so the marker at x=144 moves by
// a different number of pixels for each physical Game Boy button.
export function testCartridge({
  name = "Summit.gb",
  cgbFlag = 0x00,
} = {}) {
  const rom = Buffer.alloc(32768);
  rom.set([0xc3, 0x50, 0x01], 0x100); // JP $0150
  rom[0x143] = cgbFlag;
  computeHeaderChecksum(rom);
  rom.set(
    [
      0xf3, // DI
      0xf0,
      0x44,
      0xfe,
      144,
      0x38,
      0xfa, // wait for VBlank
      0xaf,
      0xe0,
      0x40, // LCD off
      0x21,
      0,
      0x20,
      0x11,
      0,
      0x80,
      0x01,
      0,
      0x1c, // HL=ROM, DE=VRAM, BC=length
      0x2a,
      0x12,
      0x13,
      0x0b,
      0x78,
      0xb1,
      0x20,
      0xf8, // copy tiles and map
      0x3e,
      0xe4,
      0xe0,
      0x47,
      0x3e,
      0x91,
      0xe0,
      0x40, // palette, LCD on
      0x3e,
      0x20,
      0xe0,
      0,
      0xf0,
      0,
      0xf0,
      0,
      0x2f,
      0xe6,
      15,
      0x47, // directions
      0x3e,
      0x10,
      0xe0,
      0,
      0xf0,
      0,
      0xf0,
      0,
      0x2f,
      0xe6,
      15,
      0xcb,
      0x37,
      0xb0, // buttons
      0xe0,
      0x43,
      0x18,
      0xe2, // SCX = mask, repeat
    ],
    0x150,
  );

  // Draw a four-shade mountain scene using a small set of repeated tiles.
  const tiles = new Map();
  function tile(rows) {
    const key = rows.join("");
    if (!tiles.has(key)) {
      const index = tiles.size;
      if (index >= 256) throw new Error("Tile limit exceeded");
      tiles.set(key, index);
      rows.forEach((row, y) => {
        for (const c of row) {
          for (let bit = 0; bit < 2; bit++) {
            const offset = 0x2000 + index * 16 + y * 2 + bit;
            rom[offset] = (rom[offset] << 1) | ((Number(c) >> bit) & 1);
          }
        }
      });
    }
    return tiles.get(key);
  }
  const blank = tile(Array(8).fill("00000000"));
  const marker = tile(Array(8).fill("30000000"));
  const star = tile([
    "00000000",
    "00010000",
    "00121000",
    "01232100",
    "00121000",
    "00010000",
    "00000000",
    "00000000",
  ]);
  const pine = tile([
    "00033000",
    "00333300",
    "00033000",
    "00333300",
    "03333330",
    "00333300",
    "03333330",
    "33333333",
  ]);
  const lake = tile([
    "22222222",
    "22221122",
    "22222222",
    "12222221",
    "22222222",
    "22222222",
    "22111222",
    "22222222",
  ]);
  for (let y = 0; y < 18; y++)
    for (let x = 0; x < 32; x++) {
      let id = blank;
      if (y === 0 && x === 18) id = marker;
      if (y > 0 && y < 7 && (x * 7 + y * 3) % 17 === 1) id = star;
      if (y >= 6 && y < 14) {
        const rows = Array.from({ length: 8 }, (_, j) =>
          Array.from({ length: 8 }, (_, i) => {
            const px = x * 8 + i,
              py = y * 8 + j;
            const rise = py - 52 - Math.abs((px % 96) - 48);
            if (rise < 0) return 0;
            if (rise < 3) return 3;
            if (rise < 12 + (px % 8)) return 0;
            return px % 96 < 48 ? 1 : 2;
          }).join(""),
        );
        id = tile(rows);
      }
      if (y === 13 || (y === 12 && x % 3 === 0)) id = pine;
      if (y === 14) id = tile(Array(8).fill("33333333"));
      if (y >= 15) id = lake;
      rom[0x3800 + y * 32 + x] = id;
    }
  return {
    name,
    mimeType: "application/octet-stream",
    buffer: rom,
  };
}

// Frame-advancing ROM: shifts a dark vertical stripe across the top scanline
// by 1 pixel per VBlank frame (x = 1..99), enabling Pause/Resume/Reset tests.
export function counterCartridge({ name = "Counter.gb", cgbFlag = 0x00 } = {}) {
  const rom = Buffer.alloc(32768);
  rom.set([0xc3, 0x50, 0x01], 0x100); // JP $0150
  rom[0x143] = cgbFlag;
  computeHeaderChecksum(rom);

  const code = [
    0xf3, // DI
    // Wait VBlank before turning LCD off
    0xf0, 0x44, 0xfe, 144, 0x38, 0xfa,
    0xaf, 0xe0, 0x40, // LCD off
    // Tile 0 (blank) at $8000..$800F
    0x21, 0x00, 0x80, 0x06, 0x10, 0xaf, 0x22, 0x05, 0x20, 0xfc,
    // Tile 1 (solid dark) at $8010..$801F
    0x06, 0x10, 0x3e, 0xff, 0x22, 0x05, 0x20, 0xfc,
    // Clear top BG map row $9800..$981F
    0x21, 0x00, 0x98, 0x06, 0x20, 0xaf, 0x22, 0x05, 0x20, 0xfc,
    // Put tile 1 at $9800
    0x3e, 0x01, 0xea, 0x00, 0x98,
    // DMG palette + LCD on
    0x3e, 0xe4, 0xe0, 0x47,
    0x3e, 0x91, 0xe0, 0x40,
    // C = 1
    0x0e, 0x01,
  ];
  const loopOffset = 0x150 + code.length;
  code.push(
    // Wait for active scan (LY < 144)
    0xf0, 0x44, 0xfe, 144, 0x30, 0xfa,
    // Wait for VBlank (LY >= 144)
    0xf0, 0x44, 0xfe, 144, 0x38, 0xfa,
    // SCX = (256 - C) & 0xFF
    0x79, 0x2f, 0x3c, 0xe0, 0x43,
    // C++; if (C >= 100) C = 1
    0x0c, 0x79, 0xfe, 100, 0x38, 0x02, 0x0e, 0x01,
    // JP loopOffset
    0xc3, loopOffset & 0xff, (loopOffset >> 8) & 0xff,
  );
  rom.set(code, 0x150);

  return {
    name,
    mimeType: "application/octet-stream",
    buffer: rom,
  };
}
