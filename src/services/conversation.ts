import { ConversationContext, ConversationState } from '../types';
import { config } from '../config/env';
import { getLogger } from './logger';

const logger = getLogger('conversation');
import fs from 'fs';
import path from 'path';

const conversations = new Map<string, ConversationContext>();
const storeDir = config.bot.conversationsDir;

function ensureStoreDir(): void {
  if (!fs.existsSync(storeDir)) {
    fs.mkdirSync(storeDir, { recursive: true });
  }
}

function filePath(jid: string): string {
  const safe = jid.replace(/[^a-zA-Z0-9@._-]/g, '_');
  return path.join(storeDir, `${safe}.json`);
}

function saveToDisk(jid: string, ctx: ConversationContext): void {
  try {
    fs.writeFileSync(filePath(jid), JSON.stringify(ctx), 'utf-8');
  } catch (err) {
    logger.error({ err, jid }, 'Failed to save conversation to disk');
  }
}

function loadFromDisk(jid: string): ConversationContext | null {
  try {
    const fp = filePath(jid);
    if (!fs.existsSync(fp)) return null;
    const raw = fs.readFileSync(fp, 'utf-8');
    return JSON.parse(raw) as ConversationContext;
  } catch (err) {
    logger.error({ err, jid }, 'Failed to load conversation from disk');
    return null;
  }
}

function deleteFromDisk(jid: string): void {
  try {
    const fp = filePath(jid);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch (err) {
    logger.error({ err, jid }, 'Failed to delete conversation from disk');
  }
}

ensureStoreDir();

export function getConversation(jid: string): ConversationContext {
  let ctx = conversations.get(jid);

  if (!ctx) {
    ctx = loadFromDisk(jid) ?? undefined;
    if (ctx) conversations.set(jid, ctx);
  }

  if (!ctx || isExpired(ctx)) {
    ctx = { state: ConversationState.IDLE, lastActivity: Date.now(), history: [] };
    conversations.set(jid, ctx);
    saveToDisk(jid, ctx);
  }

  ctx.lastActivity = Date.now();
  return ctx;
}

export function setConversation(jid: string, ctx: ConversationContext): void {
  ctx.lastActivity = Date.now();
  conversations.set(jid, ctx);
  saveToDisk(jid, ctx);
}

export function resetConversation(jid: string): void {
  conversations.delete(jid);
  deleteFromDisk(jid);
}

export function getActiveConversationCount(): number {
  purgeExpired();
  return conversations.size;
}

function isExpired(ctx: ConversationContext): boolean {
  return Date.now() - ctx.lastActivity > config.bot.conversationTimeoutMinutes * 60 * 1000;
}

function purgeExpired(): void {
  for (const [jid, ctx] of conversations) {
    if (isExpired(ctx)) {
      conversations.delete(jid);
      deleteFromDisk(jid);
    }
  }
}

export function restoreFromDisk(): number {
  ensureStoreDir();
  let count = 0;
  try {
    const files = fs.readdirSync(storeDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
      const jid = file.replace('.json', '');
      const ctx = loadFromDisk(jid);
      if (ctx && !isExpired(ctx)) {
        conversations.set(jid, ctx);
        count++;
      } else {
        deleteFromDisk(jid);
      }
    }
  } catch (err) {
    logger.error({ err }, 'Failed to restore conversations from disk');
  }
  return count;
}

setInterval(purgeExpired, 60_000);
