import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const coreFiles = [
  "tesseract-core-lstm.wasm.js",
  "tesseract-core-lstm.wasm",
];
const generatedCoreFiles = [
  "tesseract-core.wasm.js",
  "tesseract-core.wasm",
  "tesseract-core-simd.wasm.js",
  "tesseract-core-simd.wasm",
  "tesseract-core-lstm.wasm.js",
  "tesseract-core-lstm.wasm",
  "tesseract-core-simd-lstm.wasm.js",
  "tesseract-core-simd-lstm.wasm",
  "tesseract-core-relaxedsimd.wasm.js",
  "tesseract-core-relaxedsimd.wasm",
  "tesseract-core-relaxedsimd-lstm.wasm.js",
  "tesseract-core-relaxedsimd-lstm.wasm",
];

function copyPackageFiles(packagePath, files, destination) {
  mkdirSync(destination, { recursive: true });
  for (const file of files) {
    copyFileSync(resolve(root, "node_modules", packagePath, file), resolve(destination, file));
  }
}

const publicOcr = resolve(root, "public", "ocr");
for (const file of generatedCoreFiles) {
  rmSync(resolve(publicOcr, "core", file), { force: true });
}
copyPackageFiles("tesseract.js-core", coreFiles, resolve(publicOcr, "core"));
copyPackageFiles(
  "@tesseract.js-data/spa/4.0.0_best_int",
  ["spa.traineddata.gz"],
  resolve(publicOcr, "lang"),
);
copyPackageFiles(
  "@tesseract.js-data/eng/4.0.0_best_int",
  ["eng.traineddata.gz"],
  resolve(publicOcr, "lang"),
);
