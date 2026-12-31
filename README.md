# Folio PDF

Lector de archivos PDF para **Windows (escritorio)** y **Android / navegador (PWA offline)**, creado con Tauri v2, React, TypeScript y Rust.

## Instalación rápida

### En Windows (app de escritorio)
1. Ve a la sección de [Releases](https://github.com/gec012/folio-pdf/releases).
2. Descarga **`Folio PDF_0.1.0_x64-setup.exe`** (recomendado) o el archivo `.msi`.
3. Ejecuta el instalador: instalará **Folio PDF**, creará el acceso directo con su ícono y registrará la asociación `.pdf` para **"Abrir con..."**.

### En Android (PWA instalable y offline)
1. Abre **https://gec012.github.io/folio-pdf/** desde **Chrome** en tu celular.
2. Toca el botón **Instalar app** en la barra superior (o el menú `⋮` → **Agregar a pantalla de inicio**).
3. Listo: quedará instalada con el ícono de **Folio PDF** a pantalla completa, con apertura de PDFs locales, recientes guardados en IndexedDB, zoom táctil con dos dedos y funcionamiento offline (incluido el OCR).

## Funciones

- Abrir PDFs desde el selector, arrastrando a la ventana (drag & drop) o usando **"Abrir con..."** en Windows.
- Cerrar el documento actual para volver a la pantalla de **Documentos recientes**.
- Virtualización de páginas para PDFs largos, lectura binaria directa y soporte para documentos protegidos con contraseña.
- Memoria automática de la última página leída por documento.
- Tabla de contenidos / índice interactivo (marcadores) y miniaturas laterales.
- Búsqueda sin distinción de tildes ni acentos, con resaltado en texto nativo y en texto reconocido por OCR.
- OCR local en español e inglés para páginas escaneadas y PDFs mixtos, con botón para cancelar en curso.
- Rotación de páginas en pasos de 90°, ajuste al ancho y zoom con `Ctrl + rueda`, `Ctrl+0` o pellizco táctil.
- Impresión completa de documentos largos virtualizados (`Ctrl+P` incluido) y opción de compartir.
- Hasta 8 documentos recientes con aviso y limpieza rápida si un archivo fue movido o eliminado.
- Modo claro y modo oscuro persistido localmente.
- Atajos de teclado: `Ctrl+F` buscar, `Ctrl+P` imprimir, `←` / `→` o `PageUp` / `PageDown` navegar páginas, `Ctrl +` / `Ctrl -` zoom y `Ctrl+0` restablecer al 100%.

## Desarrollo local

### Requisitos
- **Node.js 24+**
- **Rust** (toolchain estable)
- En Windows: **Visual Studio Build Tools** con la carga de trabajo **Desarrollo para el escritorio con C++** (para compilar Tauri)

### Comandos

```powershell
# Instalar dependencias
npm install

# Ejecutar app de escritorio en desarrollo (Tauri + Vite)
npm run tauri dev

# Ejecutar solo versión web/PWA en navegador (http://localhost:1420)
npm run dev

# Ejecutar pruebas automáticas (Vitest + Testing Library)
npm test
npm run test:watch

# Ejecutar pruebas unitarias de Rust
cargo test --manifest-path src-tauri/Cargo.toml

# Compilar frontend / PWA (genera dist/)
npm run build

# Generar instaladores de Windows (.exe y .msi)
npm run tauri build
```

Los instaladores generados en local quedan en:
- `src-tauri\target\release\bundle\nsis\Folio PDF_0.1.0_x64-setup.exe`
- `src-tauri\target\release\bundle\msi\Folio PDF_0.1.0_x64_en-US.msi`

## Publicar actualizaciones (CI / GitHub Pages / Releases)

El repositorio incluye 3 workflows automáticos en `.github/workflows/`:

- **CI (`ci.yml`):** corre `npm test`, `npm run build`, `cargo check` y `cargo test` en cada push o pull request.
- **PWA en GitHub Pages (`pages.yml`):** cada push a `main` recompila y actualiza automáticamente `https://gec012.github.io/folio-pdf/` *(requiere tener activo **Settings → Pages → Source: GitHub Actions**)*.
- **Instaladores de Windows (`release.yml`):** para publicar una nueva versión en **GitHub Releases**:
  1. Actualiza la versión en `package.json`, `src-tauri/tauri.conf.json` y `src-tauri/Cargo.toml`.
  2. Haz commit y crea un tag con prefijo `v`:
     ```powershell
     git tag v0.2.0
     git push origin main v0.2.0
     ```
  3. GitHub Actions compilará y adjuntará automáticamente los nuevos instaladores `.exe` y `.msi` al Release.
