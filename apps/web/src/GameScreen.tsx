import React, { useEffect, useRef, useState } from "react";
import type { SameBoyModule } from "../../../packages/sameboy-wasm";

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

export function GameScreen({
  core,
  handle,
}: {
  core: SameBoyModule;
  handle: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [paused, setPaused] = useState(false);
  const width = core._sb_width(handle);
  const height = core._sb_height(handle);

  useEffect(() => {
    if (paused) return;
    const screen = canvas.current!;
    const context = screen.getContext("2d", { alpha: false })!;
    context.imageSmoothingEnabled = false;
    const frame = context.createImageData(width, height);
    const interval = 1000 / core._sb_frame_rate(handle);
    let next = 0;
    let request: number;

    function draw(now: number) {
      if (now >= next) {
        // Skip missed deadlines after a background tab resumes.
        next = now + interval - ((now - (next || now)) % interval);
        const address = core._sb_frame(handle);
        if (!address) return;
        // A core allocation may have replaced the Wasm heap view.
        frame.data.set(
          core.HEAPU8.subarray(address, address + frame.data.length),
        );
        context.putImageData(frame, 0, 0);
      }
      request = requestAnimationFrame(draw);
    }

    const held = new Set<number>();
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
      for (const key of held) core._sb_set_key(handle, key, 0);
      held.clear();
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
      clear();
    };
  }, [core, handle, width, height, paused]);

  return (
    <>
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
          {width} × {height} px
        </span>
        <button onClick={() => setPaused(!paused)}>
          {paused ? "Resume" : "Pause"}
        </button>
      </div>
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
