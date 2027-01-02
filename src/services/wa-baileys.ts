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
import { WhatsAppProvider, WAProviderStats, OnMessageCallback, OnAudioCallback, OnContactCallback } from './wa-provider';
import { getLogger } from './logger';
import fs from 'fs';

const log = getLogger('wa-baileys');

export class BaileysProvider implements WhatsAppProvider {
  private sock: WASocket | null = null;
  private qrCode: string | null = null;
  private connected = false;
  private phoneNumber: string | undefined;
  private messagesReceived = 0;
  private messagesSent = 0;
  private readonly startedAt = new Date().toISOString();

  constructor(
    private onMessage: OnMessageCallback,
    private onAudio: OnAudioCallback,
    private onContact: OnContactCallback,
  ) {}

  getStats(): WAProviderStats {
    return {
      startedAt: this.startedAt,
      messagesReceived: this.messagesReceived,
      messagesSent: this.messagesSent,
      activeConversations: 0,
      waConnected: this.connected,
      waPhoneNumber: this.phoneNumber,
      qrPending: !!this.qrCode,
      provider: 'baileys',
    };
  }

  getQR(): string | null {
    return this.qrCode;
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    if (!this.sock) throw new Error('WhatsApp not connected');
    await this.sock.sendMessage(jid, { text });
    this.messagesSent++;
  }

  async disconnect(): Promise<void> {
    if (this.sock) {
      await this.sock.logout().catch(() => {});
      this.sock = null;
      this.connected = false;
      this.qrCode = null;
      this.phoneNumber = undefined;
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

  async restart(): Promise<void> {
    if (this.sock) {
      try { this.sock.end(undefined); } catch {}
      this.sock = null;
      this.connected = false;
    }
    await this.start();
  }

  async start(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(config.wa.authDir);
    const logger = require('pino')({ level: 'silent' });

    this.sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      browser: Browsers.ubuntu('CohorteHWCS'),
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      getMessage: async (_key) => ({ conversation: '' } as proto.IMessage),
      logger,
    });

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.qrCode = qr;
        log.info('Nuevo codigo QR generado. Escanee con WhatsApp.');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        this.connected = true;
        this.qrCode = null;
        this.phoneNumber = this.sock?.user?.id?.split(':')[0] || this.sock?.user?.id;
        log.info({ phoneNumber: this.phoneNumber }, 'Conectado a WhatsApp (Baileys)');
      }

      if (connection === 'close') {
        this.connected = false;
        const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        log.warn({ statusCode, shouldReconnect }, 'Conexion cerrada');

        if (shouldReconnect) {
          log.info('Reconectando en 5 segundos...');
          setTimeout(() => this.start(), 5000);
        } else {
          log.error('Sesion cerrada (loggedOut). Escanee un nuevo QR.');
        }
      }
    });

    this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (msg.key.fromMe) continue;
        if (!msg.message) continue;

        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast')) continue;

        if (msg.pushName) this.onContact(jid, msg.pushName);

        const audioMsg = msg.message.audioMessage;
        if (audioMsg) {
          this.messagesReceived++;
          log.info({ from: jid }, 'Audio recibido');
          try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}) as Buffer;
            this.onAudio(jid, buffer, audioMsg.mimetype || 'audio/ogg');
          } catch (err) {
            log.error({ err, jid }, 'Error downloading audio');
          }
          continue;
        }

        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          '';

        if (!text.trim()) continue;

        this.messagesReceived++;
        log.info({ from: jid, text: text.substring(0, 80) }, 'Mensaje recibido');
        this.onMessage(jid, text);
      }
    });
  }
}
