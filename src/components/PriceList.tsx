"use client";

import Link from "next/link";
import { useEffect, useRef, type CSSProperties } from "react";
import styles from "./PriceList.module.css";
import { GameImageSlot } from "./GameImageSlot";
import { ChevronRightIcon, GAME_MARKS } from "./icons";
import { formatConverted, type PriceEstimateContext } from "@/lib/currency";
import { GAME_COLORS, formatCop, productImageLabel, type Product, type StockState } from "@/lib/products";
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

/** Cuánto de la mecha ya se quemó según el stock: entera, un resto o pura ceniza. */
const BURNT: Record<StockState, number> = { available: 0, low: 0.74, out: 1 };

const BURN_MS = 1300;
const STAGGER_MS = 150;
/** Cuánto sobresale el canvas de la lista — debe coincidir con el `inset` del CSS. */
const BLEED = 40;

interface Fuse {
  row: HTMLElement;
  slot: HTMLElement;
  cord: Point[];
  target: number;
  progress: number;
  startAt: number;
}

function stockLabel(product: Product): string {
  if (product.stock === "out") return "Agotado";
  if (product.stock === "low") return product.lowStockCount ? `Últimas ${product.lowStockCount}` : "Últimas";
  return "Disponible";
}

/**
 * Lista de precios: la línea que une cada denominación con su precio es la
 * mecha del sitio, y lo que queda de ella es el stock. Se quema una vez al
 * entrar en pantalla; el estado también está escrito, así que nada depende de
 * la animación ni del canvas.
 */
export function PriceList({
  products,
  gameImages,
  priceEstimate,
}: {
  products: Product[];
  /** Imagen del juego, para los productos que no tienen una propia. */
  gameImages: Record<string, string>;
  /** Conversión de referencia según el país del visitante — `null` si no aplica (ver `@/server/services/geo-price`). */
  priceEstimate?: PriceEstimateContext | null;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    const list = listRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!list || !canvas || !ctx) return;

    const sparks = createSparkField(220);
    const fuses: Fuse[] = [...list.querySelectorAll<HTMLElement>("[data-fuse]")].map((slot) => {
      const target = BURNT[slot.dataset.fuse as StockState];
      return {
        row: slot.closest("li")!,
        slot,
        cord: [],
        target,
        progress: reducedMotion ? target : 0,
        startAt: Infinity,
      };
    });
    let size = { width: 0, height: 0 };
    let hot: Fuse | null = null;
    let frame = 0;
    let last = 0;

    const draw = () => {
      ctx.clearRect(0, 0, size.width, size.height);
      for (const fuse of fuses) {
        if (fuse.cord.length === 0) continue;
        if (fuse.progress > 0) drawAsh(ctx, fuse.cord, fuse.progress);
        if (fuse.progress < 1) drawCord(ctx, fuse.cord, fuse.progress, 4);
      }
      sparks.draw(ctx);
      for (const fuse of fuses) {
        const burning = fuse.progress > 0 && fuse.progress < 1;
        if (fuse.cord.length > 0 && (burning || fuse === hot)) {
          drawEmber(ctx, pointAt(fuse.cord, fuse.progress), 20);
        }
      }
    };

    const tick = (now: number) => {
      const dt = last ? Math.min(now - last, 50) : 16;
      last = now;
      let pending = hot !== null;

      for (const fuse of fuses) {
        if (fuse.cord.length === 0) continue;
        if (fuse.progress < fuse.target && fuse.startAt !== Infinity) {
          pending = true;
          if (now < fuse.startAt) continue;
          fuse.progress = Math.min(fuse.target, fuse.progress + dt / BURN_MS);
          const tip = pointAt(fuse.cord, fuse.progress);
          if (fuse.progress >= fuse.target) sparks.emit(tip, 14, 0.16);
          else if (Math.random() < dt / 24) sparks.emit(tip, 2, 0.1);
        } else if (fuse === hot && Math.random() < dt / 30) {
          sparks.emit(pointAt(fuse.cord, fuse.progress), 2, 0.12);
        }
      }

      sparks.step(dt);
      draw();
      if (pending || sparks.active) {
        frame = requestAnimationFrame(tick);
      } else {
        frame = 0;
        last = 0;
      }
    };
    const wake = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };

    const resize = new ResizeObserver(() => {
      size = fitCanvas(canvas, ctx);
      const origin = list.getBoundingClientRect();
      for (const fuse of fuses) {
        const box = fuse.slot.getBoundingClientRect();
        const x = box.left - origin.left + BLEED;
        const y = box.top - origin.top + BLEED + box.height / 2;
        const sag = Math.min(12, box.height / 2);
        fuse.cord = samplePath(
          `M${x} ${y} C${x + box.width * 0.3} ${y + sag} ${x + box.width * 0.7} ${y - sag} ${x + box.width} ${y}`,
        );
      }
      draw();
    });
    resize.observe(list);

    if (reducedMotion) return () => resize.disconnect();

    // Cada fila se quema cuando se ve; las que aparecen juntas, una tras otra.
    const viewport = new IntersectionObserver(
      (entries) => {
        const now = performance.now();
        entries
          .filter((entry) => entry.isIntersecting)
          .forEach((entry, i) => {
            const fuse = fuses.find((f) => f.row === entry.target);
            if (fuse) fuse.startAt = now + i * STAGGER_MS;
            viewport.unobserve(entry.target);
          });
        wake();
      },
      { threshold: 0.6, rootMargin: "0px 0px -12% 0px" },
    );

    // Con el mouse o el foco encima, lo que se puede comprar se enciende.
    const listeners = new AbortController();
    const { signal } = listeners;
    for (const fuse of fuses) {
      viewport.observe(fuse.row);
      if (fuse.target === 1) continue;
      const light = () => {
        hot = fuse;
        wake();
      };
      const snuff = () => {
        if (hot === fuse) hot = null;
        wake();
      };
      fuse.row.addEventListener("pointerenter", (e) => e.pointerType === "mouse" && light(), { signal });
      fuse.row.addEventListener("pointerleave", snuff, { signal });
      fuse.row.addEventListener("focusin", light, { signal });
      fuse.row.addEventListener("focusout", snuff, { signal });
    }

    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      viewport.disconnect();
      listeners.abort();
    };
  }, [products, reducedMotion]);

  return (
    <ul className={styles.list} ref={listRef}>
      {products.map((product) => {
        const color = GAME_COLORS[product.gameId];
        const Mark = GAME_MARKS[product.gameId];
        const imageUrl = product.imageUrl ?? gameImages[product.gameId];
        const isOut = product.stock === "out";
        return (
          <li key={product.id} data-stock={product.stock}>
            {/* Agotado también enlaza: a su juego, donde están las otras denominaciones. */}
            <Link
              href={`/catalogo/${product.gameId}${isOut ? "" : `?select=${product.id}`}`}
              prefetch={false}
              className={styles.row}
              style={{ "--g-deep": color.deep, "--g-base": color.base } as CSSProperties}
            >
              <span className={styles.art} aria-hidden="true">
                {imageUrl ? (
                  <GameImageSlot
                    gameId={product.gameId}
                    label={productImageLabel(product)}
                    sizeHint="240×160"
                    sizes="120px"
                    imageUrl={imageUrl}
                  />
                ) : (
                  <Mark className={styles.mark} style={{ color: "#fff" }} />
                )}
              </span>
              <span className={styles.name}>
                <span className={styles.denomRow}>
                  <span className={`${styles.denom} num-display`}>{product.denomination}</span>{" "}
                  <span className={styles.unit}>{product.unit}</span>
                </span>{" "}
                <span className={styles.game}>{product.gameLabel}</span>
              </span>{" "}
              <span className={styles.fuse} data-fuse={product.stock} aria-hidden="true" />
              <span className={styles.cost}>
                <span className={`${styles.price} num-display`}>
                  {priceEstimate ? formatConverted(product.priceCop, priceEstimate) : formatCop(product.priceCop)}
                </span>{" "}
                {priceEstimate && (
                  <span className={`${styles.priceCop} num-display`}>{formatCop(product.priceCop)}</span>
                )}{" "}
                <span className={styles.stock}>{stockLabel(product)}</span>
              </span>
              <ChevronRightIcon className={styles.chevron} />
            </Link>
          </li>
        );
      })}
      <li className={styles.canvasHost} aria-hidden="true">
        <canvas ref={canvasRef} className={styles.canvas} />
      </li>
    </ul>
  );
}
