import { StoredMessage, ChatSummary, ConversationState } from '../types';
import { getConversation } from './conversation';
import { getLogger } from './logger';
import fs from 'fs';
import path from 'path';

const log = getLogger('message-store');

const MAX_MESSAGES_PER_CHAT = 200;

const chats = new Map<string, StoredMessage[]>();
const contactNames = new Map<string, string>();
const systemNames = new Map<string, string>();
const folios = new Map<string, string>();
const unreadCounts = new Map<string, number>();

const storeDir = process.env.MESSAGES_STORE_DIR || './messages_store';

function ensureDir(): void {
  if (!fs.existsSync(storeDir)) fs.mkdirSync(storeDir, { recursive: true });
}

function filePath(jid: string): string {
  return path.join(storeDir, `${jid.replace(/[^a-zA-Z0-9@._-]/g, '_')}.json`);
}

ensureDir();

export function pushMessage(msg: StoredMessage): void {
  let list = chats.get(msg.jid);
  if (!list) {
    list = loadFromDisk(msg.jid) || [];
    chats.set(msg.jid, list);
  }
  list.push(msg);
  if (list.length > MAX_MESSAGES_PER_CHAT) list.splice(0, list.length - MAX_MESSAGES_PER_CHAT);

  if (msg.from === 'user') {
    unreadCounts.set(msg.jid, (unreadCounts.get(msg.jid) || 0) + 1);
  }

  if (msg.senderName && msg.from === 'user') {
    contactNames.set(msg.jid, msg.senderName);
  }

  saveToDisk(msg.jid, list);
}

export function getMessages(jid: string, limit = 50): StoredMessage[] {
  let list = chats.get(jid);
  if (!list) {
    list = loadFromDisk(jid) || [];
    if (list.length > 0) chats.set(jid, list);
  }
  return list.slice(-limit);
}

export function getChatList(): ChatSummary[] {
  restoreAllFromDisk();

  const summaries: ChatSummary[] = [];
  for (const [jid, messages] of chats) {
    if (messages.length === 0) continue;
    const last = messages[messages.length - 1];
    const ctx = getConversation(jid);
    summaries.push({
      jid,
      phone: jidToPhone(jid),
      name: contactNames.get(jid) || jid.split('@')[0],
      systemName: systemNames.get(jid),
      folio: folios.get(jid),
      lastMessage: last.text.substring(0, 100),
      lastTimestamp: last.timestamp,
      unread: unreadCounts.get(jid) || 0,
      state: ctx.state,
    });
  }

  summaries.sort((a, b) => b.lastTimestamp - a.lastTimestamp);
  return summaries;
}

export function markRead(jid: string): void {
  unreadCounts.set(jid, 0);
}

export function setContactName(jid: string, name: string): void {
  contactNames.set(jid, name);
}

export function setSystemIdentity(jid: string, name: string, folio: string): void {
  systemNames.set(jid, name);
  folios.set(jid, folio);
}

function jidToPhone(jid: string): string {
  const raw = jid.split('@')[0].replace(/[^0-9]/g, '');
  if (raw.length >= 10) {
    const national = raw.length > 10 ? raw.slice(-10) : raw;
    const country = raw.length > 10 ? raw.slice(0, raw.length - 10) : '';
    return country ? `+${country} ${national}` : national;
  }
  return raw;
}

function saveToDisk(jid: string, messages: StoredMessage[]): void {
  try {
    fs.writeFileSync(filePath(jid), JSON.stringify(messages), 'utf-8');
  } catch (err) {
    log.error({ err, jid }, 'Failed to save messages');
  }
}

function loadFromDisk(jid: string): StoredMessage[] | null {
  try {
    const fp = filePath(jid);
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, 'utf-8'));
  } catch (err) {
    log.error({ err, jid }, 'Failed to load messages');
    return null;
  }
}

let restored = false;
function restoreAllFromDisk(): void {
  if (restored) return;
  restored = true;
  ensureDir();
  try {
    const files = fs.readdirSync(storeDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
      const jid = file.replace('.json', '');
      if (chats.has(jid)) continue;
      const msgs = loadFromDisk(jid);
      if (msgs && msgs.length > 0) chats.set(jid, msgs);
    }
  } catch (err) {
    log.error({ err }, 'Failed to restore messages');
  }
}
