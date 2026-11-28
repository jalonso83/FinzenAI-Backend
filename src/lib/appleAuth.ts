import { createRemoteJWKSet, jwtVerify, SignJWT, importPKCS8 } from 'jose';
import { ENV } from '../config/env';
import { logger } from '../utils/logger';

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URL = new URL('https://appleid.apple.com/auth/keys');

// jose cachea las llaves automáticamente (TTL ~10 min por defecto).
const APPLE_JWKS = createRemoteJWKSet(APPLE_JWKS_URL);

export interface AppleVerifiedToken {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  isPrivateRelay: boolean;
}

/**
 * Verifica el identityToken JWT que envía Apple Sign-In.
 *
 * Pasos:
 *  1. Verifica la firma RS256 contra las llaves públicas de Apple (JWKS).
 *  2. Valida iss === https://appleid.apple.com.
 *  3. Valida aud === bundle ID de la app iOS (APPLE_BUNDLE_ID).
 *  4. Valida que no esté expirado (exp > now), jose lo hace automáticamente.
 *
 * Si todo OK retorna sub (ID estable del usuario en Apple) + email + flags.
 * Si falla cualquier validación lanza Error.
 *
 * Notas sobre el email:
 *  - Apple solo incluye email en el PRIMER login. En logins subsecuentes el
 *    campo puede no venir. Por eso el flujo de linkeo busca primero por sub.
 *  - Si el usuario eligió "Hide my email", email termina en @privaterelay.appleid.com.
 *    Es un email válido — Apple reenvía los correos al email real del usuario.
 */
export async function verifyAppleIdentityToken(identityToken: string): Promise<AppleVerifiedToken> {
  const { payload } = await jwtVerify(identityToken, APPLE_JWKS, {
    issuer: APPLE_ISSUER,
    audience: ENV.APPLE_BUNDLE_ID,
  });

  const sub = typeof payload.sub === 'string' ? payload.sub : null;
  if (!sub) {
    throw new Error('Apple identityToken sin claim sub');
  }

  const email = typeof payload.email === 'string' ? payload.email : null;
  // Apple manda email_verified como string "true" / "false" en algunos casos.
  const rawVerified = payload.email_verified;
  const emailVerified = rawVerified === true || rawVerified === 'true';
  const isPrivateRelay = !!email && email.endsWith('@privaterelay.appleid.com');

  if (!email) {
    logger.warn('[AppleAuth] identityToken sin email — probable login subsecuente. Linkeo por sub.');
  }

  return { sub, email, emailVerified, isPrivateRelay };
}

// ─── Revocación (eliminar cuenta) ─────────────────────────────────────────
// Apple exige revocar el acceso de "Iniciar sesión con Apple" cuando el
// usuario borra su cuenta (guideline 5.1.1(v)). No guardamos tokens de Apple:
// la app pide un authorizationCode fresco (Face ID) al eliminar, aquí se
// cambia por un token y se revoca. Así sirve también para cuentas antiguas.

const APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token';
const APPLE_REVOKE_URL = 'https://appleid.apple.com/auth/revoke';
const APPLE_TIMEOUT_MS = 10_000;

/** client_secret = JWT ES256 firmado con la clave .p8 (vale 5 min). */
async function crearClientSecretApple(): Promise<string> {
  // En Railway la clave puede venir con los saltos de línea escapados.
  const pem = ENV.APPLE_PRIVATE_KEY.replace(/\\n/g, '\n').trim();
  const key = await importPKCS8(pem, 'ES256');
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: ENV.APPLE_KEY_ID })
    .setIssuer(ENV.APPLE_TEAM_ID)
    .setSubject(ENV.APPLE_BUNDLE_ID)
    .setAudience(APPLE_ISSUER)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

async function postApple(url: string, form: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(APPLE_TIMEOUT_MS),
  });
}

/**
 * Cambia el authorizationCode por un token y lo revoca. Nunca lanza: devuelve
 * true si Apple confirmó la revocación. Un fallo NO debe impedir borrar la
 * cuenta; queda en el log (logger.error, que es lo que se ve en producción).
 */
export async function revokeAppleWithAuthorizationCode(authorizationCode: string): Promise<boolean> {
  if (!ENV.APPLE_PRIVATE_KEY || !ENV.APPLE_KEY_ID || !ENV.APPLE_TEAM_ID) {
    logger.error('[AppleAuth] Revocación omitida: faltan APPLE_PRIVATE_KEY / APPLE_KEY_ID / APPLE_TEAM_ID');
    return false;
  }
  try {
    const clientSecret = await crearClientSecretApple();
    const base = { client_id: ENV.APPLE_BUNDLE_ID, client_secret: clientSecret };

    const tokenRes = await postApple(APPLE_TOKEN_URL, {
      ...base,
      code: authorizationCode,
      grant_type: 'authorization_code',
    });
    const tokenBody: any = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok) {
      logger.error(`[AppleAuth] /auth/token falló (${tokenRes.status}): ${tokenBody?.error ?? 'sin detalle'}`);
      return false;
    }
    const token: string | undefined = tokenBody.refresh_token || tokenBody.access_token;
    const hint = tokenBody.refresh_token ? 'refresh_token' : 'access_token';
    if (!token) {
      logger.error('[AppleAuth] /auth/token no devolvió refresh_token ni access_token');
      return false;
    }

    const revokeRes = await postApple(APPLE_REVOKE_URL, { ...base, token, token_type_hint: hint });
    if (!revokeRes.ok) {
      const detalle: any = await revokeRes.json().catch(() => ({}));
      logger.error(`[AppleAuth] /auth/revoke falló (${revokeRes.status}): ${detalle?.error ?? 'sin detalle'}`);
      return false;
    }
    return true;
  } catch (err: any) {
    logger.error(`[AppleAuth] Error revocando acceso de Apple: ${err?.message ?? err}`);
    return false;
  }
}
