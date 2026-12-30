import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { getLogger } from './logger';

const log = getLogger('whisper');

const WHISPER_URL = process.env.WHISPER_URL || 'http://whisper:9000';
const TEMP_DIR = process.env.WHISPER_TEMP_DIR || '/tmp/whisper-audio';

export async function checkWhisperHealth(): Promise<boolean> {
  try {
    await axios.get(`${WHISPER_URL}/health`, { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function transcribeAudio(audioBuffer: Buffer, mimeType: string): Promise<string | null> {
  try {
    if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

    const ext = mimeType.includes('ogg') ? 'ogg' : mimeType.includes('mp4') ? 'mp4' : 'wav';
    const tempFile = path.join(TEMP_DIR, `audio_${Date.now()}.${ext}`);
    fs.writeFileSync(tempFile, audioBuffer);

    const FormData = (await import('form-data')).default;
    const form = new FormData();
    form.append('audio_file', fs.createReadStream(tempFile), { filename: `audio.${ext}`, contentType: mimeType });

    const res = await axios.post(`${WHISPER_URL}/asr`, form, {
      headers: form.getHeaders(),
      timeout: 60_000,
      params: {
        output: 'json',
        language: 'es',
        encode: 'true',
        task: 'transcribe',
      },
    });

    try { fs.unlinkSync(tempFile); } catch {}

    const text = res.data?.text || res.data;
    if (typeof text === 'string' && text.trim()) {
      log.info({ length: text.length }, 'Audio transcribed');
      return text.trim();
    }
    return null;
  } catch (err) {
    log.error({ err }, 'Whisper transcription failed');
    return null;
  }
}
