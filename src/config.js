import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

export const config = {
  // En Render usa el Persistent Disk montado en /data
  sessionPath: process.env.SESSION_PATH || path.join(ROOT, 'session'),
  tmpPath: process.env.TMP_PATH || path.join(ROOT, 'tmp'),

  // Límites
  maxFileSizeMB: Number(process.env.MAX_FILE_SIZE_MB || 15),
  maxDurationSec: Number(process.env.MAX_DURATION_SEC || 10),
  maxStickerSizeBytes: 1024 * 1024, // 1 MB

  // Pack metadata
  packName: process.env.PACK_NAME || 'Rigo Stickers',
  packAuthor: process.env.PACK_AUTHOR || 'Rigo Stickers Bot',

  // Prefijo de comandos
  prefix: process.env.PREFIX || '!',

  // Anti-duplicados (ms)
  processedMsgTTL: 60_000,

  // Reconexión
  reconnectDelayMs: 3000,
};
