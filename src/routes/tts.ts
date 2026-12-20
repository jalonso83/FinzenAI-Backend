/**
 * Ruta de Text-to-Speech con OpenAI (gpt-realtime-2.1-mini, voz cedar)
 * POST /api/tts/generate — genera audio a partir de texto
 */

import { Router, type Router as RouterType } from 'express';
import { Request, Response } from 'express';
import { authenticateToken } from '../middlewares/auth';
import { apiLimiter } from '../config/rateLimiter';
import { openAiTtsService } from '../services/openAiTtsService';
import { logger } from '../utils/logger';
import { prisma } from '../lib/prisma';
import { recordFeatureUsage } from '../lib/featureUsage';
import { subscriptionService } from '../services/subscriptionService';

const router: RouterType = Router();

/**
 * POST /api/tts/generate
 * Body: { text: string }
 * Response: audio/mpeg (binary)
 */
router.post('/generate', apiLimiter, authenticateToken, async (req: Request, res: Response) => {
  try {
    const { text } = req.body;
    const userEmail = req.user?.email;

    if (!text || text.trim().length === 0) {
      return res.status(400).json({ error: 'Texto requerido' });
    }

    if (text.length > 5000) {
      return res.status(400).json({ error: 'Texto demasiado largo (máximo 5000 caracteres)' });
    }

    if (!openAiTtsService.isAvailable()) {
      return res.status(503).json({ error: 'Servicio TTS no disponible' });
    }

    // Obtener moneda y userId del usuario
    const user = await prisma.user.findUnique({
      where: { email: userEmail },
      select: { id: true, currency: true },
    });

    const currency = user?.currency || 'usd';

    // La voz se paga en OpenAI: el plan se revisa AQUÍ y no solo en la app, o
    // cualquier sesión FREE podría llamar esta ruta directo. Lee el plan
    // efectivo (pagado, trial o concesión) vía `limits.textToSpeech`.
    if (!user?.id || !(await subscriptionService.canUseFeature(user.id, 'textToSpeech'))) {
      return res.status(403).json({ error: 'La voz de Zenio está disponible en los planes Plus y Pro', upgrade: true });
    }

    // Uso REAL de una función premium (la voz de Zenio es de Plus y Pro).
    // Hasta ahora solo medíamos cuándo alguien NO PODÍA usar algo; esto mide
    // cuándo lo usa, que es lo que dice si el plan de pago entrega valor.
    if (user?.id) recordFeatureUsage(user.id, 'premium', 'zenio_voz');

    const result = await openAiTtsService.generateSpeech({ text, currency, userId: user?.id });

    if (!result.success || !result.audio) {
      return res.status(500).json({ error: result.error || 'Error generando audio' });
    }

    // Si el cliente pide base64 (más confiable en iOS), devolver JSON
    if (req.body.format === 'base64') {
      return res.json({
        success: true,
        audio: result.audio.toString('base64'),
        contentType: 'audio/mpeg',
      });
    }

    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length': result.audio.length.toString(),
      'Cache-Control': 'no-cache',
    });

    return res.send(result.audio);

  } catch (error: any) {
    logger.error('TTS generation error:', error.message);
    return res.status(500).json({ error: 'Error interno del servicio TTS' });
  }
});

/**
 * GET /api/tts/status
 */
router.get('/status', authenticateToken, async (_req: Request, res: Response) => {
  return res.json({
    available: openAiTtsService.isAvailable(),
    provider: 'openai',
    voice: 'cedar',
  });
});

export default router;
