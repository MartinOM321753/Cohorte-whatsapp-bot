import axios from 'axios';
import { config } from '../config/env';
import { WhatsAppProvider, WAProviderStats, OnMessageCallback, OnAudioCallback, OnContactCallback } from './wa-provider';
import { getLogger } from './logger';

const log = getLogger('wa-meta-api');

const GRAPH_API_VERSION = 'v21.0';

export class MetaApiProvider implements WhatsAppProvider {
  private connected = false;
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
      waPhoneNumber: config.meta.phoneNumberId,
      qrPending: false,
      provider: 'meta_api',
    };
  }

  getQR(): string | null {
    return null;
  }

  async sendMessage(to: string, text: string): Promise<void> {
    const phone = this.jidToPhone(to);
    try {
      await axios.post(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${config.meta.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          to: phone,
          type: 'text',
          text: { body: text },
        },
        {
          headers: {
            Authorization: `Bearer ${config.meta.accessToken}`,
            'Content-Type': 'application/json',
          },
          timeout: 15_000,
        },
      );
      this.messagesSent++;
    } catch (err) {
      log.error({ err, to: phone }, 'Error enviando mensaje via Meta API');
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    log.info('Meta API provider desconectado (solo marca offline)');
  }

  async restart(): Promise<void> {
    this.connected = false;
    await this.start();
  }

  async start(): Promise<void> {
    if (!config.meta.accessToken || !config.meta.phoneNumberId) {
      throw new Error(
        'META_WA_ACCESS_TOKEN y META_WA_PHONE_NUMBER_ID son requeridos para el provider meta_api. ' +
        'Configurelos en el .env.',
      );
    }

    // Verify the token works
    try {
      const res = await axios.get(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${config.meta.phoneNumberId}`,
        {
          headers: { Authorization: `Bearer ${config.meta.accessToken}` },
          timeout: 10_000,
        },
      );
      const displayPhone = res.data?.display_phone_number || config.meta.phoneNumberId;
      this.connected = true;
      log.info({ phone: displayPhone }, 'Meta Cloud API conectada');
    } catch (err) {
      log.error({ err }, 'No se pudo verificar el token de Meta. Verifique META_WA_ACCESS_TOKEN.');
      throw err;
    }
  }

  /**
   * Called by the HTTP server when Meta sends a webhook POST.
   * Returns the parsed messages (the HTTP handler sends the 200 response).
   */
  handleWebhook(body: any): void {
    try {
      const entry = body?.entry;
      if (!Array.isArray(entry)) return;

      for (const e of entry) {
        const changes = e?.changes;
        if (!Array.isArray(changes)) continue;

        for (const change of changes) {
          if (change?.field !== 'messages') continue;
          const value = change?.value;
          if (!value) continue;

          const contacts = value.contacts || [];
          const messages = value.messages || [];

          // Extract contact names
          for (const contact of contacts) {
            if (contact.wa_id && contact.profile?.name) {
              const jid = this.phoneToJid(contact.wa_id);
              this.onContact(jid, contact.profile.name);
            }
          }

          for (const msg of messages) {
            const from = msg.from;
            if (!from) continue;

            const jid = this.phoneToJid(from);
            this.messagesReceived++;

            // Audio messages
            if (msg.type === 'audio' && msg.audio?.id) {
              log.info({ from: jid, mediaId: msg.audio.id }, 'Audio recibido via Meta API');
              this.downloadAndProcessAudio(msg.audio.id, jid, msg.audio.mime_type || 'audio/ogg');
              continue;
            }

            // Text messages
            if (msg.type === 'text' && msg.text?.body) {
              log.info({ from: jid, text: msg.text.body.substring(0, 80) }, 'Mensaje recibido via Meta API');
              this.onMessage(jid, msg.text.body);
              continue;
            }

            // Other message types — treat as unsupported for now
            log.debug({ from: jid, type: msg.type }, 'Tipo de mensaje no soportado');
          }
        }
      }
    } catch (err) {
      log.error({ err }, 'Error procesando webhook de Meta');
    }
  }

  /**
   * Verify webhook subscription (GET request from Meta).
   */
  verifyWebhook(mode: string, token: string, challenge: string): string | null {
    if (mode === 'subscribe' && token === config.meta.verifyToken) {
      log.info('Webhook de Meta verificado');
      return challenge;
    }
    log.warn({ mode, token }, 'Verificacion de webhook fallida');
    return null;
  }

  private async downloadAndProcessAudio(mediaId: string, jid: string, mimeType: string): Promise<void> {
    try {
      // Step 1: Get media URL
      const mediaRes = await axios.get(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${mediaId}`,
        {
          headers: { Authorization: `Bearer ${config.meta.accessToken}` },
          timeout: 10_000,
        },
      );
      const mediaUrl = mediaRes.data?.url;
      if (!mediaUrl) {
        log.error({ mediaId }, 'No se obtuvo URL del media');
        return;
      }

      // Step 2: Download the actual audio
      const audioRes = await axios.get(mediaUrl, {
        headers: { Authorization: `Bearer ${config.meta.accessToken}` },
        responseType: 'arraybuffer',
        timeout: 30_000,
      });

      const buffer = Buffer.from(audioRes.data);
      this.onAudio(jid, buffer, mimeType);
    } catch (err) {
      log.error({ err, mediaId, jid }, 'Error descargando audio de Meta');
    }
  }

  private phoneToJid(phone: string): string {
    const clean = phone.replace(/\D/g, '');
    return `${clean}@s.whatsapp.net`;
  }

  private jidToPhone(jid: string): string {
    return jid.replace('@s.whatsapp.net', '').replace('@lid', '');
  }
}
