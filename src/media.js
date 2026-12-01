import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ffmpegPath from 'ffmpeg-static';
import { Sticker, StickerTypes } from 'wa-sticker-formatter';
import { config } from './config.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);

/** Asegura que el directorio temporal exista. */
export async function ensureTmp() {
  await fs.mkdir(config.tmpPath, { recursive: true });
}

/** Genera un nombre temporal único. */
export function tmpFile(ext = 'bin') {
  const name = `rigo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  return path.join(config.tmpPath, name);
}

/** Borra un archivo de forma segura (ignora errores). */
export async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fs.unlink(filePath);
  } catch {
    // ignore
  }
}

/**
 * Limpia archivos temporales antiguos. No toca la carpeta de sesión de WhatsApp.
 * maxAgeMs=0 se usa al arrancar para retirar restos de una ejecución anterior.
 */
export async function cleanupTmp(maxAgeMs = config.tmpMaxAgeMs) {
  await ensureTmp();
  const now = Date.now();
  let removed = 0;

  const entries = await fs.readdir(config.tmpPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = path.join(config.tmpPath, entry.name);
    try {
      const stat = await fs.stat(filePath);
      if (maxAgeMs === 0 || now - stat.mtimeMs >= maxAgeMs) {
        await fs.unlink(filePath);
        removed += 1;
      }
    } catch {
      // El archivo pudo desaparecer mientras se recorría el directorio.
    }
  }

  if (removed) logger.info({ removed }, 'Archivos temporales eliminados');
  return removed;
}

/**
 * Obtiene la duración real del video usando FFmpeg.
 * La duración se lee de los metadatos que FFmpeg informa al inspeccionar el archivo.
 */
export async function getVideoDuration(buffer) {
  await ensureTmp();
  const input = tmpFile('video');
  try {
    await fs.writeFile(input, buffer);
    let stderr = '';
    try {
      const result = await execFileAsync(
        ffmpegPath,
        ['-hide_banner', '-i', input, '-f', 'null', '-'],
        { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }
      );
      stderr = result.stderr || '';
    } catch (err) {
      // FFmpeg puede devolver error al inspeccionar algunos contenedores,
      // pero su salida stderr aún puede contener la duración.
      stderr = err?.stderr || '';
    }

    const match = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/i);
    if (!match) {
      throw new Error('No pude leer la duración del video. Prueba con un MP4 o MOV.');
    }

    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const duration = hours * 3600 + minutes * 60 + seconds;

    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error('El video no tiene una duración válida.');
    }
    return duration;
  } finally {
    await safeUnlink(input);
  }
}

/** Convierte cualquier imagen/video/GIF en sticker WebP (estático o animado). */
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
  return sticker.toMessage();
}

/** Crea un verdadero sticker con sonido. */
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
  return sticker.toSoundSticker(audioSource);
}

/** Extrae solo el audio de un video y lo convierte a Ogg Opus. */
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

    return await fs.readFile(output);
  } finally {
    await safeUnlink(input);
    await safeUnlink(output);
  }
}

/** Procesa un audio genérico y lo convierte a Ogg Opus. */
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

/** Valida tamaño máximo. */
export function checkSize(buffer, label = 'archivo') {
  const maxBytes = config.maxFileSizeMB * 1024 * 1024;
  if (buffer.length > maxBytes) {
    throw new Error(`${label} demasiado grande (máx ${config.maxFileSizeMB} MB)`);
  }
}

logger.info({ ffmpeg: ffmpegPath }, 'FFmpeg listo');
