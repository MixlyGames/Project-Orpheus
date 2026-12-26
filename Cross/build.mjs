import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const distDir = resolve("dist");
mkdirSync(distDir, { recursive: true });

for (const file of ["index.html", "styles.css"]) {
  copyFileSync(resolve(file), resolve(distDir, file));
}
