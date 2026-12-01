import { startBot } from './bot.js';
import { logger } from './logger.js';
import { config } from './config.js';

logger.info('========================================');
logger.info('  Rigo Stickers Bot – iniciando...');
logger.info(`  Session path: ${config.sessionPath}`);
logger.info(`  Tmp path:     ${config.tmpPath}`);
logger.info('========================================');

// Evitar que el proceso se caiga por excepciones no capturadas
process.on('uncaughtException', (err) => {
  logger.error({ err }, 'uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'unhandledRejection');
});

startBot();
