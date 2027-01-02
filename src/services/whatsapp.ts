import { config } from '../config/env';
import { WhatsAppProvider } from './wa-provider';
import { BaileysProvider } from './wa-baileys';
import { MetaApiProvider } from './wa-meta-api';
import { handleMessage } from '../handlers/message-handler';
import { bufferMessage, holdForAudio, releaseAudio } from './message-buffer';
import { transcribeAudio } from './whisper';
import { setContactName } from './message-store';
import { setWaProvider } from './http-server';
import { getLogger } from './logger';

const log = getLogger('whatsapp');

let provider: WhatsAppProvider | null = null;

export function getProvider(): WhatsAppProvider {
  if (!provider) throw new Error('WhatsApp provider not initialized');
  return provider;
}

// Kept for backwards compat with any code that still imports these
export function getStats() { return getProvider().getStats(); }
export function getQR() { return getProvider().getQR(); }
export async function sendMessageAs(jid: string, text: string) { return getProvider().sendMessage(jid, text); }
export async function disconnectWhatsApp() { return getProvider().disconnect(); }
export async function restartWhatsApp() { return getProvider().restart(); }

export async function startWhatsApp(): Promise<void> {
  const onMessage = (jid: string, text: string) => {
    bufferMessage(jid, text, processBuffered);
  };

  const onAudio = (jid: string, audioBuffer: Buffer, mimeType: string) => {
    log.info({ from: jid }, 'Audio recibido, transcribiendo...');
    holdForAudio(jid, processBuffered);
    (async () => {
      try {
        const transcript = await transcribeAudio(audioBuffer, mimeType);
        if (transcript) {
          releaseAudio(jid, transcript);
        } else {
          releaseAudio(jid, null);
          try {
            await getProvider().sendMessage(jid, 'Disculpe, no pude procesar su mensaje de voz. ¿Podria escribirlo por favor?');
          } catch {}
        }
      } catch (err) {
        log.error({ err, jid }, 'Error processing audio');
        releaseAudio(jid, null);
      }
    })();
  };

  const onContact = (jid: string, name: string) => {
    setContactName(jid, name);
  };

  if (config.wa.provider === 'meta_api') {
    log.info('Iniciando con Meta Cloud API (API oficial)');
    provider = new MetaApiProvider(onMessage, onAudio, onContact);
  } else {
    log.info('Iniciando con Baileys (dispositivo vinculado)');
    provider = new BaileysProvider(onMessage, onAudio, onContact);
  }

  setWaProvider(provider);
  await provider.start();
}

async function processBuffered(jid: string, combinedText: string): Promise<void> {
  try {
    await handleMessage(jid, combinedText, async (replyText: string) => {
      await getProvider().sendMessage(jid, replyText);
    });
  } catch (err) {
    log.error({ err, jid }, 'Error procesando mensaje');
    try {
      await getProvider().sendMessage(jid, 'Disculpe, ocurrio un error. Por favor intente de nuevo.');
    } catch { /* ignore */ }
  }
}
