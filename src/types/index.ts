export enum ConversationState {
  IDLE = 'IDLE',
  CHATTING = 'CHATTING',
  HUMAN_TAKEOVER = 'HUMAN_TAKEOVER',
  SCHEDULE_IDENTIFY = 'SCHEDULE_IDENTIFY',
  SCHEDULE_COLLECT_DATA = 'SCHEDULE_COLLECT_DATA',
  SCHEDULE_PICK_DATE = 'SCHEDULE_PICK_DATE',
  SCHEDULE_CONFIRM = 'SCHEDULE_CONFIRM',
  CANCEL_IDENTIFY = 'CANCEL_IDENTIFY',
  CANCEL_LIST = 'CANCEL_LIST',
  CANCEL_CONFIRM = 'CANCEL_CONFIRM',
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface StoredMessage {
  id: string;
  jid: string;
  from: 'user' | 'bot' | 'human';
  text: string;
  timestamp: number;
  senderName?: string;
}

export interface ConversationContext {
  state: ConversationState;
  lastActivity: number;
  history: ChatMessage[];
  humanTakeoverAt?: number;
  humanLastMessageAt?: number;
  participantUuid?: string;
  participantFolio?: string;
  participantName?: string;
  newParticipantData?: Partial<NewParticipantData>;
  collectField?: keyof NewParticipantData | 'correct_select';
  pendingAppointment?: PendingAppointment;
  appointmentsToCancel?: AppointmentSummary[];
  selectedCancelIndex?: number;
}

export interface ChatSummary {
  jid: string;
  phone: string;
  name: string;
  systemName?: string;
  folio?: string;
  lastMessage: string;
  lastTimestamp: number;
  unread: number;
  state: ConversationState;
}

export interface NewParticipantData {
  institucion: string;
  nss: string;
  nombre: string;
  segundoNombre: string;
  apellidoPaterno: string;
  apellidoMaterno: string;
  curp: string;
  fechaNacimiento: string;
  sexo: string;
  telefono: string;
  email: string;
  institucionNombre: string;
}

export interface PendingAppointment {
  pacienteUuid: string;
  startAtLocal: string;
  motivo: string;
}

export interface AppointmentSummary {
  uuid: string;
  fecha: string;
  estado: string;
  motivo: string;
}

export interface APIResponseWrapper<T = unknown> {
  message: string;
  data: T;
  error: boolean;
  httpStatus: string;
}

export interface ParticipantDTO {
  uuid: string;
  folio: string;
  noConsecutivo?: number;
  activo: boolean;
  persona: {
    nombre: string;
    segundoNombre?: string;
    apellidoPaterno: string;
    apellidoMaterno?: string;
    curp?: string;
    fechaNacimiento?: string;
    sexo?: string;
    telefono?: string;
    email?: string;
  };
  institucion?: {
    id: number;
    nombre: string;
  };
}

export interface CitaDTO {
  uuid: string;
  fechaInicio: string;
  fechaFin: string;
  fecha?: string;
  estado: string;
  motivo?: string;
  observaciones?: string;
  paciente?: {
    uuid: string;
    folio: string;
    nombreCompleto: string;
  };
}

export interface BotStats {
  startedAt: string;
  messagesReceived: number;
  messagesSent: number;
  activeConversations: number;
  waConnected: boolean;
  waPhoneNumber?: string;
}
