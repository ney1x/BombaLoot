"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import styles from "./GameShowcase.module.css";
import { GameImageSlot } from "./GameImageSlot";
import { GAME_MARKS, ChevronRightIcon } from "./icons";
import { GAMES, GAME_COLORS, formatCop, type GameId } from "@/lib/products";
import { formatConverted, type PriceEstimateContext } from "@/lib/currency";
import { usePointerDepth } from "@/lib/usePointerDepth";
import { useReducedMotion } from "@/lib/useReducedMotion";

/**
 * Los cuatro juegos, con uno siempre abierto: en desktop el que tiene el
 * mouse o el foco; en touch, el que queda primero al deslizar. El color
 * del juego abierto tiñe la sección entera.
 *
 * Todo el contenido de cada tarjeta está siempre en el HTML y cada una es un
 * link completo: abrirla ayuda a decidir, no es un paso obligatorio.
 */
export function GameShowcase({
  gameImages,
  startingPriceByGame,
  denominationsByGame,
  priceEstimate,
  prefetch,
}: {
  gameImages: Record<string, string>;
  /** Precio mínimo real por juego, calculado en el server desde el catálogo de la base — nunca el set de productos estático de `lib/products.ts` (eso es solo semilla/tipos, se desincroniza de lo que el admin edita). */
  startingPriceByGame: Record<GameId, number | null>;
  /** Denominaciones del catálogo real, ya formateadas ("840 · 1050 Robux"). */
  denominationsByGame: Record<GameId, string | null>;
  /** Conversión de referencia según el país del visitante — `null` si no aplica (ver `@/server/services/geo-price`). */
  priceEstimate?: PriceEstimateContext | null;
  /**
   * `undefined` deja el default de Next (prefetch al entrar en viewport).
   * La home pasa `false`: con las 4 tarjetas + el resto de la página
   * disparando prefetch a la vez, esa ráfaga de fetches RSC concurrentes
   * (uno por juego, cada uno pegándole a la base) competía por el hilo
   * principal justo cuando el navegador intentaba pintar por primera vez —
   * medido: ~2.4s de FCP en un DOM que ya estaba listo en 22ms. En
   * `/catalogo/[game]`, donde este mismo componente no se usa, no aplica.
   */
  prefetch?: boolean;
}) {
  const [open, setOpen] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const reducedMotion = useReducedMotion();
  usePointerDepth(listRef, reducedMotion);

  // Carrusel en touch: se abre la tarjeta que frena a la izquierda. En desktop la
  // lista no desborda y todas "intersectan" a la vez, por eso el corte.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (list.scrollWidth <= list.clientWidth + 1) return;
        const current = entries.find((entry) => entry.isIntersecting);
        if (current) setOpen(Number((current.target as HTMLElement).dataset.index));
      },
      // Solo cuenta una franja angosta, a un tercio del borde izquierdo.
      { root: list, rootMargin: "0px -66% 0px -32%" },
    );
    for (const item of list.children) observer.observe(item);
    return () => observer.disconnect();
  }, []);

  return (
    <section
      className={styles.section}
      style={
        {
          "--wash": GAME_COLORS[GAMES[open].id].base,
          "--wash-x": `${((open + 0.5) / GAMES.length) * 100}%`,
        } as CSSProperties
      }
    >
      <div className={styles.inner}>
        <h2 className={styles.heading}>Elige tu juego</h2>
        <ul className={styles.list} ref={listRef}>
          {GAMES.map((game, i) => {
            const color = GAME_COLORS[game.id];
            const Mark = GAME_MARKS[game.id];
            const from = startingPriceByGame[game.id];
            return (
              <li
                className={styles.item}
                data-index={i}
                data-open={i === open}
                style={{ "--game-deep": color.deep, "--i": i } as CSSProperties}
                key={game.id}
              >
                <Link
                  href={`/catalogo/${game.id}`}
                  prefetch={prefetch}
                  className={styles.panel}
                  onPointerEnter={(e) => {
                    if (e.pointerType === "mouse") setOpen(i);
                  }}
                  onFocus={() => setOpen(i)}
                >
                  <div className={styles.art}>
                    <GameImageSlot
                      gameId={game.id}
                      label={game.label}
                      sizeHint="600×800"
                      sizes="(max-width: 900px) 80vw, 46vw"
                      imageUrl={gameImages[game.id]}
                    />
                  </div>
                  <div className={styles.scrim} />
                  <div className={styles.copy}>
                    <Mark className={styles.mark} style={{ color: color.tint }} />
                    <span className={styles.title}>{game.label}</span>
                    {from != null && (
                      <span className={styles.from}>
                        Desde <b>{priceEstimate ? formatConverted(from, priceEstimate) : formatCop(from)}</b>
                        {priceEstimate && <span className={styles.fromEstimate}>{formatCop(from)}</span>}
                      </span>
                    )}
                    <span className={styles.more}>
                      <span className={styles.moreInner}>
                        {denominationsByGame[game.id] && (
                          <span className={styles.denominations}>{denominationsByGame[game.id]}</span>
                        )}
                        <span className={styles.cta}>
                          Ver productos
                          <ChevronRightIcon className={styles.ctaIcon} />
                        </span>
                      </span>
                    </span>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
