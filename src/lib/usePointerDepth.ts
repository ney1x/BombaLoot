import { useEffect, type RefObject } from "react";

/**
 * Profundidad con el mouse: escribe `--px`/`--py` (-1 a 1) en el elemento y
 * el CSS decide cuánto se mueve cada capa. Va por variables y no por estado de
 * React para no re-renderizar en cada `pointermove`. Solo mouse: en touch
 * no hay hover que seguir.
 */
export function usePointerDepth(ref: RefObject<HTMLElement | null>, reducedMotion: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!el || reducedMotion || !window.matchMedia("(pointer: fine)").matches) return;

    let frame = 0;
    const target = { x: 0, y: 0 };
    const current = { x: 0, y: 0 };

    const step = () => {
      current.x += (target.x - current.x) * 0.09;
      current.y += (target.y - current.y) * 0.09;
      el.style.setProperty("--px", current.x.toFixed(4));
      el.style.setProperty("--py", current.y.toFixed(4));
      const settled = Math.abs(target.x - current.x) + Math.abs(target.y - current.y) < 0.002;
      frame = settled ? 0 : requestAnimationFrame(step);
    };
    const wake = () => {
      if (!frame) frame = requestAnimationFrame(step);
    };
    const onMove = (event: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      target.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      target.y = ((event.clientY - rect.top) / rect.height) * 2 - 1;
      wake();
    };
    const onLeave = () => {
      target.x = 0;
      target.y = 0;
      wake();
    };

    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerleave", onLeave);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", onLeave);
    };
  }, [ref, reducedMotion]);
}
