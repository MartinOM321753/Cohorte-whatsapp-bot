import axios, { AxiosInstance } from 'axios';
import { config } from '../config/env';
import { APIResponseWrapper, ParticipantDTO, CitaDTO } from '../types';
import { getLogger } from '../services/logger';

const log = getLogger('api-client');

let token: string | null = null;
let tokenExpiry = 0;

function createClient(): AxiosInstance {
  const client = axios.create({
    baseURL: config.api.baseUrl,
    timeout: 15_000,
    headers: { 'Content-Type': 'application/json' },
  });

  client.interceptors.request.use(async (req) => {
    if (req.url !== '/auth/login') {
      const jwt = await getToken();
      req.headers.Authorization = `Bearer ${jwt}`;
    }
    return req;
  });

  return client;
}

const client = createClient();

async function getToken(): Promise<string> {
  if (token && Date.now() < tokenExpiry) return token;

  log.info('Renovando token JWT del bot...');
  const res = await axios.post<APIResponseWrapper<{ token: string }>>(
    `${config.api.baseUrl}/auth/login`,
    { username: config.api.username, password: config.api.password },
    { headers: { 'Content-Type': 'application/json' }, timeout: 10_000 },
  );

  const cookies = res.headers['set-cookie'];
  if (cookies) {
    const authCookie = cookies.find((c: string) => c.startsWith('auth_token='));
    if (authCookie) {
      token = authCookie.split('=')[1].split(';')[0];
      tokenExpiry = Date.now() + 9 * 60 * 60 * 1000;
      return token;
    }
  }

  if (res.data?.data && typeof res.data.data === 'object' && 'token' in res.data.data) {
    token = (res.data.data as { token: string }).token;
    tokenExpiry = Date.now() + 9 * 60 * 60 * 1000;
    return token!;
  }

  throw new Error('No se pudo obtener el token JWT');
}

export async function searchParticipantByFolio(folio: string): Promise<ParticipantDTO | null> {
  // Normalize: compare as numbers to handle zero-padding differences (e.g. "086002" vs "86002")
  const folioNum = parseInt(folio, 10);

  try {
    // Try searching with the padded version first, then without padding
    for (const searchTerm of [folio, String(folioNum)]) {
      const res = await client.get<APIResponseWrapper<ParticipantDTO[]>>('/pacientes/paginado', {
        params: { buscar: searchTerm, page: 0, size: 5 },
      });
      const list = res.data.data;
      if (!Array.isArray(list) || list.length === 0) continue;
      const exact = list.find(p => {
        const pNum = parseInt(p.folio || '', 10);
        return pNum === folioNum;
      });
      if (exact) return exact;
      if (list.length > 0) return list[0];
    }
    return null;
  } catch (err) {
    log.error({ err }, 'Error buscando participante por folio');
    return null;
  }
}

export async function searchParticipantByName(name: string): Promise<ParticipantDTO[]> {
  try {
    const res = await client.get<APIResponseWrapper<{ content?: ParticipantDTO[]; }>>(
      '/pacientes/paginado',
      { params: { buscar: name, page: 0, size: 5 } },
    );
    const data = res.data.data;
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.content)) return data.content;
    return [];
  } catch (err) {
    log.error({ err }, 'Error buscando participante por nombre');
    return [];
  }
}

export async function getAppointmentsByParticipant(pacienteUuid: string): Promise<CitaDTO[]> {
  try {
    const res = await client.get<APIResponseWrapper<CitaDTO[]>>(
      `/citas/paciente/${pacienteUuid}/resumen`,
    );
    return Array.isArray(res.data.data) ? res.data.data : [];
  } catch (err) {
    log.error({ err }, 'Error obteniendo citas del participante');
    return [];
  }
}

export async function createAppointment(params: {
  pacienteUuid: string;
  startAtLocal: string;
  timezone: string;
  durationMinutes?: number;
  motivo?: string;
  usuarioAgendaUuid: string;
}): Promise<CitaDTO | null> {
  try {
    const res = await client.post<APIResponseWrapper<CitaDTO>>('/citas', {
      pacienteUUID: params.pacienteUuid,
      usuarioAgendaUUID: params.usuarioAgendaUuid,
      startAtLocal: params.startAtLocal,
      timezone: params.timezone,
      durationMinutes: params.durationMinutes || 150,
      motivo: params.motivo || 'Toma de estudios (agendado por WhatsApp)',
    });
    return res.data.data;
  } catch (err: any) {
    log.error({ err: err?.response?.data || err }, 'Error creando cita');
    return null;
  }
}

export async function cancelAppointment(citaUuid: string): Promise<boolean> {
  try {
    await client.delete(`/citas/${citaUuid}/cancelar`);
    return true;
  } catch (err) {
    log.error({ err }, 'Error cancelando cita');
    return false;
  }
}

export async function getScheduleConfig(): Promise<any> {
  try {
    const res = await client.get<APIResponseWrapper<any>>('/citas/configuracion-horario/activa');
    return res.data.data;
  } catch (err) {
    log.error({ err }, 'Error obteniendo configuración de horario');
    return null;
  }
}

export async function getBotUserUuid(): Promise<string> {
  try {
    const jwt = await getToken();
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64').toString());
    return payload.sub;
  } catch {
    return '';
  }
}
