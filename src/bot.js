import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} from '@whiskeysockets/baileys';
import NodeCache from 'node-cache';
import qrcode from 'qrcode-terminal';
import pino from 'pino';

import { config } from './config.js';
import { logger } from './logger.js';
import {
  createSticker,
  createSoundSticker,
  processAudio,
  checkSize,
  ensureTmp,
} from './media.js';
import { applySoundStickerPatch, sendSoundSticker } from './sound-sticker.js';

const processed = new NodeCache({ stdTTL: config.processedMsgTTL / 1000, checkperiod: 30 });

let sock = null;
let isConnecting = false;

/**
 * Extrae el texto del comando (caption o body) y el mensaje citado si existe.
 */
function getCommandAndMedia(msg) {
  const m = msg.message;
  if (!m) return { cmd: null, mediaMsg: null, isReply: false };

  // Texto del mensaje actual
  let text =
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    '';

  text = text.trim().toLowerCase();

  // ¿Es respuesta a otro mensaje?
  const context = m.extendedTextMessage?.contextInfo || m.imageMessage?.contextInfo || m.videoMessage?.contextInfo;
  const quoted = context?.quotedMessage;
  const isReply = Boolean(quoted);

  // Media del mensaje actual o del citado
  let mediaMsg = null;
  if (m.imageMessage || m.videoMessage || m.stickerMessage || m.documentMessage || m.audioMessage) {
    mediaMsg = msg;
  } else if (quoted) {
    // Construimos un mensaje sintético con el quoted para downloadMediaMessage
    mediaMsg = {
      key: {
        remoteJid: msg.key.remoteJid,
        id: context.stanzaId,
        fromMe: false,
        participant: context.participant,
      },
      message: quoted,
    };
  }

  // Comando: puede venir como "!sound" o solo "!sound" respondiendo
  const prefix = config.prefix;
  let cmd = null;
  if (text.startsWith(prefix)) {
    cmd = text.slice(prefix.length).split(/\s+/)[0];
  }

  return { cmd, mediaMsg, isReply, text };
}

/**
 * Descarga media de forma segura.
 */
async function downloadMedia(msg) {
  const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
    logger: pino({ level: 'silent' }),
    reuploadRequest: sock.updateMediaMessage,
  });
  return buffer;
}

/**
 * Handler principal de mensajes.
 */
async function handleMessage(msg) {
  if (!msg.message || msg.key.fromMe) return;

  const id = msg.key.id;
  if (processed.has(id)) return;
  processed.set(id, true);

  const jid = msg.key.remoteJid;
  const { cmd, mediaMsg, isReply } = getCommandAndMedia(msg);

  if (!cmd) return;

  try {
    switch (cmd) {
      case 'menu':
      case 'help':
      case 'ayuda': {
        const menu = `*Rigo Stickers Bot* ✨

*Comandos:*
• *!menu* – Este menú
• *!ping* – Comprobar que estoy activo
• *!sticker* / *!s* – Imagen o video → sticker
• *!sound* – Video con audio → *sticker con sonido integrado*
• *!audio* – Procesar y devolver audio (Ogg Opus)
• *!robar* – Convertir un sticker recibido en archivo reutilizable

*Cómo usar:*
1. Envía una imagen/video con el comando en el caption, o
2. Responde a una imagen/video con el comando.

*Stickers con sonido (!sound):*
Envía un video corto (máx ~${config.maxDurationSec}s) y escribe *!sound*.
El bot crea un *verdadero sticker animado con audio* que se reproduce al tocar el sticker (función nativa de WhatsApp).`;
        await sock.sendMessage(jid, { text: menu }, { quoted: msg });
        break;
      }

      case 'ping': {
        const start = Date.now();
        const sent = await sock.sendMessage(jid, { text: '🏓 pong...' }, { quoted: msg });
        const ms = Date.now() - start;
        await sock.sendMessage(jid, { text: `🏓 pong (${ms} ms)` }, { quoted: sent });
        break;
      }

      case 'sticker':
      case 's': {
        if (!mediaMsg) {
          await sock.sendMessage(jid, { text: '❌ Responde a una imagen, video o GIF, o envíalo con el caption *!sticker*' }, { quoted: msg });
          return;
        }

        await sock.sendMessage(jid, { text: '⏳ Creando sticker...' }, { quoted: msg });
        const buffer = await downloadMedia(mediaMsg);
        checkSize(buffer, 'Media');

        const stickerMsg = await createSticker(buffer);
        await sock.sendMessage(jid, stickerMsg, { quoted: msg });
        break;
      }

      case 'sound': {
        if (!mediaMsg) {
          await sock.sendMessage(jid, {
            text: '❌ Envía o responde a un *video con audio* y escribe *!sound*.\nSe creará un verdadero sticker animado con sonido integrado.',
          }, { quoted: msg });
          return;
        }

        // Solo videos (o documentos de video)
        const m = mediaMsg.message;
        const isVideo =
          m.videoMessage ||
          (m.documentMessage && (m.documentMessage.mimetype || '').startsWith('video/'));

        if (!isVideo) {
          await sock.sendMessage(jid, {
            text: '❌ *!sound* solo funciona con videos que tengan audio.\nPara imágenes usa *!sticker*.',
          }, { quoted: msg });
          return;
        }

        await sock.sendMessage(jid, { text: '⏳ Creando sticker con sonido integrado...' }, { quoted: msg });

        const buffer = await downloadMedia(mediaMsg);
        checkSize(buffer, 'Video');

        const sound = await createSoundSticker(buffer);

        // Envío real con campo 134
        await sendSoundSticker(sock, jid, sound, { quoted: msg });

        // Confirmación opcional (no es el audio separado)
        await sock.sendMessage(jid, {
          text: '✅ Sticker con sonido enviado.\nToca el sticker para reproducir el audio (requiere WhatsApp actualizado).',
        }, { quoted: msg });
        break;
      }

      case 'audio': {
        if (!mediaMsg) {
          await sock.sendMessage(jid, { text: '❌ Responde a un audio o video con *!audio*' }, { quoted: msg });
          return;
        }

        await sock.sendMessage(jid, { text: '⏳ Procesando audio...' }, { quoted: msg });
        const buffer = await downloadMedia(mediaMsg);
        checkSize(buffer, 'Audio/Video');

        const opus = await processAudio(buffer);
        await sock.sendMessage(jid, {
          audio: opus,
          mimetype: 'audio/ogg; codecs=opus',
          ptt: false,
        }, { quoted: msg });
        break;
      }

      case 'robar': {
        if (!mediaMsg?.message?.stickerMessage) {
          await sock.sendMessage(jid, { text: '❌ Responde a un *sticker* con *!robar*' }, { quoted: msg });
          return;
        }

        await sock.sendMessage(jid, { text: '⏳ Extrayendo sticker...' }, { quoted: msg });
        const buffer = await downloadMedia(mediaMsg);

        // Re-empaquetamos con nuestros metadatos
        const stickerMsg = await createSticker(buffer);
        await sock.sendMessage(jid, stickerMsg, { quoted: msg });
        break;
      }

      default:
        // Comando desconocido → ignorar o responder
        break;
    }
  } catch (err) {
    logger.error({ err, cmd }, 'Error procesando comando');
    try {
      await sock.sendMessage(jid, {
        text: `❌ Error: ${err.message || 'No se pudo procesar el archivo'}`,
      }, { quoted: msg });
    } catch {
      // ignore
    }
  }
}

/**
 * Inicia o reinicia la conexión.
 */
export async function startBot() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    await ensureTmp();
    applySoundStickerPatch();

    const { state, saveCreds } = await useMultiFileAuthState(config.sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
      },
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false, // lo manejamos nosotros
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async () => undefined, // no necesitamos resend
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        logger.info('Escanea el QR con WhatsApp → Dispositivos vinculados');
        qrcode.generate(qr, { small: true });
        // También lo mostramos como texto por si los logs de Render no renderizan el QR
        console.log('\n=== QR CODE (copia el texto si no se ve la imagen) ===\n');
        console.log(qr);
        console.log('\n=====================================================\n');
      }

      if (connection === 'open') {
        logger.info({ user: sock.user?.id }, '✅ Conectado a WhatsApp');
        isConnecting = false;
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;

        const shouldReconnect =
          statusCode !== DisconnectReason.loggedOut &&
          statusCode !== DisconnectReason.connectionReplaced;

        logger.warn({ statusCode, shouldReconnect }, 'Conexión cerrada');

        isConnecting = false;

        if (shouldReconnect) {
          logger.info(`Reconectando en ${config.reconnectDelayMs} ms...`);
          setTimeout(() => startBot(), config.reconnectDelayMs);
        } else {
          logger.error('Sesión cerrada (loggedOut o reemplazada). Elimina la carpeta de sesión y vuelve a vincular.');
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        await handleMessage(msg);
      }
    });
  } catch (err) {
    logger.error({ err }, 'Error al iniciar el bot');
    isConnecting = false;
    setTimeout(() => startBot(), config.reconnectDelayMs * 2);
  }
}
