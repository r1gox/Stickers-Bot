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

import {
  applySoundStickerPatch,
  sendSoundSticker,
} from './sound-sticker.js';

const processed = new NodeCache({
  stdTTL: config.processedMsgTTL / 1000,
  checkperiod: 30,
});

let sock = null;
let isConnecting = false;
let reconnectTimer = null;

/** Normaliza un JID quitando el identificador de dispositivo. */
function normalizeJid(jid) {
  if (typeof jid !== 'string' || !jid) return '';
  const at = jid.lastIndexOf('@');
  if (at < 0) return jid.split(':')[0];
  const user = jid.slice(0, at).split(':')[0];
  const server = jid.slice(at + 1).toLowerCase();
  return `${user}@${server}`;
}

/**
 * Baileys puede identificar la misma cuenta mediante PN (@s.whatsapp.net)
 * o LID (@lid). Comparamos ambos identificadores propios cuando existen.
 */
function isOwnPrivateChat(msg) {
  const remoteJid = normalizeJid(msg?.key?.remoteJid);
  if (!remoteJid || !sock?.user) return false;

  const server = remoteJid.split('@').pop();
  if (server !== 's.whatsapp.net' && server !== 'lid') return false;

  const ownJids = [sock.user.id, sock.user.lid]
    .map(normalizeJid)
    .filter(Boolean);

  if (ownJids.includes(remoteJid)) return true;

  // Fallback seguro: comparar números solamente entre JID telefónicos,
  // nunca comparar los dígitos de un LID con los de un número telefónico.
  if (server === 's.whatsapp.net') {
    const remoteNumber = remoteJid.split('@')[0];
    return ownJids.some((jid) =>
      jid.endsWith('@s.whatsapp.net') &&
      jid.split('@')[0] === remoteNumber
    );
  }

  return false;
}

function unwrapMessage(message) {
  let current = message;
  // WhatsApp puede envolver el contenido en ephemeral/viewOnce wrappers.
  for (let i = 0; i < 5 && current; i += 1) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
      continue;
    }
    if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
      continue;
    }
    if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
      continue;
    }
    if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
      continue;
    }
    break;
  }
  return current || {};
}

/** Extrae comando, multimedia actual y multimedia citada. */
function getCommandAndMedia(msg) {
  const m = unwrapMessage(msg.message);
  const text = (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();

  const context =
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    m.audioMessage?.contextInfo;

  const quoted = context?.quotedMessage
    ? unwrapMessage(context.quotedMessage)
    : null;

  const currentHasMedia = Boolean(
    m.imageMessage || m.videoMessage || m.stickerMessage ||
    m.documentMessage || m.audioMessage
  );

  let mediaMsg = null;
  if (currentHasMedia) {
    mediaMsg = { ...msg, message: m };
  } else if (quoted) {
    mediaMsg = {
      key: {
        remoteJid: msg.key.remoteJid,
        id: context.stanzaId,
        fromMe: Boolean(context.participant === sock?.user?.id),
        participant: context.participant,
      },
      message: quoted,
    };
  }

  const prefix = String(config.prefix || '!');
  const trimmed = text.trim();
  let cmd = null;
  if (trimmed.startsWith(prefix)) {
    cmd = trimmed.slice(prefix.length).trim().split(/\s+/)[0]?.toLowerCase() || null;
  }

  return { cmd, mediaMsg, isReply: Boolean(quoted), text: trimmed };
}

async function downloadMedia(msg) {
  const buffer = await downloadMediaMessage(
    msg,
    'buffer',
    {},
    {
      logger: pino({ level: 'silent' }),
      reuploadRequest: sock.updateMediaMessage,
    },
  );
  return buffer;
}

async function handleMessage(msg) {
  if (!msg?.message || !msg.key?.remoteJid) return;

  const jid = msg.key.remoteJid;
  const fromMe = Boolean(msg.key.fromMe);

  // Solo se admiten mensajes propios en el chat personal de la cuenta bot.
  if (fromMe && !isOwnPrivateChat(msg)) {
    logger.debug({ jid, fromMe }, 'Mensaje propio ignorado: no es el chat personal');
    return;
  }

  const id = msg.key.id;
  if (id && processed.has(id)) return;
  if (id) processed.set(id, true);

  const { cmd, mediaMsg } = getCommandAndMedia(msg);
  if (!cmd) return;

  logger.info({ cmd, jid, fromMe }, 'Comando recibido');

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
• *!sound* – Video con audio → sticker con sonido integrado
• *!audio* – Procesar y devolver audio (Ogg Opus)
• *!robar* – Convertir un sticker recibido en archivo reutilizable

*Cómo usar:*
1. Envía una imagen/video con el comando en el caption, o
2. Responde a una imagen/video con el comando.

*Stickers con sonido (!sound):*
Envía un video corto (máx. ${config.maxDurationSec}s) y escribe *!sound*.
El bot crea un sticker animado con audio integrado.`;
        await sock.sendMessage(jid, { text: menu }, { quoted: msg });
        break;
      }

      case 'ping': {
        const start = Date.now();
        await sock.sendMessage(jid, { text: '🏓 pong...' }, { quoted: msg });
        const ms = Date.now() - start;
        await sock.sendMessage(jid, { text: `🏓 pong (${ms} ms)` });
        break;
      }

      case 'sticker':
      case 's': {
        if (!mediaMsg) {
          await sock.sendMessage(jid, {
            text: '❌ Responde a una imagen, video o GIF, o envíalo con el caption *!sticker*',
          }, { quoted: msg });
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
            text: '❌ Envía o responde a un *video con audio* y escribe *!sound*.',
          }, { quoted: msg });
          return;
        }
        const m = unwrapMessage(mediaMsg.message);
        const isVideo = Boolean(
          m.videoMessage ||
          (m.documentMessage && (m.documentMessage.mimetype || '').startsWith('video/'))
        );
        if (!isVideo) {
          await sock.sendMessage(jid, {
            text: '❌ *!sound* solo funciona con videos. Para imágenes usa *!sticker*.',
          }, { quoted: msg });
          return;
        }
        await sock.sendMessage(jid, {
          text: '⏳ Creando sticker con sonido integrado...',
        }, { quoted: msg });
        const buffer = await downloadMedia(mediaMsg);
        checkSize(buffer, 'Video');
        const sound = await createSoundSticker(buffer);
        await sendSoundSticker(sock, jid, sound, { quoted: msg });
        await sock.sendMessage(jid, {
          text: '✅ Sticker con sonido enviado. Toca el sticker para reproducir el audio (requiere WhatsApp actualizado).',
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
        const m = mediaMsg ? unwrapMessage(mediaMsg.message) : null;
        if (!m?.stickerMessage) {
          await sock.sendMessage(jid, { text: '❌ Responde a un *sticker* con *!robar*' }, { quoted: msg });
          return;
        }
        await sock.sendMessage(jid, { text: '⏳ Extrayendo sticker...' }, { quoted: msg });
        const buffer = await downloadMedia(mediaMsg);
        const stickerMsg = await createSticker(buffer);
        await sock.sendMessage(jid, stickerMsg, { quoted: msg });
        break;
      }

      default:
        logger.warn({ cmd, jid }, 'Comando desconocido');
        break;
    }
  } catch (err) {
    logger.error({ err, cmd, jid }, 'Error procesando comando');
    try {
      await sock.sendMessage(jid, {
        text: `❌ Error: ${err?.message || 'No se pudo procesar el archivo'}`,
      }, { quoted: msg });
    } catch (sendError) {
      logger.error({ err: sendError, jid }, 'No se pudo enviar el mensaje de error');
    }
  }
}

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
      printQRInTerminal: false,
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async () => undefined,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        logger.info('Escanea el QR con WhatsApp → Dispositivos vinculados');
        qrcode.generate(qr, { small: true });
        console.log('\n=== QR CODE (copia el texto si no se ve la imagen) ===\n');
        console.log(qr);
        console.log('\n=====================================================\n');
      }

      if (connection === 'open') {
        logger.info({ user: sock.user?.id, lid: sock.user?.lid }, '✅ Conectado a WhatsApp');
        isConnecting = false;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect =
          statusCode !== DisconnectReason.loggedOut &&
          statusCode !== DisconnectReason.connectionReplaced;

        logger.warn({ statusCode, shouldReconnect }, 'Conexión cerrada');
        isConnecting = false;

        if (shouldReconnect && !reconnectTimer) {
          logger.info(`Reconectando en ${config.reconnectDelayMs} ms...`);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startBot();
          }, config.reconnectDelayMs);
        } else if (!shouldReconnect) {
          logger.error('Sesión cerrada o reemplazada. No se borró la sesión automáticamente.');
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages = [], type }) => {
      // Registrar TODOS los tipos de evento para diagnosticar notify/append.
      logger.info({
        type,
        count: messages.length,
        messages: messages.map((msg) => {
          const m = unwrapMessage(msg.message || {});
          return {
            fromMe: Boolean(msg.key?.fromMe),
            jid: msg.key?.remoteJid,
            id: msg.key?.id,
            text: m.conversation || m.extendedTextMessage?.text ||
              m.imageMessage?.caption || m.videoMessage?.caption ||
              m.documentMessage?.caption || '',
          };
        }),
      }, '📩 EVENTO messages.upsert');

      // No reproducir mensajes históricos: solo procesar mensajes nuevos.
      if (type !== 'notify') return;

      for (const msg of messages) {
        try {
          await handleMessage(msg);
        } catch (err) {
          logger.error({ err, jid: msg.key?.remoteJid }, 'Error inesperado procesando mensaje');
        }
      }
    });
  } catch (err) {
    logger.error({ err }, 'Error al iniciar el bot');
    isConnecting = false;
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot();
      }, config.reconnectDelayMs * 2);
    }
  }
}
