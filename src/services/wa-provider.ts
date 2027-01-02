/**
 * Abstract interface for WhatsApp messaging providers.
 * Implementations: wa-baileys.ts (linked device) and wa-meta-api.ts (official Cloud API).
 */

export interface WAProviderStats {
  startedAt: string;
  messagesReceived: number;
  messagesSent: number;
  activeConversations: number;
  waConnected: boolean;
  waPhoneNumber?: string;
  qrPending: boolean;
  provider: 'baileys' | 'meta_api';
}

export interface WhatsAppProvider {
  /** Start the provider (connect socket / register webhook). */
  start(): Promise<void>;

  /** Send a text message to a WhatsApp JID or phone number. */
  sendMessage(to: string, text: string): Promise<void>;

  /** Disconnect and clean up auth (Baileys) or just mark offline (Meta API). */
  disconnect(): Promise<void>;

  /** Restart the connection. */
  restart(): Promise<void>;

  /** Get current stats. */
  getStats(): WAProviderStats;

  /** Get QR code string if pending (Baileys only, Meta API always returns null). */
  getQR(): string | null;
}

export type OnMessageCallback = (jid: string, text: string) => void;
export type OnAudioCallback = (jid: string, audioBuffer: Buffer, mimeType: string) => void;
export type OnContactCallback = (jid: string, name: string) => void;
