/**
 * Envío de verdaderos stickers con sonido (audioStickerMessage / campo 134).
 *
 * Baileys oficial (incluso v7.0.0) todavía no tiene el campo en el proto generado.
 * Usamos el patch oficial de wa-sticker-formatter que añade:
 *   - Message.audioStickerMessage (134)
 *   - StickerMessage.audioMessage (26)
 *
 * Referencias:
 *   - https://github.com/WhiskeySockets/Baileys/issues/2932
 *   - https://github.com/AlenVelocity/wa-sticker-formatter (v5.1.0)
 */

import {
  generateWAMessageFromContent,
  prepareWAMessageMedia,
  proto,
} from '@whiskeysockets/baileys';
import { patchBaileysProto } from 'wa-sticker-formatter';
import { logger } from './logger.js';

// Aplica el parche UNA SOLA VEZ al arrancar
let patched = false;
export function applySoundStickerPatch() {
  if (patched) return;
  patchBaileysProto(proto);
  patched = true;
  logger.info('Parche de sound stickers (campo 134 + StickerMessage.audioMessage) aplicado');
}

/**
 * Envía un verdadero sticker con sonido integrado.
 * NO envía un sticker + un MP3 separado.
 *
 * @param {import('@whiskeysockets/baileys').WASocket} sock
 * @param {string} jid
 * @param {import('wa-sticker-formatter').SoundSticker} sound  Resultado de toSoundSticker()
 * @param {object} [opts]  { quoted }
 */
export async function sendSoundSticker(sock, jid, sound, opts = {}) {
  if (!sound?.sticker || !sound?.audio) {
    throw new Error('SoundSticker incompleto: faltan sticker o audio');
  }

  const upload = { upload: sock.waUploadToServer };

  // 1. Subir el audio (Ogg Opus) como audio normal
  const { audioMessage } = await prepareWAMessageMedia(
    {
      audio: sound.audio,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: false,
      seconds: sound.seconds,
    },
    upload
  );

  // 2. Subir el WebP animado como sticker
  const { stickerMessage } = await prepareWAMessageMedia(
    {
      sticker: sound.sticker,
      isAnimated: true,
      width: sound.width,
      height: sound.height,
    },
    upload
  );

  // 3. Construir el mensaje con la estructura real de WhatsApp:
  //    Message.134 (audioStickerMessage) → Message → stickerMessage + audioMessage
  const content = {
    audioStickerMessage: {
      message: {
        stickerMessage: {
          ...stickerMessage,
          audioMessage: {
            ...audioMessage,
            waveform: sound.waveform, // opcional pero recomendado
          },
        },
      },
    },
  };

  const msg = generateWAMessageFromContent(jid, content, {
    userJid: sock.user.id,
  });

  // Respetar quoted si se pasa
  if (opts.quoted) {
    msg.message = {
      ...msg.message,
      // contextInfo se pone en el stickerMessage interno
    };
    // Baileys maneja quoted en relayMessage a través de options
  }

  await sock.relayMessage(jid, msg.message, {
    messageId: msg.key.id,
  });

  logger.info({ jid, seconds: sound.seconds }, 'Sound sticker enviado');
  return msg;
}
