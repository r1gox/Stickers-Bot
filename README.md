# Rigo Stickers Bot

Bot de WhatsApp que crea **stickers normales**, **animados** y **verdaderos stickers con sonido integrado** (función nativa de WhatsApp).

Alojado como **Background Worker** en Render (24/7, sin necesidad de mantener una página web abierta).

---

## Características

| Comando | Función |
|---------|---------|
| `!menu` | Muestra todos los comandos |
| `!ping` | Comprueba que el bot está activo |
| `!sticker` / `!s` | Imagen, video o GIF → sticker (estático o animado) |
| `!sound` | Video con audio → **sticker animado con sonido integrado** |
| `!audio` | Procesa y devuelve audio en Ogg Opus |
| `!robar` | Convierte un sticker recibido en uno reutilizable con tus metadatos |

### Stickers con sonido (prioridad)

1. El usuario envía un video con audio (o responde a uno) + escribe `!sound`.
2. El bot descarga el video.
3. Genera un WebP animado 512×512.
4. Extrae y convierte el audio a **Ogg Opus** (mono, 48 kHz).
5. Sube ambos archivos a los servidores de WhatsApp.
6. Envía un único mensaje usando la estructura real:

```
Message {
  audioStickerMessage (134) {
    message {
      stickerMessage {
        ...campos del sticker...
        audioMessage (26) { ...audio Ogg Opus... }
      }
    }
  }
}
```

El destinatario ve un sticker normal con el icono de audio y puede reproducir el sonido **desde el propio sticker**.

> **No** se envía un sticker + un MP3 separado.

---

## Requisitos técnicos

- **Node.js** ≥ 20.9
- **FFmpeg** (incluido vía `ffmpeg-static`)
- **Sharp** (procesamiento de imágenes)
- Cuenta de WhatsApp (se vincula como dispositivo)

### Dependencias clave

- `@whiskeysockets/baileys` ^7.0.0
- `wa-sticker-formatter` 5.1.0 (incluye `patchBaileysProto` + `toSoundSticker`)

El parche es **necesario** porque el proto oficial de Baileys aún no declara el campo 134 (`audioStickerMessage`). El patch de `wa-sticker-formatter` lo añade de forma controlada y documentada.

---

## 1. Subir el código a GitHub

```bash
# En tu máquina local
git clone <este-repositorio>   # o crea uno nuevo
cd rigo-stickers-bot

# Asegúrate de que .gitignore excluye session/ y tmp/
git add .
git commit -m "Rigo Stickers Bot – listo para Render"
git branch -M main
git remote add origin https://github.com/TU_USUARIO/rigo-stickers-bot.git
git push -u origin main
```

**Nunca subas** la carpeta `session/` ni archivos de credenciales.

---

## 2. Desplegar en Render (Background Worker)

### Opción A – Blueprint (recomendada)

1. Entra a [Render Dashboard](https://dashboard.render.com).
2. **New** → **Blueprint**.
3. Conecta el repositorio de GitHub.
4. Render detectará `render.yaml` y creará:
   - Un **Background Worker**
   - Un **Persistent Disk** de 1 GB montado en `/data`

### Opción B – Manual

1. **New** → **Background Worker**.
2. Conecta el repo.
3. Configuración:
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
4. **Environment** → añade:

| Key | Value |
|-----|-------|
| `NODE_ENV` | `production` |
| `SESSION_PATH` | `/data/session` |
| `TMP_PATH` | `/data/tmp` |
| `PACK_NAME` | `Rigo Stickers` |
| `PACK_AUTHOR` | `Rigo Stickers Bot` |
| `LOG_LEVEL` | `info` |

5. **Disks** → **Add Disk**:
   - Name: `rigo-stickers-data`
   - Mount Path: `/data`
   - Size: 1 GB

6. **Create Worker**.

---

## 3. Vincular WhatsApp (QR)

1. Abre los **Logs** del worker en Render.
2. Verás el QR (texto + representación ASCII).
3. En tu teléfono: **WhatsApp → Configuración → Dispositivos vinculados → Vincular un dispositivo**.
4. Escanea el QR.
5. Cuando aparezca `✅ Conectado a WhatsApp` el bot está listo.

La sesión se guarda en el **Persistent Disk** (`/data/session`).  
Si reinicias o redespliegas el worker, **no** necesitas escanear de nuevo.

### Si pierdes la sesión

- Borra el contenido de `/data/session` (o el disco) y vuelve a escanear.
- O elimina el disco y créalo de nuevo.

### Evitar dos instancias con la misma sesión

Render solo corre **una** instancia del Background Worker.  
No uses el mismo `SESSION_PATH` en otro servicio o máquina al mismo tiempo (provoca `connectionReplaced` / Bad MAC).

---

## 4. Probar stickers con sonido

1. Envía un video corto (recomendado ≤ 8–10 segundos) al número del bot.
2. En el caption escribe: `!sound`  
   **o** responde al video con el mensaje `!sound`.
3. El bot responderá con el sticker.
4. En el teléfono del destinatario (Android o iOS actualizado) verás el icono de audio sobre el sticker.
5. Toca el sticker → se reproduce el sonido.

Si WhatsApp del receptor aún no tiene la función desplegada, el sticker llega pero sin el icono de audio (comportamiento normal durante el rollout gradual).

---

## 5. Estructura del proyecto

```
rigo-stickers-bot/
├── package.json
├── render.yaml              # Blueprint de Render
├── .gitignore
├── README.md
├── src/
│   ├── index.js             # Entry point
│   ├── bot.js               # Conexión Baileys + comandos
│   ├── media.js             # FFmpeg + Sharp + wa-sticker-formatter
│   ├── sound-sticker.js     # Parche proto + envío real de sound stickers
│   ├── config.js
│   └── logger.js
├── session/                 # (local) credenciales – NO subir a Git
└── tmp/                     # archivos temporales – se limpian
```

---

## 6. Variables de entorno opcionales

| Variable | Default | Descripción |
|----------|---------|-------------|
| `SESSION_PATH` | `./session` | Dónde guardar la sesión de Baileys |
| `TMP_PATH` | `./tmp` | Archivos temporales |
| `PACK_NAME` | `Rigo Stickers` | Nombre del pack de stickers |
| `PACK_AUTHOR` | `Rigo Stickers Bot` | Autor del pack |
| `PREFIX` | `!` | Prefijo de comandos |
| `MAX_DURATION_SEC` | `10` | Duración máxima del sticker/audio |
| `MAX_FILE_SIZE_MB` | `15` | Tamaño máximo de archivo de entrada |
| `LOG_LEVEL` | `info` | Nivel de logs |

---

## 7. Notas importantes sobre sound stickers

- La función es **beta** de WhatsApp (rollout gradual desde noviembre 2026).
- El protocolo usa el campo top-level **134** (`audioStickerMessage`) y el campo **26** dentro de `StickerMessage` para el `AudioMessage`.
- Baileys oficial todavía no declara estos campos → se usa el parche de `wa-sticker-formatter` (documentado y reversible).
- Audio debe ser **Ogg Opus**, mono, 48 kHz.
- Stickers animados se mantienen ≤ 1 MB para que se reproduzcan correctamente.
- Compatible con Android e iPhone **siempre que el cliente tenga la función habilitada**.

Si en el futuro Baileys incluye el soporte nativo, solo hay que quitar la llamada a `patchBaileysProto` y usar el método oficial.

---

## 8. Desarrollo local

```bash
npm install
npm start
# Escanea el QR que aparece en la terminal
```

Para desarrollo con recarga:

```bash
npm run dev
```

---

## Licencia

MIT
