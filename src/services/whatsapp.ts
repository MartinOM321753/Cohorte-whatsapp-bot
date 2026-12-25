import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  WASocket,
  proto,
  Browsers,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import * as qrcode from 'qrcode-terminal';
import { config } from '../config/env';
import { handleMessage } from '../handlers/message-handler';
import { getLogger } from './logger';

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
    getMessage: async (key) => {
      return { conversation: '' } as proto.IMessage;
    },
    logger,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrCode = qr;
      log.info('Nuevo código QR generado. Escanéelo con WhatsApp.');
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

      log.warn({ statusCode, shouldReconnect }, 'Conexión a WhatsApp cerrada');

      if (shouldReconnect) {
        log.info('Reconectando en 5 segundos...');
        setTimeout(() => startWhatsApp(), 5000);
      } else {
        log.error('Sesión cerrada (loggedOut). Elimine la carpeta de auth y vuelva a escanear el QR.');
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

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        '';

      if (!text.trim()) continue;

      messagesReceived++;
      log.info({ from: jid, text: text.substring(0, 80) }, 'Mensaje recibido');

      try {
        await handleMessage(jid, text, async (replyText: string) => {
          if (!sock) return;
          await sock.sendMessage(jid, { text: replyText });
          messagesSent++;
        });
      } catch (err) {
        log.error({ err, jid }, 'Error procesando mensaje');
        try {
          await sock?.sendMessage(jid, {
            text: 'Disculpe, ocurrió un error. Escriba "menú" para reiniciar.',
          });
        } catch { /* ignore */ }
      }
    }
  });
}
