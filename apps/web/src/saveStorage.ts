import type { SameBoyModule } from "../../../packages/sameboy-wasm";

export const SAVE_DB_NAME = "puppet-mon-saves";
export const SAVE_DB_VERSION = 1;
export const BATTERY_STORE = "battery";
export const SAVE_STATE_STORE = "savestate";

export interface BatterySaveRecord {
  romSha256: string;
  bytes: Uint8Array;
  updatedAt: number;
}

export interface SaveStateRecord {
  romSha256: string;
  coreVersion: string;
  bytes: Uint8Array;
  updatedAt: number;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Fallback(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8;
  const paddedLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }

  return Array.from(hash, (v) => v.toString(16).padStart(8, "0")).join("");
}

export async function computeRomSha256(bytes: Uint8Array): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", copy.buffer);
    return Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  }
  return sha256Fallback(bytes);
}

function openSaveDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const idb = globalThis.indexedDB;
    if (!idb) {
      reject(new Error("Browser IndexedDB storage is unavailable."));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = idb.open(SAVE_DB_NAME, SAVE_DB_VERSION);
    } catch (error) {
      reject(
        error instanceof Error
          ? error
          : new Error("Could not open browser save storage."),
      );
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BATTERY_STORE)) {
        db.createObjectStore(BATTERY_STORE, { keyPath: "romSha256" });
      }
      if (!db.objectStoreNames.contains(SAVE_STATE_STORE)) {
        db.createObjectStore(SAVE_STATE_STORE, { keyPath: "romSha256" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        request.error ?? new Error("Failed to access browser save storage."),
      );
    request.onblocked = () =>
      reject(new Error("Browser save storage is blocked by another tab."));
  });
}

async function readRecord<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openSaveDatabase();
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () =>
        reject(req.error ?? new Error(`Could not read ${storeName} record.`));
      tx.onabort = () =>
        reject(tx.error ?? new Error(`Reading ${storeName} was aborted.`));
    });
  } finally {
    db.close();
  }
}

async function writeRecord<T>(storeName: string, record: T): Promise<void> {
  const db = await openSaveDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      const req = store.put(record);
      req.onerror = () =>
        reject(req.error ?? new Error(`Could not write ${storeName} record.`));
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(tx.error ?? new Error(`Saving to ${storeName} failed.`));
    });
  } finally {
    db.close();
  }
}

export async function loadBatterySave(
  romSha256: string,
): Promise<BatterySaveRecord | null> {
  const record = await readRecord<BatterySaveRecord>(BATTERY_STORE, romSha256);
  if (!record) return null;
  if (
    record.romSha256 !== romSha256 ||
    !(record.bytes instanceof Uint8Array) ||
    record.bytes.byteLength === 0
  ) {
    throw new Error("Stored battery save data is corrupted.");
  }
  return record;
}

export async function storeBatterySave(
  romSha256: string,
  bytes: Uint8Array,
): Promise<BatterySaveRecord> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const record: BatterySaveRecord = {
    romSha256,
    bytes: copy,
    updatedAt: Date.now(),
  };
  await writeRecord(BATTERY_STORE, record);
  return record;
}

export async function loadSaveStateRecord(
  romSha256: string,
): Promise<SaveStateRecord | null> {
  const record = await readRecord<SaveStateRecord>(SAVE_STATE_STORE, romSha256);
  return record ?? null;
}

export async function storeSaveStateRecord(
  record: SaveStateRecord,
): Promise<void> {
  const copy = new Uint8Array(record.bytes.byteLength);
  copy.set(record.bytes);
  await writeRecord(SAVE_STATE_STORE, {
    romSha256: record.romSha256,
    coreVersion: record.coreVersion,
    bytes: copy,
    updatedAt: record.updatedAt,
  });
}

function lastCoreError(core: SameBoyModule): Error {
  const message = core.UTF8ToString(core._sb_get_last_error());
  return new Error(message || "SameBoy core operation failed.");
}

export function getPinnedCoreVersion(core: SameBoyModule): string {
  return core.UTF8ToString(core._sb_core_version());
}

export function readBatteryBytesFromCore(
  core: SameBoyModule,
  handle: number,
): Uint8Array | null {
  const size = core._sb_save_battery_size(handle);
  if (size <= 0) return null;

  const address = core._malloc(size);
  if (!address) throw new Error("Could not allocate memory for battery save.");
  try {
    if (!core._sb_save_battery_to_buffer(handle, address, size)) {
      throw lastCoreError(core);
    }
    return core.HEAPU8.slice(address, address + size);
  } finally {
    core._free(address);
  }
}

export function writeBatteryBytesToCore(
  core: SameBoyModule,
  handle: number,
  bytes: Uint8Array,
): void {
  const size = bytes.byteLength;
  if (!size) throw new Error("Battery save data is empty.");

  const address = core._malloc(size);
  if (!address) throw new Error("Could not allocate memory for battery save.");
  try {
    core.HEAPU8.set(bytes, address);
    if (!core._sb_load_battery_from_buffer(handle, address, size)) {
      throw lastCoreError(core);
    }
  } finally {
    core._free(address);
  }
}

export function captureSaveStateFromCore(
  core: SameBoyModule,
  handle: number,
  romSha256: string,
): SaveStateRecord {
  const size = core._sb_get_save_state_size(handle);
  if (size <= 0) {
    throw new Error("Save state is unavailable for this console.");
  }

  const address = core._malloc(size);
  if (!address) throw new Error("Could not allocate memory for save state.");
  try {
    if (!core._sb_save_state_to_buffer(handle, address, size)) {
      throw lastCoreError(core);
    }
    return {
      romSha256,
      coreVersion: getPinnedCoreVersion(core),
      bytes: core.HEAPU8.slice(address, address + size),
      updatedAt: Date.now(),
    };
  } finally {
    core._free(address);
  }
}

export function restoreSaveStateIntoCore(
  core: SameBoyModule,
  handle: number,
  rawRecord: unknown,
  currentRomSha256: string,
): void {
  if (!rawRecord || typeof rawRecord !== "object") {
    throw new Error("No valid save state found for this ROM.");
  }

  const record = rawRecord as Partial<SaveStateRecord>;
  if (record.romSha256 !== currentRomSha256) {
    throw new Error("Save state belongs to a different ROM.");
  }

  const expectedCoreVersion = getPinnedCoreVersion(core);
  if (
    typeof record.coreVersion !== "string" ||
    record.coreVersion !== expectedCoreVersion
  ) {
    throw new Error(
      `Incompatible SameBoy core version (${record.coreVersion ?? "unknown"}; expected ${expectedCoreVersion}).`,
    );
  }

  if (!(record.bytes instanceof Uint8Array) || record.bytes.byteLength === 0) {
    throw new Error("Invalid or corrupted save-state data.");
  }

  const address = core._malloc(record.bytes.byteLength);
  if (!address) throw new Error("Could not allocate memory for save state.");
  try {
    core.HEAPU8.set(record.bytes, address);
    if (
      !core._sb_load_state_from_buffer(
        handle,
        address,
        record.bytes.byteLength,
      )
    ) {
      throw lastCoreError(core);
    }
  } finally {
    core._free(address);
  }
}
