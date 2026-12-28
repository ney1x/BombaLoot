import Link from "next/link";
import styles from "./page.module.css";
import { GameShowcase } from "@/components/GameShowcase";
import { HeroRotator } from "@/components/HeroRotator";
import { HowItWorks } from "@/components/HowItWorks";
import { ChevronRightIcon } from "@/components/icons";
import { PriceList } from "@/components/PriceList";
import { toStoreProduct } from "@/lib/catalog-mapper";
import { GAMES, sortForHero, type GameId } from "@/lib/products";
import { organizationJsonLd, websiteJsonLd } from "@/lib/seo";
import { getDb } from "@/server/db/client";
import { listCatalogProducts } from "@/server/services/catalog";
import { getActiveGameVisualMap, getActiveProductVisualMap } from "@/server/services/game-visuals";
import { getPriceEstimateContext } from "@/server/services/geo-price";

/** Tope de filas en la home: el resto se ve en el catálogo. */
const PRICE_LIST_MAX = 8;

export default async function Home() {
  const db = getDb();
  const [catalogProducts, heroMap, heroProductMap, showcaseMap, priceEstimate] = await Promise.all([
    listCatalogProducts(db),
    getActiveGameVisualMap(db, "hero"),
    getActiveProductVisualMap(db, "hero"),
    getActiveGameVisualMap(db, "showcase"),
    getPriceEstimateContext(),
  ]);
  const products = catalogProducts.map(toStoreProduct);
  // Lo que se puede comprar va primero; dentro de cada grupo, el orden del catálogo.
  const priceList = [
    ...products.filter((p) => p.stock !== "out"),
    ...products.filter((p) => p.stock === "out"),
  ].slice(0, PRICE_LIST_MAX);
  const allOut = products.every((p) => p.stock === "out");
  const heroProducts = sortForHero(products);

  // Precio real desde el catálogo de la base, no el set estático de
  // `lib/products.ts` (ese es semilla/tipos — se desincroniza apenas el
  // admin cambia un precio real).
  const startingPriceByGame = Object.fromEntries(
    GAMES.map((game) => {
      const prices = products.filter((p) => p.gameId === game.id).map((p) => p.priceCop);
      return [game.id, prices.length > 0 ? Math.min(...prices) : null];
    }),
  ) as Record<GameId, number | null>;

  // "840 · 1050 Robux" — lo que se vende hoy de cada juego, agotado o no.
  const denominationsByGame = Object.fromEntries(
    GAMES.map((game) => {
      const own = products.filter((p) => p.gameId === game.id);
      return [game.id, own.length > 0 ? `${own.map((p) => p.denomination).join(" · ")} ${own[0].unit}` : null];
    }),
  ) as Record<GameId, string | null>;

  return (
    <div className={styles.shell}>
      {/* Organization/WebSite — solo acá, no en cada página (ver el comentario en lib/seo.ts). */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: organizationJsonLd() }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: websiteJsonLd() }} />
      <main>
        <HeroRotator
          products={heroProducts}
          gameImages={Object.fromEntries(heroMap)}
          productImages={Object.fromEntries(heroProductMap)}
          priceEstimate={priceEstimate}
        />

        <GameShowcase
          gameImages={Object.fromEntries(showcaseMap)}
          startingPriceByGame={startingPriceByGame}
          denominationsByGame={denominationsByGame}
          priceEstimate={priceEstimate}
          prefetch={false}
        />

        <div className={styles.main}>
          {priceList.length > 0 && (
            <section className={styles.section}>
              <div className={styles.priceHead}>
                <div>
                  <h2>Denominaciones y precios</h2>
                  {allOut && <p>Por ahora todo está agotado. Estos son los precios de cada denominación.</p>}
                </div>
                <Link href="/catalogo" className={styles.sectionLink}>
                  Ver catálogo completo
                  <ChevronRightIcon width={14} height={14} />
                </Link>
              </div>
              <PriceList
                products={priceList}
                gameImages={Object.fromEntries(showcaseMap)}
                priceEstimate={priceEstimate}
              />
            </section>
          )}

          <section className={`${styles.section} ${styles.stepsSection}`} id="como-funciona">
            <div className={styles.sectionHead}>
              <h2>Cómo funciona</h2>
            </div>
            <HowItWorks />
          </section>
        </div>
      </main>
    </div>
  );
}
