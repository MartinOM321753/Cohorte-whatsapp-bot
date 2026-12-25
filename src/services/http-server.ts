import http from 'http';
import { getStats, getQR } from './whatsapp';
import { getActiveConversationCount } from './conversation';
import { getLogger } from './logger';
import { config } from '../config/env';

const log = getLogger('http');

export function startHttpServer(): void {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${config.bot.port}`);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    switch (url.pathname) {
      case '/health': {
        const stats = getStats();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', waConnected: stats.waConnected }));
        return;
      }

      case '/api/bot/stats': {
        const stats = getStats();
        stats.activeConversations = getActiveConversationCount();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stats));
        return;
      }

      case '/api/bot/qr': {
        const qr = getQR();
        if (qr) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ qr, connected: false }));
        } else {
          const stats = getStats();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ qr: null, connected: stats.waConnected, phone: stats.waPhoneNumber }));
        }
        return;
      }

      default:
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    }
  });

  server.listen(config.bot.port, '0.0.0.0', () => {
    log.info({ port: config.bot.port }, 'Servidor HTTP del bot escuchando');
  });
}
