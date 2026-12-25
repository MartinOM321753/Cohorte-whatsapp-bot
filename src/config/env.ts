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
    authDir: process.env.WA_AUTH_DIR || './auth_store',
  },
  bot: {
    conversationTimeoutMinutes: parseInt(process.env.CONVERSATION_TIMEOUT_MINUTES || '10', 10),
    timezone: process.env.TIMEZONE || 'America/Mexico_City',
    port: parseInt(process.env.BOT_PORT || '3100', 10),
  },
} as const;
