import { config } from './config/env';
import { startWhatsApp } from './services/whatsapp';
import { startHttpServer } from './services/http-server';
import { checkOllamaHealth } from './services/ollama';
import { checkWhisperHealth } from './services/whisper';
import { restoreFromDisk } from './services/conversation';
import { getLogger } from './services/logger';

const log = getLogger('main');

async function main() {
  log.info('═══════════════════════════════════════════════════');
  log.info('  Bot WhatsApp — Cohorte de Trabajadores de la Salud');
  log.info('═══════════════════════════════════════════════════');
  log.info({ apiBaseUrl: config.api.baseUrl, ollamaUrl: config.ollama.url }, 'Configuración');

  startHttpServer();

  const restored = restoreFromDisk();
  if (restored > 0) {
    log.info({ count: restored }, 'Conversaciones restauradas desde disco');
  }

  const ollamaOk = await checkOllamaHealth();
  if (ollamaOk) {
    log.info({ model: config.ollama.model }, 'Ollama disponible');
  } else {
    log.warn('Ollama no disponible. El bot funcionara solo con FAQ predefinidas.');
  }

  const whisperOk = await checkWhisperHealth();
  if (whisperOk) {
    log.info('Whisper disponible para transcripcion de audio');
  } else {
    log.warn('Whisper no disponible. Los mensajes de voz no se transcribiran.');
  }

  await startWhatsApp();

  log.info('Bot iniciado. Esperando código QR o conexión existente...');
}

main().catch((err) => {
  log.fatal({ err }, 'Error fatal al iniciar el bot');
  process.exit(1);
});
