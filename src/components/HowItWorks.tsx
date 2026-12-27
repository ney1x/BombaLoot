"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import styles from "./HowItWorks.module.css";
import { BombLootMark } from "./BombLootMark";
import { ChevronRightIcon } from "./icons";
import {
  createSparkField,
  drawAsh,
  drawCord,
  drawEmber,
  fitCanvas,
  pointAt,
  samplePath,
  type Point,
} from "@/lib/spark-field";
import { useReducedMotion } from "@/lib/useReducedMotion";

/**
 * Cada paso responde la duda real de ese momento (con qué pago, qué me
 * piden, dónde me llega). Los datos salen de `PAYMENT_METHODS`
 * (`lib/checkout.ts`) y de `GameInfoSection` — si cambian allá, cambian acá.
 */
const STEPS: { title: string; body: ReactNode }[] = [
  {
    title: "Elige y paga",
    body: "Con Nequi, PSE, PayPal o tarjeta débito y crédito, también del exterior.",
  },
  {
    title: "Confirmamos el pago",
    body: "Lo validamos directo con el proveedor. Solo necesitas tu email; con Nequi, también nombre, cédula y celular.",
  },
  {
    title: "Recibe tu código",
    body: (
      <>
        Queda en tu pedido al instante, con copia por email. Si algo falla,{" "}
        <Link href="/ayuda">escríbenos a soporte</Link>.
      </>
    ),
  },
];

const BURN_MS = 2600;
/** Cuánto sobresale el canvas de la lista — debe coincidir con el `inset` del CSS. */
const BLEED = 60;

interface Layout {
  cord: Point[];
  /** En qué punto de la mecha (0–1) está el nodo del paso 2. */
  second: number;
  bomb: Point;
}

/** Mecha de marcador a marcador, medida sobre el layout real (fila o columna). */
function layoutCord(list: HTMLElement, markers: HTMLElement[]): Layout {
  const origin = list.getBoundingClientRect();
  const boxes = markers.map((marker) => {
    const box = marker.getBoundingClientRect();
    return {
      x: box.left - origin.left + BLEED + box.width / 2,
      y: box.top - origin.top + BLEED + box.height / 2,
      height: box.height,
    };
  });
  const [a, b, bomb] = boxes;
  // Tapa de la bomba: arriba al centro de su dibujo.
  const cap = { x: bomb.x, y: bomb.y - bomb.height * 0.42 };
  const stacked = Math.abs(b.x - a.x) < 40;
  const cord = samplePath(
    stacked
      ? `M${a.x} ${a.y} C${a.x + 20} ${a.y + (b.y - a.y) * 0.35} ${b.x - 20} ${b.y - (b.y - a.y) * 0.35} ${b.x} ${b.y}` +
          ` C${b.x + 20} ${b.y + (cap.y - b.y) * 0.4} ${cap.x} ${cap.y - 30} ${cap.x} ${cap.y}`
      : `M${a.x} ${a.y} C${a.x + (b.x - a.x) * 0.35} ${a.y + 34} ${b.x - (b.x - a.x) * 0.35} ${b.y - 34} ${b.x} ${b.y}` +
          ` C${b.x + (cap.x - b.x) * 0.4} ${b.y + 38} ${cap.x} ${cap.y - 74} ${cap.x} ${cap.y}`,
  );
  let nearest = 0;
  cord.forEach((point, i) => {
    const best = cord[nearest];
    if (Math.hypot(point.x - b.x, point.y - b.y) < Math.hypot(best.x - b.x, best.y - b.y)) nearest = i;
  });
  return { cord, second: nearest / (cord.length - 1), bomb };
}

/**
 * Los tres pasos, siempre a la vista. Al entrar en pantalla la mecha los
 * recorre una sola vez y la bomba del tercero explota: la animación marca
 * el orden, nunca esconde el contenido ni retiene el scroll.
 */
export function HowItWorks() {
  const listRef = useRef<HTMLOListElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [reached, setReached] = useState(0);
  const reducedMotion = useReducedMotion();
  const lit = reducedMotion ? STEPS.length : reached;

  useEffect(() => {
    const list = listRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!list || !canvas || !ctx) return;

    const sparks = createSparkField(140);
    const markers = [...list.querySelectorAll<HTMLElement>("[data-marker]")];
    let layout: Layout | null = null;
    let size = { width: 0, height: 0 };
    let progress = reducedMotion ? 1 : 0;
    let frame = 0;
    let last = 0;

    const draw = () => {
      if (!layout) return;
      ctx.clearRect(0, 0, size.width, size.height);
      drawAsh(ctx, layout.cord, progress);
      if (progress < 1) drawCord(ctx, layout.cord, progress, 4);
      sparks.draw(ctx);
      if (progress > 0 && progress < 1) drawEmber(ctx, pointAt(layout.cord, progress), 26);
    };

    const tick = (now: number) => {
      if (!layout) return;
      const elapsed = last ? Math.min(now - last, 400) : 16;
      const dt = Math.min(elapsed, 50);
      last = now;

      if (progress < 1) {
        const before = progress;
        progress = Math.min(1, progress + elapsed / BURN_MS);
        const tip = pointAt(layout.cord, progress);
        if (before === 0) setReached(1);
        if (before < layout.second && progress >= layout.second) {
          setReached(2);
          sparks.emit(tip, 26, 0.26);
        }
        if (progress >= 1) {
          setReached(3);
          sparks.emit(layout.bomb, 90, 0.5, { size: 1.5 });
        } else if (Math.random() < dt / 20) {
          sparks.emit(tip, 2, 0.12);
        }
      }

      sparks.step(dt);
      draw();
      if (progress < 1 || sparks.active) frame = requestAnimationFrame(tick);
    };

    const resize = new ResizeObserver(() => {
      size = fitCanvas(canvas, ctx);
      layout = layoutCord(list, markers);
      draw();
    });
    resize.observe(list);

    const viewport = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        viewport.disconnect();
        frame = requestAnimationFrame(tick);
      },
      { threshold: 0.5 },
    );
    if (!reducedMotion) viewport.observe(list);

    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      viewport.disconnect();
    };
  }, [reducedMotion]);

  return (
    <>
      <ol className={styles.steps} ref={listRef}>
        {STEPS.map((step, i) => {
          const isBomb = i === STEPS.length - 1;
          return (
            <li className={styles.step} data-lit={lit > i} key={step.title}>
              <span
                className={`${styles.marker} ${isBomb ? styles.bombMarker : ""}`}
                data-marker
                aria-hidden="true"
              >
                {isBomb && (
                  <>
                    <BombLootMark bare className={styles.bomb} style={{ transform: "none" }} />
                    <span className={styles.flash} />
                    <svg viewBox="-54 -54 108 108" className={styles.star}>
                      <path d="M0 -53 C 8 -20 16 -9 54 0 C 16 9 8 20 0 53 C -8 20 -16 9 -54 0 C -16 -9 -8 -20 0 -53 Z" />
                    </svg>
                  </>
                )}
                <span className={styles.num}>{i + 1}</span>
              </span>
              <div>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </div>
            </li>
          );
        })}
        <li className={styles.canvasHost} aria-hidden="true">
          <canvas ref={canvasRef} className={styles.canvas} />
        </li>
      </ol>
      <Link href="/catalogo" className={`btn btnPrimary ${styles.cta}`}>
        Elegir mi recarga
        <ChevronRightIcon width={16} height={16} />
      </Link>
    </>
  );
}
