"use client";

import { useEffect, useRef } from "react";
import styles from "./HeroFuse.module.css";
import {
  createSparkField,
  drawCord,
  drawEmber,
  fitCanvas,
  pointAt,
  samplePath,
  type Point,
} from "@/lib/spark-field";

/** Cuánto sobresale el canvas del banner — debe coincidir con el `inset` del CSS. */
const BLEED = 56;
/** Separación entre el borde del banner y la mecha. */
const CORD_GAP = 8;

/**
 * Recorrido de la mecha: da la vuelta completa al banner, de la esquina
 * inferior izquierda a la misma esquina.
 */
function sampleCord(width: number, height: number): Point[] {
  const left = BLEED - CORD_GAP;
  const top = BLEED - CORD_GAP;
  const right = width - BLEED + CORD_GAP;
  const bottom = height - BLEED + CORD_GAP;
  const r = 28;
  return samplePath(
    `M${left + r} ${bottom} H${right - r} A${r} ${r} 0 0 0 ${right} ${bottom - r}` +
      ` V${top + r} A${r} ${r} 0 0 0 ${right - r} ${top} H${left + r} A${r} ${r} 0 0 0 ${left} ${top + r}` +
      ` V${bottom - r} A${r} ${r} 0 0 0 ${left + r} ${bottom}`,
  );
}

/**
 * La mecha del hero ES el temporizador del carrusel: se consume alrededor
 * del banner y, cuando cierra la vuelta, `onBurnt` cambia de producto. Una
 * sola fuente de tiempo, así lo que se ve y lo que pasa nunca se desfasan.
 */
export function HeroFuse({
  cycle,
  durationMs,
  held,
  stopped,
  onBurnt,
}: {
  /** Cambia con cada producto: la mecha vuelve a empezar entera. */
  cycle: number;
  durationMs: number;
  /** El visitante está sobre el banner: la mecha espera, la chispa sigue viva. */
  held: boolean;
  /** Pausa explícita: nada se mueve. */
  stopped: boolean;
  onBurnt: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const progressRef = useRef(0);
  const heldRef = useRef(held);

  useEffect(() => {
    heldRef.current = held;
  }, [held]);

  useEffect(() => {
    progressRef.current = 0;
  }, [cycle]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const sparks = createSparkField();
    let cord: Point[] = [];
    let frame = 0;
    let last = 0;
    let visible = false;
    let size = { width: 0, height: 0 };

    const draw = () => {
      ctx.clearRect(0, 0, size.width, size.height);
      if (cord.length === 0) return;
      drawCord(ctx, cord, progressRef.current);
      sparks.draw(ctx);
      drawEmber(ctx, pointAt(cord, progressRef.current));
    };

    const tick = (now: number) => {
      const dt = last ? Math.min(now - last, 50) : 16;
      last = now;

      if (!heldRef.current) progressRef.current += dt / durationMs;
      if (cord.length > 0) {
        const tip = pointAt(cord, Math.min(1, progressRef.current));
        if (progressRef.current >= 1) {
          sparks.emit(tip, 90, 0.42);
          progressRef.current = 0;
          onBurnt();
        } else if (Math.random() < dt / 22) {
          sparks.emit(tip, 2, 0.11);
        }
      }

      sparks.step(dt);
      draw();
      frame = requestAnimationFrame(tick);
    };

    const sync = () => {
      cancelAnimationFrame(frame);
      last = 0;
      if (visible && !stopped) frame = requestAnimationFrame(tick);
      else draw();
    };

    const resize = new ResizeObserver(() => {
      size = fitCanvas(canvas, ctx);
      cord = sampleCord(size.width, size.height);
      draw();
    });
    resize.observe(canvas);

    // Fuera de pantalla no se gasta ni un frame (ni batería) en chispas.
    const viewport = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    viewport.observe(canvas);

    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      viewport.disconnect();
    };
  }, [durationMs, stopped, onBurnt]);

  return <canvas ref={canvasRef} className={styles.canvas} aria-hidden="true" />;
}
