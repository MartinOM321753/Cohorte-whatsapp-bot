import http from 'http';
import { getActiveConversationCount, getConversation, setConversation } from './conversation';
import { getMessages, getChatList, pushMessage, markRead } from './message-store';
import { ConversationState, StoredMessage } from '../types';
import { WhatsAppProvider } from './wa-provider';
import { MetaApiProvider } from './wa-meta-api';
import { getLogger } from './logger';
import { config } from '../config/env';

const log = getLogger('http');

let waProvider: WhatsAppProvider | null = null;

export function setWaProvider(provider: WhatsAppProvider): void {
  waProvider = provider;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

export function startHttpServer(): void {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${config.bot.port}`);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      await handleRoute(req, res, url);
    } catch (err) {
      log.error({ err, path: url.pathname }, 'HTTP error');
      sendJson(res, 500, { error: 'Internal error' });
    }
  });

  server.listen(config.bot.port, '0.0.0.0', () => {
    log.info({ port: config.bot.port }, 'Servidor HTTP del bot escuchando');
  });
}

async function handleRoute(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  if (!waProvider) {
    return sendJson(res, 503, { error: 'Bot not initialized' });
  }

  // ── Meta API webhook ─────────────────────────────────────────────────
  if (url.pathname === '/webhook' || url.pathname === '/api/bot/webhook') {
    if (req.method === 'GET') {
      const mode = url.searchParams.get('hub.mode') || '';
      const token = url.searchParams.get('hub.verify_token') || '';
      const challenge = url.searchParams.get('hub.challenge') || '';

      if (waProvider instanceof MetaApiProvider) {
        const result = waProvider.verifyWebhook(mode, token, challenge);
        if (result !== null) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(result);
          return;
        }
      }
      return sendJson(res, 403, { error: 'Verification failed' });
    }

    if (req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      if (waProvider instanceof MetaApiProvider) {
        waProvider.handleWebhook(body);
      }
      return sendJson(res, 200, { status: 'ok' });
    }
  }

  // ── Standard routes ──────────────────────────────────────────────────
  if (url.pathname === '/health') {
    const stats = waProvider.getStats();
    return sendJson(res, 200, { status: 'ok', waConnected: stats.waConnected, provider: stats.provider });
  }

  if (url.pathname === '/api/bot/stats') {
    const stats = waProvider.getStats();
    stats.activeConversations = getActiveConversationCount();
    return sendJson(res, 200, stats);
  }

  if (url.pathname === '/api/bot/qr') {
    const qr = waProvider.getQR();
    if (qr) return sendJson(res, 200, { qr, connected: false });
    const stats = waProvider.getStats();
    return sendJson(res, 200, { qr: null, connected: stats.waConnected, phone: stats.waPhoneNumber, provider: stats.provider });
  }

  if (url.pathname === '/api/bot/chats' && req.method === 'GET') {
    return sendJson(res, 200, getChatList());
  }

  if (url.pathname.startsWith('/api/bot/chats/') && req.method === 'GET') {
    const jid = decodeURIComponent(url.pathname.split('/')[4] || '');
    if (!jid) return sendJson(res, 400, { error: 'Missing jid' });
    markRead(jid);
    return sendJson(res, 200, getMessages(jid, parseInt(url.searchParams.get('limit') || '50', 10)));
  }

  if (url.pathname === '/api/bot/send' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req));
    if (!body.jid || !body.text) return sendJson(res, 400, { error: 'Missing jid or text' });
    await waProvider.sendMessage(body.jid, body.text);
    const msg: StoredMessage = { id: `human_${Date.now()}`, jid: body.jid, from: 'human', text: body.text, timestamp: Date.now(), senderName: 'Operador' };
    pushMessage(msg);
    const ctx = getConversation(body.jid);
    ctx.state = ConversationState.HUMAN_TAKEOVER;
    ctx.humanTakeoverAt = Date.now();
    ctx.humanLastMessageAt = Date.now();
    setConversation(body.jid, ctx);
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/bot/release' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req));
    if (!body.jid) return sendJson(res, 400, { error: 'Missing jid' });
    const ctx = getConversation(body.jid);
    ctx.state = ConversationState.CHATTING;
    ctx.humanTakeoverAt = undefined;
    ctx.humanLastMessageAt = undefined;
    setConversation(body.jid, ctx);
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/bot/wa-disconnect' && req.method === 'POST') {
    await waProvider.disconnect();
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/bot/wa-reconnect' && req.method === 'POST') {
    await waProvider.restart();
    return sendJson(res, 200, { ok: true });
  }

  sendJson(res, 404, { error: 'Not found' });
}
