/**
 * Mecha y chispas en canvas — compartido por el temporizador del hero
 * (`HeroFuse`) y los pasos de "Cómo funciona" (`HowItWorks`), para que sea
 * literalmente la misma mecha en los dos lugares.
 */

export type Point = { x: number; y: number };

const CORD_COLOR = "#b08d57";
export const SPARK_COLORS = ["#fff1c9", "#ffc24d", "#ff8a00", "#f2560f"];

interface Spark extends Point {
  vx: number;
  vy: number;
  life: number;
  decay: number;
  size: number;
  color: string;
}

/** Medir el path en cada frame es caro: se muestrea una vez por tamaño. */
export function samplePath(d: string): Point[] {
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", d);
  const total = path.getTotalLength();
  const steps = Math.max(60, Math.round(total / 6));
  return Array.from({ length: steps + 1 }, (_, i) => {
    const point = path.getPointAtLength((total * i) / steps);
    return { x: point.x, y: point.y };
  });
}

export function pointAt(cord: Point[], progress: number): Point {
  return cord[Math.min(cord.length - 1, Math.floor(progress * (cord.length - 1)))];
}

/** Solo lo que falta quemar. */
export function drawCord(ctx: CanvasRenderingContext2D, cord: Point[], progress: number, thickness = 3) {
  const tip = Math.min(cord.length - 1, Math.floor(progress * (cord.length - 1)));
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = CORD_COLOR;
  ctx.lineWidth = thickness;
  // Se dibuja desde el final: el trenzado queda quieto mientras la punta avanza.
  ctx.setLineDash([thickness * 1.65, thickness * 1.5]);
  ctx.beginPath();
  for (let i = cord.length - 1; i >= tip; i--) ctx.lineTo(cord[i].x, cord[i].y);
  ctx.stroke();
  ctx.setLineDash([]);
}

/** El rastro de ceniza que deja lo ya quemado. */
export function drawAsh(ctx: CanvasRenderingContext2D, cord: Point[], progress: number) {
  const tip = Math.min(cord.length - 1, Math.floor(progress * (cord.length - 1)));
  ctx.strokeStyle = "rgba(140, 128, 112, 0.38)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let i = 0; i <= tip; i++) ctx.lineTo(cord[i].x, cord[i].y);
  ctx.stroke();
}

export function drawEmber(ctx: CanvasRenderingContext2D, at: Point, radius = 20) {
  const glow = ctx.createRadialGradient(at.x, at.y, 0, at.x, at.y, radius);
  glow.addColorStop(0, "rgba(255, 246, 222, 1)");
  glow.addColorStop(0.18, "rgba(255, 194, 77, 0.95)");
  glow.addColorStop(0.5, "rgba(255, 122, 0, 0.32)");
  glow.addColorStop(1, "rgba(255, 122, 0, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(at.x - radius, at.y - radius, radius * 2, radius * 2);
}

export function createSparkField(max = 160) {
  let sparks: Spark[] = [];

  return {
    emit(
      at: Point,
      count: number,
      force: number,
      { colors = SPARK_COLORS, size = 1 }: { colors?: string[]; size?: number } = {},
    ) {
      for (let n = 0; n < count && sparks.length < max; n++) {
        const angle = Math.random() * Math.PI * 2;
        const speed = (0.3 + Math.random()) * force;
        sparks.push({
          x: at.x,
          y: at.y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - force * 0.25,
          life: 1,
          decay: 0.0011 + Math.random() * 0.0016,
          size: (0.7 + Math.random() * 1.5) * size,
          color: colors[Math.floor(Math.random() * colors.length)],
        });
      }
    },
    step(dt: number) {
      for (const spark of sparks) {
        spark.x += spark.vx * dt;
        spark.y += spark.vy * dt;
        spark.vy += 0.00032 * dt;
        spark.vx *= 0.985;
        spark.life -= spark.decay * dt;
      }
      sparks = sparks.filter((spark) => spark.life > 0);
    },
    draw(ctx: CanvasRenderingContext2D) {
      ctx.lineCap = "round";
      for (const spark of sparks) {
        ctx.globalAlpha = Math.max(0, spark.life);
        ctx.strokeStyle = spark.color;
        ctx.lineWidth = spark.size;
        ctx.beginPath();
        ctx.moveTo(spark.x, spark.y);
        ctx.lineTo(spark.x - spark.vx * 34, spark.y - spark.vy * 34);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },
    get active() {
      return sparks.length > 0;
    },
  };
}

/** Ajusta el buffer del canvas a su tamaño en pantalla, en píxeles CSS. */
export function fitCanvas(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { width, height };
}
