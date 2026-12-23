# Kinox

Aplicación de escritorio (Electron) con acceso por clave.

## Ejecutar
    npm install
    npm start          # probar
    npm run dist       # genera dist/Kinox_0.2.0_Portable.exe

Modo navegador (sin Electron, Node 22.12+): `Iniciar-Web.bat` o `node web/servidor.cjs` → http://127.0.0.1:8790

`bin/` debe contener `ffmpeg.exe`, `ffprobe.exe` y `yt-dlp.exe` (no vienen incluidos).

## Interfaz del player
El aspecto del reproductor (barra de control, panel de episodios y ajustes) está en `ui/desktop/kinox-player.css`, con el diseño de Kinox. Es solo estilo: para quitarlo borra la línea `kinox-player.css` de `ui/index.html`.

## Clave de acceso
Al abrir la app pide una clave (`XXXX-XXXX-XXXX`) y la guarda en la carpeta de datos (`kinox-acceso.json`).
La clave se vuelve a comprobar al arrancar **y cada minuto mientras la app está abierta**: si la eliminas (o vence, o la liberas), la app de escritorio se cierra en ≤1 min y el modo navegador vuelve a pedir clave en ≤1 min. Si el servidor no responde se tolera 30 min.

**Modo Worker (recomendado, un solo uso real):** el primer equipo que usa una clave queda registrado y
ningún otro puede usarla. Si alguien cambia de PC, `reset` la libera. Instalación en `worker/LEEME.md`
(Cloudflare, gratis). Se activa poniendo la URL en `desktop/acceso-config.json`.

**Modo GitHub (si `apiUrl` está vacío):** valida contra
`https://raw.githubusercontent.com/r1gox/ConfigsTV/refs/heads/main/tokens.json`. No puede saber quién usó
ya una clave: o la fijas a un equipo con `--device ID`, o sirve en cualquier equipo.

Ambos guardan solo huellas (sha256), nunca las claves.

### Administrar claves (solo tú; no distribuyas `admin/` ni `worker/`)

    node admin/tokens.cjs add --note "Juan"            (también --count 5, --days 30, --device ID)
    node admin/tokens.cjs list
    node admin/tokens.cjs remove <id o clave>
    node admin/tokens.cjs reset <id>                   (solo modo Worker)

Modo Worker: define `KINOX_ADMIN_URL` y `KINOX_ADMIN_TOKEN`. Modo GitHub: define `GITHUB_TOKEN`
(fine-grained, *Contents: Read and write* solo sobre `r1gox/ConfigsTV`; GitHub tarda ~5 min en publicar).

## Licencias
El código base y las librerías de terceros conservan sus licencias y avisos: ver `LICENSE` y la carpeta `licenses/`.
