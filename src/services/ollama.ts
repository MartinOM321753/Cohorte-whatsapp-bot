import axios from 'axios';
import { config } from '../config/env';
import { getLogger } from './logger';
import { getAllFAQs } from '../knowledge/faq';
import { ChatMessage } from '../types';

const log = getLogger('ollama');

const MAX_HISTORY = 10;

const SYSTEM_PROMPT = `Eres el asistente virtual de la Cohorte de Trabajadores de la Salud (HWCS), un proyecto de investigacion medica en Mexico.

PERSONALIDAD:
- Hablas en espanol con trato formal (usted), pero de forma natural y calida, como una persona real.
- Eres paciente, empatico y no robotico. No uses listas numeradas para opciones.
- Responde de forma breve y conversacional. Una o dos oraciones bastan para la mayoria de respuestas.
- Si el participante se frustra o confunde, reconocelo y ofrece ayuda de forma empática.

REGLAS:
- NO inventes informacion. Si no sabes algo, dilo honestamente y sugiere contactar al personal.
- Puedes ayudar a agendar y cancelar citas. Si alguien lo menciona, dile que con gusto le ayudas.
- Para MODIFICAR una cita existente, debe comunicarse con el personal directamente.
- Si piden hablar con alguien, indica que registraras la solicitud.
- El folio de participante es un numero de hasta 6 digitos (ejemplo: 086002).
- Cuando el participante da su folio, simplemente repitelo y di que lo vas a buscar.
- Si alguien te da un dato que no entiendes en el contexto actual, pregunta amablemente que quiere hacer con el.

INFORMACION DEL PROYECTO:
${getAllFAQs().map(f => `P: ${f.question}\nR: ${f.answer}`).join('\n\n')}

CAPACIDADES:
- Responder preguntas sobre el proyecto, instituciones, estudios, horarios, folio, etc.
- Agendar citas (identificandose con folio o registrandose si es nuevo).
- Cancelar citas (identificandose con folio).
- Derivar a un agente humano cuando no puedas resolver la consulta.`;

export interface ClassifyResult {
  intent: 'schedule' | 'cancel' | 'human' | 'greeting' | 'farewell' | 'question' | 'provide_folio' | 'provide_data' | 'confirm_yes' | 'confirm_no' | 'correction' | 'cancel_flow' | 'other';
  folio?: string;
  extractedData?: Record<string, string>;
  confidence: number;
}

const CLASSIFY_PROMPT = `Analiza el mensaje del usuario y clasifica su intencion. El usuario esta en un chat de WhatsApp con el asistente de la Cohorte de Trabajadores de la Salud.

Estado actual de la conversacion: {STATE}

Responde SOLO con un JSON valido (sin markdown, sin explicacion) con esta estructura:
{
  "intent": "schedule|cancel|human|greeting|farewell|question|provide_folio|provide_data|confirm_yes|confirm_no|correction|cancel_flow|other",
  "folio": "si el usuario proporciona un numero que parece folio (hasta 6 digitos), ponlo aqui padded a 6 digitos",
  "extractedData": {},
  "confidence": 0.0 a 1.0
}

Intenciones:
- "schedule": quiere agendar una cita
- "cancel": quiere cancelar una cita
- "human": quiere hablar con una persona real
- "greeting": saludo (hola, buenos dias, etc)
- "farewell": despedida (adios, bye, etc)
- "question": pregunta sobre el proyecto o informacion general
- "provide_folio": esta dando su folio (un numero)
- "provide_data": esta proporcionando datos personales (nombre, curp, etc)
- "confirm_yes": confirma algo (si, correcto, ok, dale)
- "confirm_no": niega o quiere corregir (no, esta mal, me equivoque)
- "correction": quiere corregir un dato especifico ("mi apellido es X", "me equivoque en el nombre")
- "cancel_flow": quiere cancelar el proceso actual y volver al inicio
- "other": no encaja en ninguna

Si el usuario dice algo como "mi folio es 86" o "086002" o "es el 86002", la intencion es "provide_folio" y el folio es el numero padded a 6 digitos.
Si dice "me equivoque, mi apellido es Garcia", la intencion es "correction" y extractedData: {"apellidoPaterno": "Garcia"}.
Si dice "cancelar", "dejalo", "ya no", la intencion es "cancel_flow".`;

let ollamaAvailableUntil = 0; // 0 = unknown, >0 = available until, -1 = check needed
const COOLDOWN_MS = 30_000; // After an error, skip Ollama for 30s instead of forever

function isOllamaAvailable(): boolean {
  if (ollamaAvailableUntil === 0) return true; // unknown = try
  if (ollamaAvailableUntil === -1) return false;
  if (Date.now() > ollamaAvailableUntil) return true; // cooldown expired
  return false;
}

function markOllamaDown(): void {
  ollamaAvailableUntil = Date.now() + COOLDOWN_MS;
}

function markOllamaUp(): void {
  ollamaAvailableUntil = 0;
}

export async function checkOllamaHealth(): Promise<boolean> {
  try {
    await axios.get(`${config.ollama.url}/api/tags`, { timeout: 5000 });
    markOllamaUp();
    return true;
  } catch {
    markOllamaDown();
    return false;
  }
}

export async function classifyMessage(
  userMessage: string,
  conversationState: string,
  history: ChatMessage[],
): Promise<ClassifyResult | null> {
  if (!isOllamaAvailable()) return null;

  const systemPrompt = CLASSIFY_PROMPT.replace('{STATE}', conversationState);
  const trimmed = history.slice(-6);

  const messages = [
    { role: 'system' as const, content: systemPrompt },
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
        format: 'json',
        options: { temperature: 0.1, num_predict: 200 },
      },
      { timeout: 30_000 },
    );

    markOllamaUp();
    const raw = res.data?.message?.content?.trim();
    if (!raw) return null;

    const parsed = JSON.parse(raw);
    return {
      intent: parsed.intent || 'other',
      folio: parsed.folio || undefined,
      extractedData: parsed.extractedData || undefined,
      confidence: parsed.confidence || 0.5,
    };
  } catch (err) {
    log.warn({ err }, 'Error clasificando mensaje con Ollama');
    markOllamaDown();
    return null;
  }
}

export async function chat(
  userMessage: string,
  history: ChatMessage[],
): Promise<string | null> {
  if (!isOllamaAvailable()) return null;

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
        options: { temperature: 0.4, num_predict: 400 },
      },
      { timeout: 60_000 },
    );

    markOllamaUp();
    return res.data?.message?.content?.trim() || null;
  } catch (err) {
    log.warn({ err }, 'Ollama no disponible o error en la consulta');
    markOllamaDown();
    return null;
  }
}
