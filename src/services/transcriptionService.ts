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
const MODELO_RESPALDO = 'whisper-1';
const TRANSCRIBE_URL = 'https://api.openai.com/v1/audio/transcriptions';

interface ArchivoAudio {
  path: string;
  originalname?: string;
  mimetype?: string;
  size: number;
}

/**
 * Formato REAL del audio, leído de sus primeros bytes. Las apps publicadas
 * graban en M4A pero lo envían rotulado "audio.wav": whisper-1 lo adivinaba por
 * el contenido, gpt-transcribe se fía de la etiqueta y responde 400
 * unsupported_format. Por eso la etiqueta de la app no se usa.
 */
export function detectarFormatoAudio(cabecera: Buffer): { ext: string; mime: string } | null {
  if (cabecera.length < 12) return null;
  const ascii = (desde: number, hasta: number) => cabecera.toString('latin1', desde, hasta);
  if (ascii(4, 8) === 'ftyp') return { ext: 'm4a', mime: 'audio/mp4' }; // M4A / MP4 / 3GP (AAC)
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return { ext: 'wav', mime: 'audio/wav' };
  if (ascii(0, 3) === 'ID3' || (cabecera[0] === 0xff && (cabecera[1] & 0xe0) === 0xe0 && (cabecera[1] & 0x06) !== 0)) {
    return { ext: 'mp3', mime: 'audio/mpeg' };
  }
  if (ascii(0, 4) === 'OggS') return { ext: 'ogg', mime: 'audio/ogg' };
  if (cabecera.readUInt32BE(0) === 0x1a45dfa3) return { ext: 'webm', mime: 'audio/webm' };
  if (ascii(0, 4) === 'fLaC') return { ext: 'flac', mime: 'audio/flac' };
  return null;
}

function leerCabecera(ruta: string): Buffer {
  const fd = fs.openSync(ruta, 'r');
  try {
    const buf = Buffer.alloc(16);
    const leidos = fs.readSync(fd, buf, 0, 16, 0);
    return buf.subarray(0, leidos);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * El modelo no conoce el nombre "Zenio" y lo escribe como lo oye ("Senio",
 * "Cenio", "Xenio", "Senyo"...). Se corrige en el texto. "genio" y "senior" son
 * palabras reales y no se tocan.
 */
const RE_NOMBRE_ZENIO = /(?<![\p{L}\d])[szcx]en(?:io|ío|yo)(?![\p{L}\d])/giu;

export function corregirNombreZenio(texto: string): string {
  return texto.replace(RE_NOMBRE_ZENIO, 'Zenio');
}

async function pedirTranscripcion(file: ArchivoAudio, modelo: string, nombre: string, mime: string): Promise<any> {
  const formData = new FormData();
  formData.append('file', fs.createReadStream(file.path), { filename: nombre, contentType: mime });
  formData.append('model', modelo);
  formData.append('response_format', 'json');
  if (modelo === MODELO_RESPALDO) {
    formData.append('language', 'es');
  } else {
    // gpt-transcribe recibe una lista de idiomas, no el `language` de whisper-1.
    formData.append('languages[]', 'es');
  }
  return axios.post(TRANSCRIBE_URL, formData, {
    headers: { Authorization: `Bearer ${ENV.OPENAI_API_KEY}`, ...formData.getHeaders() },
    timeout: 30000,
  });
}

/**
 * Devuelve el texto transcrito y registra el costo. Lanza si OpenAI falla.
 * No borra el archivo temporal: eso lo hace quien llama.
 */
export async function transcribirAudio(file: ArchivoAudio, userId?: string): Promise<string> {
  const formato = detectarFormatoAudio(leerCabecera(file.path));
  const nombre = formato ? `audio.${formato.ext}` : file.originalname || 'audio.m4a';
  const mime = formato ? formato.mime : file.mimetype || 'audio/mp4';

  let modelo = TRANSCRIBE_MODEL;
  let response: any;
  try {
    response = await pedirTranscripcion(file, modelo, nombre, mime);
  } catch (error: any) {
    // Red de seguridad mientras whisper-1 exista (hasta 2027-02-26): si el
    // modelo nuevo rechaza la petición (400), el dictado no se cae. Se deja en
    // error para que se vea en producción y se corrija antes de esa fecha.
    if (error?.response?.status !== 400) throw error;
    logger.error('[Transcribe] gpt-transcribe rechazó el audio; se usa whisper-1', {
      formato: formato?.ext || 'desconocido',
      etiquetaApp: file.mimetype,
      tamano: file.size,
      respuesta: error?.response?.data?.error?.message,
    });
    modelo = MODELO_RESPALDO;
    response = await pedirTranscripcion(file, modelo, nombre, mime);
  }

  if (userId) {
    // OpenAI devuelve los segundos reales. Si no vinieran, se estiman por el
    // tamaño del archivo (~16 KB por segundo en las grabaciones de la app).
    const segundos = Number(response.data?.usage?.seconds) || file.size / 16000;
    const minutos = segundos / 60;
    OpenAiUsageService.logUsageAsync({
      userId,
      feature: 'zenio_transcription',
      model: modelo,
      durationMinutes: Math.ceil(minutos), // la columna es entera
      cost: calculateOpenAICost(modelo, undefined, undefined, minutos),
      status: 'success',
    });
  } else {
    logger.log('[Transcribe] Sin userId: uso no registrado');
  }

  return corregirNombreZenio(response.data?.text || '');
}
