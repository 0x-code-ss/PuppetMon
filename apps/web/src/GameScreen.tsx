import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import type { SameBoyModule } from "../../../packages/sameboy-wasm";

// SameBoy GB_model_t constants from Core/model.h.
export const MODEL_DMG_B = 0x002;
export const MODEL_CGB_E = 0x205;

// GB_key_t order in SameBoy/Core/joypad.h.
const keys = new Map([
  ["ArrowRight", 0],
  ["ArrowLeft", 1],
  ["ArrowUp", 2],
  ["ArrowDown", 3],
  ["KeyZ", 4],
  ["KeyX", 5],
  ["Backspace", 6],
  ["Enter", 7],
]);

function modelName(model: number): string {
  return model === MODEL_CGB_E ? "CGB (Game Boy Color)" : "DMG (Game Boy)";
}

function compatibilityLabel(cgbFlag: number): string {
  if (cgbFlag === 0xc0) return "CGB only";
  if (cgbFlag === 0x80) return "Dual DMG/CGB";
  return "DMG";
}

export function GameScreen({
  core,
  handle,
}: {
  core: SameBoyModule;
  handle: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const heldRef = useRef<Set<number>>(new Set());
  const modelSelectId = useId();

  const [paused, setPaused] = useState(false);
  const [resetVersion, setResetVersion] = useState(0);
  const [activeModel, setActiveModel] = useState(() => core._sb_model(handle));
  const [controlError, setControlError] = useState("");

  const width = core._sb_width(handle);
  const height = core._sb_height(handle);
  const detectedModel = core._sb_detected_model(handle);
  const cgbFlag = core._sb_cgb_flag(handle);
  const cgbOnly = cgbFlag === 0xc0;

  useEffect(() => {
    setPaused(false);
    setControlError("");
    setActiveModel(core._sb_model(handle));
    setResetVersion(0);
  }, [core, handle]);

  const releaseAllKeys = useCallback(() => {
    for (const key of heldRef.current) core._sb_set_key(handle, key, 0);
    heldRef.current.clear();
  }, [core, handle]);

  const renderSingleFrame = useCallback(() => {
    const screen = canvas.current;
    if (!screen || !width || !height) return;
    const context = screen.getContext("2d", { alpha: false });
    if (!context) return;
    context.imageSmoothingEnabled = false;
    const address = core._sb_frame(handle);
    if (!address) return;
    const frame = context.createImageData(width, height);
    frame.data.set(
      core.HEAPU8.subarray(address, address + frame.data.length),
    );
    context.putImageData(frame, 0, 0);
  }, [core, handle, width, height]);

  function handleReset() {
    setControlError("");
    releaseAllKeys();
    if (!core._sb_reset(handle)) {
      setControlError(core.UTF8ToString(core._sb_get_last_error()));
      return;
    }
    setActiveModel(core._sb_model(handle));
    if (paused) {
      renderSingleFrame();
    } else {
      setResetVersion((v) => v + 1);
    }
  }

  function handleModelChange(nextModel: number) {
    setControlError("");
    releaseAllKeys();
    if (!core._sb_set_model(handle, nextModel)) {
      setControlError(core.UTF8ToString(core._sb_get_last_error()));
      return;
    }
    setActiveModel(core._sb_model(handle));
    if (paused) {
      renderSingleFrame();
    } else {
      setResetVersion((v) => v + 1);
    }
  }

  useEffect(() => {
    if (paused) return;
    const screen = canvas.current!;
    const context = screen.getContext("2d", { alpha: false })!;
    context.imageSmoothingEnabled = false;
    const frame = context.createImageData(width, height);
    const usualRate = core._sb_frame_rate(handle);
    const nominalInterval = usualRate > 0 ? 1000 / usualRate : 1000 / 59.7275;
    let targetInterval = nominalInterval;
    let lastNow = 0;
    let accumulator = 0;
    let request = 0;

    function draw(now: number) {
      if (!lastNow) {
        lastNow = now;
        accumulator = targetInterval;
      } else {
        // Cap catch-up delta so background tabs do not fast-forward uncontrollably.
        accumulator = Math.min(
          accumulator + Math.max(0, now - lastNow),
          nominalInterval * 4,
        );
        lastNow = now;
      }

      let lastAddress = 0;
      while (accumulator >= targetInterval) {
        const address = core._sb_frame(handle);
        if (!address) return;
        lastAddress = address;
        const durationMs = core._sb_frame_duration_ms(handle);
        targetInterval = durationMs > 0 ? durationMs : nominalInterval;
        accumulator -= targetInterval;
      }

      if (lastAddress) {
        // A core allocation may have replaced the Wasm heap view.
        frame.data.set(
          core.HEAPU8.subarray(lastAddress, lastAddress + frame.data.length),
        );
        context.putImageData(frame, 0, 0);
      }
      request = requestAnimationFrame(draw);
    }

    const held = heldRef.current;
    function press(event: KeyboardEvent) {
      const key = keys.get(event.code);
      if (key === undefined || event.ctrlKey || event.metaKey || event.altKey)
        return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("button,input,textarea,select,[contenteditable]")
      )
        return;
      event.preventDefault();
      if (event.repeat || held.has(key)) return;
      held.add(key);
      core._sb_set_key(handle, key, 1);
    }
    function release(event: KeyboardEvent) {
      const key = keys.get(event.code);
      if (key !== undefined && held.delete(key))
        core._sb_set_key(handle, key, 0);
    }
    function clear() {
      releaseAllKeys();
    }

    screen.focus({ preventScroll: true });
    window.addEventListener("keydown", press);
    window.addEventListener("keyup", release);
    window.addEventListener("blur", clear);
    request = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(request);
      window.removeEventListener("keydown", press);
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", clear);
      releaseAllKeys();
    };
  }, [core, handle, width, height, paused, resetVersion, releaseAllKeys]);

  return (
    <>
      <div className="model-bar">
        <div className="model-badge" data-testid="detected-model">
          <span className="badge-label">Detected Model:</span>{" "}
          <strong>{modelName(detectedModel)}</strong>
          <span className="badge-pill">{compatibilityLabel(cgbFlag)}</span>
        </div>
        <div className="model-override">
          <label htmlFor={modelSelectId}>Model override</label>
          <select
            id={modelSelectId}
            value={activeModel}
            onChange={(event) => handleModelChange(Number(event.target.value))}
          >
            <option value={MODEL_DMG_B} disabled={cgbOnly}>
              DMG (Game Boy)
            </option>
            <option value={MODEL_CGB_E}>CGB (Game Boy Color)</option>
          </select>
        </div>
      </div>

      <div className="display">
        <canvas
          ref={canvas}
          width={width}
          height={height}
          tabIndex={0}
          aria-label="Game Boy screen"
          aria-describedby="controls"
        />
      </div>

      <div className="screen-info">
        <span>
          {width} × {height} px · {paused ? "Paused" : "Running"}
        </span>
        <div className="action-buttons">
          <button
            type="button"
            aria-pressed={paused}
            onClick={() => setPaused((p) => !p)}
          >
            {paused ? "Resume" : "Pause"}
          </button>
          <button type="button" className="secondary" onClick={handleReset}>
            Reset
          </button>
        </div>
      </div>

      {controlError && <p role="alert">{controlError}</p>}

      <div id="controls">
        <span>
          <kbd>Arrows</kbd> Move
        </span>
        <span>
          <kbd>Z</kbd> A
        </span>
        <span>
          <kbd>X</kbd> B
        </span>
        <span>
          <kbd>Enter</kbd> Start
        </span>
        <span>
          <kbd>Backspace</kbd> Select
        </span>
      </div>
    </>
  );
}
