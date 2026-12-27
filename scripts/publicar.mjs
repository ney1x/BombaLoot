/**
 * Pasa la versión en producción (repo privado) al repo público.
 *
 *   npm run publicar -- --probar   muestra qué cambiaría, sin publicar
 *   npm run publicar               publica, después de confirmar
 *
 * Crea UN commit con los archivos de `prod/main` encima de `origin/main`.
 * El historial privado nunca viaja: el commit nuevo solo tiene como padre
 * al último commit público. No toca la rama actual ni los archivos locales.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";

const PRIVADO = { remoto: "prod", repo: "ney1x/BombaLootV1" };
const PUBLICO = { remoto: "origin", repo: "ney1x/bombaloot" };

/** Nunca se publican, aunque alguien los agregue por error al repo privado. */
const PROHIBIDOS = [
  /(^|\/)\.env(?!\.example$)/i,
  /^\.(claude|agents|impeccable|atl|vercel)\//,
  /^(CLAUDE|AGENTS|Proyecto|CONSISTENCY_CHECK|PHASE_.*)\.md$/i,
  /^scripts\/tmp-/,
  /\.(pem|key|p12|pfx)$/i,
];

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();

function detener(mensaje) {
  console.error(`\n✖ ${mensaje}\n  No se publicó nada.`);
  process.exit(1);
}

/** Si alguien reapunta un remoto, publicar iría al repo equivocado. */
function verificarRemoto({ remoto, repo }) {
  const url = git("remote", "get-url", "--push", remoto).replace(/\.git$/, "").toLowerCase();
  if (!url.endsWith(`github.com/${repo}`.toLowerCase()) && !url.endsWith(`github.com:${repo}`.toLowerCase())) {
    detener(`El remoto "${remoto}" no apunta a ${repo}.`);
  }
}

/** Devuelve el motivo para no publicar, o `null`. No corta acá: `finally` tiene que borrar la copia. */
function buscarSecretos(origen) {
  const carpeta = mkdtempSync(path.join(tmpdir(), "bombaloot-publicar-"));
  try {
    const tar = path.join(carpeta, "main.tar");
    git("archive", "-o", tar, origen);
    // Rutas relativas a propósito: el tar de Git Bash lee "C:" como un servidor.
    execFileSync("tar", ["-xf", "main.tar"], { cwd: carpeta });
    rmSync(tar);
    const resultado = spawnSync(
      "gitleaks",
      ["dir", ".", "--no-banner", "--redact", "--verbose", "--gitleaks-ignore-path", path.resolve(".gitleaksignore")],
      { cwd: carpeta, encoding: "utf8" },
    );
    if (resultado.error) return "Falta gitleaks. Instálalo con: winget install Gitleaks.Gitleaks";
    if (resultado.status !== 0) {
      console.error(resultado.stdout + resultado.stderr);
      return "Gitleaks encontró algo que parece una clave.";
    }
    return null;
  } finally {
    rmSync(carpeta, { recursive: true, force: true });
  }
}

const probar = process.argv.includes("--probar");
const origen = `${PRIVADO.remoto}/main`;
const destino = `${PUBLICO.remoto}/main`;

verificarRemoto(PRIVADO);
verificarRemoto(PUBLICO);
git("fetch", "--quiet", PRIVADO.remoto, "main");
git("fetch", "--quiet", PUBLICO.remoto, "main");

const arbol = git("rev-parse", `${origen}^{tree}`);
if (arbol === git("rev-parse", `${destino}^{tree}`)) {
  console.log("✔ El repo público ya está al día.");
  process.exit(0);
}

const prohibidos = git("ls-tree", "-r", "--name-only", origen)
  .split("\n")
  .filter((archivo) => PROHIBIDOS.some((regla) => regla.test(archivo)));
if (prohibidos.length > 0) detener(`Estos archivos no deben ser públicos:\n  ${prohibidos.join("\n  ")}`);

const motivo = buscarSecretos(origen);
if (motivo) detener(motivo);
console.log("✔ Sin claves ni archivos privados.\n");
console.log(git("diff", "--stat=100", destino, origen));

if (probar) {
  console.log("\nEra una prueba: no se publicó nada.");
  process.exit(0);
}

const consola = createInterface({ input: process.stdin, output: process.stdout });
const respuesta = await consola.question(`\n¿Publicar esto en ${PUBLICO.repo}? Escribe "si" para confirmar: `);
consola.close();
if (!/^s[ií]$/i.test(respuesta.trim())) detener("Cancelado.");

const fecha = new Date().toLocaleDateString("en-CA");
const commit = git("commit-tree", arbol, "-p", destino, "-m", `chore: actualiza a la versión en producción (${fecha})`);
// Sin --force: si el público cambió mientras tanto, GitHub lo rechaza.
execFileSync("git", ["push", PUBLICO.remoto, `${commit}:refs/heads/main`], { stdio: "inherit" });
console.log(`\n✔ Publicado: https://github.com/${PUBLICO.repo}`);
