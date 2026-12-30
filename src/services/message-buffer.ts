import { getLogger } from './logger';

const log = getLogger('message-buffer');

interface BufferEntry {
  texts: string[];
  timer: ReturnType<typeof setTimeout>;
}

const buffers = new Map<string, BufferEntry>();

const BUFFER_DELAY_MS = parseInt(process.env.MESSAGE_BUFFER_MS || '8000', 10);

export function bufferMessage(
  jid: string,
  text: string,
  onFlush: (jid: string, combined: string) => void,
): void {
  const existing = buffers.get(jid);

  if (existing) {
    clearTimeout(existing.timer);
    existing.texts.push(text);
    existing.timer = setTimeout(() => flush(jid, onFlush), BUFFER_DELAY_MS);
    log.debug({ jid, count: existing.texts.length }, 'Message buffered');
    return;
  }

  const entry: BufferEntry = {
    texts: [text],
    timer: setTimeout(() => flush(jid, onFlush), BUFFER_DELAY_MS),
  };
  buffers.set(jid, entry);
  log.debug({ jid }, 'Buffer started');
}

function flush(jid: string, onFlush: (jid: string, combined: string) => void): void {
  const entry = buffers.get(jid);
  if (!entry) return;

  buffers.delete(jid);
  const combined = entry.texts.join('\n').trim();
  if (combined) {
    log.debug({ jid, parts: entry.texts.length }, 'Buffer flushed');
    onFlush(jid, combined);
  }
}

export function cancelBuffer(jid: string): void {
  const entry = buffers.get(jid);
  if (entry) {
    clearTimeout(entry.timer);
    buffers.delete(jid);
  }
}
