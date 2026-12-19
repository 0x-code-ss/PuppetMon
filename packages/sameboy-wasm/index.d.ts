export interface SameBoyModule {
  _sb_create(): number;
  _sb_destroy(handle: number): void;
  _sb_get_last_error(): number;
  _sb_load_rom(handle: number, address: number, length: number): 0 | 1;
  _sb_reset(handle: number): 0 | 1;
  _sb_width(handle: number): number;
  _sb_height(handle: number): number;
  _sb_frame_rate(handle: number): number;
  _sb_frame_duration_ms(handle: number): number;
  _sb_frame(handle: number): number;
  _sb_set_key(handle: number, key: number, pressed: 0 | 1): void;
  _sb_model(handle: number): number;
  _sb_detected_model(handle: number): number;
  _sb_is_cgb(handle: number): 0 | 1;
  _sb_cgb_flag(handle: number): number;
  _sb_set_model(handle: number, model: number): 0 | 1;
  _sb_core_version(): number;
  _sb_save_battery_size(handle: number): number;
  _sb_get_battery_dirty(handle: number): 0 | 1;
  _sb_clear_battery_dirty(handle: number): void;
  _sb_save_battery_to_buffer(handle: number, address: number, length: number): 0 | 1;
  _sb_load_battery_from_buffer(handle: number, address: number, length: number): 0 | 1;
  _sb_get_save_state_size(handle: number): number;
  _sb_save_state_to_buffer(handle: number, address: number, length: number): 0 | 1;
  _sb_load_state_from_buffer(handle: number, address: number, length: number): 0 | 1;
  _malloc(size: number): number;
  _free(address: number): void;
  HEAPU8: Uint8Array;
  UTF8ToString(address: number): string;
}

export type SameBoyFactory = () => Promise<SameBoyModule>;
