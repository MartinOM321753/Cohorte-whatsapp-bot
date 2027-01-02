import { getLogger } from './logger';

const log = getLogger('message-buffer');

interface BufferEntry {
  texts: string[];
  timer: ReturnType<typeof setTimeout>;
  pendingAudio: number;
  onFlush: (jid: string, combined: string) => void;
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
    existing.onFlush = onFlush;
    if (existing.pendingAudio <= 0) {
      existing.timer = setTimeout(() => flush(jid), BUFFER_DELAY_MS);
    }
    log.debug({ jid, count: existing.texts.length, pendingAudio: existing.pendingAudio }, 'Message buffered');
    return;
  }

  const entry: BufferEntry = {
    texts: [text],
    timer: setTimeout(() => flush(jid), BUFFER_DELAY_MS),
    pendingAudio: 0,
    onFlush,
  };
  buffers.set(jid, entry);
  log.debug({ jid }, 'Buffer started');
}

/** Call BEFORE starting audio transcription to hold the buffer open. */
export function holdForAudio(jid: string, onFlush: (jid: string, combined: string) => void): void {
  const existing = buffers.get(jid);
  if (existing) {
    clearTimeout(existing.timer);
    existing.pendingAudio++;
    log.debug({ jid, pendingAudio: existing.pendingAudio }, 'Buffer held for audio');
  } else {
    const entry: BufferEntry = {
      texts: [],
      timer: null as any,
      pendingAudio: 1,
      onFlush,
    };
    buffers.set(jid, entry);
    log.debug({ jid }, 'Buffer created for pending audio');
  }
}

/** Call AFTER audio transcription finishes (success or failure). */
export function releaseAudio(jid: string, transcript: string | null): void {
  const existing = buffers.get(jid);
  if (!existing) {
    if (transcript) {
      log.warn({ jid }, 'releaseAudio but no buffer — creating fresh');
      bufferMessage(jid, transcript, () => {});
    }
    return;
  }

  existing.pendingAudio = Math.max(0, existing.pendingAudio - 1);
  if (transcript) existing.texts.push(transcript);

  if (existing.pendingAudio <= 0) {
    existing.timer = setTimeout(() => flush(jid), BUFFER_DELAY_MS);
    log.debug({ jid, pendingAudio: 0 }, 'Audio done, buffer timer restarted');
  }
}

function flush(jid: string): void {
  const entry = buffers.get(jid);
  if (!entry) return;
  if (entry.pendingAudio > 0) return;

  buffers.delete(jid);
  const combined = entry.texts.join('\n').trim();
  if (combined) {
    log.debug({ jid, parts: entry.texts.length }, 'Buffer flushed');
    entry.onFlush(jid, combined);
  }
}

export function cancelBuffer(jid: string): void {
  const entry = buffers.get(jid);
  if (entry) {
    clearTimeout(entry.timer);
    buffers.delete(jid);
  }
}
