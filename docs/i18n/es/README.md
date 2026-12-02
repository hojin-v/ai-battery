# AI Battery

**Estado y uso restante de Codex · Claude · Gemini de un vistazo, en tu terminal y escritorio.**

Muestra el modelo, nivel de razonamiento, directorio de trabajo, rama y contexto restante en el mismo orden, junto con una fila de batería que indica el saldo de 5h, la hora de reinicio y el saldo de 7d.

![npm](https://img.shields.io/npm/v/ai-battery)
![Node](https://img.shields.io/badge/node-%3E%3D18-339933)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20WSL%20%7C%20Linux%20%7C%20macOS-blue)
![License](https://img.shields.io/badge/license-MIT-green)

[Instalación e inicio](#install) · [Vista en terminal](#terminal) · [Interfaz por SO](#os-ui) · [HUD](#hud) · [Ajustes de pantalla](#config) · [Restaurar ajustes](#reset)

[한국어](../../../README.md) · [English](../en/) · [日本語](../ja/) · [Español](../es/)

<a id="install"></a>
## Instalación e inicio

Requiere Node.js 18 o superior. En macOS, Linux y WSL también se necesita Python 3 para la integración de Codex en terminal.

```bash
npm install -g ai-battery
ai-battery setup
```

Luego ejecuta tus comandos habituales en una terminal nueva. Para aplicarlo en la terminal actual, ejecuta el comando `source` que muestra `setup`.

```bash
codex
claude
agy
```

`ai-battery setup` configura las tres herramientas: la primera fila y la fila de batería de Codex, junto con los hooks de statusline de Claude y Gemini. Para configurar solo una herramienta, usa los comandos de la tabla. Para mostrar también el uso en el escritorio, ejecuta `ai-battery hud`.

| Nombre mostrado | Comando | Configuración individual |
| --- | --- | --- |
| Codex | `codex` | `ai-battery setup codex` |
| Claude | `claude` | `ai-battery setup claude` |
| Gemini | `agy` | `ai-battery setup gemini` |

`gemini` es el nombre de destino principal; `antigravity` y `agy` también se aceptan como alias.

<a id="terminal"></a>
## Vista en terminal

La primera fila de cada herramienta sigue el orden **modelo · razonamiento → directorio actual → rama → cambios confirmados → contexto restante**. Debajo, la fila de uso muestra las tres herramientas juntas.

<img src="../../terminal-preview.svg" alt="Ejemplo de fila común de modelo, razonamiento, directorio, rama, cambios y contexto con la fila de batería para Codex, Claude y Gemini" width="1100">

| Indicador | Significado |
| --- | --- |
| `high` | Nivel de razonamiento |
| `main · +12 -3` | Rama actual y cambios confirmados respecto a la rama base |
| `83% context left` | Contexto restante de la conversación actual |
| Batería · `71%` | Saldo restante del límite de 5h |
| `5h 18:34` | Hora de reinicio del límite de 5h |
| `7d 82%` | Saldo restante del límite semanal |

Solo se muestran los valores que proporciona cada herramienta. La batería cambia entre verde, naranja y rojo según el uso restante; la herramienta activa se resalta y las demás aparecen en gris. Cuando Gemini no tiene cuota de 5h, se muestra el saldo semanal.

Al estrechar la ventana, la barra se reduce en este orden: **10 celdas · detalle completo → 5 celdas · detalle completo → 5 celdas · reinicio de 5h → 10 celdas · solo porcentaje → 5 celdas · solo porcentaje → 4 celdas · solo porcentaje**. Cada celda equivale a 10%, 20% o 25%, manteniendo siempre el porcentaje numérico visible.

Codex usa su statusline integrado para la primera fila, mientras que Claude y Gemini usan hooks. Ejecutar `setup` configura la primera fila común automáticamente y guarda una copia de seguridad para que `reset` pueda restaurarla. Claude en Windows también muestra ambas filas dentro de la terminal por defecto.

Gemini (`agy`) dibuja tanto la primera fila como la fila de uso en su propio statusline, tanto en el modo en línea predeterminado como en el modo de pantalla completa de `/config`. `setup gemini` conserva el modo de renderizado y no añade un HUD acoplado a la terminal. [Modo de renderizado de agy](https://antigravity.google/docs/settings?tab=cli)

### Posición de la barra · Barra compartida en pantalla dividida

La barra de estado de la terminal admite los cuatro bordes: **`bottom` · `top`** (una fila horizontal) y **`left` · `right`** (barra vertical), además de **`off`** (ocultar la barra de batería en terminal).

<img src="../../terminal-vertical-preview.svg" alt="Vista previa de barra TUI vertical (left/right) y barra compartida en ventana dividida de Windows Terminal" width="1100">

En Windows Terminal, tras ejecutar `ai-battery setup` en Windows o WSL, **si hay al menos una IA (`codex`, `claude`, `agy`) en ejecución en una pestaña dividida, se muestra automáticamente una barra unificada a lo largo de todo el borde de la ventana**. Funciona aunque el otro panel sea un shell normal o combine Windows y WSL; cuando todas las sesiones de IA terminan o vuelves a un solo panel, la barra compartida se cierra automáticamente y restaura el foco del teclado y la vista individual.

```bash
ai-battery config --position right  # Posición: off / bottom / top / left / right
ai-battery split                    # Ver estado de la barra compartida
ai-battery split top                # Cambiar solo la posición de la barra compartida
ai-battery split manual             # Desactivar adjunto automático (modo manual)
ai-battery split off                # Desactivar barra compartida (cada panel por separado)
```

Los cambios de posición se aplican a las nuevas sesiones de IA (una barra compartida activa se reabre automáticamente en el nuevo borde). La fila compartida de tmux en Linux, macOS y WSL admite posiciones superior e inferior.

<a id="os-ui"></a>
## Interfaz por SO

| Entorno | En terminal | HUD de escritorio |
| --- | --- | --- |
| Windows | Barra en 4 bordes (horizontal y riel vertical) · barra compartida de Windows Terminal | **icon HUD** transparente (predeterminado) · **rail** vertical · **stack** detallado · **tray** en barra de tareas |
| WSL | Barra en 4 bordes (horizontal y riel vertical) · barra compartida de Windows Terminal · fila compartida tmux | Mismo HUD icon / rail / stack en el escritorio de Windows |
| Linux | Barra en 4 bordes · fila compartida tmux | Panel superior GNOME con menú detallado (StatusNotifier en otros escritorios) · **rail** flotante |
| macOS | Barra en 4 bordes · fila compartida tmux | Barra de menú superior con icono, batería corta y porcentaje, con menú detallado al hacer clic · **rail** flotante |

<a id="hud"></a>
## HUD

```bash
ai-battery hud
```

<img src="../../hud-preview.svg" alt="Panel de macOS y Linux con menú detallado, y modos icon, stack y rail en Windows y WSL" width="1100">

macOS y Linux muestran los logotipos y el uso restante de Codex, Claude y Gemini en el panel del sistema con un menú detallado al hacer clic, además del modo vertical flotante **rail** (`ai-battery hud rail`). Windows y WSL admiten el **icon HUD** predeterminado (icono, batería y porcentaje), **rail** vertical, **stack** detallado y **tray** en la barra de tareas, recordando la posición arrastrada y la escala.

Las ilustraciones son orientativas; las fuentes y el diseño pueden variar según la terminal y el entorno de escritorio.

| Tarea | Comando |
| --- | --- |
| Iniciar · estado · detener HUD | `ai-battery hud` · `ai-battery hud status` · `ai-battery hud stop` |
| Modos de diseño del HUD | `ai-battery hud icon` · `ai-battery hud rail` · `ai-battery hud stack` |
| Modo tray en Windows | `ai-battery hud -Mode tray` |
| Inicio automático al iniciar sesión | `ai-battery hud autostart on` · `ai-battery hud autostart off` |
| Texto claro/oscuro y escala | `ai-battery hud light` · `ai-battery hud dark` · `--scale 1.25` |

En Linux, si faltan componentes del panel, instálalos con `sudo apt install gjs gir1.2-dbusmenu-glib-0.4`. Después de instalar la extensión de GNOME por primera vez, puede ser necesario cerrar sesión y volver a iniciar.

<a id="config"></a>
## Ajustes de pantalla

Aplica **el mismo orden y visibilidad de herramientas** a TUI, tmux y HUD. El orden predeterminado es Codex → Claude → Gemini.

```bash
ai-battery config
```

Abre el editor de configuración en línea dentro de la terminal. Controles: **↑↓ seleccionar · ←→ reordenar · Space mostrar/ocultar · Tab cambiar a posición de barra · Enter guardar · Esc cancelar**. Solo se muestran las herramientas marcadas y la vista previa se actualiza al instante. Al pulsar Enter se guarda para TUI y HUD.

Para usar una fila compartida en paneles divididos en Linux, macOS o WSL, configura tmux. Cada panel conserva su primera fila (modelo, nivel de razonamiento, etc.). En divisiones nativas de Windows Terminal, la barra compartida aparece automáticamente cuando hay al menos una IA en ejecución.

tmux conserva tu barra de estado actual y **solo añade una segunda fila de batería mientras haya una IA ejecutándose en esa sesión**. Cuando todas las IA terminan, la fila adicional se pliega automáticamente. Las sesiones de IA en otras sesiones de tmux o terminales no la activan.

```bash
ai-battery setup tmux
ai-battery setup claude gemini
tmux
```

También puedes ocultar la barra de batería en la terminal y usar únicamente el HUD de escritorio. Selecciona `Off` en la pestaña de posición de `ai-battery config` o ejecuta:

```bash
ai-battery config --position off
ai-battery hud
```

| Tarea | Comando |
| --- | --- |
| Supervisar uso continuamente en terminal | `ai-battery --watch 2` |
| Supervisar solo una herramienta | `ai-battery --watch --provider gemini` |
| Salida JSON | `ai-battery --json` |
| Diagnosticar instalación e integraciones | `ai-battery doctor` |
| Ayuda y opciones detalladas | `ai-battery -h` · `ai-battery setup --help` · `ai-battery hud --help` |

Los mensajes admiten coreano e inglés según el idioma del sistema. Puedes elegirlo manualmente con `LANGUAGE=ko ai-battery -h` o `LANGUAGE=en ai-battery -h`.

## Actualización

```bash
npm install -g ai-battery@latest
ai-battery setup
```

Se aplica en las nuevas sesiones. Reinicia también cualquier HUD en ejecución. Si usas inicio automático, ejecuta `ai-battery hud autostart on` para actualizar la ruta registrada.

<a id="reset"></a>
## Restaurar ajustes

```bash
ai-battery reset
```

Restaura las integraciones añadidas por AI Battery y limpia su caché dedicado. Para restaurar solo partes concretas, indica objetivos como `reset claude`, `reset gemini`, `reset codex`, `reset hud`, `reset tmux` o `reset split`. Se conservan los ajustes editados por el usuario y los archivos no relacionados.

Para desinstalar el paquete, ejecútalo después de completar la restauración:

```bash
npm uninstall -g ai-battery
```

Todas las vistas TUI y HUD leen los mismos datos más recientes recibidos, y Windows y WSL comparten los datos de uso automáticamente. El HUD se actualiza cada 2 segundos por defecto. Codex usa la marca de tiempo de los eventos de uso en sus registros, mientras que Claude y Gemini usan los payloads de sus hooks. Antes de la primera recepción o tras un reinicio sin datos nuevos se muestra `--%`. Las actualizaciones pueden ir por detrás de las páginas oficiales hasta que la herramienta envíe datos nuevos.

[Referencia detallada](../../REFERENCE.md) · [Lanzamiento y verificación](../../RELEASING.md) · [Informar problemas](https://github.com/hojin-v/ai-battery/issues)
