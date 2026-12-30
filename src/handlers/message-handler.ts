import { ConversationState, ConversationContext, NewParticipantData, StoredMessage } from '../types';
import { getConversation, setConversation, resetConversation } from '../services/conversation';
import { pushMessage } from '../services/message-store';
import * as api from '../services/api-client';
import { findFAQAnswer } from '../knowledge/faq';
import { chat } from '../services/ollama';
import { config } from '../config/env';
import { getLogger } from '../services/logger';

const log = getLogger('message-handler');

const HUMAN_TAKEOVER_TIMEOUT_MS = parseInt(process.env.HUMAN_TAKEOVER_TIMEOUT_MINUTES || '30', 10) * 60 * 1000;
const RESPONSE_DELAY_MS = parseInt(process.env.RESPONSE_DELAY_MS || '1500', 10);

type Reply = (text: string) => Promise<void>;

const YES = /^(s[ií]|si|confirmo|correcto|ok|adelante|dale|claro|por supuesto|afirmativo)$/i;
const NO = /^(no|corregir|cambiar|cancelar|regresar|atrás|atras|volver)$/i;

const GREETING =
  '¡Hola! Soy el asistente virtual de la Cohorte de Trabajadores de la Salud. 🏥\n\n' +
  'Puedo ayudarle con información sobre el proyecto, agendar o cancelar citas, ' +
  'y ponerle en contacto con el equipo.\n\n' +
  '¿En qué puedo ayudarle?';

const COLLECT_FIELDS: { field: keyof NewParticipantData; prompt: string; validate?: (v: string) => string | null }[] = [
  { field: 'nombre', prompt: '¿Cuál es su nombre(s)?' },
  { field: 'apellidoPaterno', prompt: '¿Su apellido paterno?' },
  { field: 'apellidoMaterno', prompt: '¿Su apellido materno? (si no tiene, escriba "ninguno")' },
  { field: 'curp', prompt: '¿Su CURP? (18 caracteres)', validate: v => /^[A-Z]{4}\d{6}[HM][A-Z]{5}[A-Z0-9]\d$/.test(v.toUpperCase()) ? null : 'El CURP no tiene un formato válido. Intente de nuevo.' },
  { field: 'fechaNacimiento', prompt: '¿Su fecha de nacimiento? (DD/MM/AAAA)', validate: v => /^\d{2}\/\d{2}\/\d{4}$/.test(v) ? null : 'Formato inválido. Use DD/MM/AAAA.' },
  { field: 'sexo', prompt: '¿Su sexo? (M o F)', validate: v => /^[MF]$/i.test(v) ? null : 'Escriba M (masculino) o F (femenino).' },
  { field: 'telefono', prompt: '¿Su número de teléfono? (10 dígitos)', validate: v => /^\d{10}$/.test(v) ? null : 'El teléfono debe tener exactamente 10 dígitos.' },
  { field: 'email', prompt: '¿Su correo electrónico?', validate: v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : 'El correo no tiene un formato válido.' },
];

type Intent = 'schedule' | 'cancel' | 'human' | 'chat';

function detectIntent(msg: string): Intent {
  const n = msg.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  if (/\b(agendar|agenda|programar|reservar|sacar cita|quiero cita|necesito cita|hacer cita|hacerme cita|mi cita|nueva cita)\b/.test(n))
    return 'schedule';

  if (/\b(cancelar|cancela|eliminar cita|quitar cita|no puedo ir|ya no voy|anular cita|deshacer cita)\b/.test(n))
    return 'cancel';

  if (/\b(agente|humano|persona real|hablar con alguien|atencion personal|personal del proyecto|comunicarme con|llamar)\b/.test(n))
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
    await reply('¡Hasta luego! Si necesita algo más, no dude en escribirme.');
    return;
  }

  // Natural response delay to avoid WhatsApp flagging
  await delay(RESPONSE_DELAY_MS);

  switch (ctx.state) {
    case ConversationState.IDLE:
      await handleIdle(jid, msg, ctx, reply);
      return;

    case ConversationState.CHATTING:
      await handleChatting(jid, msg, ctx, reply);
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
      await handleChatting(jid, msg, ctx, reply);
  }
}

// ── First contact ──────────────────────────────────────────────────────

async function handleIdle(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  ctx.state = ConversationState.CHATTING;

  const intent = detectIntent(msg);

  if (intent === 'schedule') {
    await sendReply(jid, ctx, GREETING, reply);
    ctx.state = ConversationState.SCHEDULE_IDENTIFY;
    setConversation(jid, ctx);
    await reply(
      'Con gusto le ayudo a agendar una cita.\n\n' +
      '¿Cuenta con su folio de participante? Si es así, por favor escríbalo.\n' +
      'Si es nuevo/a en el proyecto, escríbame *nuevo*.',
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

  // Direct question on first message
  await sendReply(jid, ctx, GREETING, reply);
  await handleChat(jid, msg, ctx, reply);
}

// ── Conversational state ───────────────────────────────────────────────

async function handleChatting(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  const intent = detectIntent(msg);

  if (intent === 'schedule') {
    ctx.state = ConversationState.SCHEDULE_IDENTIFY;
    setConversation(jid, ctx);
    await sendReply(
      jid, ctx,
      'Con gusto le ayudo a agendar una cita.\n\n' +
      '¿Cuenta con su folio de participante? Si es así, por favor escríbalo.\n' +
      'Si es nuevo/a en el proyecto, escríbame *nuevo*.',
      reply,
    );
    return;
  }

  if (intent === 'cancel') {
    ctx.state = ConversationState.CANCEL_IDENTIFY;
    setConversation(jid, ctx);
    await sendReply(
      jid, ctx,
      'Con gusto le ayudo a cancelar su cita.\n\nPor favor, proporcione su folio de participante (formato COH-AA-NNNNN).',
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
  const faqAnswer = findFAQAnswer(msg);
  if (faqAnswer) {
    await sendReply(jid, ctx, faqAnswer, reply);
    return;
  }

  const aiAnswer = await chat(msg, ctx.history);
  if (aiAnswer) {
    await sendReply(jid, ctx, aiAnswer, reply);
    return;
  }

  await sendReply(
    jid, ctx,
    'Disculpe, no tengo información específica sobre esa consulta. ' +
    '¿Desea que registre su solicitud para que un miembro del equipo le contacte?',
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

  const folio = msg.toUpperCase();
  const participant = await api.searchParticipantByFolio(folio);
  if (!participant) {
    await sendReply(
      jid, ctx,
      'No encontré un participante con ese dato. Verifique e intente de nuevo, o escriba *nuevo* si desea registrarse.',
      reply,
    );
    return;
  }

  ctx.participantUuid = participant.uuid;
  ctx.participantFolio = participant.folio;
  ctx.participantName = `${participant.persona.nombre} ${participant.persona.apellidoPaterno}`;
  ctx.state = ConversationState.SCHEDULE_PICK_DATE;
  setConversation(jid, ctx);

  await sendReply(
    jid, ctx,
    `Participante identificado: *${ctx.participantName}* (${participant.folio}) ✅\n\n` +
    'Por favor, indique la fecha y hora deseada para su cita.\n' +
    'Formato: DD/MM/AAAA HH:MM\n' +
    'Ejemplo: 15/01/2027 09:00\n\n' +
    '_Horario disponible: lunes a viernes, 7:00 a 14:00_',
    reply,
  );
}

// ── Schedule: collect new participant data ──────────────────────────────

async function handleCollectData(jid: string, msg: string, ctx: ConversationContext, reply: Reply) {
  const fieldIndex = COLLECT_FIELDS.findIndex(f => f.field === ctx.collectField);
  if (fieldIndex === -1) {
    ctx.state = ConversationState.CHATTING;
    setConversation(jid, ctx);
    await sendReply(jid, ctx, 'Ocurrió un error en el registro. ¿En qué más puedo ayudarle?', reply);
    return;
  }

  const fieldDef = COLLECT_FIELDS[fieldIndex];
  let value = msg.trim();

  if (fieldDef.field === 'apellidoMaterno' && /^(ninguno|no|na|n\/a|no tengo)$/i.test(value)) value = '';
  if (fieldDef.field === 'curp') value = value.toUpperCase();
  if (fieldDef.field === 'sexo') value = value.toUpperCase();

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
    '📋 *Resumen de sus datos:*\n\n' +
    `• Nombre: ${data.nombre} ${data.apellidoPaterno} ${data.apellidoMaterno || ''}\n` +
    `• CURP: ${data.curp}\n` +
    `• Fecha de nacimiento: ${data.fechaNacimiento}\n` +
    `• Sexo: ${data.sexo === 'M' ? 'Masculino' : 'Femenino'}\n` +
    `• Teléfono: ${data.telefono}\n` +
    `• Correo: ${data.email}\n\n` +
    '¿Los datos son correctos? (sí / no)',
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
      ctx.state = ConversationState.SCHEDULE_COLLECT_DATA;
      ctx.newParticipantData = {};
      ctx.collectField = COLLECT_FIELDS[0].field;
      setConversation(jid, ctx);
      await sendReply(jid, ctx, 'Vamos a comenzar de nuevo.\n\n' + COLLECT_FIELDS[0].prompt, reply);
    }
    return;
  }

  if (!YES.test(msg)) {
    await sendReply(jid, ctx, 'Escriba *sí* para confirmar o *no* para corregir.', reply);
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
  const folio = msg.toUpperCase();
  const participant = await api.searchParticipantByFolio(folio);
  if (!participant) {
    await sendReply(jid, ctx, 'No encontré un participante con ese folio. Verifique e intente de nuevo.', reply);
    return;
  }

  ctx.participantUuid = participant.uuid;
  ctx.participantFolio = participant.folio;
  ctx.participantName = `${participant.persona.nombre} ${participant.persona.apellidoPaterno}`;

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
