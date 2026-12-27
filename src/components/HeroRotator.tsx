"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useRef, useState, type CSSProperties } from "react";
import styles from "./HeroRotator.module.css";
import { GameImageSlot } from "./GameImageSlot";
import { HeroFuse } from "./HeroFuse";
import { StockBadge } from "./StockBadge";
import { LightningIcon, ShieldCheckIcon, UserIcon } from "./icons";
import { usePointerDepth } from "@/lib/usePointerDepth";
import { useReducedMotion } from "@/lib/useReducedMotion";
import { useCart } from "@/lib/cart-context";
import { GAME_COLORS, formatCop, type Product } from "@/lib/products";
import { formatConverted, type PriceEstimateContext } from "@/lib/currency";

const BENEFITS = [
  { icon: LightningIcon, title: "Entrega instantánea", body: "Recibe tu código al instante" },
  { icon: ShieldCheckIcon, title: "Pagos seguros", body: "Protegemos tu compra" },
  { icon: UserIcon, title: "Sin cuenta obligatoria", body: "Compra sin registrarte" },
];

const ROTATE_MS = 6000;
const SWIPE_THRESHOLD_PX = 40;

export function HeroRotator({
  products,
  gameImages,
  productImages,
  priceEstimate,
}: {
  products: Product[];
  gameImages: Record<string, string>;
  /** Banner de `game_visuals` específico de una denominación — gana sobre `gameImages` cuando existe. */
  productImages: Record<string, string>;
  /** Conversión de referencia según el país del visitante — `null` si no aplica (ver `@/server/services/geo-price`). */
  priceEstimate?: PriceEstimateContext | null;
}) {
  // `prev` queda pintado debajo mientras la explosión destapa al nuevo;
  // `cycle` cuenta los cambios y relanza las animaciones por `key`.
  const [slide, setSlide] = useState<{ index: number; prev: number | null; cycle: number }>({
    index: 0,
    prev: null,
    cycle: 0,
  });
  const [held, setHeld] = useState(false);
  const [stopped, setStopped] = useState(false);
  const heroRef = useRef<HTMLDivElement>(null);
  const touchStartX = useRef<number | null>(null);
  const touchDeltaX = useRef(0);
  const reducedMotion = useReducedMotion();
  const router = useRouter();
  const { addItem } = useCart();
  const count = products.length;

  usePointerDepth(heroRef, reducedMotion);

  const advance = useCallback(
    (by: number) =>
      setSlide((s) => ({ index: (s.index + by + count) % count, prev: s.index, cycle: s.cycle + 1 })),
    [count],
  );
  const next = useCallback(() => advance(1), [advance]);

  function goTo(index: number) {
    setSlide((s) => (s.index === index ? s : { index, prev: s.index, cycle: s.cycle + 1 }));
  }

  const { index, prev, cycle } = slide;
  const product = products[index];
  const isOut = product.stock === "out";

  /*
   * Swipe horizontal en touch: sin esto, en mobile la única forma de
   * cambiar de producto sería acertarle a un indicador chico. Uno mayormente
   * vertical se deja pasar (así el scroll de la página nunca queda atrapado).
   */
  function handleTouchStart(e: React.TouchEvent) {
    setHeld(true);
    touchStartX.current = e.touches[0].clientX;
    touchDeltaX.current = 0;
  }

  function handleTouchMove(e: React.TouchEvent) {
    if (touchStartX.current === null) return;
    touchDeltaX.current = e.touches[0].clientX - touchStartX.current;
  }

  function handleTouchEnd() {
    if (count > 1 && Math.abs(touchDeltaX.current) > SWIPE_THRESHOLD_PX) {
      advance(touchDeltaX.current < 0 ? 1 : -1);
    }
    touchStartX.current = null;
    touchDeltaX.current = 0;
    setHeld(false);
  }

  return (
    <div
      className={styles.hero}
      ref={heroRef}
      style={{ "--hero-game": GAME_COLORS[product.gameId].base } as CSSProperties}
    >
      <div className={styles.inner}>
        {/*
         * El titular va antes del carrusel a propósito: un visitante nuevo
         * necesita saber qué es este sitio antes de ver un producto puntual
         * rotando — lo general antes de lo específico.
         */}
        <div className={styles.intro}>
          <h1>
            <span className={styles.headLine}>
              <span className={styles.rise}>Tu código digital,</span>
            </span>{" "}
            <span className={`${styles.headLine} ${styles.headAccent}`}>
              <span className={styles.rise}>al instante.</span>
            </span>
          </h1>
          <p className={styles.lede}>
            Elige la denominación exacta que necesitas, paga de forma segura y
            recibe el código en tu pedido apenas confirmamos el pago con el
            proveedor — sin cuenta obligatoria.
          </p>
          <div className={styles.actions}>
            <Link href="/catalogo" className={`btn ${styles.ctaPrimary}`}>
              Ver catálogo completo
              <ChevronRight />
            </Link>
            <a href="#como-funciona" className={`btn ${styles.ctaSecondary}`}>
              <PlayCircle />
              Cómo funciona
            </a>
          </div>
        </div>

        <section
          className={styles.showcase}
          onMouseEnter={() => setHeld(true)}
          onMouseLeave={() => setHeld(false)}
          onFocus={() => setHeld(true)}
          onBlur={() => setHeld(false)}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
          aria-roledescription="carrusel"
          aria-label="Productos destacados"
        >
          <div className={styles.stage}>
            <div className={styles.banner}>
              {products.map((p, i) => (
                <div
                  key={p.id}
                  className={`${styles.bg} ${i === index ? styles.bgActive : ""} ${i === prev ? styles.bgPrev : ""} ${
                    i === index && prev !== null ? styles.bgBlast : ""
                  }`}
                  aria-hidden={i !== index}
                >
                  <div className={styles.art}>
                    <GameImageSlot
                      gameId={p.gameId}
                      label={p.gameLabel}
                      sizeHint="1200×1440"
                      sizes="(max-width: 900px) 100vw, 44vw"
                      priority={i === 0}
                      imageUrl={productImages[p.id] ?? gameImages[p.gameId]}
                    />
                  </div>
                </div>
              ))}
              <div className={styles.scrim} />

              <div className={styles.overlay}>
                <div className={styles.info} key={cycle}>
                  <div className={styles.game}>
                    {product.gameLabel}
                    {isOut && <StockBadge stock="out" tone="onColor" />}
                  </div>
                  <div className={styles.denomRow}>
                    <span className={`${styles.denom} num-display`}>{product.denomination}</span>
                    <span className={styles.unit}>{product.unit}</span>
                  </div>
                  <div className={`${styles.price} num-display`}>
                    {priceEstimate ? formatConverted(product.priceCop, priceEstimate) : formatCop(product.priceCop)}
                  </div>
                  {priceEstimate && (
                    <div className={`${styles.priceEstimate} num-display`}>{formatCop(product.priceCop)}</div>
                  )}
                </div>

                {/* Agotado: nunca "Comprar ahora" — lleva al juego, donde se ven las otras denominaciones. */}
                {isOut ? (
                  <Link href={`/catalogo/${product.gameId}`} prefetch={false} className={styles.cta}>
                    Ver {product.gameLabel}
                    <ChevronRight />
                  </Link>
                ) : (
                  <button
                    type="button"
                    className={styles.cta}
                    onClick={() => {
                      addItem(product.id);
                      router.push("/carrito");
                    }}
                  >
                    Comprar ahora
                    <ChevronRight />
                  </button>
                )}
              </div>
            </div>

            {count > 1 && !reducedMotion && (
              <HeroFuse cycle={cycle} durationMs={ROTATE_MS} held={held} stopped={stopped} onBurnt={next} />
            )}
          </div>

          {count > 1 && (
            <div className={styles.controls}>
              <div className={styles.dots} role="tablist" aria-label="Elegir producto destacado">
                {products.map((p, i) => (
                  <button
                    key={p.id}
                    type="button"
                    role="tab"
                    aria-selected={i === index}
                    aria-label={`${p.gameLabel} — ${p.denomination} ${p.unit}`}
                    className={`${styles.dot} ${i === index ? styles.dotActive : ""}`}
                    onClick={() => goTo(i)}
                  />
                ))}
              </div>
              {!reducedMotion && (
                <button
                  type="button"
                  className={styles.toggle}
                  onClick={() => setStopped((s) => !s)}
                  aria-label={stopped ? "Reanudar el carrusel" : "Pausar el carrusel"}
                >
                  {stopped ? <PlayGlyph /> : <PauseGlyph />}
                </button>
              )}
            </div>
          )}
        </section>

        {/* Después del banner en el DOM: en mobile el producto (y la mecha) asoman en la primera pantalla. */}
        <ul className={styles.benefits}>
          {BENEFITS.map((benefit) => (
            <li key={benefit.title}>
              <benefit.icon className={styles.benefitIcon} />
              <div>
                <p className={styles.benefitTitle}>{benefit.title}</p>
                <p className={styles.benefitBody}>{benefit.body}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function PauseGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M9 6v12M15 6v12" />
    </svg>
  );
}

function PlayGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 6v12l10-6L8 6Z" />
    </svg>
  );
}

function ChevronRight() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

function PlayCircle() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path d="m10.3 9 4.4 3-4.4 3V9Z" />
    </svg>
  );
}
