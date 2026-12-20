/**
 * Transcripción de las notas de voz que el usuario le manda a Zenio.
 * gpt-transcribe reemplaza a whisper-1, que OpenAI apaga el 2027-02-26.
 */

import fs from 'fs';
import FormData from 'form-data';
import axios from 'axios';
import { ENV } from '../config/env';
import { logger } from '../utils/logger';
import { OpenAiUsageService } from './openAiUsageService';
import { calculateOpenAICost } from '../config/openaiPricing';

const TRANSCRIBE_MODEL = 'gpt-transcribe';
const TRANSCRIBE_URL = 'https://api.openai.com/v1/audio/transcriptions';

interface ArchivoAudio {
  path: string;
  originalname?: string;
  mimetype?: string;
  size: number;
}

/**
 * Devuelve el texto transcrito y registra el costo. Lanza si OpenAI falla.
 * No borra el archivo temporal: eso lo hace quien llama.
 */
export async function transcribirAudio(file: ArchivoAudio, userId?: string): Promise<string> {
  const formData = new FormData();
  formData.append('file', fs.createReadStream(file.path), {
    filename: file.originalname || 'audio.wav',
    contentType: file.mimetype || 'audio/wav',
  });
  formData.append('model', TRANSCRIBE_MODEL);
  formData.append('response_format', 'json');
  // gpt-transcribe recibe una lista de idiomas, no el `language` de whisper-1.
  formData.append('languages[]', 'es');

  const response: any = await axios.post(TRANSCRIBE_URL, formData, {
    headers: { Authorization: `Bearer ${ENV.OPENAI_API_KEY}`, ...formData.getHeaders() },
    timeout: 30000,
  });

  if (userId) {
    // OpenAI devuelve los segundos reales. Si no vinieran, se estiman por el
    // tamaño del archivo (~16 KB por segundo en las grabaciones de la app).
    const segundos = Number(response.data?.usage?.seconds) || file.size / 16000;
    const minutos = segundos / 60;
    OpenAiUsageService.logUsageAsync({
      userId,
      feature: 'zenio_transcription',
      model: TRANSCRIBE_MODEL,
      durationMinutes: Math.ceil(minutos), // la columna es entera
      cost: calculateOpenAICost(TRANSCRIBE_MODEL, undefined, undefined, minutos),
      status: 'success',
    });
  } else {
    logger.log('[Transcribe] Sin userId: uso no registrado');
  }

  return response.data?.text || '';
}
