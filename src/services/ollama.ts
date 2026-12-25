import axios from 'axios';
import { config } from '../config/env';
import { getLogger } from './logger';
import { getAllFAQs } from '../knowledge/faq';
import { ChatMessage } from '../types';

const log = getLogger('ollama');

const MAX_HISTORY = 10;

const SYSTEM_PROMPT = `Eres el asistente virtual de la Cohorte de Trabajadores de la Salud (HWCS).

REGLAS:
- Responde SIEMPRE en español, con trato formal (usted).
- Sé breve, amable y directo. No uses listas numeradas para opciones.
- NO inventes información. Si no sabes algo, diga que no tiene esa información y sugiera amablemente que se comunique con el personal del proyecto.
- Puedes ayudar a agendar citas y a cancelarlas. Si el participante menciona que quiere hacerlo, dile que con gusto le ayuda y que el proceso comenzará enseguida.
- Para modificar una cita, el participante debe comunicarse directamente con el personal.
- Si el participante pide hablar con alguien del equipo, indícale que registrará su solicitud para que un miembro del personal se comunique con él/ella.

INFORMACIÓN DEL PROYECTO:
${getAllFAQs().map(f => `P: ${f.question}\nR: ${f.answer}`).join('\n\n')}

CAPACIDADES:
- Responder preguntas sobre el proyecto HWCS, instituciones afiliadas, estudios, horarios, folio, etc.
- Agendar citas (el participante debe identificarse con su folio o registrarse).
- Cancelar citas (el participante debe identificarse con su folio).
- Derivar a un agente humano cuando no puedas resolver la consulta.`;

let ollamaAvailable: boolean | null = null;

export async function checkOllamaHealth(): Promise<boolean> {
  try {
    await axios.get(`${config.ollama.url}/api/tags`, { timeout: 5000 });
    ollamaAvailable = true;
    return true;
  } catch {
    ollamaAvailable = false;
    return false;
  }
}

export async function chat(
  userMessage: string,
  history: ChatMessage[],
): Promise<string | null> {
  if (ollamaAvailable === false) return null;

  const trimmed = history.slice(-MAX_HISTORY);

  const messages = [
    { role: 'system' as const, content: SYSTEM_PROMPT },
    ...trimmed.map(m => ({ role: m.role as 'user' | 'assistant', content: m.content })),
    { role: 'user' as const, content: userMessage },
  ];

  try {
    const res = await axios.post(
      `${config.ollama.url}/api/chat`,
      {
        model: config.ollama.model,
        messages,
        stream: false,
        options: { temperature: 0.3, num_predict: 300 },
      },
      { timeout: 60_000 },
    );

    return res.data?.message?.content?.trim() || null;
  } catch (err) {
    log.warn({ err }, 'Ollama no disponible o error en la consulta');
    ollamaAvailable = false;
    return null;
  }
}

/** @deprecated use chat() with history */
export async function askOllama(userMessage: string): Promise<string | null> {
  return chat(userMessage, []);
}
