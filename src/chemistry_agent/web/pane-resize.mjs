/** Keep responsive layout limits separate from the user's preferred width.
 * Preview at most once per animation frame. A click, cancelled drag, or
 * return to the original position must not turn a temporary clamp into a save.
 */
export function bindPaneResize(grip, {dragClass, enabled, start, preview, commit, restore}) {
  let drag = null, frame = 0;

  function finish(event, cancelled = false) {
    if (drag?.id !== event.pointerId) return;
    cancelAnimationFrame(frame);
    frame = 0;
    const {snapshot, origin} = drag;
    drag = null;
    document.body.classList.remove(dragClass);
    const delta = event.clientX - origin;
    if (cancelled || !enabled() || Math.abs(delta) <= 3) restore(snapshot);
    else commit(snapshot, delta, event.clientX);
  }

  grip.addEventListener("pointerdown", event => {
    if (drag || !enabled() || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    grip.focus({preventScroll:true});
    grip.setPointerCapture(event.pointerId);
    drag = {id:event.pointerId, origin:event.clientX, x:event.clientX, snapshot:start()};
    document.body.classList.add(dragClass);
  });
  grip.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    drag.x = event.clientX;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const delta = drag.x - drag.origin;
      if (Math.abs(delta) <= 3) restore(drag.snapshot);
      else preview(drag.snapshot, delta, drag.x);
    });
  });
  grip.addEventListener("pointerup", event => finish(event));
  grip.addEventListener("pointercancel", event => finish(event, true));
  grip.addEventListener("lostpointercapture", event => finish(event, true));
  grip.addEventListener("keydown", event => {
    if (!drag || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    const pointerId = drag.id;
    finish({pointerId}, true);
    if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
  });
  return () => !!drag;
}
