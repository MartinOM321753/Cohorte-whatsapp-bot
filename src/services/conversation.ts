import { ConversationContext, ConversationState } from '../types';
import { config } from '../config/env';

const conversations = new Map<string, ConversationContext>();

export function getConversation(jid: string): ConversationContext {
  let ctx = conversations.get(jid);
  if (!ctx || isExpired(ctx)) {
    ctx = { state: ConversationState.IDLE, lastActivity: Date.now(), history: [] };
    conversations.set(jid, ctx);
  }
  ctx.lastActivity = Date.now();
  return ctx;
}

export function setConversation(jid: string, ctx: ConversationContext): void {
  ctx.lastActivity = Date.now();
  conversations.set(jid, ctx);
}

export function resetConversation(jid: string): void {
  conversations.delete(jid);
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
    if (isExpired(ctx)) conversations.delete(jid);
  }
}

setInterval(purgeExpired, 60_000);
