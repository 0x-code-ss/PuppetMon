import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  SameBoyFactory,
  SameBoyModule,
} from "../../../packages/sameboy-wasm";
import { GameScreen } from "./GameScreen";
import "./style.css";

function load(core: SameBoyModule, bytes: Uint8Array): number {
  const handle = core._sb_create();
  const lastError = () =>
    new Error(core.UTF8ToString(core._sb_get_last_error()));
  if (!handle) throw lastError();
  try {
    const address = core._malloc(bytes.length);
    if (!address) throw new Error("Could not allocate ROM memory.");
    try {
      core.HEAPU8.set(bytes, address);
      if (!core._sb_load_rom(handle, address, bytes.length)) throw lastError();
      return handle;
    } finally {
      core._free(address);
    }
  } catch (error) {
    core._sb_destroy(handle);
    throw error;
  }
}

function RomPicker() {
  const [core, setCore] = useState<SameBoyModule>();
  const [loaded, setLoaded] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const handle = useRef(0);
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    let instance: SameBoyModule | undefined;
    const url = import.meta.env.BASE_URL + "sameboy.js";
    import(/* @vite-ignore */ url)
      .then(({ default: init }: { default: SameBoyFactory }) => init())
      .then((module) => {
        if (!active.current) return;
        instance = module;
        setCore(module);
      })
      .catch(() =>
        setError(
          "SameBoy could not start. Check the WebAssembly build and reload.",
        ),
      );
    return () => {
      active.current = false;
      if (handle.current) instance?._sb_destroy(handle.current);
      handle.current = 0;
    };
  }, []);

  function unload() {
    if (handle.current) core?._sb_destroy(handle.current);
    handle.current = 0;
    setLoaded("");
  }

  async function select(file: File) {
    if (!core || busy) return;
    setError("");
    setBusy(true);
    try {
      if (!file.size) throw new Error("The ROM is empty.");
      if (!/\.gbc?$/i.test(file.name))
        throw new Error("Choose a .gb or .gbc file.");
      if (file.size > 8 * 1024 * 1024)
        throw new Error("The ROM exceeds 8 MiB.");
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!active.current) return;
      handle.current = load(core, bytes);
      setLoaded(file.name);
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not read the ROM.",
      );
    } finally {
      setBusy(false);
    }
  }

  const status = !core
    ? "Starting SameBoy..."
    : loaded
      ? "Loaded " + loaded
      : "Ready to load a cartridge.";

  return (
    <>
      <small>PUPPET MON / SAMEBOY</small>
      {loaded && core ? (
        <GameScreen core={core} handle={handle.current} />
      ) : (
        <>
          <h1>Load a cartridge</h1>
          <p>
            Choose a Game Boy or Game Boy Color ROM. It stays on this device.
          </p>
        </>
      )}
      <label hidden={!!loaded}>
        Local ROM (.gb or .gbc)
        <input
          type="file"
          accept=".gb,.gbc"
          disabled={!core || busy || !!loaded}
          onChange={({ currentTarget }) => {
            const file = currentTarget.files?.[0];
            currentTarget.value = "";
            if (file) void select(file);
          }}
        />
      </label>
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        <p role="status">{busy ? "Reading cartridge…" : status}</p>
      )}
      {loaded && (
        <button type="button" onClick={unload}>
          Unload ROM
        </button>
      )}
    </>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(<RomPicker />);
window.addEventListener("pagehide", (event) => {
  if (!event.persisted) root.unmount();
});
