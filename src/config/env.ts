import dotenv from 'dotenv';
dotenv.config();

export const config = {
  api: {
    baseUrl: process.env.API_BASE_URL || 'http://backend:8080/api',
    username: process.env.BOT_USERNAME || 'bot-whatsapp',
    password: process.env.BOT_PASSWORD || '',
  },
  ollama: {
    url: process.env.OLLAMA_URL || 'http://ollama:11434',
    model: process.env.OLLAMA_MODEL || 'gemma3:4b',
  },
  wa: {
    provider: (process.env.WA_PROVIDER || 'baileys') as 'baileys' | 'meta_api',
    authDir: process.env.WA_AUTH_DIR || './auth_store',
  },
  meta: {
    accessToken: process.env.META_WA_ACCESS_TOKEN || '',
    phoneNumberId: process.env.META_WA_PHONE_NUMBER_ID || '',
    verifyToken: process.env.META_WA_VERIFY_TOKEN || 'cohorte_hwcs_verify',
  },
  whisper: {
    url: process.env.WHISPER_URL || 'http://whisper:9000',
    tempDir: process.env.WHISPER_TEMP_DIR || '/tmp/whisper-audio',
  },
  bot: {
    conversationTimeoutMinutes: parseInt(process.env.CONVERSATION_TIMEOUT_MINUTES || '10', 10),
    timezone: process.env.TIMEZONE || 'America/Mexico_City',
    port: parseInt(process.env.BOT_PORT || '3100', 10),
    conversationsDir: process.env.CONVERSATIONS_DIR || './conversations_store',
    messagesDir: process.env.MESSAGES_STORE_DIR || './messages_store',
    messageBufferMs: parseInt(process.env.MESSAGE_BUFFER_MS || '8000', 10),
    responseDelayMs: parseInt(process.env.RESPONSE_DELAY_MS || '1500', 10),
    humanTakeoverTimeoutMinutes: parseInt(process.env.HUMAN_TAKEOVER_TIMEOUT_MINUTES || '30', 10),
  },
} as const;
