interface FAQEntry {
  keywords: string[];
  question: string;
  answer: string;
}

const faqEntries: FAQEntry[] = [
  {
    keywords: ['qué es', 'que es', 'cohorte', 'hwcs', 'proyecto', 'estudio'],
    question: '¿Qué es la Cohorte de Trabajadores de la Salud?',
    answer:
      'La Cohorte de Trabajadores de la Salud (HWCS) es un proyecto de investigación ' +
      'que da seguimiento a la salud de trabajadores del IMSS e instituciones afiliadas. ' +
      'Incluye toma de muestras biológicas (sangre, heces), cuestionarios, estudios de ' +
      'composición corporal (DEXA/densitometría), exámenes médicos y consentimiento informado.',
  },
  {
    keywords: ['institución', 'institucion', 'afiliada', 'participar', 'quién puede', 'quien puede'],
    question: '¿Quién puede participar?',
    answer:
      'Pueden participar trabajadores de instituciones afiliadas al proyecto: IMSS, INSP, ' +
      'INMEGEN, CIPPS, UNAM, entre otras. Es necesario pertenecer a una institución afiliada ' +
      'para registrarse como participante.',
  },
  {
    keywords: ['dónde', 'donde', 'ubicación', 'ubicacion', 'dirección', 'direccion', 'llegar'],
    question: '¿Dónde se realizan los estudios?',
    answer:
      'Los estudios se realizan en la sede del CIPPS de la UNAM. Para obtener la dirección ' +
      'exacta y cómo llegar, puede contactar al personal del proyecto o consultar la información ' +
      'que le fue proporcionada al momento de su registro.',
  },
  {
    keywords: ['horario', 'hora', 'atención', 'atencion', 'abierto', 'disponible'],
    question: '¿Cuál es el horario de atención?',
    answer:
      'El horario de atención para la toma de estudios es de lunes a viernes, de 7:00 a 14:00 horas. ' +
      'Las citas se agendan dentro de este rango. Para situaciones especiales, comuníquese con ' +
      'el personal del proyecto.',
  },
  {
    keywords: ['cita', 'agendar', 'sacar cita', 'programar', 'reservar'],
    question: '¿Cómo puedo agendar una cita?',
    answer:
      'Puede agendar su cita a través de este mismo chat. Solo dígame que desea agendar ' +
      'y le guiaré en el proceso. Necesitará identificarse con su folio de participante ' +
      'o, si es nuevo/a, registrarse primero.',
  },
  {
    keywords: ['cancelar', 'eliminar cita', 'quitar cita'],
    question: '¿Puedo cancelar mi cita?',
    answer:
      'Sí, puede cancelar su cita a través de este chat. Solo dígame que desea ' +
      'cancelar y le ayudaré. Necesitará su folio de participante para identificarse.',
  },
  {
    keywords: ['modificar', 'cambiar cita', 'reagendar', 'mover cita'],
    question: '¿Puedo modificar mi cita?',
    answer:
      'Las modificaciones de cita deben realizarse a través del personal del proyecto. ' +
      'Si necesita cambiar su cita, le sugerimos cancelarla y agendar una nueva, o bien ' +
      'comunicarse directamente con el equipo.',
  },
  {
    keywords: ['qué estudios', 'que estudios', 'qué me hacen', 'que me hacen', 'exámenes', 'examenes', 'pruebas'],
    question: '¿Qué estudios se realizan?',
    answer:
      'El protocolo incluye:\n' +
      '• Toma de muestras de sangre y heces\n' +
      '• Cuestionarios de salud\n' +
      '• Estudio de composición corporal (DEXA/densitometría)\n' +
      '• Exámenes médicos generales\n' +
      '• Firma de consentimiento informado\n\n' +
      'Todo se realiza en una sola visita.',
  },
  {
    keywords: ['folio', 'número', 'identificar', 'identificación'],
    question: '¿Qué es mi folio de participante?',
    answer:
      'Su folio es un identificador único que se le asigna al registrarse en el proyecto. ' +
      'Tiene el formato COH-AA-NNNNN (por ejemplo, COH-25-00123). Lo necesitará para ' +
      'agendar o cancelar citas y consultar su información.',
  },
  {
    keywords: ['contacto', 'teléfono', 'telefono', 'correo', 'email', 'comunicar'],
    question: '¿Cómo puedo contactar al equipo?',
    answer:
      'Para comunicarse con el equipo del proyecto, puede:\n' +
      '• Solicitarlo a través de este chat y registraremos su petición\n' +
      '• Enviar un correo electrónico a la dirección proporcionada en su registro\n' +
      '• Llamar al teléfono de la sede durante horario de atención',
  },
];

export function findFAQAnswer(message: string): string | null {
  const normalized = message.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  let bestMatch: FAQEntry | null = null;
  let bestScore = 0;

  for (const entry of faqEntries) {
    let score = 0;
    for (const kw of entry.keywords) {
      const normalizedKw = kw.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (normalized.includes(normalizedKw)) {
        score++;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestMatch = entry;
    }
  }

  return bestScore >= 1 ? bestMatch!.answer : null;
}

export function getAllFAQs(): { question: string; answer: string }[] {
  return faqEntries.map(e => ({ question: e.question, answer: e.answer }));
}
