# Folio PDF

Aplicación de escritorio para abrir y leer archivos PDF, creada con Tauri, React y TypeScript.

## Funciones

- Abrir PDFs desde el selector, arrastrando el archivo a la ventana o usando **"Abrir con..."** en Windows (asociación `.pdf`).
- Cerrar el documento actual para volver a la pantalla de **Documentos recientes**.
- Virtualización de páginas para archivos muy largos, lectura binaria directa y soporte para documentos protegidos con contraseña.
- Recordar automáticamente la última página leída por documento y restaurarla al volver a abrirlo.
- Tabla de contenidos / índice interactivo (marcadores) y miniaturas laterales.
- Buscar sin distinción de tildes ni acentos, con resaltado de coincidencias tanto en texto nativo como en texto reconocido por OCR.
- Reconocer texto en páginas escaneadas y PDFs mixtos mediante OCR local en español e inglés, con opción para cancelar el proceso en curso.
- Rotar páginas en pasos de 90° respetando la orientación intrínseca del documento y ajustar al ancho disponible.
- Imprimir el documento completo (incluyendo `Ctrl+P` en PDFs largos virtualizados) y compartirlo desde la aplicación predeterminada o el menú del sistema.
- Reabrir hasta ocho documentos recientes, guardados localmente, con aviso y limpieza rápida si un archivo fue movido o eliminado.
- Modo claro/oscuro persistido en el equipo.
- Atajos de teclado: `Ctrl+F` para buscar, `Ctrl+P` para imprimir, flechas o `PageUp`/`PageDown` para cambiar de página, `Ctrl +` / `Ctrl -` o `Ctrl + rueda del mouse` para ajustar el zoom y `Ctrl+0` (o clic en el porcentaje) para restablecer al 100%.

## Desarrollo

Instala las dependencias con `npm install` y ejecuta la aplicación con:

```powershell
npm run tauri dev
```

Para ejecutar las pruebas automatizadas:

```powershell
npm test
npm run test:watch
```

Para compilar el frontend o generar los instaladores de Windows:

```powershell
npm run build
npm run tauri build
```

## Usar en Android (PWA)

El proyecto también funciona como **Progressive Web App (PWA)** offline para Android y navegadores modernos (sin necesitar Android Studio ni compilar APK):

1. Genera el sitio estático con `npm run build`.
2. Publica la carpeta `dist/` en cualquier hosting HTTPS gratuito (Vercel, Netlify, Cloudflare Pages o GitHub Pages).
3. Ábrelo desde **Chrome en Android** y toca **"Instalar app"** (o el menú `⋮` → **"Agregar a pantalla de inicio"**). Quedará instalada con el logo de **Folio PDF**, apertura de PDFs locales, recientes en IndexedDB, zoom táctil con dos dedos y soporte offline.
