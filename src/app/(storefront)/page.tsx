import Link from "next/link";
import styles from "./page.module.css";
import { GameShowcase } from "@/components/GameShowcase";
import { HeroRotator } from "@/components/HeroRotator";
import { HowItWorks } from "@/components/HowItWorks";
import { ProductTile } from "@/components/ProductTile";
import { toStoreProduct } from "@/lib/catalog-mapper";
import { GAMES, sortForHero, type GameId } from "@/lib/products";
import { organizationJsonLd, websiteJsonLd } from "@/lib/seo";
import { getDb } from "@/server/db/client";
import { listCatalogProducts } from "@/server/services/catalog";
import { getActiveGameVisualMap, getActiveProductVisualMap } from "@/server/services/game-visuals";
import { getPriceEstimateContext } from "@/server/services/geo-price";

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
  const catalogPreview = products.slice(0, 4);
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
          <section className={styles.section}>
            <div className={styles.sectionHead}>
              <h2>Denominaciones disponibles</h2>
              <Link href="/catalogo" className={styles.sectionLink}>
                Ver catálogo completo →
              </Link>
            </div>
            <div className={styles.productGrid}>
              {catalogPreview.map((product, index) => (
                <ProductTile
                  product={product}
                  prefetch={false}
                  index={index}
                  priceEstimate={priceEstimate}
                  key={product.id}
                />
              ))}
            </div>
          </section>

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
