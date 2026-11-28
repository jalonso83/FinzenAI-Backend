import { Request, Response } from 'express';
import { clientIp } from '../lib/clientIp';
import crypto from 'crypto';
import { promises as dns } from 'dns';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { ENV } from '../config/env';
import { sendVerificationEmail, sendPasswordResetEmail } from '../services/emailService';
import { TrialScheduler } from '../services/trialScheduler';
import { ReferralService } from '../services/referralService';
import { ingestAttributionEvent } from '../services/attributionEventService';
import { REFERRAL_CONFIG } from '../config/referralConfig';
import { recordFeatureUsage } from '../lib/featureUsage';
import { planQueConcedeElTrial, duracionTrialDias, elTrialArrancaSolo } from '../config/trial';

import { logger } from '../utils/logger';
import { registrarCodigoDeRegistro } from '../services/sharedService';
import { verifyAppleIdentityToken, revokeAppleWithAuthorizationCode } from '../lib/appleAuth';

/**
 * Valida que el dominio del email tenga MX records configurados.
 * Bloquea typos como gmail.con, gmail.comr, dominios falsos, etc.
 * Tiene timeout de 3 segundos para no bloquear el register en caso de DNS lento.
 */
async function isValidEmailDomain(email: string): Promise<boolean> {
  const domain = email.split('@')[1];
  if (!domain) return false;

  try {
    const records = await Promise.race([
      dns.resolveMx(domain),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('DNS timeout')), 3000)
      ),
    ]);
    return Array.isArray(records) && records.length > 0;
  } catch (err) {
    logger.warn(`[Auth] Email domain validation failed for ${domain}:`, err);
    return false;
  }
}

// Constantes
const MIN_PASSWORD_LENGTH = 8;
const BCRYPT_ROUNDS = 12;
const VERIFICATION_TOKEN_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 horas

/**
 * Genera un token de verificación firmado con HMAC
 * Formato: base64(userId:timestamp:hmac)
 */
function generateVerificationToken(userId: string): string {
  const timestamp = Date.now().toString();
  const payload = `${userId}:${timestamp}`;
  const hmac = crypto.createHmac('sha256', ENV.JWT_SECRET).update(payload).digest('hex');
  return Buffer.from(`${payload}:${hmac}`).toString('base64url');
}

/**
 * Verifica y decodifica un token de verificación HMAC
 * Retorna el userId si es válido y no ha expirado, null si no
 */
function verifyVerificationToken(token: string): { userId: string } | null {
  try {
    const decoded = Buffer.from(token, 'base64url').toString('utf8');
    const parts = decoded.split(':');
    if (parts.length !== 3) return null;

    const [userId, timestamp, hmac] = parts;

    // Verificar firma
    const expectedHmac = crypto.createHmac('sha256', ENV.JWT_SECRET).update(`${userId}:${timestamp}`).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(expectedHmac))) return null;

    // Verificar expiración
    const tokenTime = parseInt(timestamp, 10);
    if (isNaN(tokenTime) || Date.now() - tokenTime > VERIFICATION_TOKEN_EXPIRY_MS) return null;

    return { userId };
  } catch {
    return null;
  }
}

// Tipos para las peticiones
interface RegisterRequest {
  name: string;
  lastName: string;
  email: string;
  password: string;
  phone?: string;
  birthDate?: string;
  country: string;
  state?: string;
  city?: string;
  currency: string;
  preferredLanguage: string;
  occupation?: string;
  company?: string;
  // Información del dispositivo para control de trial (anti-abuso)
  deviceId?: string;
  devicePlatform?: string;
  deviceName?: string;
  // Código de referido (opcional)
  referralCode?: string;
  // Código de invitación a un presupuesto compartido (opcional, 6 caracteres)
  inviteCode?: string;
}

interface LoginRequest {
  email: string;
  password: string;
}

interface VerifyEmailRequest {
  email: string;
  token: string;
}

// ============================================
// HELPER FUNCTIONS - Extraídas para legibilidad
// ============================================

/**
 * Valida los datos de registro
 */
function validateRegistrationData(data: RegisterRequest): { valid: boolean; error?: string } {
  const { name, lastName, email, password, country, currency } = data;

  // preferredLanguage ya no se exige — tiene @default("es") en el schema.
  // Si el cliente no lo envía, Prisma usa "es" automáticamente.
  if (!name || !lastName || !email || !password || !country || !currency) {
    return { valid: false, error: 'Todos los campos obligatorios deben ser completados' };
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    return { valid: false, error: `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres` };
  }

  return { valid: true };
}

/**
 * Envía email de verificación sin bloquear el registro.
 * Genera token HMAC firmado con expiración de 24h.
 * Retorna true si se envió OK, false si hubo error (sin throwear).
 */
export async function sendVerificationEmailSafe(email: string, userId: string, name: string): Promise<boolean> {
  try {
    const token = generateVerificationToken(userId);
    await sendVerificationEmail(email, token, name);
    return true;
  } catch (emailError) {
    logger.error('❌ Error enviando email de verificación:', emailError);
    return false;
  }
}

/**
 * Inicia período de prueba sin bloquear el registro
 */
async function startUserTrial(
  userId: string,
  deviceInfo: { deviceId?: string; platform?: string; deviceName?: string }
): Promise<{ success: boolean; trialStarted: boolean; reason?: string }> {
  try {
    return await TrialScheduler.startTrialForUser(userId, deviceInfo);
  } catch (trialError) {
    logger.error('❌ Error iniciando trial:', trialError);

    // IMPORTANTE: Si falla el trial, crear suscripción TRIALING manualmente
    // El usuario debe obtener su trial aunque haya un error
    try {
      // Mismas perillas que el camino normal (D1 y D4). Este es el plan B del
      // registro y es fácil que se quede atrás: si aquí quedaran 7 días y
      // PREMIUM fijos, cada fallo del scheduler crearía en silencio un trial
      // distinto al que reciben los demás, y esa gente ensuciaría la cohorte
      // justo cuando estamos midiendo si el trial nuevo funciona.
      const now = new Date();
      const trialEndsAt = new Date(now.getTime() + duracionTrialDias() * 24 * 60 * 60 * 1000);

      await prisma.subscription.upsert({
        where: { userId },
        update: {
          status: 'TRIALING',
          plan: planQueConcedeElTrial() ?? 'PREMIUM',
          trialStartedAt: now,
          trialEndsAt: trialEndsAt,
          trialNotificationsSent: []
        },
        create: {
          userId,
          status: 'TRIALING',
          plan: planQueConcedeElTrial() ?? 'PREMIUM',
          trialStartedAt: now,
          trialEndsAt: trialEndsAt,
          trialNotificationsSent: []
        }
      });

      // Marcar email como usado para trial
      await prisma.user.update({
        where: { id: userId },
        data: { hasUsedTrial: true }
      });

      // El evento va también aquí: sin él, cada fallo del scheduler produce un
      // trial invisible para el embudo que este experimento existe para medir.
      // `fallback: true` permite separarlos si alguna vez son muchos.
      recordFeatureUsage(userId, 'suscripciones', 'inicio_trial', {
        plan: planQueConcedeElTrial() ?? 'PREMIUM',
        planPedido: null,
        dias: duracionTrialDias(),
        automatico: true,
        fallback: true,
      });

      logger.log(`[Auth] ✅ Trial creado manualmente como fallback para ${userId}`);
      return { success: true, trialStarted: true, reason: 'FALLBACK_TRIAL_CREATED' };
    } catch (fallbackError) {
      logger.error('❌ Error creando trial fallback:', fallbackError);
      return { success: false, trialStarted: false, reason: 'TRIAL_CREATION_FAILED' };
    }
  }
}

/**
 * Campos de selección del perfil de usuario (evita repetición)
 */
const USER_PROFILE_SELECT = {
  id: true, name: true, lastName: true, email: true, phone: true,
  birthDate: true, country: true, state: true, city: true,
  currency: true, preferredLanguage: true, occupation: true, company: true,
  verified: true, onboardingCompleted: true,
  onboardingMethod: true, onboardingSkippedAt: true,
  createdAt: true, updatedAt: true
} as const;

/**
 * Valida campos obligatorios del perfil
 */
function validateProfileData(data: {
  name?: string; lastName?: string; email?: string; phone?: string;
  birthDate?: string; country?: string; state?: string; city?: string;
  currency?: string; preferredLanguage?: string; occupation?: string;
}): { valid: boolean; error?: string } {
  const { name, lastName, email, country, currency, preferredLanguage } = data;

  if (!name || !lastName || !email || !country || !currency || !preferredLanguage) {
    return { valid: false, error: 'Todos los campos obligatorios deben ser completados' };
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    return { valid: false, error: 'Email inválido' };
  }

  return { valid: true };
}

/**
 * Verifica si el email ya está en uso por otro usuario
 */
async function isEmailTakenByOther(email: string, excludeUserId: string): Promise<boolean> {
  const existingUser = await prisma.user.findFirst({
    where: { email, id: { not: excludeUserId } }
  });
  return !!existingUser;
}

/**
 * Procesa código de referido sin bloquear el registro
 */
async function processReferralCode(
  userId: string,
  email: string,
  referralCode: string
): Promise<{ applied: boolean; discount: string | null; reason?: string }> {
  try {
    const fraudCheck = await ReferralService.checkFraudIndicators('', email);

    if (fraudCheck.suspicious) {
      logger.warn(`⚠️ Referido sospechoso detectado para ${email}: ${fraudCheck.reasons.join(', ')}`);
      return { applied: false, discount: null, reason: 'SUSPICIOUS_REFERRAL' };
    }

    const result = await ReferralService.applyReferralCode(userId, email, referralCode);

    if (result.success) {
      logger.log(`✅ Código de referido aplicado: ${referralCode} para usuario ${userId}`);
    }

    return {
      applied: result.success,
      discount: result.success ? `${result.discountPercent}%` : null,
      reason: result.reason
    };
  } catch (referralError) {
    logger.error('❌ Error aplicando código de referido:', referralError);
    return { applied: false, discount: null };
  }
}

// ============================================
// CONTROLLERS
// ============================================

export const register = async (req: Request, res: Response) => {
  try {
    const registerData: RegisterRequest = req.body;
    let { name, lastName, email, password, phone, birthDate, country, state, city, currency, preferredLanguage, occupation, company, deviceId, devicePlatform, deviceName, referralCode, inviteCode } = registerData;

    // Normalizar email a minúsculas
    email = email.toLowerCase().trim();
    // Quitar espacios sobrantes (el autocompletado del teclado deja uno al final → "Hola Fanny ,")
    if (typeof name === 'string') name = name.trim();
    if (typeof lastName === 'string') lastName = lastName.trim();

    // 1. Validar datos de entrada
    const validation = validateRegistrationData({ ...registerData, name, lastName, email });
    if (!validation.valid) {
      return res.status(400).json({ error: 'Validation error', message: validation.error });
    }

    // 1.5. Validar que el dominio del email sea real (bloquea gmail.con, etc.)
    if (!(await isValidEmailDomain(email))) {
      return res.status(400).json({
        error: 'Invalid email domain',
        message: 'El dominio del correo no parece válido. Verifica que esté escrito correctamente.'
      });
    }

    // 2. Verificar si el usuario ya existe
    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      return res.status(409).json({ error: 'User already exists', message: 'Ya existe una cuenta con este email' });
    }

    // 3. Crear usuario en base de datos.
    // preferredLanguage default 'es' si el cliente (app vieja o nueva) no lo envía.
    // Los campos opcionales que el formulario ya no pide (birthDate, state, city,
    // occupation, company) se setean a null. Apps viejas que aún los envían siguen
    // funcionando — el flujo acepta el valor o null indistintamente.
    const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const user = await prisma.user.create({
      data: {
        name, lastName, email, password: hashedPassword,
        phone: phone || null,
        birthDate: birthDate ? new Date(birthDate) : null,
        country, state: state || null, city: city || null,
        currency,
        preferredLanguage: preferredLanguage || 'es',
        occupation: occupation || null,
        company: company || null,
        verified: false
      },
      select: { id: true, email: true, verified: true, createdAt: true }
    });

    // 4. Procesos secundarios (no bloquean el registro)
    await sendVerificationEmailSafe(user.email, user.id, name);

    // Suscripción inicial.
    //
    // Con el trial nuevo encendido (`TRIAL_GRANTED_PLAN` puesta), la persona
    // entra ya con Pro y los días corriendo, sin cruzar la pantalla de precios:
    // el slot del dashboard la lleva directo a conectar el correo. Sin la
    // variable, sigue cayendo en FREE y el trial se activa a mano, como
    // siempre.
    //
    // `startTrialForUser` valida elegibilidad por sí sola (correo ya usado,
    // dispositivo repetido) y si no es elegible crea la FREE igual, así que
    // cubre los dos caminos. Nunca lanza: devuelve el motivo.
    if (elTrialArrancaSolo()) {
      await startUserTrial(user.id, {
        deviceId,
        platform: devicePlatform,
        deviceName,
      });
    } else {
      await prisma.subscription.create({
        data: {
          userId: user.id,
          status: 'ACTIVE',
          plan: 'FREE'
        }
      });
    }

    const referralResult = (referralCode && REFERRAL_CONFIG.ENABLED)
      ? await processReferralCode(user.id, email, referralCode)
      : { applied: false, discount: null, reason: undefined };

    // Invitación a un compartido: queda pendiente hasta que entre y vea el
    // acuerdo. No bloquea: un código malo no tumba el registro.
    if (inviteCode) await registrarCodigoDeRegistro(user.id, inviteCode);

    // Disparar evento CompleteRegistration a Meta CAPI + TikTok Events API
    // (fire-and-forget — NO debe bloquear la respuesta del register si Meta/TikTok lentean).
    // event_id determinístico desde user.id para sobrevivir re-tries.
    const completeRegEventId = crypto.createHash('sha256')
      .update(`register:${user.id}`).digest('hex');
    const deterministicId = [
      completeRegEventId.slice(0, 8),
      completeRegEventId.slice(8, 12),
      '4' + completeRegEventId.slice(13, 16),
      ((parseInt(completeRegEventId[16], 16) & 0x3) | 0x8).toString(16) + completeRegEventId.slice(17, 20),
      completeRegEventId.slice(20, 32),
    ].join('-');
    const ipForAttribution = clientIp(req);
    const userAgentForAttribution = req.get('user-agent') ?? null;
    void ingestAttributionEvent({
      eventName: 'CompleteRegistration',
      eventId: deterministicId,
      userId: user.id,
      email: user.email,
      phone: phone ?? null,
      ipAddress: ipForAttribution,
      userAgent: userAgentForAttribution,
      actionSource: 'app',
      customData: { country, devicePlatform: devicePlatform ?? null },
    }).catch((attributionError) => {
      logger.warn('No se pudo disparar evento CompleteRegistration:', attributionError);
    });

    // 5. Respuesta exitosa
    return res.status(201).json({
      message: 'Usuario registrado exitosamente. Por favor revisa tu email para verificar tu cuenta.',
      user: { id: user.id, email: user.email, verified: user.verified },
      referral: { applied: referralResult.applied, discount: referralResult.discount, reason: referralResult.reason }
    });
  } catch (error) {
    logger.error('Register error:', error);
    return res.status(500).json({ error: 'Internal server error', message: 'Error al registrar usuario' });
  }
};

export const login = async (req: Request, res: Response) => {
  try {
    let { email, password }: LoginRequest = req.body;

    // Normalizar email a minúsculas
    email = email.toLowerCase().trim();

    // Validaciones básicas
    if (!email || !password) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Email and password are required'
      });
    }

    // Buscar usuario
    const user = await prisma.user.findUnique({
      where: { email }
    });

    if (!user) {
      return res.status(401).json({
        error: 'Authentication failed',
        message: 'Invalid email or password'
      });
    }

    // SSO-only accounts no tienen password — redirigir al método correcto.
    if (!user.password) {
      const providerName = user.authProvider === 'APPLE' ? 'Apple' : 'Google';
      return res.status(401).json({
        error: 'SSO account',
        message: `Esta cuenta se registró con ${providerName}. Por favor inicia sesión con ese método.`
      });
    }

    // Verificar contraseña
    const isValidPassword = await bcrypt.compare(password, user.password);

    if (!isValidPassword) {
      return res.status(401).json({
        error: 'Authentication failed',
        message: 'Invalid email or password'
      });
    }

    // Verificar si el email está verificado
    if (!user.verified) {
      return res.status(403).json({
        error: 'Email not verified',
        message: 'Please verify your email before logging in'
      });
    }

    // Generar token JWT
    const token = jwt.sign(
      { userId: user.id, email: user.email },
      ENV.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '7d' }
    );

    return res.json({
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        verified: user.verified,
        onboardingCompleted: user.onboardingCompleted
      }
    });
  } catch (error) {
    logger.error('Login error:', error);
    return res.status(500).json({
      error: 'Internal server error',
      message: 'Failed to login'
    });
  }
};

export const resendVerificationEmail = async (req: Request, res: Response) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const user = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });

    // Respuesta genérica por seguridad (no revelar si el email existe)
    if (!user || user.verified) {
      return res.status(200).json({ message: 'If the email exists and is unverified, a verification email has been sent' });
    }

    await sendVerificationEmailSafe(user.email, user.id, user.name);
    return res.status(200).json({ message: 'Verification email sent' });
  } catch (error) {
    logger.error('Resend verification email error:', error);
    return res.status(500).json({ error: 'Internal server error', message: 'Failed to resend verification email' });
  }
};

export const verifyEmail = async (req: Request, res: Response) => {
  try {
    let { email, token }: VerifyEmailRequest = req.body;

    // Normalizar email a minúsculas
    email = email.toLowerCase().trim();

    if (!email || !token) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Email and token are required'
      });
    }

    // Buscar usuario
    const user = await prisma.user.findUnique({
      where: { email }
    });

    if (!user) {
      return res.status(404).json({
        error: 'User not found',
        message: 'Invalid email'
      });
    }

    if (user.verified) {
      return res.status(400).json({
        error: 'Already verified',
        message: 'Email is already verified'
      });
    }

    // Verificar token HMAC firmado
    const tokenData = verifyVerificationToken(token);
    if (!tokenData || tokenData.userId !== user.id) {
      return res.status(400).json({
        error: 'Invalid token',
        message: 'El enlace de verificación es inválido o ha expirado'
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { verified: true }
    });

    return res.json({
      message: 'Email verified successfully',
      user: {
        id: user.id,
        email: user.email,
        verified: true
      }
    });
  } catch (error) {
    logger.error('Verify email error:', error);
    return res.status(500).json({
      error: 'Internal server error',
      message: 'Failed to verify email'
    });
  }
};

/**
 * Genera HTML para la página de respuesta de verificación de email
 * Mismo estilo y branding que el email de verificación (emailService.ts)
 */
function getVerificationResultHtml(success: boolean, message: string, detail: string): string {
  const statusIcon = success ? '&#10003;' : '&#10007;';
  const statusColor = success ? '#28a745' : '#dc3545';
  const buttonText = success ? 'Abrir FinZen AI' : 'Contactar Soporte';
  const buttonHref = success ? 'finzenai://' : 'mailto:info@finzenai.com';

  return `<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${success ? 'Cuenta Verificada' : 'Error de Verificación'} - FinZen AI</title>
    <style>
        body {
            margin: 0;
            padding: 0;
            font-family: 'Arial', sans-serif;
            background-color: #f4f6f9;
            color: #333;
            line-height: 1.6;
        }
        .email-container {
            max-width: 600px;
            margin: 40px auto;
            background-color: #ffffff;
            border-radius: 10px;
            overflow: hidden;
            box-shadow: 0 4px 12px rgba(0,0,0,0.1);
        }
        .header {
            background-color: #204274;
            padding: 40px 20px;
            text-align: center;
            color: white;
        }
        .header p {
            margin: 10px 0 0 0;
            font-size: 16px;
            opacity: 0.9;
        }
        .content {
            padding: 40px 30px;
            text-align: center;
        }
        .status-icon {
            width: 80px;
            height: 80px;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            margin: 0 auto 25px;
            font-size: 40px;
            color: white;
            background-color: ${statusColor};
        }
        .status-message {
            font-size: 22px;
            font-weight: bold;
            color: #2c3e50;
            margin-bottom: 15px;
        }
        .status-detail {
            font-size: 16px;
            color: #6c757d;
            margin-bottom: 30px;
            line-height: 1.5;
        }
        .confirm-button {
            display: inline-block;
            padding: 15px 40px;
            background-color: #204274;
            color: white;
            text-decoration: none;
            border-radius: 8px;
            font-size: 18px;
            font-weight: bold;
            transition: transform 0.2s;
        }
        .confirm-button:hover {
            transform: translateY(-2px);
        }
        .divider {
            height: 2px;
            background-color: #204274;
            margin: 20px 30px;
            border: none;
        }
        .footer {
            padding: 20px;
            text-align: center;
            background-color: #f8f9fa;
            color: #6c757d;
            font-size: 14px;
        }
        .footer a {
            color: #204274;
            text-decoration: none;
        }
        @media (max-width: 600px) {
            .content {
                padding: 20px 15px;
            }
            .header {
                padding: 30px 15px;
            }
            .confirm-button {
                padding: 15px 30px;
                font-size: 16px;
            }
        }
    </style>
</head>
<body>
    <div class="email-container">
        <!-- Header -->
        <div class="header">
            <img src="https://finzenai.com/logo_email.png" alt="FinZen AI" width="150"
                style="display: block; margin: 0 auto 20px; border: none; outline: none; text-decoration: none;" />
            <p>Tu copiloto financiero</p>
        </div>

        <!-- Content -->
        <div class="content">
            <div class="status-icon">${statusIcon}</div>
            <div class="status-message">${message}</div>
            <p class="status-detail">${detail}</p>
            <a href="${buttonHref}" class="confirm-button">${buttonText}</a>
        </div>

        <hr class="divider">

        <!-- Footer -->
        <div class="footer">
            <p>
                <strong>FinZen AI</strong> - Transformando vidas a través de la inteligencia financiera<br>
                <a href="https://finzenai.com">finzenai.com</a> |
                <a href="mailto:info@finzenai.com">info@finzenai.com</a>
            </p>
            <p style="margin-top: 15px; font-size: 12px;">
                &copy; 2026 FinZen AI. Todos los derechos reservados.<br>
                <a href="https://finzenai.com/privacy">Política de Privacidad</a> |
                <a href="https://finzenai.com/terms">Términos de Servicio</a>
            </p>
        </div>
    </div>
</body>
</html>`;
}

/**
 * GET /api/auth/verify-email-link
 * Verifica email desde el link del correo electrónico (click desde email)
 */
export const verifyEmailFromLink = async (req: Request, res: Response) => {
  try {
    let email = req.query.email as string;
    const token = req.query.token as string;

    // Normalizar email a minúsculas
    email = email.toLowerCase().trim();

    if (!email || !token) {
      return res.status(400).send(getVerificationResultHtml(
        false,
        'Enlace inválido',
        'El enlace de verificación es inválido o está incompleto. Por favor solicita un nuevo correo de verificación desde la aplicación.'
      ));
    }

    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
      return res.status(404).send(getVerificationResultHtml(
        false,
        'Cuenta no encontrada',
        'No encontramos una cuenta asociada a este correo electrónico. Verifica que te registraste con este email.'
      ));
    }

    if (user.verified) {
      return res.send(getVerificationResultHtml(
        true,
        '¡Tu cuenta ya estaba verificada!',
        'Ya puedes iniciar sesión en la aplicación.'
      ));
    }

    // Verificar token HMAC firmado
    const tokenData = verifyVerificationToken(token);
    if (!tokenData || tokenData.userId !== user.id) {
      return res.status(400).send(getVerificationResultHtml(
        false,
        'Enlace inválido o expirado',
        'El enlace de verificación ha expirado (24 horas) o es inválido. Por favor solicita un nuevo correo de verificación desde la aplicación.'
      ));
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { verified: true }
    });

    logger.log(`✅ Email verificado via link para: ${email}`);

    return res.send(getVerificationResultHtml(
      true,
      '¡Tu cuenta ha sido verificada exitosamente!',
      'Ya puedes iniciar sesión en la aplicación FinZen AI.'
    ));
  } catch (error) {
    logger.error('Verify email from link error:', error);
    return res.status(500).send(getVerificationResultHtml(
      false,
      'Error del servidor',
      'Ocurrió un error inesperado. Por favor intenta nuevamente más tarde o contacta a soporte.'
    ));
  }
};

/**
 * POST /api/auth/verify-email-with-attribution
 *
 * Verifica el email del usuario Y matchea su attribution (UTMs/click_ids/source).
 * Llamado por la landing page /verify cuando el user hace click en el link del email.
 *
 * Body: { token, email, anonymousId? }
 *
 * Flujo:
 *  1. Valida HMAC token + email (mismo flujo que GET /verify-email-link)
 *  2. Marca user.verified = true
 *  3. Best-effort: matchea attribution_events por anonymousId (si vino del localStorage)
 *     o por IP+UserAgent (fallback) y popula UserAttribution
 *  4. Backfill userId en los attribution_events que matchearon
 *
 * El paso 3 NO bloquea ni falla la verificación — si no hay match,
 * el user simplemente queda como "Directo" en el dashboard.
 *
 * Respuesta JSON: { success, alreadyVerified, message }
 */
const ATTRIBUTION_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Ventana del fallback IP+device para attribution match.
// Realista: el flujo "click ad → landing → install → register → verify email"
// dura típicamente 5-15 minutos. 75 min cubre ~95% de casos sin abrir mucho
// la puerta a falsos positivos por otra persona en la misma wifi.
const IP_DEVICE_MATCH_WINDOW_MS = 75 * 60 * 1000;

/**
 * Extrae un fingerprint de "plataforma + OS major" del User-Agent.
 * Sobrevive entre webviews distintos en el mismo dispositivo (Meta in-app vs
 * Safari vs Gmail webview todos tienen el mismo "iPhone; CPU iPhone OS XX").
 *
 * Devuelve un substring que se puede usar con `contains` de Prisma.
 * Ej: "iPhone; CPU iPhone OS 18", "Android 14".
 */
function extractDeviceFingerprint(ua: string | null): string | null {
  if (!ua) return null;

  const iphone = ua.match(/iPhone;\s*CPU\s*iPhone\s*OS\s*(\d+)/i);
  if (iphone) return `iPhone; CPU iPhone OS ${iphone[1]}`;

  const ipad = ua.match(/iPad;\s*CPU\s*OS\s*(\d+)/i);
  if (ipad) return `iPad; CPU OS ${ipad[1]}`;

  const android = ua.match(/Android\s+(\d+)/i);
  if (android) return `Android ${android[1]}`;

  return null;
}

async function matchAndPopulateAttribution(
  userId: string,
  anonymousId: string | null,
  ipAddress: string | null,
  userAgent: string | null
): Promise<void> {
  // DIAGNÓSTICO: usar logger.error para que se vea en producción.
  logger.error(`[Attribution] ▶ Iniciando match para user=${userId} | anonymousId=${anonymousId ?? 'NULL'} | ip=${ipAddress ?? 'NULL'} | ua="${userAgent ?? 'NULL'}"`);

  // 1. Buscar primero por anonymousId (señal más confiable)
  let events = anonymousId
    ? await prisma.attributionEvent.findMany({
        where: {
          anonymousId,
          source: { not: null },
        },
        orderBy: { eventTime: 'asc' },
        take: 50,
      })
    : [];

  let matchMethod: 'anonymousId' | 'ip+device' | 'none' = events.length > 0 ? 'anonymousId' : 'none';

  logger.error(`[Attribution] · Búsqueda por anonymousId → ${events.length} eventos encontrados`);

  // 2. Fallback: IP + plataforma + OS major en ventana corta.
  // Razón del cambio vs UA exacto: el UA cambia entre webviews del mismo
  // teléfono (Meta in-app vs Safari vs Gmail), pero la plataforma y OS major
  // se mantienen. Ventana corta protege contra falsos positivos en wifi
  // compartida (más detalle en IP_DEVICE_MATCH_WINDOW_MS).
  const deviceFingerprint = extractDeviceFingerprint(userAgent);
  if (events.length === 0 && ipAddress && deviceFingerprint) {
    const windowStart = new Date(Date.now() - IP_DEVICE_MATCH_WINDOW_MS);
    events = await prisma.attributionEvent.findMany({
      where: {
        ipAddress,
        userAgent: { contains: deviceFingerprint },
        userId: null,
        source: { not: null },
        eventTime: { gte: windowStart },
      },
      orderBy: { eventTime: 'asc' },
      take: 50,
    });
    if (events.length > 0) matchMethod = 'ip+device';
    logger.error(`[Attribution] · Fallback IP+device (fingerprint="${deviceFingerprint}", ventana=${IP_DEVICE_MATCH_WINDOW_MS / 60000}min) → ${events.length} eventos encontrados`);
  } else if (events.length === 0) {
    logger.error(`[Attribution] · Fallback IP+device NO ejecutado | ipAddress=${ipAddress ? 'OK' : 'NULL'} | fingerprint=${deviceFingerprint ?? 'NULL'}`);
  }

  if (events.length === 0) {
    logger.error(`[Attribution] ❌ SIN MATCH para user=${userId} — queda como Directo`);
    return;
  }

  const firstTouch = events[0];
  const lastTouch = events[events.length - 1];

  // Click IDs: el más reciente que tenga alguno (priorizamos last-touch)
  const clickIdEvent = [...events].reverse().find(e => e.fbclid || e.ttclid || e.gclid);

  const attributionData = {
    firstTouchSource: firstTouch.source,
    firstTouchMedium: firstTouch.medium,
    firstTouchCampaign: firstTouch.campaign,
    firstTouchLandingPage: firstTouch.pageUrl,
    firstTouchAt: firstTouch.eventTime,
    lastTouchSource: lastTouch.source,
    lastTouchMedium: lastTouch.medium,
    lastTouchCampaign: lastTouch.campaign,
    lastTouchAt: lastTouch.eventTime,
    signupFbclid: clickIdEvent?.fbclid ?? null,
    signupTtclid: clickIdEvent?.ttclid ?? null,
    signupGclid: clickIdEvent?.gclid ?? null,
    signupIpAddress: ipAddress,
    signupUserAgent: userAgent,
  };

  await prisma.userAttribution.upsert({
    where: { userId },
    create: { userId, ...attributionData },
    update: attributionData,
  });

  // Backfill userId en los eventos que matchearon (solo los que NO tenían userId)
  await prisma.attributionEvent.updateMany({
    where: {
      id: { in: events.map(e => e.id) },
      userId: null,
    },
    data: { userId },
  });

  logger.error(`[Attribution] ✅ MATCH para user=${userId} via ${matchMethod} | ${events.length} eventos | firstTouch="${firstTouch.source}/${firstTouch.campaign ?? '-'}" | lastTouch="${lastTouch.source}/${lastTouch.campaign ?? '-'}"`);
}

export const verifyEmailWithAttribution = async (req: Request, res: Response) => {
  try {
    const { token, email: rawEmail, anonymousId } = req.body ?? {};

    if (typeof token !== 'string' || typeof rawEmail !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Token y email son requeridos.',
      });
    }

    const email = rawEmail.toLowerCase().trim();

    // anonymousId opcional pero si viene debe ser UUID válido
    if (anonymousId !== undefined && anonymousId !== null && anonymousId !== '') {
      if (typeof anonymousId !== 'string' || !ATTRIBUTION_UUID_REGEX.test(anonymousId)) {
        return res.status(400).json({
          success: false,
          error: 'anonymousId inválido.',
        });
      }
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      return res.status(404).json({
        success: false,
        error: 'No encontramos una cuenta asociada a este correo.',
      });
    }

    if (user.verified) {
      return res.json({
        success: true,
        alreadyVerified: true,
        message: '¡Tu cuenta ya estaba verificada!',
      });
    }

    const tokenData = verifyVerificationToken(token);
    if (!tokenData || tokenData.userId !== user.id) {
      return res.status(400).json({
        success: false,
        error: 'El enlace ha expirado (24 horas) o es inválido. Solicita un nuevo correo desde la app.',
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { verified: true }
    });

    logger.error(`[Attribution] ▶ Endpoint /verify-email-with-attribution para email=${email} | bodyAnonymousId=${anonymousId ?? 'NULL/no-enviado'}`);
    logger.log(`✅ Email verificado via landing para: ${email}`);

    // Best-effort attribution matching — fire-and-forget, NO bloquea respuesta
    const ipAddress = clientIp(req);
    const userAgent = req.get('user-agent') ?? null;
    const trimmedAnonId = (typeof anonymousId === 'string' && anonymousId.trim() !== '') ? anonymousId : null;

    void matchAndPopulateAttribution(user.id, trimmedAnonId, ipAddress, userAgent)
      .catch((err) => {
        logger.warn(`[Auth] Error matching attribution para user ${user.id}:`, err);
      });

    return res.json({
      success: true,
      alreadyVerified: false,
      message: '¡Tu cuenta ha sido verificada exitosamente!',
    });
  } catch (error) {
    logger.error('Verify email with attribution error:', error);
    return res.status(500).json({
      success: false,
      error: 'Error del servidor. Por favor intenta nuevamente más tarde.',
    });
  }
};

// Función para generar código de 6 dígitos
const generateResetCode = (): string => {
  return crypto.randomInt(100000, 1000000).toString();
};

export const forgotPassword = async (req: Request, res: Response) => {
  try {
    let { email } = req.body;

    // Normalizar email a minúsculas
    email = email.toLowerCase().trim();

    if (!email) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Email is required'
      });
    }

    const user = await prisma.user.findUnique({
      where: { email }
    });

    if (!user) {
      // Por seguridad, no revelamos si el email existe o no
      return res.json({
        message: 'Si existe una cuenta con ese email, se ha enviado un código de recuperación'
      });
    }

    // Generar código de 6 dígitos
    const resetCode = generateResetCode();
    const resetCodeExpires = new Date(Date.now() + 15 * 60 * 1000); // 15 minutos

    // Guardar código en la base de datos
    await prisma.user.update({
      where: { id: user.id },
      data: {
        resetCode,
        resetCodeExpires
      }
    });

    // Enviar email con código de 6 dígitos
    await sendPasswordResetEmail(user.email, resetCode, user.name);

    return res.json({
      message: 'Si existe una cuenta con ese email, se ha enviado un código de recuperación'
    });
  } catch (error) {
    logger.error('Forgot password error:', error);
    return res.status(500).json({
      error: 'Internal server error',
      message: 'Failed to process password reset request'
    });
  }
};

export const resetPassword = async (req: Request, res: Response) => {
  try {
    let { email, resetCode, newPassword } = req.body;

    // Normalizar email a minúsculas
    email = email.toLowerCase().trim();

    if (!email || !resetCode || !newPassword) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Email, código de verificación y nueva contraseña son requeridos'
      });
    }

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        error: 'Validation error',
        message: `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres`
      });
    }

    // Buscar el usuario con el código de reset válido
    const user = await prisma.user.findUnique({
      where: { email }
    });

    if (!user || !user.resetCode || !user.resetCodeExpires) {
      return res.status(400).json({
        error: 'Invalid request',
        message: 'Código de verificación inválido o expirado'
      });
    }

    // Verificar si el código coincide
    if (user.resetCode !== resetCode) {
      return res.status(400).json({
        error: 'Invalid code',
        message: 'El código de verificación es incorrecto'
      });
    }

    // Verificar si el código no ha expirado
    if (new Date() > user.resetCodeExpires) {
      return res.status(400).json({
        error: 'Expired code',
        message: 'El código de verificación ha expirado. Solicita uno nuevo'
      });
    }

    // Hashear la nueva contraseña
    const hashedPassword = await bcrypt.hash(newPassword, 12);

    // Actualizar la contraseña y limpiar los campos de reset
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        resetCode: null,
        resetCodeExpires: null
      }
    });

    return res.json({
      message: 'Tu contraseña ha sido actualizada exitosamente'
    });
  } catch (error) {
    logger.error('Reset password error:', error);
    return res.status(500).json({
      error: 'Internal server error',
      message: 'Error al restablecer la contraseña'
    });
  }
};

export const changePassword = async (req: Request, res: Response) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Usuario no autenticado'
      });
    }

    // Validaciones básicas
    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'La contraseña actual y la nueva contraseña son requeridas'
      });
    }

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        error: 'Validation error',
        message: `La nueva contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres`
      });
    }

    // Obtener usuario actual
    const user = await prisma.user.findUnique({
      where: { id: userId }
    });

    if (!user) {
      return res.status(404).json({
        error: 'User not found',
        message: 'Usuario no encontrado'
      });
    }

    // SSO-only accounts no tienen contraseña que cambiar.
    if (!user.password) {
      return res.status(400).json({
        error: 'No password set',
        message: 'Esta cuenta usa inicio de sesión con Apple o Google y no tiene contraseña.'
      });
    }

    // Verificar contraseña actual
    const isValidCurrentPassword = await bcrypt.compare(currentPassword, user.password);

    if (!isValidCurrentPassword) {
      return res.status(400).json({
        error: 'Invalid password',
        message: 'La contraseña actual es incorrecta'
      });
    }

    // Verificar que la nueva contraseña sea diferente
    const isSamePassword = await bcrypt.compare(newPassword, user.password);

    if (isSamePassword) {
      return res.status(400).json({
        error: 'Same password',
        message: 'La nueva contraseña debe ser diferente a la actual'
      });
    }

    // Encriptar nueva contraseña
    const hashedNewPassword = await bcrypt.hash(newPassword, 12);

    // Actualizar contraseña
    await prisma.user.update({
      where: { id: userId },
      data: { password: hashedNewPassword }
    });

    return res.json({
      message: 'Contraseña cambiada exitosamente'
    });

  } catch (error) {
    logger.error('Change password error:', error);
    return res.status(500).json({
      error: 'Internal server error',
      message: 'Error al cambiar la contraseña'
    });
  }
};

// Verificar elegibilidad para trial (antes de registro)
export const checkTrialEligibility = async (req: Request, res: Response) => {
  try {
    const { deviceId } = req.body;

    // Si no se proporciona deviceId, asumimos que es elegible (por ahora)
    if (!deviceId) {
      return res.json({
        eligible: true,
        message: 'Dispositivo elegible para período de prueba'
      });
    }

    // Verificar si el dispositivo ya usó un trial
    const deviceUsedTrial = await TrialScheduler.hasDeviceUsedTrial(deviceId);

    if (deviceUsedTrial) {
      return res.json({
        eligible: false,
        reason: 'DEVICE_ALREADY_USED_TRIAL',
        message: 'Este dispositivo ya utilizó el período de prueba gratuito'
      });
    }

    return res.json({
      eligible: true,
      message: 'Dispositivo elegible para período de prueba'
    });

  } catch (error) {
    logger.error('Check trial eligibility error:', error);
    return res.status(500).json({
      error: 'Internal server error',
      message: 'Error al verificar elegibilidad'
    });
  }
};

// Obtener perfil del usuario
export const getProfile = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Usuario no autenticado' });
    }

    const found = await prisma.user.findUnique({
      where: { id: userId },
      select: { ...USER_PROFILE_SELECT, authProvider: true, password: true }
    });

    if (!found) {
      return res.status(404).json({ error: 'User not found', message: 'Usuario no encontrado' });
    }

    // La contraseña NUNCA sale; solo si existe. La app lo usa para pedir
    // contraseña o "ELIMINAR" al borrar la cuenta (cuentas Google/Apple no tienen).
    const { password, ...user } = found;
    return res.json({ ...user, hasPassword: !!password });
  } catch (error) {
    logger.error('Get profile error:', error);
    return res.status(500).json({ error: 'Internal server error', message: 'Error al obtener perfil' });
  }
};

// Actualizar perfil del usuario
export const updateProfile = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Usuario no autenticado' });
    }

    const { email, phone, birthDate, country, state, city, currency, preferredLanguage, occupation, company, onboardingCompleted } = req.body;
    // Quitar espacios sobrantes del nombre (mismo criterio que en register)
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : req.body.name;
    const lastName = typeof req.body.lastName === 'string' ? req.body.lastName.trim() : req.body.lastName;

    // 1. Validar datos
    const validation = validateProfileData({ ...req.body, name, lastName });
    if (!validation.valid) {
      return res.status(400).json({ error: 'Validation error', message: validation.error });
    }

    // 2. Verificar email único
    if (await isEmailTakenByOther(email, userId)) {
      return res.status(409).json({ error: 'Email already exists', message: 'Ya existe una cuenta con este email' });
    }

    // 2.b — Logging defensivo (modo MONITOR ONLY).
    // Si el cliente intenta marcar onboardingCompleted=true vía este endpoint legacy,
    // verificar que sea un caso legítimo (existe perfil en tabla Onboarding o ya saltó).
    // Si NO lo es, loguear con error para visibilidad — esto es el bug que dejó 205 rotos.
    // Por ahora NO bloqueamos para mantener backward compat con app vieja en producción.
    // Cuando la app nueva esté ampliamente distribuida, considerar activar enforcement
    // estricto vía env var ENFORCE_ONBOARDING_INTEGRITY.
    if (onboardingCompleted === true) {
      try {
        const [existingProfile, currentUser] = await Promise.all([
          prisma.onboarding.findUnique({ where: { userId }, select: { id: true } }),
          prisma.user.findUnique({ where: { id: userId }, select: { onboardingMethod: true, onboardingCompleted: true } }),
        ]);
        const isLegitimate =
          !!existingProfile ||
          currentUser?.onboardingMethod === 'skipped' ||
          currentUser?.onboardingCompleted === true;
        if (!isLegitimate) {
          logger.error(
            `[Auth] updateProfile marcó onboardingCompleted=true sin perfil — userId=${userId}. ` +
            `Bug latente del frontend (detección por keywords). Considerar usar /auth/onboarding/complete en su lugar.`
          );
        }
      } catch (logErr) {
        // El logging defensivo nunca debe romper el flujo principal.
        logger.error('[Auth] Error en logging defensivo de updateProfile:', logErr);
      }
    }

    // 3. Actualizar usuario
    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        name, lastName, email,
        phone: phone || null,
        birthDate: birthDate ? new Date(birthDate) : null,
        country, state: state || null, city: city || null,
        currency, preferredLanguage,
        occupation: occupation || null, company,
        ...(typeof onboardingCompleted === 'boolean' && { onboardingCompleted })
      },
      select: USER_PROFILE_SELECT
    });

    return res.json({ message: 'Perfil actualizado exitosamente', user: updatedUser });
  } catch (error) {
    logger.error('Update profile error:', error);
    return res.status(500).json({ error: 'Internal server error', message: 'Error al actualizar perfil' });
  }
};

/**
 * DELETE /api/auth/account
 * Elimina la cuenta del usuario y todos sus datos.
 * Confirmación:
 *  - Cuenta con contraseña → body { password }.
 *  - Cuenta Apple sin contraseña desde iOS → body { appleIdentityToken, appleAuthorizationCode }
 *    (Face ID). Se verifica que sea el mismo Apple ID y se revoca el acceso.
 *  - Cuenta Google/Apple sin contraseña → body { confirmation: "ELIMINAR" }.
 * Los fallos de confirmación responden 400 (nunca 401): las apps toman
 * cualquier 401 como sesión vencida y cierran la sesión. `error` y `message`
 * llevan el mismo texto en español porque iOS muestra `error` y Android `message`.
 */
const PALABRA_CONFIRMAR_ELIMINACION = 'ELIMINAR';

export const deleteAccount = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Usuario no autenticado' });
    }

    const { password, confirmation, appleIdentityToken, appleAuthorizationCode } = req.body ?? {};
    let codigoAppleParaRevocar: string | null = null;

    // Verificar que el usuario existe
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ error: 'Not found', message: 'Usuario no encontrado' });
    }

    const rechazar = (code: string, texto: string) =>
      res.status(400).json({ error: texto, message: texto, code });

    if (user.password) {
      if (typeof password !== 'string' || !password) {
        return rechazar('PASSWORD_REQUIRED', 'La contraseña es requerida para eliminar la cuenta');
      }
      const isPasswordValid = await bcrypt.compare(password, user.password);
      if (!isPasswordValid) {
        return rechazar('INVALID_PASSWORD', 'La contraseña es incorrecta');
      }
    } else if (appleIdentityToken !== undefined) {
      // Cuenta Apple confirmando con Face ID (app iOS): el identityToken prueba
      // que es el mismo Apple ID de la cuenta; el authorizationCode sirve para
      // revocar el acceso de "Iniciar sesión con Apple" (exigido por Apple).
      if (!user.appleSub) {
        return rechazar('APPLE_NOT_LINKED', `Tu cuenta no está vinculada a Apple. Escribe ${PALABRA_CONFIRMAR_ELIMINACION} para confirmar.`);
      }
      let appleSub: string;
      try {
        if (typeof appleIdentityToken !== 'string' || !appleIdentityToken) throw new Error('identityToken vacío');
        appleSub = (await verifyAppleIdentityToken(appleIdentityToken)).sub;
      } catch (err: any) {
        logger.error(`[DeleteAccount] identityToken de Apple inválido para ${userId}: ${err?.message ?? err}`);
        return rechazar('APPLE_INVALID', 'No pudimos verificar tu Apple ID. Inténtalo de nuevo.');
      }
      if (appleSub !== user.appleSub) {
        return rechazar('APPLE_MISMATCH', 'Ese Apple ID no es el de tu cuenta. Usa el mismo con el que te registraste.');
      }
      if (typeof appleAuthorizationCode === 'string' && appleAuthorizationCode) {
        codigoAppleParaRevocar = appleAuthorizationCode;
      }
    } else {
      // Cuenta creada con Google/Apple: no hay contraseña que pedir.
      if (confirmation === undefined) {
        // Versión vieja de la app: solo sabe mandar contraseña.
        return rechazar(
          'SSO_UPDATE_REQUIRED',
          'Tu cuenta usa Google o Apple y no tiene contraseña. Actualiza FinZen AI a la última versión para eliminarla, o escríbenos a info@finzenai.com.'
        );
      }
      const ok = typeof confirmation === 'string'
        && confirmation.trim().toUpperCase() === PALABRA_CONFIRMAR_ELIMINACION;
      if (!ok) {
        return rechazar('CONFIRMATION_REQUIRED', `Escribe ${PALABRA_CONFIRMAR_ELIMINACION} para confirmar.`);
      }
    }

    // Revocar el acceso de Apple ANTES de borrar (si falla, se borra igual:
    // nunca dejamos a alguien sin poder eliminar su cuenta por culpa de Apple).
    if (codigoAppleParaRevocar) {
      const revocado = await revokeAppleWithAuthorizationCode(codigoAppleParaRevocar).catch(() => false);
      if (!revocado) {
        logger.error(`[DeleteAccount] No se pudo revocar el acceso de Apple de ${userId}; la cuenta se elimina igual.`);
      }
    }

    logger.log(`🗑️ Iniciando eliminación de cuenta para: ${user.email}`);

    // Eliminar todo en una transacción atómica
    await prisma.$transaction(async (tx) => {
      // TrialDeviceRegistry no tiene cascade intencionalmente (anti-abuso:
      // el registro del dispositivo debe persistir para evitar trials repetidos)
      // No se borra.

      // Eliminar User — cascade borra automáticamente todas las relaciones:
      // Transaction, Budget, Onboarding, Goal, GamificationEvent, FinScoreHistory,
      // UserStreak, UserBadge, ChallengeParticipant, Subscription, Payment,
      // EmailConnection (+BankEmailFilter, ImportedBankEmail, EmailSyncLog),
      // UserDevice, NotificationPreferences, NotificationLog, UserTipHistory,
      // PaymentReminder, ReferralCode, Referral, ReferralReward,
      // MerchantCategoryMapping, WeeklyReport
      await tx.user.delete({ where: { id: userId } });
    });

    logger.log(`✅ Cuenta eliminada exitosamente: ${user.email}`);

    return res.json({ message: 'Cuenta eliminada exitosamente. Todos tus datos han sido borrados.' });
  } catch (error) {
    logger.error('Delete account error:', error);
    return res.status(500).json({ error: 'Internal server error', message: 'Error al eliminar la cuenta' });
  }
};