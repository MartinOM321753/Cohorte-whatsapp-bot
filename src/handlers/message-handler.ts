import { ConversationState, ConversationContext, NewParticipantData, StoredMessage } from '../types';
import { getConversation, setConversation, resetConversation } from '../services/conversation';
import { pushMessage, setSystemIdentity } from '../services/message-store';
import * as api from '../services/api-client';
import { findFAQAnswer } from '../knowledge/faq';
import { chat, classifyMessage, ClassifyResult } from '../services/ollama';
import { config } from '../config/env';
import { getLogger } from '../services/logger';

const log = getLogger('message-handler');

const HUMAN_TAKEOVER_TIMEOUT_MS = parseInt(process.env.HUMAN_TAKEOVER_TIMEOUT_MINUTES || '30', 10) * 60 * 1000;
const RESPONSE_DELAY_MS = parseInt(process.env.RESPONSE_DELAY_MS || '1500', 10);

type Reply = (text: string) => Promise<void>;

const YES = /^(s[ií]|si|confirmo|correcto|ok|adelante|dale|claro|por supuesto|afirmativo)$/i;
const NO = /^(no|corregir|cambiar|regresar|atrás|atras|volver)$/i;
const CANCEL_FLOW = /^(cancelar|cancelado|salir|menu|menú|inicio|empezar de nuevo|ya no|dejalo|déjalo|olvida|olvidalo|olvídalo|no importa)$/i;
const GREETING_RE = /^(hola|buenos d[ií]as|buenas tardes|buenas noches|hey|hi|qu[eé] tal|saludos)$/i;

const IN_FLOW_STATES = new Set([
  ConversationState.SCHEDULE_IDENTIFY,
  ConversationState.SCHEDULE_COLLECT_DATA,
  ConversationState.SCHEDULE_PICK_DATE,
  ConversationState.SCHEDULE_CONFIRM,
  ConversationState.CANCEL_IDENTIFY,
  ConversationState.CANCEL_LIST,
  ConversationState.CANCEL_CONFIRM,
]);

const GREETING =
  'Hola, soy el asistente virtual de la Cohorte de Trabajadores de la Salud.\n\n' +
  'Puedo ayudarle con informacion sobre el proyecto, agendar o cancelar citas, ' +
  'y ponerle en contacto con el equipo.\n\n' +
  '¿En que puedo ayudarle?';

function validateCURP(v: string): string | null {
  const curp = v.toUpperCase().trim();
  if (curp.length !== 18) return 'El CURP debe tener exactamente 18 caracteres.';
  // AAAA######HSSSSSCC — 4 letras, 6 digitos (fecha), H/M, 2 letras (estado), 3 consonantes, 1 digito/letra, 1 digito
  if (!/^[A-Z]{4}\d{6}[HM][A-Z]{2}[A-Z]{3}[A-Z0-9]\d$/.test(curp))
    return 'El formato del CURP no es valido. Verifique que tenga el formato correcto (ejemplo: GARC850101HDFRRL09).';
  // Validate the date part makes sense
  const yy = parseInt(curp.substring(4, 6));
  const mm = parseInt(curp.substring(6, 8));
  const dd = parseInt(curp.substring(8, 10));
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31)
    return 'La fecha dentro del CURP no es valida. Verifique sus datos.';
  // Validate state code
  const validStates = ['AS','BC','BS','CC','CL','CM','CS','CH','DF','DG','GT','GR','HG','JC','MC','MN','MS','NT','NL','OC','PL','QT','QR','SP','SL','SR','TC','TS','TL','VZ','YN','ZS','NE'];
  const state = curp.substring(11, 13);
  if (!validStates.includes(state))
    return 'La clave de estado en el CURP no es valida. Verifique sus datos.';
  return null;
}

function validateNSS(v: string): string | null {
  const nss = v.replace(/[\s-]/g, '');
  if (!/^\d{11}$/.test(nss)) return 'El NSS debe tener exactamente 11 digitos.';
  // Luhn check for NSS
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    let d = parseInt(nss[i]) * (i % 2 === 0 ? 1 : 2);
    if (d > 9) d -= 9;
    sum += d;
  }
  if (sum % 10 !== 0) return 'El numero de seguro social no parece ser valido. Verifique sus digitos.';
  return null;
}

const COLLECT_FIELDS: { field: keyof NewParticipantData; prompt: string; validate?: (v: string) => string | null }[] = [
  { field: 'institucion', prompt: '¿A que institucion de salud pertenece?\n\nPor ejemplo: IMSS, ISSSTE, SSA, UNAM, Hospital General, etc.' },
  { field: 'nss', prompt: '¿Cual es su Numero de Seguro Social (NSS)? (11 digitos)', validate: validateNSS },
  { field: 'nombre', prompt: '¿Cual es su nombre(s)?' },
  { field: 'apellidoPaterno', prompt: '¿Su apellido paterno?' },
  { field: 'apellidoMaterno', prompt: '¿Su apellido materno? (si no tiene, escriba "ninguno")' },
  { field: 'curp', prompt: '¿Su CURP? (18 caracteres)', validate: validateCURP },
  { field: 'fechaNacimiento', prompt: '¿Su fecha de nacimiento? (DD/MM/AAAA)', validate: v => /^\d{2}\/\d{2}\/\d{4}$/.test(v) ? null : 'Formato invalido. Use DD/MM/AAAA.' },
  { field: 'sexo', prompt: '¿Su sexo? (M o F)', validate: v => /^[MF]$/i.test(v) ? null : 'Escriba M (masculino) o F (femenino).' },
  { field: 'telefono', prompt: '¿Su numero de telefono? (10 digitos)', validate: v => /^\d{10}$/.test(v) ? null : 'El telefono debe tener exactamente 10 digitos.' },
  { field: 'email', prompt: '¿Su correo electronico?', validate: v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : 'El correo no tiene un formato valido.' },
];

type Intent = 'schedule' | 'cancel' | 'human' | 'register' | 'chat';

function detectIntent(msg: string): Intent {
  const n = msg.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  if (/\b(agendar|agenda|programar|reservar|sacar cita|quiero cita|necesito cita|hacer cita|hacerme cita|mi cita|nueva cita|quiero una cita|una cita|quiero.*cita|necesito.*cita)\b/.test(n))
    return 'schedule';

  if (/\b(cancelar mi cita|cancela mi cita|eliminar cita|quitar cita|no puedo ir|ya no voy|anular cita|deshacer cita|cancelar cita)\b/.test(n))
    return 'cancel';

  if (/\b(soy nuev[oa]|me quiero registrar|quiero registrarme|registrarme|no tengo folio|nuevo participante|quiero participar|inscribirme)\b/.test(n))
    return 'register';

  if (/\b(agente|humano|persona real|hablar con alguien|atencion personal|personal del proyecto|comunicarme con|hablar con una persona)\b/.test(n))
    return 'human';

  return 'chat';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pushHistory(ctx: ConversationContext, role: 'user' | 'assistant', content: string) {
  ctx.history.push({ role, content });
  if (ctx.history.length > 20) ctx.history = ctx.history.slice(-20);
}

async function sendReply(jid: string, ctx: ConversationContext, text: string, reply: Reply) {
  pushHistory(ctx, 'assistant', text);
  setConversation(jid, ctx);
  const botMsg: StoredMessage = { id: `bot_${Date.now()}`, jid, from: 'bot', text, timestamp: Date.now() };
  pushMessage(botMsg);
  await reply(text);
}

export async function handleMessage(jid: string, text: string, reply: Reply): Promise<void> {
  const msg = text.trim();
  if (!msg) return;

  const ctx = getConversation(jid);

  // Store incoming message for admin panel
  const stored: StoredMessage = { id: `usr_${Date.now()}`, jid, from: 'user', text: msg, timestamp: Date.now() };
  pushMessage(stored);

  // Check human takeover: if active and not expired, skip bot response
  if (ctx.state === ConversationState.HUMAN_TAKEOVER) {
    const elapsed = Date.now() - (ctx.humanLastMessageAt || 0);
    if (elapsed < HUMAN_TAKEOVER_TIMEOUT_MS) {
      pushHistory(ctx, 'user', msg);
      setConversation(jid, ctx);
      return; // Human is handling this chat
    }
    // Takeover expired — bot resumes
    ctx.state = ConversationState.CHATTING;
    ctx.humanTakeoverAt = undefined;
    ctx.humanLastMessageAt = undefined;
    setConversation(jid, ctx);
    await delay(RESPONSE_DELAY_MS);
    await sendReply(jid, ctx,
      'Hola de nuevo, soy el asistente virtual de la Cohorte de Trabajadores de la Salud. ' +
      '¿En qué puedo ayudarle?', reply);
    return;
  }

  pushHistory(ctx, 'user', msg);

  if (/^(salir|terminar|fin|adios|adiós|bye|chao)$/i.test(msg)) {
    resetConversation(jid);
    await delay(RESPONSE_DELAY_MS);
    await reply('¡Hasta luego! Si necesita algo mas, no dude en escribirme.');
    return;
  }

  // Natural response delay to avoid WhatsApp flagging
  await delay(RESPONSE_DELAY_MS);

  // Use Ollama to understand the message in context (non-blocking: falls back to regex if unavailable)
  const classification = await classifyMessage(msg, ctx.state, ctx.history);
  if (classification) {
    log.info({ intent: classification.intent, confidence: classification.confidence, state: ctx.state }, 'AI classification');
  }

  // Global escape: if user is stuck in a flow and says cancel/hello/etc, break out
  if (IN_FLOW_STATES.has(ctx.state)) {
    if (CANCEL_FLOW.test(msg)) {
      ctx.state = ConversationState.CHATTING;
      ctx.newParticipantData = undefined;
      ctx.collectField = undefined;
      ctx.pendingAppointment = undefined;
      ctx.appointmentsToCancel = undefined;
      ctx.selectedCancelIndex = undefined;
      setConversation(jid, ctx);
      await sendReply(jid, ctx, 'Entendido, he cancelado el proceso. ¿En que puedo ayudarle?', reply);
      return;
    }
    if (GREETING_RE.test(msg)) {
      ctx.state = ConversationState.CHATTING;
      ctx.newParticipantData = undefined;
      ctx.collectField = undefined;
      ctx.pendingAppointment = undefined;
      ctx.appointmentsToCancel = undefined;
      ctx.selectedCancelIndex = undefined;
      setConversation(jid, ctx);
      await sendReply(jid, ctx, GREETING, reply);
      return;
    }
    // If user changes topic entirely while in a flow, detect intent
    const escapeIntent = detectIntent(msg);
    if (escapeIntent === 'human') {
      ctx.state = ConversationState.CHATTING;
      ctx.newParticipantData = undefined;
      ctx.collectField = undefined;
      setConversation(jid, ctx);
      await handleChatting(jid, msg, ctx, reply, classification);
      return;
    }
  }

  // AI-driven escape from stuck states
  if (IN_FLOW_STATES.has(ctx.state) && classification) {
    if (classification.intent === 'cancel_flow') {
      ctx.state = ConversationState.CHATTING;
      ctx.newParticipantData = undefined;
      ctx.collectField = undefined;
      ctx.pendingAppointment = undefined;
      ctx.appointmentsToCancel = undefined;
      ctx.selectedCancelIndex = undefined;
      setConversation(jid, ctx);
      await sendReply(jid, ctx, 'Entendido, he cancelado el proceso. ¿En que puedo ayudarle?', reply);
      return;
    }
    if (classification.intent === 'greeting' && classification.confidence > 0.7) {
      ctx.state = ConversationState.CHATTING;
      ctx.newParticipantData = undefined;
      ctx.collectField = undefined;
      setConversation(jid, ctx);
      await sendReply(jid, ctx, GREETING, reply);
      return;
    }
    if (classification.intent === 'question' && classification.confidence > 0.8) {
      ctx.state = ConversationState.CHATTING;
      ctx.newParticipantData = undefined;
      ctx.collectField = undefined;
      setConversation(jid, ctx);
      await handleChatting(jid, msg, ctx, reply, classification);
      return;
    }
  }

  switch (ctx.state) {
    case ConversationState.IDLE:
      await handleIdle(jid, msg, ctx, reply, classification);
      return;

    case ConversationState.CHATTING:
      await handleChatting(jid, msg, ctx, reply, classification);
      return;

    case ConversationState.SCHEDULE_IDENTIFY:
      await handleScheduleIdentify(jid, msg, ctx, reply);
      return;

    case ConversationState.SCHEDULE_COLLECT_DATA:
      await handleCollectData(jid, msg, ctx, reply);
      return;

    case ConversationState.SCHEDULE_PICK_DATE:
      await handlePickDate(jid, msg, ctx, reply);
      return;

    case ConversationState.SCHEDULE_CONFIRM:
      await handleScheduleConfirm(jid, msg, ctx, reply);
      return;

    case ConversationState.CANCEL_IDENTIFY:
      await handleCancelIdentify(jid, msg, ctx, reply);
      return;

    case ConversationState.CANCEL_LIST:
      await handleCancelSelect(jid, msg, ctx, reply);
      return;

    case ConversationState.CANCEL_CONFIRM:
      await handleCancelConfirm(jid, msg, ctx, reply);
      return;

    default:
      ctx.state = ConversationState.CHATTING;
      await handleChatting(jid, msg, ctx, reply, classification);
  }
}

// ── First contact ──────────────────────────────────────────────────────

async function handleIdle(jid: string, msg: string, ctx: ConversationContext, reply: Reply, classification?: ClassifyResult | null) {
  ctx.state = ConversationState.CHATTING;

  const intent = detectIntent(msg);

  if (intent === 'schedule') {
    await sendReply(jid, ctx, GREETING, reply);
    ctx.state = ConversationState.SCHEDULE_IDENTIFY;
    setConversation(jid, ctx);
    await reply(
      'Con gusto le ayudo a agendar una cita.\n\n' +
      '¿Cuenta con su folio de participante? Es un numero de hasta 6 digitos.\n' +
      'Si es nuevo/a en el proyecto, digame *nuevo*.',
    );
    return;
  }

  if (intent === 'cancel') {
    await sendReply(jid, ctx, GREETING, reply);
    ctx.state = ConversationState.CANCEL_IDENTIFY;
    setConversation(jid, ctx);
    await reply('Con gusto le ayudo a cancelar su cita. Por favor, proporcione su folio de participante (formato COH-AA-NNNNN).');
    return;
  }

  if (intent === 'human') {
    await sendReply(
      jid, ctx,
      GREETING + '\n\n' +
      'He registrado su solicitud. Un miembro del equipo se comunicará con usted ' +
      'lo antes posible durante el horario de atención (lunes a viernes, 7:00-14:00).\n\n' +
      'Mientras tanto, ¿hay algo en lo que pueda ayudarle?',
      reply,
    );
    return;
  }

  // Generic greeting or question
  const isGreeting = /^(hola|buenos d[ií]as|buenas tardes|buenas noches|hey|hi|qu[eé] tal|saludos)$/i.test(msg);
  if (isGreeting) {
    await sendReply(jid, ctx, GREETING, reply);
    return;
  }

  // Multi-line message that starts with a greeting (e.g. "Hola\nQuiero info")
  // — greet, then answer the actual content
  const lines = msg.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length > 1 && GREETING_RE.test(lines[0])) {
    const substantive = lines.slice(1).join(' ');
    await sendReply(jid, ctx, GREETING, reply);
    if (substantive) await handleChat(jid, substantive, ctx, reply);
    return;
  }

  // Direct question on first message — greet and answer in one go
  await sendReply(jid, ctx, GREETING, reply);
  await handleChat(jid, msg, ctx, reply);
}



// ── Conversational state ───────────────────────────────────────────────

async function handleChatting(jid: string, msg: string, ctx: ConversationContext, reply: Reply, existingClassification?: ClassifyResult | null) {
  // Reuse classification from handleMessage if available, otherwise fall back to regex only
  const aiClassification = existingClassification !== undefined ? existingClassification : null;
  const aiIntent = aiClassification?.intent;
  const regexIntent = detectIntent(msg);

  // Merge: AI takes precedence if confident, else regex
  const mapAiIntent = (ai: string): Intent => {
    if (ai === 'schedule') return 'schedule';
    if (ai === 'cancel') return 'cancel';
    if (ai === 'human') return 'human';
    return 'chat';
  };
  const intent = (aiIntent && aiClassification && aiClassification.confidence > 0.6)
    ? mapAiIntent(aiIntent)
    : regexIntent;

  if (intent === 'register') {
    ctx.state = ConversationState.SCHEDULE_COLLECT_DATA;
    ctx.newParticipantData = {};
    ctx.collectField = COLLECT_FIELDS[0].field;
    setConversation(jid, ctx);
    await sendReply(
      jid, ctx,
      'Con gusto, vamos a registrar sus datos para el proyecto.\n\n' + COLLECT_FIELDS[0].prompt,
      reply,
    );
    return;
  }

  if (intent === 'schedule') {
    ctx.state = ConversationState.SCHEDULE_IDENTIFY;
    setConversation(jid, ctx);
    await sendReply(
      jid, ctx,
      'Con gusto le ayudo a agendar una cita.\n\n' +
      '¿Cuenta con su folio de participante? Es un numero de hasta 6 digitos.\n' +
      'Si es nuevo/a en el proyecto, digame *nuevo*.',
      reply,
    );
    return;
  }

  if (intent === 'cancel') {
    ctx.state = ConversationState.CANCEL_IDENTIFY;
    setConversation(jid, ctx);
    await sendReply(
      jid, ctx,
      'Con gusto le ayudo a cancelar su cita.\n\nPor favor, proporcioneme su folio (numero de hasta 6 digitos).',
      reply,
    );
    return;
  }

  if (intent === 'human') {
    await sendReply(
      jid, ctx,
      'He registrado su solicitud. Un miembro del equipo se comunicará con usted ' +
      'lo antes posible durante el horario de atención (lunes a viernes, 7:00-14:00).\n\n' +
      'Mientras tanto, ¿hay algo más en lo que pueda ayudarle?',
      reply,
    );
    return;
  }

  await handleChat(jid, msg, ctx, reply);
}

async function handleChat(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  // Ollama first — it understands context and gives natural answers
  const aiAnswer = await chat(msg, ctx.history);
  if (aiAnswer) {
    await sendReply(jid, ctx, aiAnswer, reply);
    return;
  }

  // FAQ as fallback when Ollama is unavailable
  const faqAnswer = findFAQAnswer(msg);
  if (faqAnswer) {
    await sendReply(jid, ctx, faqAnswer, reply);
    return;
  }

  await sendReply(
    jid, ctx,
    'Disculpe, no logre entender su consulta. Le puedo ayudar con:\n\n' +
    '- Informacion sobre el proyecto y los estudios\n' +
    '- Agendar o cancelar citas\n' +
    '- Ponerle en contacto con el equipo\n\n' +
    '¿En que puedo ayudarle?',
    reply,
  );
}

// ── Schedule: identify ─────────────────────────────────────────────────

async function handleScheduleIdentify(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  if (/^(nuevo|nueva|registr|no tengo folio|soy nuevo)/i.test(msg)) {
    ctx.state = ConversationState.SCHEDULE_COLLECT_DATA;
    ctx.newParticipantData = {};
    ctx.collectField = COLLECT_FIELDS[0].field;
    setConversation(jid, ctx);
    await sendReply(
      jid, ctx,
      'Perfecto, vamos a registrar sus datos para el proyecto.\n\n' + COLLECT_FIELDS[0].prompt,
      reply,
    );
    return;
  }

  // Folio is a 6-digit numeric code, padded with zeros (e.g. "86" -> "000086")
  const digits = msg.replace(/\D/g, '');
  let folio: string | null = null;
  if (digits.length >= 1 && digits.length <= 6) {
    folio = digits.padStart(6, '0');
  }

  const participant = folio ? await api.searchParticipantByFolio(folio) : null;

  if (!participant) {
    const alreadyTried = ctx.history.filter(h => h.role === 'assistant' && h.content.includes('No encontre')).length;
    if (alreadyTried >= 1) {
      await sendReply(
        jid, ctx,
        'No he podido encontrar ese folio. El folio es un numero de hasta 6 digitos (por ejemplo: 086002).\n\n' +
        'Si no cuenta con su folio, puede:\n' +
        '- Escribir *nuevo* para registrarse\n' +
        '- Escribir *cancelar* para volver al inicio\n' +
        '- Contactar al equipo para que le proporcionen su folio',
        reply,
      );
    } else {
      await sendReply(
        jid, ctx,
        'No encontre un participante con ese folio. El folio es un numero de hasta 6 digitos.\n\n' +
        'Verifique e intente de nuevo, o escriba *nuevo* si desea registrarse.',
        reply,
      );
    }
    return;
  }

  ctx.participantUuid = participant.uuid;
  ctx.participantFolio = participant.folio;
  ctx.participantName = `${participant.persona.nombre} ${participant.persona.apellidoPaterno}`;
  setSystemIdentity(jid, ctx.participantName, participant.folio);
  ctx.state = ConversationState.SCHEDULE_PICK_DATE;
  setConversation(jid, ctx);

  await sendReply(
    jid, ctx,
    `Participante identificado: *${ctx.participantName}* (${participant.folio})\n\n` +
    'Por favor, indique la fecha y hora deseada para su cita.\n' +
    'Formato: DD/MM/AAAA HH:MM\n' +
    'Ejemplo: 15/01/2027 09:00\n\n' +
    '_Horario disponible: lunes a viernes, 7:00 a 14:00_',
    reply,
  );
}

// ── Schedule: collect new participant data ──────────────────────────────

const FIELD_LABELS: Record<string, string> = {
  institucion: 'Institucion',
  nss: 'NSS',
  nombre: 'Nombre',
  apellidoPaterno: 'Apellido paterno',
  apellidoMaterno: 'Apellido materno',
  curp: 'CURP',
  fechaNacimiento: 'Fecha de nacimiento',
  sexo: 'Sexo',
  telefono: 'Telefono',
  email: 'Correo',
};

function buildDataSummary(data: Partial<NewParticipantData>): string {
  return '*Resumen de sus datos:*\n\n' +
    `1. Institucion: ${data.institucion || ''}\n` +
    `2. NSS: ${data.nss || ''}\n` +
    `3. Nombre: ${data.nombre || ''}\n` +
    `4. Apellido paterno: ${data.apellidoPaterno || ''}\n` +
    `5. Apellido materno: ${data.apellidoMaterno || '(ninguno)'}\n` +
    `6. CURP: ${data.curp || ''}\n` +
    `7. Fecha de nacimiento: ${data.fechaNacimiento || ''}\n` +
    `8. Sexo: ${data.sexo === 'M' ? 'Masculino' : data.sexo === 'F' ? 'Femenino' : ''}\n` +
    `9. Telefono: ${data.telefono || ''}\n` +
    `10. Correo: ${data.email || ''}`;
}

async function handleCollectData(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  // If we are in correction mode (collectField starts with 'correct_')
  if (ctx.collectField === 'correct_select') {
    const num = parseInt(msg);
    if (num >= 1 && num <= COLLECT_FIELDS.length) {
      const targetField = COLLECT_FIELDS[num - 1];
      ctx.collectField = targetField.field;
      setConversation(jid, ctx);
      await sendReply(jid, ctx, `Escriba el nuevo valor para *${FIELD_LABELS[targetField.field]}*:`, reply);
      return;
    }
    if (YES.test(msg) || /^(listo|todo bien|esta bien|correcto)$/i.test(msg)) {
      ctx.state = ConversationState.SCHEDULE_CONFIRM;
      ctx.collectField = undefined;
      setConversation(jid, ctx);
      await sendReply(jid, ctx,
        buildDataSummary(ctx.newParticipantData || {}) + '\n\n¿Los datos son correctos? (si / no)',
        reply);
      return;
    }
    await sendReply(jid, ctx, 'Escriba el numero del dato que desea corregir (1-10), o *listo* si ya estan bien.', reply);
    return;
  }

  const fieldIndex = COLLECT_FIELDS.findIndex(f => f.field === ctx.collectField);
  if (fieldIndex === -1) {
    ctx.state = ConversationState.CHATTING;
    setConversation(jid, ctx);
    await sendReply(jid, ctx, 'Ocurrio un error en el registro. ¿En que mas puedo ayudarle?', reply);
    return;
  }

  const fieldDef = COLLECT_FIELDS[fieldIndex];
  let value = msg.trim();

  // Detect mid-flow corrections
  if (/^(me equivoqu[eé]|error|esta mal|corregir|me confund[ií]|cambiar)/i.test(value)) {
    if (fieldIndex > 0) {
      // Go back one field
      ctx.collectField = COLLECT_FIELDS[fieldIndex - 1].field;
      setConversation(jid, ctx);
      await sendReply(jid, ctx,
        `Sin problema, volvamos al dato anterior.\n\n${COLLECT_FIELDS[fieldIndex - 1].prompt}`,
        reply);
      return;
    }
  }

  if (fieldDef.field === 'apellidoMaterno' && /^(ninguno|no|na|n\/a|no tengo)$/i.test(value)) value = '';
  if (fieldDef.field === 'curp') value = value.toUpperCase().trim();
  if (fieldDef.field === 'sexo') value = value.toUpperCase();
  if (fieldDef.field === 'nss') value = value.replace(/[\s-]/g, '');

  if (fieldDef.validate) {
    const error = fieldDef.validate(value);
    if (error) {
      await sendReply(jid, ctx, error, reply);
      return;
    }
  }

  ctx.newParticipantData = ctx.newParticipantData || {};
  (ctx.newParticipantData as any)[fieldDef.field] = value;

  const nextIndex = fieldIndex + 1;
  if (nextIndex < COLLECT_FIELDS.length) {
    ctx.collectField = COLLECT_FIELDS[nextIndex].field;
    setConversation(jid, ctx);
    await sendReply(jid, ctx, COLLECT_FIELDS[nextIndex].prompt, reply);
    return;
  }

  const data = ctx.newParticipantData as NewParticipantData;
  ctx.state = ConversationState.SCHEDULE_CONFIRM;
  setConversation(jid, ctx);

  await sendReply(
    jid, ctx,
    buildDataSummary(data) + '\n\n¿Los datos son correctos? (si / no)',
    reply,
  );
}

// ── Schedule: pick date ────────────────────────────────────────────────

async function handlePickDate(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  const match = msg.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})$/);
  if (!match) {
    await sendReply(jid, ctx, 'No reconocí la fecha. Use el formato DD/MM/AAAA HH:MM (ejemplo: 15/01/2027 09:00).', reply);
    return;
  }

  const [, dd, mm, yyyy, hh, mi] = match;
  const dateStr = `${yyyy}-${mm}-${dd}T${hh}:${mi}`;

  const date = new Date(`${dateStr}:00`);
  if (isNaN(date.getTime())) {
    await sendReply(jid, ctx, 'La fecha no es válida. Verifique e intente de nuevo.', reply);
    return;
  }

  const day = date.getDay();
  const hour = parseInt(hh);
  if (day === 0 || day === 6) {
    await sendReply(jid, ctx, 'Las citas solo se programan de lunes a viernes. Por favor elija otro día.', reply);
    return;
  }
  if (hour < 7 || hour >= 14) {
    await sendReply(jid, ctx, 'El horario de atención es de 7:00 a 14:00. Por favor elija otro horario.', reply);
    return;
  }

  ctx.pendingAppointment = {
    pacienteUuid: ctx.participantUuid!,
    startAtLocal: dateStr,
    motivo: 'Toma de estudios',
  };
  ctx.state = ConversationState.SCHEDULE_CONFIRM;
  setConversation(jid, ctx);

  await sendReply(
    jid, ctx,
    `📅 *Confirmar cita:*\n\n` +
    `• Participante: ${ctx.participantName} (${ctx.participantFolio})\n` +
    `• Fecha: ${dd}/${mm}/${yyyy}\n` +
    `• Hora: ${hh}:${mi}\n` +
    `• Motivo: Toma de estudios\n\n` +
    '¿Confirma la cita? (sí / no)',
    reply,
  );
}

// ── Schedule: confirm ──────────────────────────────────────────────────

async function handleScheduleConfirm(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  if (NO.test(msg)) {
    if (ctx.pendingAppointment) {
      ctx.state = ConversationState.SCHEDULE_PICK_DATE;
      setConversation(jid, ctx);
      await sendReply(jid, ctx, 'Entendido. Indique la nueva fecha y hora (DD/MM/AAAA HH:MM).', reply);
    } else {
      // Instead of restarting, let them pick which field to correct
      ctx.state = ConversationState.SCHEDULE_COLLECT_DATA;
      ctx.collectField = 'correct_select' as any;
      setConversation(jid, ctx);
      await sendReply(jid, ctx,
        buildDataSummary(ctx.newParticipantData || {}) +
        '\n\nEscriba el *numero* del dato que desea corregir (1-10):',
        reply);
    }
    return;
  }

  if (!YES.test(msg)) {
    await sendReply(jid, ctx, 'Escriba *si* para confirmar o *no* para corregir.', reply);
    return;
  }

  if (ctx.pendingAppointment) {
    const botUuid = await api.getBotUserUuid();
    const result = await api.createAppointment({
      pacienteUuid: ctx.pendingAppointment.pacienteUuid,
      startAtLocal: ctx.pendingAppointment.startAtLocal,
      timezone: config.bot.timezone,
      motivo: ctx.pendingAppointment.motivo,
      usuarioAgendaUuid: botUuid,
    });

    if (result) {
      await sendReply(
        jid, ctx,
        '✅ *Cita agendada exitosamente.*\n\n' +
        'Recuerde presentarse en ayunas el día de su cita. ' +
        'Si necesita cancelar, puede hacerlo desde este mismo chat.\n\n' +
        '¿Hay algo más en lo que pueda ayudarle?',
        reply,
      );
    } else {
      await sendReply(
        jid, ctx,
        '❌ No fue posible agendar la cita. Es posible que el horario ya no esté disponible. ' +
        '¿Desea intentar con otra fecha u horario?',
        reply,
      );
    }
    ctx.state = ConversationState.CHATTING;
    ctx.pendingAppointment = undefined;
    setConversation(jid, ctx);
    return;
  }

  // New participant data confirmed
  await sendReply(
    jid, ctx,
    '✅ *Datos registrados correctamente.*\n\n' +
    'Un miembro del equipo completará su registro y le asignará un folio. ' +
    'Se le notificará cuando pueda agendar su cita.\n\n' +
    '¿Hay algo más en lo que pueda ayudarle?',
    reply,
  );
  ctx.state = ConversationState.CHATTING;
  ctx.newParticipantData = undefined;
  ctx.collectField = undefined;
  setConversation(jid, ctx);
}

// ── Cancel: identify ───────────────────────────────────────────────────

async function handleCancelIdentify(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  const digits = msg.replace(/\D/g, '');
  let folio: string | null = null;
  if (digits.length >= 1 && digits.length <= 6) {
    folio = digits.padStart(6, '0');
  }

  const participant = folio ? await api.searchParticipantByFolio(folio) : null;
  if (!participant) {
    await sendReply(jid, ctx,
      'No encontre un participante con ese folio. El folio es un numero de hasta 6 digitos.\n' +
      'Verifique e intente de nuevo, o escriba *cancelar* para volver al inicio.',
      reply);
    return;
  }

  ctx.participantUuid = participant.uuid;
  ctx.participantFolio = participant.folio;
  ctx.participantName = `${participant.persona.nombre} ${participant.persona.apellidoPaterno}`;
  setSystemIdentity(jid, ctx.participantName, participant.folio);

  const appointments = await api.getAppointmentsByParticipant(participant.uuid);
  const active = appointments.filter(a => a.estado === 'PROGRAMADA' || a.estado === 'CONFIRMADA');

  if (active.length === 0) {
    ctx.state = ConversationState.CHATTING;
    setConversation(jid, ctx);
    await sendReply(
      jid, ctx,
      `Participante: *${ctx.participantName}* (${participant.folio})\n\n` +
      'No tiene citas activas que se puedan cancelar.\n\n' +
      '¿Hay algo más en lo que pueda ayudarle?',
      reply,
    );
    return;
  }

  ctx.appointmentsToCancel = active.map(a => ({
    uuid: a.uuid,
    fecha: a.fechaInicio || a.fecha || '',
    estado: a.estado,
    motivo: a.motivo || 'Toma de estudios',
  }));
  ctx.state = ConversationState.CANCEL_LIST;
  setConversation(jid, ctx);

  let list = `Participante: *${ctx.participantName}* (${participant.folio})\n\nSus citas activas:\n\n`;
  active.forEach((a, i) => {
    list += `${i + 1}. ${a.fechaInicio || a.fecha || 'Sin fecha'} — ${a.estado}\n`;
  });
  list += '\n¿Cuál desea cancelar? Escriba el número.';

  await sendReply(jid, ctx, list, reply);
}

// ── Cancel: select ─────────────────────────────────────────────────────

async function handleCancelSelect(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  const index = parseInt(msg) - 1;
  if (isNaN(index) || !ctx.appointmentsToCancel || index < 0 || index >= ctx.appointmentsToCancel.length) {
    await sendReply(jid, ctx, `Escriba un número del 1 al ${ctx.appointmentsToCancel?.length || 1}.`, reply);
    return;
  }

  ctx.selectedCancelIndex = index;
  ctx.state = ConversationState.CANCEL_CONFIRM;
  setConversation(jid, ctx);

  const appt = ctx.appointmentsToCancel[index];
  await sendReply(
    jid, ctx,
    `⚠️ *¿Confirma que desea cancelar esta cita?*\n\n` +
    `• Fecha: ${appt.fecha}\n` +
    `• Estado: ${appt.estado}\n\n` +
    'Escriba *sí* para confirmar o *no* para regresar.',
    reply,
  );
}

// ── Cancel: confirm ────────────────────────────────────────────────────

async function handleCancelConfirm(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  if (NO.test(msg)) {
    ctx.state = ConversationState.CANCEL_LIST;
    setConversation(jid, ctx);
    await sendReply(jid, ctx, 'Entendido. ¿Desea seleccionar otra cita o puedo ayudarle con algo más?', reply);
    return;
  }

  if (!YES.test(msg)) {
    await sendReply(jid, ctx, 'Escriba *sí* para confirmar la cancelación o *no* para regresar.', reply);
    return;
  }

  const appt = ctx.appointmentsToCancel?.[ctx.selectedCancelIndex!];
  if (!appt) {
    ctx.state = ConversationState.CHATTING;
    setConversation(jid, ctx);
    await sendReply(jid, ctx, 'Ocurrió un error. ¿En qué más puedo ayudarle?', reply);
    return;
  }

  const success = await api.cancelAppointment(appt.uuid);
  ctx.state = ConversationState.CHATTING;
  ctx.appointmentsToCancel = undefined;
  ctx.selectedCancelIndex = undefined;
  setConversation(jid, ctx);

  if (success) {
    await sendReply(
      jid, ctx,
      '✅ *Cita cancelada exitosamente.*\n\n' +
      'Si desea reagendar, solo dígamelo.\n\n' +
      '¿Hay algo más en lo que pueda ayudarle?',
      reply,
    );
  } else {
    await sendReply(
      jid, ctx,
      '❌ No fue posible cancelar la cita. Le sugiero comunicarse con el equipo para asistencia.\n\n' +
      '¿Puedo ayudarle con algo más?',
      reply,
    );
  }
}
