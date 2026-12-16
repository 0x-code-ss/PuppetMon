export interface SameBoyModule {
  _sb_create(): number;
  _sb_destroy(handle: number): void;
  _sb_get_last_error(): number;
  _sb_load_rom(handle: number, address: number, length: number): 0 | 1;
  _malloc(size: number): number;
  _free(address: number): void;
  HEAPU8: Uint8Array;
  UTF8ToString(address: number): string;
}

export type SameBoyFactory = () => Promise<SameBoyModule>;
