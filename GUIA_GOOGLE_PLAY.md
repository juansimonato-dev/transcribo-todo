# Teleo en Google Play: paso a paso

Teleo es una PWA. Para Google Play se empaqueta como "Trusted Web Activity" (TWA): una app Android mínima que abre tu sitio a pantalla completa. No hay que reescribir nada. Yo no puedo generar el APK/AAB en mi entorno (no tengo Android SDK), así que lo generás vos con PWABuilder, que es gratis y online.

## Antes de empezar: decisiones

1. **Dónde vive la app.** La verificación de la TWA exige un archivo en la RAÍZ del dominio: `https://TU-DOMINIO/.well-known/assetlinks.json`. Hoy la app está en `juansimonato-dev.github.io/transcribo-todo/`, y desde ahí no se puede publicar ese archivo en la raíz. Opciones:
   - (A) Crear un repositorio nuevo llamado exactamente `juansimonato-dev.github.io` y copiar ahí todo el contenido de la app. Queda en `https://juansimonato-dev.github.io/`. Gratis.
   - (B) Comprar un dominio propio (ej. teleo.com.ar) y apuntarlo a GitHub Pages. Es lo mejor a largo plazo (si algún día cambiás de hosting, la app de Play sigue funcionando).
2. **Cuenta de desarrollador.** Pago único de US$25, con documento de identidad y tarjeta a tu nombre (no prepagas). Verificación de identidad: ~3 días hábiles. Si la cuenta es personal, también hay que verificar acceso a un dispositivo Android con la app Play Console.
3. **Prueba cerrada obligatoria (cuenta personal creada después del 13/11/2023):** 12 testers inscriptos de forma continua durante 14 días antes de pedir producción. Las cuentas de organización están exentas, pero requieren D-U-N-S (gratis, lo tramita Dun & Bradstreet). Para este proyecto: familia, amigos, otras familias con hipoacusia.
4. **Donaciones.** Dentro de la app de Play se ocultan los links de donación (la política de pagos de Google restringe los cobros fuera de su sistema, y solo exime donaciones a organizaciones sin fines de lucro verificadas). La app ya lo hace sola cuando corre dentro de Play. Las donaciones quedan en tu sitio web.

## Paso 1: Subir esta versión y preparar el dominio
1. Descomprimí `teleo-github.zip` y copialo sobre el repositorio (como siempre). Si elegís la opción A, hacelo en el repo nuevo `juansimonato-dev.github.io`.
2. Verificá que abre bien en `https://TU-DOMINIO/` y que se puede instalar.
3. En GitHub Pages, los archivos que empiezan con punto a veces se ignoran: dentro del repo creá un archivo vacío llamado `.nojekyll` (si no existe) para que `.well-known/` se publique.

## Paso 2: Generar el paquete con PWABuilder
1. Entrá a https://www.pwabuilder.com y pegá la URL de la app.
2. Revisá el puntaje (manifest, service worker). Debería aprobar.
3. "Package for stores" → Android. Completá:
   - Package ID: `ar.teleo.app` (no se puede cambiar después; elegilo bien)
   - App name: Teleo · Launcher name: Teleo
   - Versión 1 / código de versión 1 (cada actualización de Play sube el código)
   - Signing key: "New" (PWABuilder genera una clave). **Descargá y guardá el archivo de la clave y las contraseñas en 2 lugares seguros**; sin eso no podés actualizar la app.
4. Descargá el ZIP: trae el `.aab` (para Play), un `.apk` (para instalar a mano y probar) y un `assetlinks.json` sugerido.

## Paso 3: Crear la app en Play Console
1. https://play.google.com/console → crear cuenta de desarrollador (paso 2 arriba).
2. "Crear app": nombre Teleo, idioma español (Argentina), tipo App, gratis.
3. Completá el panel de "Configurar tu app":
   - Política de privacidad: `https://TU-DOMINIO/sitio/privacidad.html` (revisala y poné tu email de contacto).
   - Acceso a la app: sin login.
   - Anuncios: no.
   - Clasificación de contenido: cuestionario, sale apta para todos.
   - Público objetivo: 18+ o todo público (si incluís menores, hay requisitos extra de "Familias"; lo más simple es declarar mayores de 13 con las familias como usuarias indirectas, consultalo con la guía de Play).
   - Seguridad de los datos: declarar que se accede al micrófono/audio y que se puede enviar a un proveedor de transcripción que el usuario elige (Deepgram/Groq) con su propia clave; sin cuentas, sin venta de datos.
   - Categoría: Herramientas (o Salud y bienestar). Textos listos en `play/ficha-play-store.md`.
4. Ficha de tienda: ícono 512×512 (`play/icono-512.png`), imagen destacada 1024×500 (`play/imagen-destacada-1024x500.png`), capturas de teléfono y tablet (`play/capturas/`). Podés rehacer las capturas desde tu tablet real, quedan más creíbles.

## Paso 4: Prueba cerrada
1. Pruebas → Prueba cerrada → crear pista → subir el `.aab`.
2. Agregá los emails de al menos 12 testers (cuentas Google) y mandales el link de inscripción.
3. Que lo instalen y se queden inscriptos 14 días seguidos. No cuenta la prueba interna ni la abierta.
4. Mientras tanto, la prueba interna (hasta 100 testers, sin revisión) sirve para iterar rápido.

## Paso 5: Verificación de dominio (assetlinks)
1. Play Console → Configuración → Integridad de la app → "Firma de apps": copiá la huella **SHA-256 del certificado de firma de la app** (no la de carga: Google re-firma el paquete y la que importa es la suya).
2. Copiá `play/assetlinks.plantilla.json`, pegá la huella, y subilo a `TU-DOMINIO/.well-known/assetlinks.json` (si querés podés dejar también la huella de PWABuilder, separada por coma, para probar el APK).
3. Probá instalando desde Play: si ves una barra de direcciones arriba, la verificación falló (casi siempre es la huella equivocada).

## Paso 6: Producción
1. Con 12 testers x 14 días cumplidos, aparece "Solicitar acceso a producción": respondé el cuestionario contando feedback real y arreglos hechos.
2. Crear versión de producción con el mismo `.aab` (o uno nuevo), países: Argentina primero (después ampliás), enviar a revisión (puede tardar días).

## Actualizar la app más adelante
Los cambios en el sitio web se ven solos en la app de Play (es tu PWA). Solo hace falta subir un `.aab` nuevo si cambiás el nombre, ícono o la configuración del paquete.

## Si preferís no pasar por Play (por ahora)
Para otras familias de Argentina alcanza con mandarles el link y que toquen "Instalar" desde Chrome o Edge. También podés compartir el `.apk` de PWABuilder por WhatsApp (el usuario debe permitir "instalar apps desconocidas").
