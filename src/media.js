import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ffmpegPath from 'ffmpeg-static';
import { Sticker, StickerTypes } from 'wa-sticker-formatter';
import { config } from './config.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);

/**
 * Asegura que el directorio temporal exista.
 */
export async function ensureTmp() {
  await fs.mkdir(config.tmpPath, { recursive: true });
}

/**
 * Genera un nombre temporal único.
 */
export function tmpFile(ext = 'bin') {
  const name = `rigo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  return path.join(config.tmpPath, name);
}

/**
 * Borra un archivo de forma segura (ignora errores).
 */
export async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fs.unlink(filePath);
  } catch {
    // ignore
  }
}

/**
 * Convierte cualquier imagen/video/GIF en sticker WebP (estático o animado).
 */
export async function createSticker(buffer, options = {}) {
  const sticker = new Sticker(buffer, {
    pack: config.packName,
    author: config.packAuthor,
    type: options.type || StickerTypes.FULL,
    quality: options.quality ?? 80,
    maxSize: config.maxStickerSizeBytes,
    fps: options.fps ?? 15,
    maxDuration: options.maxDuration ?? config.maxDurationSec,
    categories: options.categories || ['✨'],
  });

  return sticker.toMessage(); // { sticker, isAnimated, width, height }
}

/**
 * Crea un verdadero sticker con sonido.
 * Devuelve { sticker, isAnimated, width, height, audio, seconds, waveform }
 */
export async function createSoundSticker(videoBuffer, audioSource = undefined) {
  const sticker = new Sticker(videoBuffer, {
    pack: config.packName,
    author: config.packAuthor,
    type: StickerTypes.FULL,
    quality: 75,
    maxSize: config.maxStickerSizeBytes,
    fps: 12,
    maxDuration: config.maxDurationSec,
    categories: ['🔊', '✨'],
  });

  // toSoundSticker() extrae el audio del video o usa el audioSource proporcionado
  const sound = await sticker.toSoundSticker(audioSource);
  return sound;
}

/**
 * Extrae solo el audio de un video y lo convierte a Ogg Opus (formato requerido).
 */
export async function extractAudioAsOpus(videoBuffer) {
  const input = tmpFile('mp4');
  const output = tmpFile('ogg');

  try {
    await fs.writeFile(input, videoBuffer);

    await execFileAsync(ffmpegPath, [
      '-y',
      '-i', input,
      '-vn',
      '-acodec', 'libopus',
      '-ac', '1',
      '-ar', '48000',
      '-b:a', '32k',
      '-t', String(config.maxDurationSec),
      output,
    ], { timeout: 30_000 });

    const audio = await fs.readFile(output);
    return audio;
  } finally {
    await safeUnlink(input);
    await safeUnlink(output);
  }
}

/**
 * Procesa un audio genérico y lo convierte a Ogg Opus.
 */
export async function processAudio(buffer) {
  const input = tmpFile('bin');
  const output = tmpFile('ogg');

  try {
    await fs.writeFile(input, buffer);

    await execFileAsync(ffmpegPath, [
      '-y',
      '-i', input,
      '-vn',
      '-acodec', 'libopus',
      '-ac', '1',
      '-ar', '48000',
      '-b:a', '32k',
      '-t', '30',
      output,
    ], { timeout: 30_000 });

    return await fs.readFile(output);
  } finally {
    await safeUnlink(input);
    await safeUnlink(output);
  }
}

/**
 * Valida tamaño máximo.
 */
export function checkSize(buffer, label = 'archivo') {
  const maxBytes = config.maxFileSizeMB * 1024 * 1024;
  if (buffer.length > maxBytes) {
    throw new Error(`${label} demasiado grande (máx ${config.maxFileSizeMB} MB)`);
  }
}

logger.info({ ffmpeg: ffmpegPath }, 'FFmpeg listo');
