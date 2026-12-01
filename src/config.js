import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

export const config = {
  // En Render, conserva la sesión en el Persistent Disk.
  sessionPath: process.env.SESSION_PATH || path.join(ROOT, 'session'),
  tmpPath: process.env.TMP_PATH || path.join(ROOT, 'tmp'),

  // Límites de archivos y duración.
  maxFileSizeMB: Number(process.env.MAX_FILE_SIZE_MB || 15),
  maxDurationSec: Number(process.env.MAX_DURATION_SEC || 10),
  minVideoDurationSec: Number(process.env.MIN_VIDEO_DURATION_SEC || 7),
  maxStickerSizeBytes: 1024 * 1024,

  // Protección contra uso excesivo.
  userCooldownMs: Number(process.env.USER_COOLDOWN_MS || 30000),
  maxConcurrentJobs: Number(process.env.MAX_CONCURRENT_JOBS || 2),

  // Limpieza de temporales: borra archivos de más de 15 minutos cada 10 minutos.
  tmpMaxAgeMs: Number(process.env.TMP_MAX_AGE_MS || 15 * 60 * 1000),
  tmpCleanupIntervalMs: Number(process.env.TMP_CLEANUP_INTERVAL_MS || 10 * 60 * 1000),

  // Pack metadata.
  packName: process.env.PACK_NAME || 'Rigo Stickers',
  packAuthor: process.env.PACK_AUTHOR || 'Rigo Stickers Bot',

  // Prefijo de comandos.
  prefix: process.env.PREFIX || '!',

  // Anti-duplicados.
  processedMsgTTL: 60_000,

  // Reconexión.
  reconnectDelayMs: 3000,
};
