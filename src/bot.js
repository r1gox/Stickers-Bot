import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} from '@whiskeysockets/baileys';

import fs from 'fs/promises';
import path from 'path';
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
  getVideoDuration,
  cleanupTmp,
} from './media.js';

import {
  applySoundStickerPatch,
  sendSoundSticker,
} from './sound-sticker.js';

// Antes era 'silent': ocultaba errores de descifrado (Bad MAC, No session...), que son
// la causa típica de "conecta pero no responde". Con 'warn' se ven en los logs de Render.
const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' });

const processed = new NodeCache({
  stdTTL: config.processedMsgTTL / 1000,
  checkperiod: 30,
});

const userCooldowns = new Map();
const activeUsers = new Set();
let activeJobs = 0;

const MAX_CONCURRENT_JOBS = config.maxConcurrentJobs;
const HEAVY_COMMANDS = new Set(['sticker', 's', 'sound', 'audio', 'robar']);

let sock = null;
let isConnecting = false;
let reconnectTimer = null;
let cleanupTimer = null;

/** Normaliza un JID quitando el identificador de dispositivo. */
function normalizeJid(jid) {
  if (typeof jid !== 'string' || !jid) return '';
  const at = jid.lastIndexOf('@');
  if (at < 0) return jid.split(':')[0];
  const user = jid.slice(0, at).split(':')[0];
  const server = jid.slice(at + 1).toLowerCase();
  return `${user}@${server}`;
}

/** Compara identificadores PN y LID propios sin mezclar ambos formatos. */
function isOwnPrivateChat(msg) {
  const remoteJid = normalizeJid(msg?.key?.remoteJid);
  if (!remoteJid || !sock?.user) return false;

  const server = remoteJid.split('@').pop();
  if (server !== 's.whatsapp.net' && server !== 'lid') return false;

  const ownJids = [sock.user.id, sock.user.lid]
    .map(normalizeJid)
    .filter(Boolean);

  if (ownJids.includes(remoteJid)) return true;

  if (server === 's.whatsapp.net') {
    const remoteNumber = remoteJid.split('@')[0];
    return ownJids.some((jid) =>
      jid.endsWith('@s.whatsapp.net') &&
      jid.split('@')[0] === remoteNumber
    );
  }
  return false;
}

/** Obtiene el identificador de quien escribió, también dentro de grupos. */
function getSenderJid(msg) {
  const remoteJid = msg?.key?.remoteJid || '';
  if (remoteJid.endsWith('@g.us')) {
    return normalizeJid(
      msg?.key?.participant ||
      msg?.key?.participantAlt ||
      msg?.participant ||
      ''
    ) || 'unknown-group-member';
  }
  return normalizeJid(remoteJid) || 'unknown-sender';
}

function unwrapMessage(message) {
  let current = message;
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
        fromMe: false,
        participant: context.participant,
        participantAlt: context.participantAlt,
      },
      message: quoted,
    };
  }

  const prefix = String(config.prefix || '!');
  let cmd = null;
  if (text.startsWith(prefix)) {
    cmd = text.slice(prefix.length).trim().split(/\s+/)[0]?.toLowerCase() || null;
  }

  return { cmd, mediaMsg, isReply: Boolean(quoted), text };
}

function isVideoMessage(message) {
  const m = unwrapMessage(message);
  return Boolean(
    m.videoMessage ||
    (m.documentMessage && (m.documentMessage.mimetype || '').startsWith('video/'))
  );
}

async function validateVideoDuration(buffer) {
  const seconds = await getVideoDuration(buffer);
  if (seconds < config.minVideoDurationSec) {
    throw new Error(
      `El video debe durar mínimo ${config.minVideoDurationSec} segundos. El tuyo dura ${seconds.toFixed(1)} segundos.`
    );
  }
  return seconds;
}

async function downloadMedia(msg) {
  return downloadMediaMessage(
    msg,
    'buffer',
    {},
    {
      logger: pino({ level: 'silent' }),
      reuploadRequest: sock.updateMediaMessage,
    },
  );
}

function checkUserLimit(senderKey) {
  const now = Date.now();
  const cooldownUntil = userCooldowns.get(senderKey) || 0;

  if (activeUsers.has(senderKey)) {
    return { allowed: false, message: '⏳ Ya tienes una tarea en proceso. Espera a que termine antes de enviar otra.' };
  }
  if (cooldownUntil > now) {
    const seconds = Math.ceil((cooldownUntil - now) / 1000);
    return { allowed: false, message: `🕒 Para evitar saturar el bot, puedes usar otro comando de archivos en ${seconds} segundos.` };
  }
  if (activeJobs >= MAX_CONCURRENT_JOBS) {
    return { allowed: false, message: '⚠️ El bot está procesando otras solicitudes. Inténtalo en unos segundos.' };
  }

  activeUsers.add(senderKey);
  activeJobs += 1;
  userCooldowns.set(senderKey, now + config.userCooldownMs);

  // Evita que el mapa crezca indefinidamente.
  if (userCooldowns.size > 2000) {
    for (const [key, until] of userCooldowns) {
      if (until <= now) userCooldowns.delete(key);
    }
  }
  return { allowed: true };
}

async function handleMessage(msg) {
  if (!msg?.message || !msg.key?.remoteJid) return;

  const jid = msg.key.remoteJid;
  const fromMe = Boolean(msg.key.fromMe);

  // Permite mensajes normales de usuarios en chats privados y grupos.
  // Los mensajes propios solo se admiten en el chat personal del bot.
  if (fromMe && !isOwnPrivateChat(msg)) return;

  const id = msg.key.id;
  if (id && processed.has(id)) return;
  if (id) processed.set(id, true);

  const { cmd, mediaMsg } = getCommandAndMedia(msg);
  if (!cmd) return;

  const senderKey = getSenderJid(msg);
  const isHeavy = HEAVY_COMMANDS.has(cmd);

  logger.info({
    cmd,
    jid,
    sender: senderKey,
    fromMe,
    isGroup: jid.endsWith('@g.us'),
  }, 'Comando recibido');

  if (isHeavy) {
    const limit = checkUserLimit(senderKey);
    if (!limit.allowed) {
      await sock.sendMessage(jid, { text: limit.message }, { quoted: msg });
      return;
    }
  }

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

*Videos:*
Deben durar mínimo ${config.minVideoDurationSec} segundos. Los stickers animados usan un máximo de ${config.maxDurationSec} segundos.

*Límite de uso:*
Un proceso por persona a la vez y ${Math.ceil(config.userCooldownMs / 1000)} segundos entre solicitudes de archivos.
También puedes agregarme a un grupo y usar los comandos ahí.`;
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
          await sock.sendMessage(jid, {
            text: '❌ Responde a una imagen, video o GIF, o envíalo con el caption *!sticker*',
          }, { quoted: msg });
          return;
        }

        await sock.sendMessage(jid, { text: '⏳ Creando sticker...' }, { quoted: msg });
        const buffer = await downloadMedia(mediaMsg);
        checkSize(buffer, 'Media');

        if (isVideoMessage(mediaMsg.message)) {
          await validateVideoDuration(buffer);
        }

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
        if (!isVideoMessage(mediaMsg.message)) {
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
        await validateVideoDuration(buffer);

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
        checkSize(buffer, 'Sticker');
        const stickerMsg = await createSticker(buffer);
        await sock.sendMessage(jid, stickerMsg, { quoted: msg });
        break;
      }

      default:
        logger.warn({ cmd, jid }, 'Comando desconocido');
        break;
    }
  } catch (err) {
    logger.error({ err, cmd, jid, sender: senderKey }, 'Error procesando comando');
    try {
      await sock.sendMessage(jid, {
        text: `❌ Error: ${err?.message || 'No se pudo procesar el archivo'}`,
      }, { quoted: msg });
    } catch (sendError) {
      logger.error({ err: sendError, jid }, 'No se pudo enviar el mensaje de error');
    }
  } finally {
    if (isHeavy) {
      activeUsers.delete(senderKey);
      activeJobs = Math.max(0, activeJobs - 1);
    }
  }
}

/** Borra la sesión guardada y vuelve a arrancar para que WhatsApp genere un QR nuevo. */
async function resetSessionAndRestart() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    sock?.ev?.removeAllListeners?.();
    sock?.end?.(undefined);
  } catch {}
  sock = null;

  try {
    await fs.mkdir(config.sessionPath, { recursive: true });
    const entries = await fs.readdir(config.sessionPath);
    await Promise.all(entries.map((e) =>
      fs.rm(path.join(config.sessionPath, e), { recursive: true, force: true })
    ));
    logger.info('Sesión vieja eliminada.');
  } catch (err) {
    logger.error({ err }, 'No se pudo borrar la sesión vieja');
  }

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot();
  }, config.reconnectDelayMs);
}

export async function startBot() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    await ensureTmp();
    await cleanupTmp(0); // Al iniciar, elimina temporales abandonados de ejecuciones anteriores.
    if (!cleanupTimer) {
      cleanupTimer = setInterval(() => {
        cleanupTmp(config.tmpMaxAgeMs).catch((err) =>
          logger.warn({ err }, 'No se pudieron limpiar archivos temporales')
        );
      }, config.tmpCleanupIntervalMs);
      cleanupTimer.unref?.();
    }

    applySoundStickerPatch();

    const { state, saveCreds } = await useMultiFileAuthState(config.sessionPath);
    const { version } = await fetchLatestBaileysVersion();
    sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
      },
      logger: baileysLogger,
      printQRInTerminal: false,
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async () => undefined,
      shouldIgnoreJid: (jid) => jid === 'status@broadcast',
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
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

        // Intenta mantener las notificaciones activas en el teléfono vinculado.
        // No cambia los comandos ni el procesamiento de mensajes.
        try {
          await sock.sendPresenceUpdate('unavailable');
          logger.info('✅ Presencia unavailable enviada para favorecer las notificaciones del teléfono');
        } catch (err) {
          logger.warn({ err }, '⚠️ No se pudo actualizar la presencia de WhatsApp');
        }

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

        logger.warn({
          statusCode,
          shouldReconnect,
          reason: lastDisconnect?.error?.message,
        }, 'Conexión cerrada');
        if (statusCode === DisconnectReason.connectionReplaced) {
          logger.error('connectionReplaced: hay OTRA instancia usando esta misma sesión. Apaga la otra (deploy viejo, PC local, etc.).');
        }
        if (statusCode === DisconnectReason.loggedOut) {
          logger.error('loggedOut: sesión cerrada. Borrando sesión vieja y generando un QR nuevo...');
          isConnecting = false;
          resetSessionAndRestart();
          return;
        }
        isConnecting = false;

        if (shouldReconnect && !reconnectTimer) {
          logger.info(`Reconectando en ${config.reconnectDelayMs} ms...`);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startBot();
          }, config.reconnectDelayMs);
        } else if (!shouldReconnect) {
          logger.error('Conexión reemplazada por otra instancia. No se reconecta.');
        }
      }
    });



    sock.ev.on('messages.upsert', async ({ messages = [], type }) => {
      logger.info({
        type,
        count: messages.length,
      }, '📩 EVENTO messages.upsert');

      // Procesar notificaciones entrantes y mensajes añadidos.
      if (type !== 'notify' && type !== 'append') return;
      for (const msg of messages) {
        // 'append' suele ser historial sincronizado: ignora lo viejo para no repetir comandos.
        const ts = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0);
        if (type === 'append' && ts && Date.now() - ts * 1000 > 2 * 60 * 1000) continue;

        logger.info({
          type,
          jid: msg.key?.remoteJid,
          fromMe: msg.key?.fromMe,
          kinds: Object.keys(msg.message || {}),
          stub: msg.messageStubType,
        }, '  ↳ mensaje');

        try {
          await handleMessage(msg);
        } catch (err) {
          logger.error(
            { err, jid: msg.key?.remoteJid },
            'Error inesperado procesando mensaje'
          );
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
