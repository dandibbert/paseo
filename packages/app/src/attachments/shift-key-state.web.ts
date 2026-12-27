let shiftHeld = false;
let installed = false;

function install(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const track = (event: KeyboardEvent | PointerEvent) => {
    shiftHeld = event.shiftKey;
  };
  window.addEventListener("keydown", track, true);
  window.addEventListener("keyup", track, true);
  window.addEventListener("pointermove", track, true);
  window.addEventListener("pointerup", track, true);
  window.addEventListener("blur", () => {
    shiftHeld = false;
  });
}

// An in-app `@/dnd` drop carries no modifier keys, so Shift is read from the last input event.
install();

export function isShiftKeyHeld(): boolean {
  return shiftHeld;
}
