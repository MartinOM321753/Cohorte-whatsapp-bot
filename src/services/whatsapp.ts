import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  WASocket,
  proto,
  Browsers,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import * as qrcode from 'qrcode-terminal';
import { config } from '../config/env';
import { handleMessage } from '../handlers/message-handler';
import { bufferMessage, holdForAudio, releaseAudio } from './message-buffer';
import { transcribeAudio } from './whisper';
import { setContactName } from './message-store';
import { getLogger } from './logger';
import fs from 'fs';

const log = getLogger('whatsapp');

let sock: WASocket | null = null;
let qrCode: string | null = null;
let connected = false;
let phoneNumber: string | undefined;
let messagesReceived = 0;
let messagesSent = 0;
const startedAt = new Date().toISOString();

export function getStats() {
  return {
    startedAt,
    messagesReceived,
    messagesSent,
    activeConversations: 0,
    waConnected: connected,
    waPhoneNumber: phoneNumber,
    qrPending: !!qrCode,
  };
}

export function getQR(): string | null {
  return qrCode;
}

export async function sendMessageAs(jid: string, text: string): Promise<void> {
  if (!sock) throw new Error('WhatsApp not connected');
  await sock.sendMessage(jid, { text });
  messagesSent++;
}

export async function disconnectWhatsApp(): Promise<void> {
  if (sock) {
    await sock.logout().catch(() => {});
    sock = null;
    connected = false;
    qrCode = null;
    phoneNumber = undefined;
    // Remove auth files so next connect generates a fresh QR
    try {
      const authDir = config.wa.authDir;
      if (fs.existsSync(authDir)) {
        const files = fs.readdirSync(authDir);
        for (const f of files) fs.unlinkSync(`${authDir}/${f}`);
      }
    } catch (err) {
      log.error({ err }, 'Error removing auth files');
    }
  }
}

export async function restartWhatsApp(): Promise<void> {
  if (sock) {
    try { sock.end(undefined); } catch {}
    sock = null;
    connected = false;
  }
  await startWhatsApp();
}

export async function startWhatsApp(): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(config.wa.authDir);

  const logger = require('pino')({ level: 'silent' });

  sock = makeWASocket({
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    browser: Browsers.ubuntu('CohorteHWCS'),
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
    getMessage: async (_key) => {
      return { conversation: '' } as proto.IMessage;
    },
    logger,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrCode = qr;
      log.info('Nuevo codigo QR generado. Escanee con WhatsApp.');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      connected = true;
      qrCode = null;
      phoneNumber = sock?.user?.id?.split(':')[0] || sock?.user?.id;
      log.info({ phoneNumber }, 'Conectado a WhatsApp');
    }

    if (connection === 'close') {
      connected = false;
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      log.warn({ statusCode, shouldReconnect }, 'Conexion a WhatsApp cerrada');

      if (shouldReconnect) {
        log.info('Reconectando en 5 segundos...');
        setTimeout(() => startWhatsApp(), 5000);
      } else {
        log.error('Sesion cerrada (loggedOut). Escanee un nuevo QR.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;
      if (!msg.message) continue;

      const jid = msg.key.remoteJid;
      if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast')) continue;

      // Extract contact name
      const pushName = msg.pushName;
      if (pushName) setContactName(jid, pushName);

      // Handle audio messages
      const audioMsg = msg.message.audioMessage;
      if (audioMsg) {
        messagesReceived++;
        log.info({ from: jid }, 'Audio recibido, transcribiendo...');
        // Hold the buffer open so text + audio get combined
        holdForAudio(jid, processBuffered);
        (async () => {
          try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}) as Buffer;
            const transcript = await transcribeAudio(buffer, audioMsg.mimetype || 'audio/ogg');
            if (transcript) {
              releaseAudio(jid, transcript);
            } else {
              releaseAudio(jid, null);
              const errorText = 'Disculpe, no pude procesar su mensaje de voz. ¿Podria escribirlo por favor?';
              if (sock) await sock.sendMessage(jid, { text: errorText });
              messagesSent++;
            }
          } catch (err) {
            log.error({ err, jid }, 'Error processing audio');
            releaseAudio(jid, null);
          }
        })();
        continue;
      }

      // Handle text messages
      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        '';

      if (!text.trim()) continue;

      messagesReceived++;
      log.info({ from: jid, text: text.substring(0, 80) }, 'Mensaje recibido');

      // Buffer the message instead of handling immediately
      bufferMessage(jid, text, processBuffered);
    }
  });
}

async function processBuffered(jid: string, combinedText: string): Promise<void> {
  try {
    await handleMessage(jid, combinedText, async (replyText: string) => {
      if (!sock) return;
      await sock.sendMessage(jid, { text: replyText });
      messagesSent++;
    });
  } catch (err) {
    log.error({ err, jid }, 'Error procesando mensaje');
    try {
      await sock?.sendMessage(jid, {
        text: 'Disculpe, ocurrio un error. Por favor intente de nuevo.',
      });
    } catch { /* ignore */ }
  }
}
