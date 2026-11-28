import { prisma } from '../lib/prisma';
import { Prisma } from '@prisma/client';
import { getPlanFromPriceId, PLANS } from '../config/stripe';
import {
  FIXED_OPERATING_COSTS,
  TOTAL_FIXED_MONTHLY,
  PAYMENT_FEES,
} from '../config/operatingCosts';
import { logger } from '../utils/logger';
import { ENV } from '../config/env';

interface UsersListQuery {
  page?: string;
  limit?: string;
  search?: string;
  plan?: string;
  status?: string;
  country?: string;
  cohort?: string; // 'Histórico' | 'Directo' | 'Atribuido'
  sortBy?: string;
  sortOrder?: string;
}

interface DateRange {
  from: Date;
  to: Date;
  prevFrom: Date;
  prevTo: Date;
}

// Los días del filtro son días de RD (UTC-4 todo el año, sin horario de verano).
// Antes se cortaban en la TZ del proceso (UTC en Railway): el rango "12-jul"
// empezaba a las 8 p. m. del 11 en RD y no casaba con las gráficas, que rotulan
// cada día en hora RD (un mes salía con 32 días).
const RD_OFFSET = '-04:00';

/** Fecha (YYYY-MM-DD) que marca el calendario de RD en ese instante. */
function rdDateOf(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santo_Domingo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function rdDayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000${RD_OFFSET}`);
}

function rdDayEnd(day: string): Date {
  return new Date(`${day}T23:59:59.999${RD_OFFSET}`);
}

/** El dashboard manda YYYY-MM-DD; si llega un ISO completo se toma su día en RD. */
function toRdDay(raw: string, param: 'from' | 'to'): string {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : (() => {
    const d = new Date(raw);
    return isNaN(d.getTime()) ? '' : rdDateOf(d);
  })();
  if (!day || isNaN(rdDayStart(day).getTime())) throw new Error(`Invalid "${param}" date parameter`);
  return day;
}

function parseDateRange(query: { from?: string; to?: string }): DateRange {
  const toDay = query.to ? toRdDay(query.to, 'to') : rdDateOf(new Date());
  const toRaw = rdDayEnd(toDay);

  const fromDay = query.from
    ? toRdDay(query.from, 'from')
    : rdDateOf(new Date(toRaw.getTime() - 30 * 24 * 60 * 60 * 1000));
  const fromRaw = rdDayStart(fromDay);

  if (fromRaw >= toRaw) throw new Error('"from" must be before "to"');

  // Período anterior: la misma cantidad de días, terminando el día antes de `from`
  const rangeDuration = toRaw.getTime() - fromRaw.getTime();
  const prevTo = new Date(fromRaw.getTime() - 1);
  const prevFrom = rdDayStart(rdDateOf(new Date(prevTo.getTime() - rangeDuration)));

  return { from: fromRaw, to: toRaw, prevFrom, prevTo };
}

function pctChange(current: number, previous: number): number {
  if (previous === 0) return current > 0 ? 100 : 0;
  return Math.round(((current - previous) / previous) * 10000) / 100;
}

// ─── Ventana de días en hora RD (getAcquisitionWindow) ───────────────────
// eventTime es TIMESTAMP(3) SIN zona y guarda UTC. Para cortar por día local
// convertimos los BORDES de la ventana a UTC, no la columna:
//   ('2026-07-20 00:00' AT TIME ZONE 'America/Santo_Domingo') AT TIME ZONE 'UTC'
// Así la comparación sigue usando el índice de eventTime y queda correcta
// aunque cambien las reglas de horario de verano.
const RD_TIMEZONE = 'America/Santo_Domingo';
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_WINDOW_DAYS = 370;

/** Fecha de hoy (YYYY-MM-DD) en hora RD, sin depender de la TZ del proceso. */
function todayInRD(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: RD_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/**
 * Última semana COMPLETA lunes→domingo en hora RD.
 * OJO: "completa" = ya terminó. Si esto corre un domingo, devuelve la semana
 * anterior, no la que está en curso — el job que lo consuma debe correr el lunes.
 */
function lastCompleteWeekRD(): { from: string; to: string } {
  const DAY_MS = 24 * 60 * 60 * 1000;
  // Medianoche UTC de la fecha de calendario RD: aritmética de días sin TZ de por medio.
  const today = new Date(`${todayInRD()}T00:00:00Z`);
  const daysSinceMonday = (today.getUTCDay() + 6) % 7; // 0 = lunes
  const thisMonday = today.getTime() - daysSinceMonday * DAY_MS;
  const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return { from: isoDay(thisMonday - 7 * DAY_MS), to: isoDay(thisMonday - DAY_MS) };
}

// Margen de seguridad para trackingStartDate (60s).
// Razón: cuando un user se registra, el flow es:
//   T=0ms      INSERT user (user.createdAt = T0)
//   T=200ms    ingestAttributionEvent dispara CompleteRegistration server-side
// Sin margen, ese mismo user quedaría categorizado como 'Histórico' porque
// user.createdAt < event.createdAt. 60s absorbe ese race condition con holgura
// (un user real que se registró 1 minuto antes del primer evento es legítimamente
// histórico). Valor empíricamente confirmado con caso azazazza887@gmail.com (263ms).
const TRACKING_START_MARGIN_MS = 60_000;

export class AdminService {
  /**
   * Calcula el momento desde el cual el sistema tiene tracking activo.
   * Usado por getUsersList (cohort filter) y getAcquisition (banner histórico).
   * Retorna null si aún no hay ningún evento capturado.
   */
  private static async getTrackingStartDate(): Promise<Date | null> {
    const firstEvent = await prisma.attributionEvent.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    if (!firstEvent) return null;
    return new Date(firstEvent.createdAt.getTime() - TRACKING_START_MARGIN_MS);
  }

  /**
   * Un trial por usuario con su fecha de inicio. Fuente única de "Trials
   * Iniciados", "Conversión Trial→Pago" y la serie mensual del Pulso.
   *
   * trial_device_registry sola ya no alcanza: solo se escribe cuando el
   * registro trae deviceId, y Google/Apple no lo mandan. Desde que el trial
   * arranca solo al registrarse (31-ago-2026) ~87% entra por SSO, así que la
   * tabla veía 68 de 507 trials de septiembre. Para quien no tiene fila, el
   * trial empezó al registrarse: se toma users.createdAt, pero solo desde el
   * 31-ago y solo si hasUsedTrial (ese día se mezclaron los dos regímenes).
   * Antes de esa fecha no se inventa ninguna: queda el registry como estaba.
   */
  private static readonly TRIAL_STARTS_SQL = `
    SELECT t."usedByUserId" AS "userId", t."usedAt" AS inicio
    FROM trial_device_registry t
    UNION ALL
    SELECT u.id AS "userId", u."createdAt" AS inicio
    FROM users u
    WHERE u."hasUsedTrial" = true
      AND u."createdAt" >= '2026-08-31T00:00:00Z'
      AND NOT EXISTS (SELECT 1 FROM trial_device_registry t2 WHERE t2."usedByUserId" = u.id)
  `;

  // ─── PULSE ───────────────────────────────────────────────
  static async getPulse(query: { from?: string; to?: string }) {
    const { from, to, prevFrom, prevTo } = parseDateRange(query);

    const [
      totalUsers,
      newRegistrations,
      prevRegistrations,
      activatedUsers,
      planDistribution,
      trialsActive,
      churnedCount,
      activeStartOfPeriod,
      enRecuperacionCount,
      marcadosParaCancelarCount,
      rebotesDelPeriodoCount,
      dauRaw,
      mauRaw,
      freeToPaidCount,
      totalFreeUsers,
      retentionD1Data,
      retentionD7Data,
      retentionD30Data,
      trialsStartedData,
      trialConversionsData,
      trialsByMonthData,
    ] = await Promise.all([
      // Total users
      prisma.user.count(),

      // New registrations in period
      prisma.user.count({
        where: { createdAt: { gte: from, lte: to } },
      }),

      // Previous period registrations
      prisma.user.count({
        where: { createdAt: { gte: prevFrom, lte: prevTo } },
      }),

      // Activated users in period: cohort with ≥1 transaction.
      // Definition aligned with funnel "Activación" stage in getUsersAnalytics.
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT u.id)::bigint as cnt FROM users u
        JOIN transactions t ON t."userId" = u.id
        WHERE u."createdAt" >= $1 AND u."createdAt" <= $2
      `, from, to),

      // Plan distribution
      prisma.subscription.groupBy({
        by: ['plan'],
        _count: { plan: true },
        where: { status: { in: ['ACTIVE', 'TRIALING'] } },
      }),

      // Active trials
      prisma.subscription.count({
        where: { status: 'TRIALING' },
      }),

      // Churn: bajas de pago selladas con `canceledAt` dentro del período.
      //
      // Antes esto miraba `status IN (CANCELED, UNPAID, INCOMPLETE_EXPIRED)` con
      // `currentPeriodEnd` en rango, y era imposible que contara nada: al dar de
      // baja, `downgradeToFree` pone el status en ACTIVE y `currentPeriodEnd` en
      // NULL, o sea que el propio acto de cancelar rompía las dos condiciones. Y
      // si algo se colaba, `getUserSubscription` repara FREE+CANCELED a ACTIVE en
      // cada chequeo de plan. Por eso el indicador daba 0% con 4.393 filas y sin
      // un solo estado terminal en toda la base.
      //
      // `canceledAt` no lo toca ninguna reparación y lo escriben los DOS caminos
      // de baja (Stripe y RevenueCat), así que iOS ya no queda fuera. Ojo: mide
      // desde su despliegue; lo anterior no se puede reconstruir.
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(*)::bigint as cnt
        FROM subscriptions
        WHERE "canceledAt" >= $1 AND "canceledAt" <= $2
      `, from, to),

      // Base de churn: suscripciones de pago actualmente activas. El rate se
      // calcula como churned / (churned + activas).
      prisma.subscription.count({
        where: { plan: { in: ['PREMIUM', 'PRO'] }, status: 'ACTIVE' },
      }),

      // En recuperación: le rebotó el cobro y el proveedor está reintentando.
      // NO es churn —puede entrar el pago, como pasó en agosto de 2026— pero sí
      // es ingreso en riesgo, y es lo que explica que el conteo de activas baje
      // sin que nadie se haya ido. Sin esta línea, una cuenta desaparece del
      // tablero durante semanas y parece una baja.
      prisma.subscription.count({
        where: { plan: { in: ['PREMIUM', 'PRO'] }, status: 'PAST_DUE' },
      }),

      // Ya canceló pero conserva el acceso hasta que termine lo pagado. Es la
      // única señal ANTICIPADA que existe: avisa de la baja el día que se decide,
      // no semanas después cuando vence. Lo llenan los dos proveedores.
      prisma.subscription.count({
        where: { plan: { in: ['PREMIUM', 'PRO'] }, cancelAtPeriodEnd: true },
      }),

      // Cuántos ENTRARON en past_due dentro del período, hayan salido o no.
      //
      // Va aparte del conteo de arriba porque responden preguntas distintas y se
      // estaban confundiendo: aquel dice "¿a quién hay que llamar hoy?" (foto del
      // momento, sin fechas), este dice "¿a cuántos les rebotó el cobro en este
      // rango?". El de la foto se pone en 0 en cuanto la persona paga, y eso se
      // leía como "nunca ha pasado nada" — que es justo lo que llevó a deducir
      // salidas inexistentes en agosto de 2026.
      prisma.subscription.count({
        where: { pastDueAt: { gte: from, lte: to } },
      }),

      // DAU: distinct users with HUMAN gamification events in the last 7 days.
      // Excludes system-generated events (scheduler bonuses, meta-events) so we
      // only count real activity, not background jobs.
      prisma.gamificationEvent.findMany({
        where: {
          createdAt: {
            gte: new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000),
            lte: to,
          },
          eventType: {
            notIn: ['email_sync_daily', 'email_tx_imported', 'points_awarded', 'streak_break'],
          },
        },
        distinct: ['userId'],
        select: { userId: true, createdAt: true },
      }),

      // MAU: distinct users with HUMAN gamification events in the last 30 days.
      prisma.gamificationEvent.findMany({
        where: {
          createdAt: {
            gte: new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000),
            lte: to,
          },
          eventType: {
            notIn: ['email_sync_daily', 'email_tx_imported', 'points_awarded', 'streak_break'],
          },
        },
        distinct: ['userId'],
        select: { userId: true },
      }),

      // Free to paid conversions
      prisma.payment.count({
        where: {
          status: 'SUCCEEDED',
          createdAt: { gte: from, lte: to },
        },
      }),

      // Total free users
      prisma.subscription.count({
        where: { plan: 'FREE', status: 'ACTIVE' },
      }),

      // Retention D1: cohort = registered in period AND ≥1 day old.
      // Retained = at least one event on or after day 1.
      prisma.$queryRawUnsafe<{ cohort: bigint; retained: bigint }[]>(`
        SELECT
          COUNT(DISTINCT u.id)::bigint as cohort,
          COUNT(DISTINCT u.id) FILTER (WHERE EXISTS (
            SELECT 1 FROM gamification_events ge
            WHERE ge."userId" = u.id
              AND ge."createdAt" >= u."createdAt" + interval '1 day'
              AND ge."eventType" NOT IN ('email_sync_daily', 'email_tx_imported', 'points_awarded', 'streak_break')
          ))::bigint as retained
        FROM users u
        WHERE u."createdAt" >= $1
          AND u."createdAt" <= LEAST($2::timestamp, NOW() - interval '1 day')
      `, from, to),

      // Retention D7
      prisma.$queryRawUnsafe<{ cohort: bigint; retained: bigint }[]>(`
        SELECT
          COUNT(DISTINCT u.id)::bigint as cohort,
          COUNT(DISTINCT u.id) FILTER (WHERE EXISTS (
            SELECT 1 FROM gamification_events ge
            WHERE ge."userId" = u.id
              AND ge."createdAt" >= u."createdAt" + interval '7 days'
              AND ge."eventType" NOT IN ('email_sync_daily', 'email_tx_imported', 'points_awarded', 'streak_break')
          ))::bigint as retained
        FROM users u
        WHERE u."createdAt" >= $1
          AND u."createdAt" <= LEAST($2::timestamp, NOW() - interval '7 days')
      `, from, to),

      // Retention D30
      prisma.$queryRawUnsafe<{ cohort: bigint; retained: bigint }[]>(`
        SELECT
          COUNT(DISTINCT u.id)::bigint as cohort,
          COUNT(DISTINCT u.id) FILTER (WHERE EXISTS (
            SELECT 1 FROM gamification_events ge
            WHERE ge."userId" = u.id
              AND ge."createdAt" >= u."createdAt" + interval '30 days'
              AND ge."eventType" NOT IN ('email_sync_daily', 'email_tx_imported', 'points_awarded', 'streak_break')
          ))::bigint as retained
        FROM users u
        WHERE u."createdAt" >= $1
          AND u."createdAt" <= LEAST($2::timestamp, NOW() - interval '30 days')
      `, from, to),

      // Trials iniciados en el período, por su fecha real de inicio
      // (TRIAL_STARTS_SQL). NO usar subscription.trialStartedAt: el cron lo pone
      // a null al terminar el trial o al convertir, y subcontaba ~10x.
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT ts."userId")::bigint AS cnt
        FROM (${AdminService.TRIAL_STARTS_SQL}) ts
        WHERE ts.inicio >= $1 AND ts.inicio <= $2
      `, from, to),

      // Conversiones de esos trials: usuarios cuyo trial inició en el período Y
      // que tienen ≥1 pago SUCCEEDED (convirtieron a plan de pago). Nota: un trial
      // iniciado al final del período puede convertir DESPUÉS, así que en rangos
      // recientes esta tasa puede subir con el tiempo (lag de conversión).
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT ts."userId")::bigint AS cnt
        FROM (${AdminService.TRIAL_STARTS_SQL}) ts
        JOIN payments p ON p."userId" = ts."userId"
        WHERE ts.inicio >= $1 AND ts.inicio <= $2
          AND p.status = 'SUCCEEDED'
      `, from, to),

      // Serie mensual (últimos 12 meses, independiente del filtro de rango):
      // cuántos trials empezaron y en qué terminaron. Desde que el trial es
      // automático, "empezaron" es igual a registros; lo que dice algo es el
      // desenlace. Mismas definiciones que la tabla semanal de la Eval del trial
      // (getTrialEval, A6), para que las dos cuadren:
      //  - convirtieron: PRIMER pago SUCCEEDED de alguien que tuvo trial, en el
      //                  mes en que pagó.
      //  - vencieron:    trialEndedAt en el mes, sin evento trial_cancelado.
      //  - cancelaron:   trialEndedAt en el mes, con evento trial_cancelado.
      // Devuelve los 12 meses aunque alguno quede en cero.
      prisma.$queryRawUnsafe<{ mes: string; trials: bigint; convirtieron: bigint; vencieron: bigint; cancelaron: bigint }[]>(`
        WITH meses AS (
          SELECT generate_series(
            date_trunc('month', NOW()) - interval '11 months',
            date_trunc('month', NOW()),
            interval '1 month'
          ) AS mes
        ),
        inicios AS (${AdminService.TRIAL_STARTS_SQL}),
        primeros_pagos AS (
          SELECT p."userId", MIN(p."createdAt") AS primer_pago
          FROM payments p
          WHERE p.status = 'SUCCEEDED'
            AND p."userId" IN (SELECT "userId" FROM inicios)
          GROUP BY p."userId"
        ),
        fines AS (
          SELECT s."trialEndedAt",
                 EXISTS (SELECT 1 FROM feature_usage f WHERE f."userId" = s."userId"
                         AND f.feature = 'suscripciones' AND f.action = 'trial_cancelado') AS cancelo
          FROM subscriptions s
          WHERE s."trialEndedAt" IS NOT NULL
        )
        SELECT
          to_char(m.mes, 'YYYY-MM') AS mes,
          (SELECT COUNT(DISTINCT i."userId") FROM inicios i WHERE date_trunc('month', i.inicio) = m.mes)::bigint AS trials,
          (SELECT COUNT(*) FROM primeros_pagos pp WHERE date_trunc('month', pp.primer_pago) = m.mes)::bigint AS convirtieron,
          (SELECT COUNT(*) FROM fines f WHERE date_trunc('month', f."trialEndedAt") = m.mes AND NOT f.cancelo)::bigint AS vencieron,
          (SELECT COUNT(*) FROM fines f WHERE date_trunc('month', f."trialEndedAt") = m.mes AND f.cancelo)::bigint AS cancelaron
        FROM meses m
        ORDER BY 1 ASC
      `),
    ]);

    // Plan distribution (ACTIVE + TRIALING — para visualización)
    const planCounts: Record<string, number> = {};
    planDistribution.forEach(p => {
      planCounts[p.plan] = p._count.plan;
    });

    // MRR: solo suscripciones ACTIVE (pagando), NO TRIALING, con los anuales a 1/12.
    // Antes era activas × precio mensual: un anual contaba US$9.99 y no US$8.33,
    // y este número es el que lee Kaizen (Agent API → mrr_usd).
    const mrrEstimated = (await AdminService.mrrDeSuscripciones()).total;

    // DAU: average unique users per day over the last 7 days (fixed window).
    // Divide by 7 (not by days-with-activity) so silent days drag the average down.
    const dauByDay = new Map<string, Set<string>>();
    dauRaw.forEach(e => {
      const day = e.createdAt.toISOString().slice(0, 10);
      if (!dauByDay.has(day)) dauByDay.set(day, new Set());
      dauByDay.get(day)!.add(e.userId);
    });
    const dauTotal = Array.from(dauByDay.values()).reduce((sum, s) => sum + s.size, 0);
    const dauAvg = Math.round(dauTotal / 7);
    const mau = mauRaw.length;

    const churnedCountNum = Number(churnedCount[0]?.cnt ?? 0);
    // activeStartOfPeriod ahora es un count de suscripciones de pago activas.
    // Base = activas + las que hicieron churn en el periodo.
    const churnBase = activeStartOfPeriod + churnedCountNum;
    const churnRate = churnBase > 0
      ? Math.round((churnedCountNum / churnBase) * 10000) / 100
      : 0;

    const freeToPaidRate = totalFreeUsers > 0
      ? Math.round((freeToPaidCount / totalFreeUsers) * 10000) / 100
      : 0;

    const retentionPct = (row?: { cohort: bigint; retained: bigint }) => {
      if (!row) return 0;
      const cohort = Number(row.cohort);
      const retained = Number(row.retained);
      return cohort > 0 ? Math.round((retained / cohort) * 10000) / 100 : 0;
    };
    const retentionD1 = retentionPct(retentionD1Data[0]);
    const retentionD7 = retentionPct(retentionD7Data[0]);
    const retentionD30 = retentionPct(retentionD30Data[0]);

    // Conversión Trial → Pago: de los trials iniciados en el período, qué % llegó
    // a tener un pago exitoso. Si no hubo trials en el período, 0%.
    const trialsStarted = Number(trialsStartedData[0]?.cnt ?? 0);
    const trialConversions = Number(trialConversionsData[0]?.cnt ?? 0);
    const trialConversionRate = trialsStarted > 0
      ? Math.round((trialConversions / trialsStarted) * 10000) / 100
      : 0;

    // Serie mensual de trials (inicio y desenlace) para el gráfico de tendencia.
    const trialsByMonth = trialsByMonthData.map(r => ({
      month: r.mes,
      trials: Number(r.trials),
      convirtieron: Number(r.convirtieron),
      vencieron: Number(r.vencieron),
      cancelaron: Number(r.cancelaron),
    }));

    // #8: marcar cuando el período de comparación ("vs período anterior") cruza el
    // inicio del tracking limpio. Si prevFrom cae antes del primer dato confiable,
    // la base previa es parcial → las comparaciones MoM quedan infladas (ej. +625%).
    // El flag es idéntico para todas las métricas de cambio (depende solo del rango),
    // así que el frontend lo lee una vez desde pulse y muestra un disclaimer global.
    // No se oculta el %; solo se advierte.
    const trackingStart = await AdminService.getTrackingStartDate();
    const prevPeriodTruncated = !!(trackingStart && prevFrom < trackingStart);

    return {
      totalUsers,
      newRegistrations,
      registrationChange: pctChange(newRegistrations, prevRegistrations),
      prevPeriodTruncated,
      trackingStart: trackingStart ? trackingStart.toISOString() : null,
      activatedUsers: Number(activatedUsers[0]?.cnt ?? 0),
      planDistribution: planCounts,
      churnRate,
      // Acompañan al churn y hay que leerlos juntos: el churn dice quién se fue,
      // estos dos dicen quién está a punto de irse y a quién no le entró el
      // cobro. Con pocos suscriptores el porcentaje no informa, pero estos
      // conteos sí — son personas concretas.
      enRecuperacion: enRecuperacionCount,
      marcadosParaCancelar: marcadosParaCancelarCount,
      rebotesDelPeriodo: rebotesDelPeriodoCount,
      trialsActive,
      trialsStarted,
      trialConversionRate,
      trialsByMonth,
      mrrEstimated: Math.round(mrrEstimated * 100) / 100,
      dau: dauAvg,
      mau,
      freeToPaidRate,
      retentionD1,
      retentionD7,
      retentionD30,
      period: { from, to },
    };
  }

  // ─── USERS ANALYTICS ─────────────────────────────────────
  static async getUsersAnalytics(query: { from?: string; to?: string }) {
    const { from, to } = parseDateRange(query);

    const [
      registrationsByDay,
      totalRegistered,
      totalVerified,
      totalActivated,
      retainedD1,
      retainedD7,
      totalTrialStarted,
      totalPaid,
      cohortD1Raw,
      cohortD7Raw,
    ] = await Promise.all([
      // Registrations by day
      prisma.$queryRawUnsafe<{ day: string; count: bigint }[]>(`
        -- Día de RD, como el filtro de fechas (createdAt guarda UTC sin zona)
        SELECT DATE("createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santo_Domingo') as day, COUNT(*)::bigint as count
        FROM users
        WHERE "createdAt" >= $1 AND "createdAt" <= $2
        GROUP BY 1
        ORDER BY day ASC
      `, from, to),

      // Funnel: total registered in period
      prisma.user.count({
        where: { createdAt: { gte: from, lte: to } },
      }),

      // Funnel: verified (confirmed email) within the cohort
      prisma.user.count({
        where: { createdAt: { gte: from, lte: to }, verified: true },
      }),

      // Funnel: activated (has at least 1 transaction)
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT u.id)::bigint as cnt FROM users u
        JOIN transactions t ON t."userId" = u.id
        WHERE u."createdAt" >= $1 AND u."createdAt" <= $2
      `, from, to),

      // Funnel: D1 retained — cohort that had any event on day 1 or after.
      // Restrict cohort to users old enough to be evaluable (≥1 day since registration).
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT u.id)::bigint as cnt FROM users u
        JOIN gamification_events ge ON ge."userId" = u.id
        WHERE u."createdAt" >= $1
          AND u."createdAt" <= LEAST($2::timestamp, NOW() - interval '1 day')
          AND ge."createdAt" >= u."createdAt" + interval '1 day'
          AND ge."eventType" NOT IN ('email_sync_daily', 'email_tx_imported', 'points_awarded', 'streak_break')
      `, from, to),

      // Funnel: D7 retained — same fix.
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT u.id)::bigint as cnt FROM users u
        JOIN gamification_events ge ON ge."userId" = u.id
        WHERE u."createdAt" >= $1
          AND u."createdAt" <= LEAST($2::timestamp, NOW() - interval '7 days')
          AND ge."createdAt" >= u."createdAt" + interval '7 days'
          AND ge."eventType" NOT IN ('email_sync_daily', 'email_tx_imported', 'points_awarded', 'streak_break')
      `, from, to),

      // Funnel: cohort users that started a trial (any time after registration).
      // Filter by USER's createdAt — must belong to the cohort.
      // NO usar subscription.trialStartedAt: el cron lo pone a null al terminar el
      // trial, así que subcontaba el escalón. Señal inmutable: existir en
      // trial_device_registry, o hasUsedTrial=true (cubre trials de fallback sin
      // fila de dispositivo).
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT u.id)::bigint as cnt FROM users u
        WHERE u."createdAt" >= $1 AND u."createdAt" <= $2
          AND (
            u."hasUsedTrial" = true
            OR EXISTS (SELECT 1 FROM trial_device_registry t WHERE t."usedByUserId" = u.id)
          )
      `, from, to),

      // Funnel: cohort users that converted to paid (≥1 successful payment).
      // Filter by USER's createdAt; do NOT filter by current subscription status —
      // a user that paid then canceled still counts as a conversion.
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT u.id)::bigint as cnt FROM users u
        JOIN payments p ON p."userId" = u.id
        WHERE u."createdAt" >= $1 AND u."createdAt" <= $2
          AND p.status = 'SUCCEEDED'
      `, from, to),

      // Denominador maduro para % de retención D1: usuarios del período con edad
      // suficiente para haber podido cumplir D1 (registrados hace ≥1 día). DEBE
      // coincidir con la cohorte del numerador retainedD1 (mismo LEAST), para que
      // el % no se divida contra `registered` crudo (que incluye users <1 día).
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(*)::bigint as cnt FROM users
        WHERE "createdAt" >= $1
          AND "createdAt" <= LEAST($2::timestamp, NOW() - interval '1 day')
      `, from, to),

      // Denominador maduro para % de retención D7 (registrados hace ≥7 días).
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(*)::bigint as cnt FROM users
        WHERE "createdAt" >= $1
          AND "createdAt" <= LEAST($2::timestamp, NOW() - interval '7 days')
      `, from, to),
    ]);

    // Cohort analysis: weekly retention
    const cohorts = await prisma.$queryRawUnsafe<{
      cohort_week: string;
      cohort_size: bigint;
      d1: bigint | null;
      d7: bigint | null;
      d14: bigint | null;
      d30: bigint | null;
    }[]>(`
      WITH cohort AS (
        -- Semana de RD (lunes 00:00 hora RD), como el filtro de fechas
        SELECT id, "createdAt", DATE_TRUNC('week', "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santo_Domingo') as cohort_week
        FROM users
        WHERE "createdAt" >= $1 AND "createdAt" <= $2
      )
      SELECT
        c.cohort_week::text as cohort_week,
        COUNT(DISTINCT c.id)::bigint as cohort_size,
        -- Retención medida desde el registro DE CADA USUARIO (no desde el inicio de
        -- semana) y excluyendo eventos de sistema (jobs/scheduler). Devuelve NULL
        -- cuando la cohorte completa aún no cumplió la ventana → "no observable",
        -- no 0%. Madurez: NOW() >= fin de la semana (cohort_week + 7d) + N días.
        (CASE WHEN (c.cohort_week AT TIME ZONE 'America/Santo_Domingo') + interval '7 days' + interval '1 day' > NOW() THEN NULL
          ELSE COUNT(DISTINCT CASE WHEN ge."createdAt" >= c."createdAt" + interval '1 day' THEN c.id END) END)::bigint as d1,
        (CASE WHEN (c.cohort_week AT TIME ZONE 'America/Santo_Domingo') + interval '7 days' + interval '7 days' > NOW() THEN NULL
          ELSE COUNT(DISTINCT CASE WHEN ge."createdAt" >= c."createdAt" + interval '7 days' THEN c.id END) END)::bigint as d7,
        (CASE WHEN (c.cohort_week AT TIME ZONE 'America/Santo_Domingo') + interval '7 days' + interval '14 days' > NOW() THEN NULL
          ELSE COUNT(DISTINCT CASE WHEN ge."createdAt" >= c."createdAt" + interval '14 days' THEN c.id END) END)::bigint as d14,
        (CASE WHEN (c.cohort_week AT TIME ZONE 'America/Santo_Domingo') + interval '7 days' + interval '30 days' > NOW() THEN NULL
          ELSE COUNT(DISTINCT CASE WHEN ge."createdAt" >= c."createdAt" + interval '30 days' THEN c.id END) END)::bigint as d30
      FROM cohort c
      LEFT JOIN gamification_events ge ON ge."userId" = c.id
        AND ge."eventType" NOT IN ('email_sync_daily', 'email_tx_imported', 'points_awarded', 'streak_break')
      GROUP BY c.cohort_week
      ORDER BY c.cohort_week ASC
    `, from, to);

    const activated = retainedD1[0] ? Number(retainedD1[0].cnt) : 0;

    return {
      registrationsByDay: registrationsByDay.map(r => ({
        day: r.day,
        count: Number(r.count),
      })),
      funnel: {
        registered: totalRegistered,
        verified: totalVerified,
        // Sin escalón de onboarding: al eliminar el muro (jul-2026) entrar a la app
        // marca onboardingCompleted=true, así que ese paso daba ~100% siempre.
        activated: Number(totalActivated[0]?.cnt ?? 0),
        retainedD1: activated,
        retainedD7: retainedD7[0] ? Number(retainedD7[0].cnt) : 0,
        // Denominadores maduros para los % de retención (cohorte evaluable, NO
        // `registered` crudo). El frontend debe dividir retainedD1/cohortD1 y
        // retainedD7/cohortD7 para evitar inflar el denominador con users sin edad.
        cohortD1: Number(cohortD1Raw[0]?.cnt ?? 0),
        cohortD7: Number(cohortD7Raw[0]?.cnt ?? 0),
        trialStarted: Number(totalTrialStarted[0]?.cnt ?? 0),
        paid: Number(totalPaid[0]?.cnt ?? 0),
      },
      cohorts: cohorts.map(c => ({
        week: c.cohort_week,
        size: Number(c.cohort_size),
        // null = ventana aún no observable (cohorte inmadura) → no convertir a 0.
        d1: c.d1 === null ? null : Number(c.d1),
        d7: c.d7 === null ? null : Number(c.d7),
        d14: c.d14 === null ? null : Number(c.d14),
        d30: c.d30 === null ? null : Number(c.d30),
      })),
      period: { from, to },
    };
  }

  // ─── COBROS POR TIPO ─────────────────────────────────────
  /**
   * Clasifica a cada persona con un cobro exitoso en el período como nueva,
   * renovación o reactivación. Sale de la tabla de pagos y no del evento
   * `Subscribe`: Stripe dispara ese evento en CADA cobro (renovaciones
   * incluidas) y RevenueCat solo en la primera compra, así que contarlo mezcla
   * renovaciones web con altas nuevas.
   *
   * Cada cobro se compara con el anterior de la misma persona:
   *  - nueva: no hay cobro exitoso previo.
   *  - reactivacion: entre el anterior y este hubo un cobro FALLIDO, o el hueco
   *    supera el período + 7 días de gracia (37 días mensual, 372 anual; el
   *    período se infiere del monto anterior, ≥ $40 = anual).
   *  - renovacion: todo lo demás.
   * Una fila por persona: con dos cobros en el período gana el de mayor peso
   * (nueva > reactivación > renovación).
   */
  private static async clasificarCobros(from: Date, to: Date) {
    return prisma.$queryRawUnsafe<{ userId: string; tipo: 'nueva' | 'renovacion' | 'reactivacion' }[]>(
      `WITH ok AS (
         SELECT p."userId", p."createdAt",
                LAG(p."createdAt") OVER w AS prev_at,
                LAG(p.amount) OVER w AS prev_amount
         FROM payments p
         WHERE p.status = 'SUCCEEDED' AND p.amount > 0
         WINDOW w AS (PARTITION BY p."userId" ORDER BY p."createdAt")
       ), clasificados AS (
         SELECT ok."userId",
           CASE
             WHEN ok.prev_at IS NULL THEN 'nueva'
             WHEN EXISTS (
               SELECT 1 FROM payments f
               WHERE f."userId" = ok."userId" AND f.status = 'FAILED'
                 AND f."createdAt" > ok.prev_at AND f."createdAt" < ok."createdAt"
             ) THEN 'reactivacion'
             WHEN ok."createdAt" - ok.prev_at >
               (CASE WHEN ok.prev_amount >= 40 THEN INTERVAL '372 days' ELSE INTERVAL '37 days' END)
               THEN 'reactivacion'
             ELSE 'renovacion'
           END AS tipo
         FROM ok
         WHERE ok."createdAt" >= $1 AND ok."createdAt" <= $2
       )
       SELECT DISTINCT ON ("userId") "userId", tipo
       FROM clasificados
       ORDER BY "userId", CASE tipo WHEN 'nueva' THEN 0 WHEN 'reactivacion' THEN 1 ELSE 2 END`,
      from,
      to,
    );
  }

  // ─── REVENUE ANALYTICS ───────────────────────────────────
  static async getRevenueAnalytics(query: { from?: string; to?: string }) {
    const { from, to, prevFrom, prevTo } = parseDateRange(query);

    const thirtyDaysAgo = new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);

    const [
      subscriptionsByStatus,
      trialsActive,
      cancellations30d,
      paymentsSucceeded,
      paymentsFailed,
      totalPaymentAmount,
      currentMrrByPlan,
      previousMrrByPlan,
      mrrTrendData,
      currentActiveSubs,
      stripeRevenueTotal,
      revenuecatRevenueTotal,
      cobrosDelPeriodo,
      cobrosDelPeriodoAnterior,
      suscriptoresDePago,
    ] = await Promise.all([
      // Subscriptions by status
      prisma.subscription.groupBy({
        by: ['status'],
        _count: { status: true },
      }),

      // Active trials
      prisma.subscription.count({
        where: { status: 'TRIALING' },
      }),

      // Cancelaciones (últimos 30 días): suscripciones de pago cuyo acceso
      // terminó sin renovar (status perdido + currentPeriodEnd en los últimos
      // 30 días). Basado en el ESTADO de la suscripción, NO en la recencia del
      // pago — así un suscriptor anual no se cuenta como cancelado.
      prisma.subscription.count({
        where: {
          status: { in: ['CANCELED', 'UNPAID', 'INCOMPLETE_EXPIRED'] },
          currentPeriodEnd: { gte: thirtyDaysAgo, lte: to },
        },
      }),

      // Payments succeeded in period
      prisma.payment.count({
        where: { status: 'SUCCEEDED', createdAt: { gte: from, lte: to } },
      }),

      // Payments failed in period
      prisma.payment.count({
        where: { status: 'FAILED', createdAt: { gte: from, lte: to } },
      }),

      // Total payment amount in period (REAL dinero)
      prisma.payment.aggregate({
        where: { status: 'SUCCEEDED', createdAt: { gte: from, lte: to } },
        _sum: { amount: true },
      }),

      // MRR actual por plan (anuales a 1/12, incluidos los de Apple)
      AdminService.mrrDeSuscripciones(),

      // MRR al cierre del período anterior. Antes era un SELECT DISTINCT plan,
      // priceId: varias suscripciones iguales se fundían en una sola fila.
      AdminService.mrrDeSuscripciones(prevTo),

      // MRR trend by month (normalizado: pagos anuales divididos entre 12)
      prisma.$queryRawUnsafe<{ month: string; premium: string; pro: string }[]>(`
        WITH months AS (
          SELECT generate_series(
            -- Meses de RD: con el filtro en hora RD, "hasta 31-ago" termina el 1-sep
            -- 03:59 UTC y en UTC agregaba una barra de septiembre completa
            DATE_TRUNC('month', $1::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santo_Domingo'),
            DATE_TRUNC('month', $2::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santo_Domingo'),
            '1 month'::interval
          ) as month
        )
        SELECT
          m.month::text as month,
          COALESCE(SUM(
            CASE WHEN s.plan = 'PREMIUM' THEN
              CASE WHEN p.amount >= 40 THEN p.amount / 12.0 ELSE p.amount END
            ELSE 0 END
          ), 0)::text as premium,
          COALESCE(SUM(
            CASE WHEN s.plan = 'PRO' THEN
              CASE WHEN p.amount >= 40 THEN p.amount / 12.0 ELSE p.amount END
            ELSE 0 END
          ), 0)::text as pro
        FROM months m
        LEFT JOIN payments p ON p.status = 'SUCCEEDED'
          AND DATE_TRUNC('month', p."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santo_Domingo') = m.month
        LEFT JOIN subscriptions s ON s."userId" = p."userId"
          AND s.status IN ('ACTIVE', 'TRIALING')
        GROUP BY m.month
        ORDER BY m.month ASC
      `, from, to),

      // Current active subs count (para ARPU calculation)
      prisma.subscription.count({
        where: { status: 'ACTIVE', plan: { not: 'FREE' } },
      }),

      // Revenue from Stripe
      prisma.$queryRaw`
        SELECT COALESCE(SUM(p.amount), 0) as total
        FROM payments p
        INNER JOIN subscriptions s ON p."subscriptionId" = s.id
        WHERE p.status = 'SUCCEEDED'
          AND p."createdAt" >= ${from}
          AND p."createdAt" <= ${to}
          AND s."paymentProvider" = 'STRIPE'
      `,

      // Revenue from RevenueCat/Apple
      prisma.$queryRaw`
        SELECT COALESCE(SUM(p.amount), 0) as total
        FROM payments p
        INNER JOIN subscriptions s ON p."subscriptionId" = s.id
        WHERE p.status = 'SUCCEEDED'
          AND p."createdAt" >= ${from}
          AND p."createdAt" <= ${to}
          AND s."paymentProvider" = 'APPLE'
      `,

      AdminService.clasificarCobros(from, to),
      AdminService.clasificarCobros(prevFrom, prevTo),

      // Suscriptores de pago de hoy (sin trials), con su primer y último cobro.
      prisma.$queryRawUnsafe<{
        userId: string; name: string; lastName: string; email: string;
        plan: string; status: string; paymentProvider: string | null;
        cancelAtPeriodEnd: boolean; currentPeriodEnd: Date | null;
        firstPaymentAt: Date | null; lastPaymentAt: Date | null;
      }[]>(`
        SELECT u.id AS "userId", u.name, u."lastName", u.email,
               s.plan::text AS plan, s.status::text AS status, s."paymentProvider"::text AS "paymentProvider",
               s."cancelAtPeriodEnd", s."currentPeriodEnd",
               MIN(p."createdAt") AS "firstPaymentAt", MAX(p."createdAt") AS "lastPaymentAt"
        FROM subscriptions s
        JOIN users u ON u.id = s."userId"
        LEFT JOIN payments p ON p."userId" = s."userId" AND p.status = 'SUCCEEDED' AND p.amount > 0
        WHERE s.plan IN ('PREMIUM', 'PRO') AND s.status IN ('ACTIVE', 'PAST_DUE')
        GROUP BY u.id, s.id
        ORDER BY MIN(p."createdAt") DESC NULLS LAST
      `),
    ]);

    const contarPorTipo = (filas: { tipo: string }[], tipo: string) =>
      filas.filter((f) => f.tipo === tipo).length;
    const tipoEnPeriodo = new Map(cobrosDelPeriodo.map((c) => [c.userId, c.tipo]));
    const subscriptionsByKind = {
      nuevas: contarPorTipo(cobrosDelPeriodo, 'nueva'),
      renovaciones: contarPorTipo(cobrosDelPeriodo, 'renovacion'),
      reactivaciones: contarPorTipo(cobrosDelPeriodo, 'reactivacion'),
      nuevasChange: pctChange(contarPorTipo(cobrosDelPeriodo, 'nueva'), contarPorTipo(cobrosDelPeriodoAnterior, 'nueva')),
      renovacionesChange: pctChange(contarPorTipo(cobrosDelPeriodo, 'renovacion'), contarPorTipo(cobrosDelPeriodoAnterior, 'renovacion')),
      reactivacionesChange: pctChange(contarPorTipo(cobrosDelPeriodo, 'reactivacion'), contarPorTipo(cobrosDelPeriodoAnterior, 'reactivacion')),
    };

    // MRR normalizado (anuales a 1/12): ver mrrDeSuscripciones
    const mrrCurrent = currentMrrByPlan.total;
    const currentMrrObj = currentMrrByPlan.porPlan;
    const subscribersByPlan = currentMrrByPlan.suscriptoresPorPlan;
    const mrrPrevious = previousMrrByPlan.total;

    // ARPU: dinero real / número de suscripciones pagadas
    const arpu = currentActiveSubs > 0 ? Math.round((mrrCurrent / currentActiveSubs) * 100) / 100 : 0;

    // Revenue by plan (REAL dinero)
    const revenueByPlan = {
      PREMIUM: Math.round((currentMrrObj['PREMIUM'] || 0) * 100) / 100,
      PRO: Math.round((currentMrrObj['PRO'] || 0) * 100) / 100,
    };

    // Status distribution
    const statusDist: Record<string, number> = {};
    subscriptionsByStatus.forEach(s => { statusDist[s.status] = s._count.status; });

    return {
      mrrCurrent: Math.round(mrrCurrent * 100) / 100,
      mrrPrevious: Math.round(mrrPrevious * 100) / 100,
      mrrChange: pctChange(mrrCurrent, mrrPrevious),
      arpu,
      subscriptionsByStatus: statusDist,
      revenueByPlan,
      subscribersByPlan: { PREMIUM: subscribersByPlan.PREMIUM, PRO: subscribersByPlan.PRO },
      trialsActive,
      cancellations30d: cancellations30d,
      mrrTrend: mrrTrendData.map(m => ({
        month: m.month,
        mrr: Math.round((Number(m.premium) + Number(m.pro)) * 100) / 100,
        premium: Math.round(Number(m.premium) * 100) / 100,
        pro: Math.round(Number(m.pro) * 100) / 100,
      })),
      payments: {
        succeeded: paymentsSucceeded,
        failed: paymentsFailed,
        totalAmount: totalPaymentAmount._sum.amount || 0,
      },
      revenueByPlatform: {
        stripe: Math.round((stripeRevenueTotal[0]?.total || 0) * 100) / 100,
        revenuecat: Math.round((revenuecatRevenueTotal[0]?.total || 0) * 100) / 100,
      },
      subscriptionsByKind,
      paidSubscribers: suscriptoresDePago.map((s) => ({
        ...s,
        // Qué fue su cobro en el período, o null si no pagó en él.
        tipoEnPeriodo: tipoEnPeriodo.get(s.userId) ?? null,
      })),
      period: { from, to },
    };
  }

  // ─── USUARIOS ACTIVOS (definición desde 2026-11-24) ──────
  // Ruptura de serie: antes "activo" = cualquier transacción con FECHA en el
  // período (incluía recurrentes automáticos). No comparar con datos previos.
  static readonly ACTIVOS_DEFINICION_DESDE = '2026-11-24';

  /**
   * Usuarios activos del período, en dos grupos excluyentes que suman el total
   * (definición acordada con Junior, nov-2026). Se mide por CUÁNDO pasó la
   * acción (createdAt/updatedAt), no por la fecha del gasto.
   *
   *  - conAccionPropia: hizo algo por sí mismo — anotó a mano o por Zenio, usó
   *    Zenio, editó/recategorizó/confirmó un gasto importado del correo, o creó
   *    un presupuesto o una meta.
   *  - soloAutomatico: se le importó ≥1 movimiento del correo y no hizo nada más.
   *  - Los recurrentes automáticos (source RECURRING) no cuentan en ningún grupo.
   *
   * Límites conocidos:
   *  - Borrar una transacción no deja rastro: no cuenta como acción.
   *  - "Editó un importado" = updatedAt > createdAt + 5 min. Hoy ningún proceso
   *    automático toca transacciones del correo; un backfill masivo sobre ellas
   *    inflaría este grupo en la ventana en que corra.
   *  - Presupuestos y metas: solo la creación. Su updated_at lo mueve el sistema
   *    (recalcular `spent`, aportes), así que no sirve como señal de la persona.
   *    Las renovaciones automáticas de presupuestos se excluyen por continuidad
   *    de fechas; quien borra uno y lo rehace igual a mano también queda fuera.
   */
  // CTE compartido (propia / auto, parámetros $1 = from, $2 = to). Lo usan el
  // conteo de activos y el cruce con aperturas, para que no se separen.
  private static readonly ACTIVOS_CTE = `
      WITH propia AS (
        SELECT "userId" FROM transactions
         WHERE "createdAt" >= $1 AND "createdAt" <= $2
           AND source IN ('MANUAL', 'ZENIO')
        UNION
        SELECT "userId" FROM transactions
         WHERE source = 'EMAIL'
           AND "updatedAt" >= $1 AND "updatedAt" <= $2
           AND "updatedAt" > "createdAt" + interval '5 minutes'
        UNION
        -- openai_daily_usage."date" es un día (sin hora); from/to vienen anclados
        -- a medianoche RD (04:00Z) y a las 23:59 RD (03:59Z del día siguiente).
        -- Compararlos tal cual pierde el primer día y suma el siguiente al último,
        -- así que se pasan a fecha RD.
        SELECT "userId" FROM openai_daily_usage
         WHERE "date" >= ($1::timestamptz AT TIME ZONE 'America/Santo_Domingo')::date
           AND "date" <= ($2::timestamptz AT TIME ZONE 'America/Santo_Domingo')::date
           AND (
             COALESCE(("costByFeature" ->> 'zenio_v2')::float, 0) > 0
             OR COALESCE(("costByFeature" ->> 'zenio_agents')::float, 0) > 0
             OR COALESCE(("costByFeature" ->> 'zenio_transcription')::float, 0) > 0
           )
        UNION
        SELECT b.user_id FROM budgets b
         WHERE b.created_at >= $1 AND b.created_at <= $2
           -- Fuera las renovaciones automáticas (budgetRenewalService): copia del
           -- presupuesto anterior que empieza justo donde terminó aquel. No hay
           -- columna que las marque, así que se reconocen por esa continuidad.
           AND NOT EXISTS (
             SELECT 1 FROM budgets prev
              WHERE prev.user_id = b.user_id
                AND prev.category_id = b.category_id
                AND prev.type = b.type
                AND prev.period = b.period
                AND prev.id <> b.id
                AND prev.created_at < b.created_at
                AND prev.end_date BETWEEN b.start_date - interval '2 days' AND b.start_date + interval '1 day'
           )
        UNION
        SELECT "userId" FROM goals WHERE "createdAt" >= $1 AND "createdAt" <= $2
      ),
      auto AS (
        SELECT DISTINCT t."userId" FROM transactions t
         WHERE t.source = 'EMAIL'
           AND t."createdAt" >= $1 AND t."createdAt" <= $2
           AND NOT EXISTS (SELECT 1 FROM propia p WHERE p."userId" = t."userId")
      )
  `;

  static async usuariosActivosDesglose(from: Date, to: Date): Promise<{
    conAccionPropia: number; soloAutomatico: number; activos: number;
  }> {
    const rows = await prisma.$queryRawUnsafe<{ propia: bigint; auto: bigint }[]>(`
      ${AdminService.ACTIVOS_CTE}
      SELECT (SELECT COUNT(*) FROM propia)::bigint AS propia,
             (SELECT COUNT(*) FROM auto)::bigint AS auto
    `, from, to);
    const conAccionPropia = Number(rows[0]?.propia ?? 0);
    const soloAutomatico = Number(rows[0]?.auto ?? 0);
    return { conAccionPropia, soloAutomatico, activos: conAccionPropia + soloAutomatico };
  }

  // ─── APERTURAS DE LA APP (desde 2026-11-29) ──────────────
  // Tabla app_open_days: una fila por usuario y día RD con al menos una
  // apertura (arranque en frío; volver desde segundo plano no cuenta).
  static readonly APERTURAS_DESDE = '2026-11-29';

  /**
   * Aperturas del período, en total y cruzadas con los dos grupos de activos.
   * Responde "¿quien solo usa Gastos en automático entra a revisar?".
   *  - abrieron: usuarios con ≥1 día con apertura en el período.
   *  - diasPromedio: días con apertura por usuario que abrió (sobre los que abrieron).
   * Antes de APERTURAS_DESDE no hay datos: un rango anterior da 0, no "nadie abrió".
   */
  static async aperturasApp(from: Date, to: Date): Promise<{
    desde: string;
    primerDiaConDatos: string | null;
    abrieron: number;
    diasPromedio: number;
    conAccionPropia: { total: number; abrieron: number; diasPromedio: number };
    soloAutomatico: { total: number; abrieron: number; diasPromedio: number };
  }> {
    const rows = await prisma.$queryRawUnsafe<{
      grupo: string; total: bigint; abrieron: bigint; dias: bigint;
    }[]>(`
      ${AdminService.ACTIVOS_CTE},
      opens AS (
        SELECT "userId", COUNT(*)::bigint AS dias
          FROM app_open_days
         WHERE "date" >= ($1::timestamptz AT TIME ZONE 'America/Santo_Domingo')::date
           AND "date" <= ($2::timestamptz AT TIME ZONE 'America/Santo_Domingo')::date
         GROUP BY "userId"
      ),
      grupos AS (
        SELECT 'todos'::text AS grupo, o."userId" FROM opens o
        UNION ALL SELECT 'propia', p."userId" FROM propia p
        UNION ALL SELECT 'auto', a."userId" FROM auto a
      )
      SELECT g.grupo,
             COUNT(*)::bigint AS total,
             COUNT(o."userId")::bigint AS abrieron,
             COALESCE(SUM(o.dias), 0)::bigint AS dias
        FROM grupos g
        LEFT JOIN opens o ON o."userId" = g."userId"
       GROUP BY g.grupo
    `, from, to);

    const primer = await prisma.$queryRawUnsafe<{ d: string | null }[]>(
      `SELECT to_char(MIN("date"), 'YYYY-MM-DD') AS d FROM app_open_days`,
    );

    const get = (g: string) => {
      const r = rows.find((x) => x.grupo === g);
      const total = Number(r?.total ?? 0);
      const abrieron = Number(r?.abrieron ?? 0);
      const dias = Number(r?.dias ?? 0);
      return { total, abrieron, diasPromedio: abrieron > 0 ? Math.round((dias / abrieron) * 10) / 10 : 0 };
    };
    const todos = get('todos');
    const propia = get('propia');
    const auto = get('auto');

    return {
      desde: AdminService.APERTURAS_DESDE,
      primerDiaConDatos: primer[0]?.d ?? null,
      abrieron: todos.abrieron,
      diasPromedio: todos.diasPromedio,
      conAccionPropia: propia,
      soloAutomatico: auto,
    };
  }

  // ─── ENGAGEMENT ──────────────────────────────────────────
  static async getEngagement(query: { from?: string; to?: string }) {
    const { from, to } = parseDateRange(query);

    const [
      totalTransactions,
      activeUsersWithTx,
      totalUsers,
      zenioActiveUsersData,
      referralsMade,
      referralsConvertedFromCohort,
      registrationsByChannel,
      fuenteDelPaisData,
      streakActiveUsersData,
      timeToFirstTxData,
      zenioMessagesAgg,
      zenioPeriodoData,
    ] = await Promise.all([
      // Total transactions in period
      prisma.transaction.count({
        where: { date: { gte: from, lte: to } },
      }),

      // Usuarios activos (definición nueva, ver usuariosActivosDesglose)
      AdminService.usuariosActivosDesglose(from, to),

      // Total users in period
      prisma.user.count({
        where: { createdAt: { gte: from, lte: to } },
      }),

      // Zenio active users in period: distinct users with cost > 0 in any of
      // the zenio_* features (zenio_v2 = chat principal, zenio_agents = agentes
      // especializados, zenio_transcription = whisper). El nombre genérico
      // 'zenio' NO existe en costByFeature — son sub-features distintas.
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT "userId")::bigint as cnt
        FROM openai_daily_usage
        WHERE "date" >= $1 AND "date" <= $2
          AND (
            COALESCE(("costByFeature" ->> 'zenio_v2')::float, 0) > 0
            OR COALESCE(("costByFeature" ->> 'zenio_agents')::float, 0) > 0
            OR COALESCE(("costByFeature" ->> 'zenio_transcription')::float, 0) > 0
          )
      `, from, to),

      // Referrals made in period (cohort base)
      prisma.referral.count({
        where: { createdAt: { gte: from, lte: to } },
      }),

      // Referrals from THIS cohort that ended up converting (any time after).
      // Same cohort as referralsMade so the ratio is meaningful.
      // Incluye CONVERTED y REWARDED: el flujo es PENDING → CONVERTED → REWARDED,
      // y el estado final tras una conversión exitosa es REWARDED.
      prisma.referral.count({
        where: {
          createdAt: { gte: from, lte: to },
          status: { in: ['CONVERTED', 'REWARDED'] },
        },
      }),

      // Registrations by country (as channel proxy)
      prisma.user.groupBy({
        by: ['country'],
        _count: { country: true },
        where: { createdAt: { gte: from, lte: to } },
        orderBy: { _count: { country: 'desc' } },
        take: 10,
      }),

      // De dónde salió el país en los registros por Google/Apple.
      //
      // Hace falta porque el valor por defecto ES la cadena "Estados Unidos": en
      // la base, un estadounidense de verdad y un "no se pudo averiguar" quedan
      // idénticos. El % marcado como US venía subiendo (37% en julio → 54% en
      // septiembre) sin manera de saber si eran personas reales allá, teléfonos
      // con la cuenta de tienda en US, o el GeoIP fallando.
      //
      // `countrySource` en NULL son los registros por formulario, donde el país
      // lo escribió la persona — no se infirió nada y por eso se muestran aparte.
      // Ordenado para que las señales de un mismo país queden JUNTAS: primero los
      // países por su total (el más grande arriba) y dentro de cada uno las
      // señales por peso. Ordenar solo por cantidad mezclaba los países y no
      // dejaba ver lo único que importa aquí — de un país dado, qué parte se
      // detectó de verdad y qué parte se asumió.
      prisma.$queryRawUnsafe<{ fuente: string; pais: string; n: bigint; total_pais: bigint }[]>(`
        SELECT COALESCE("countrySource", 'formulario') AS fuente,
               country AS pais,
               COUNT(*)::bigint AS n,
               SUM(COUNT(*)) OVER (PARTITION BY country)::bigint AS total_pais
        FROM users
        WHERE "createdAt" >= $1 AND "createdAt" <= $2
        GROUP BY country, 1
        ORDER BY total_pais DESC, pais ASC, n DESC
      `, from, to),

      // Users con racha de HÁBITO real en el período.
      // currentStreak >= 2 (NO > 0): una racha de 1 la crea cualquier actividad
      // única (ej. una sola transacción dispara add_tx → currentStreak=1), así que
      // contar > 0 mide "tocó la app una vez", no hábito. Exigir >= 2 significa que
      // el usuario volvió en días consecutivos — señal real de retorno/hábito.
      // (Este es el fix del numerador; cambiar solo el denominador no alcanzaba
      // porque la transacción que cuenta al usuario como activo crea la racha igual.)
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT "userId")::bigint as cnt
        FROM user_streaks
        WHERE "currentStreak" >= 2
          AND "lastActivityDate" >= $1
          AND "lastActivityDate" <= $2
      `, from, to),

      // Time-to-first-transaction (median hours) and first-tx adoption rate
      // for the cohort of users registered in the period.
      // Cohort eligibility: registered at least 1 hour ago (otherwise no fair
      // chance to have made a tx yet).
      prisma.$queryRawUnsafe<{
        cohort_size: bigint;
        with_first_tx: bigint;
        median_hours: number | null;
      }[]>(`
        WITH cohort AS (
          SELECT id, "createdAt"
          FROM users
          WHERE "createdAt" >= $1
            AND "createdAt" <= LEAST($2::timestamp, NOW() - interval '1 hour')
        ),
        first_tx AS (
          SELECT t."userId", MIN(t."createdAt") as first_tx_at
          FROM transactions t
          INNER JOIN cohort c ON c.id = t."userId"
          GROUP BY t."userId"
        )
        SELECT
          (SELECT COUNT(*) FROM cohort)::bigint as cohort_size,
          (SELECT COUNT(*) FROM first_tx)::bigint as with_first_tx,
          PERCENTILE_CONT(0.5) WITHIN GROUP (
            ORDER BY EXTRACT(EPOCH FROM (ft.first_tx_at - c."createdAt")) / 3600
          ) as median_hours
        FROM cohort c
        LEFT JOIN first_tx ft ON ft."userId" = c.id
        WHERE ft.first_tx_at IS NOT NULL
      `, from, to),

      // Acumulado de por vida. Este sí es un contador corrido honesto: nunca se
      // resetea, así que sumarlo da el total real. Misma fuente que la columna
      // "Zenio" de la tabla de Usuarios.
      prisma.subscription.aggregate({
        _sum: { zenioMessagesTotal: true },
      }),

      // Mensajes DEL PERÍODO.
      //
      // Antes esto sumaba `zenioQueriesUsed` de todas las suscripciones y se
      // etiquetaba como "mes en curso". Estaba mal por dos motivos:
      //
      //   1. Ese contador se resetea de forma PEREZOSA — solo cuando el propio
      //      usuario vuelve a usar Zenio y el sistema nota que cambió el mes.
      //      Quien lo usó en agosto y no volvió sigue arrastrando su número de
      //      agosto. El 3 de septiembre la suma daba 1.073 cuando septiembre
      //      llevaba 40: había contadores sin resetear desde marzo.
      //   2. No respetaba el filtro de fechas del panel: decía "mes en curso"
      //      aunque estuvieras mirando julio.
      //
      // `openai_daily_usage` tiene fecha real por día y usuario, así que el
      // número sale exacto y se puede filtrar. Se cuentan solo las llamadas de
      // Zenio, no las del lector de correos ni el resto de funciones de IA.
      // OJO con el prorrateo: `totalCallCount` es el total del día para ese
      // usuario e incluye TODA la IA (lector de correos, voz, transcripción),
      // no solo Zenio. Sumarlo tal cual sobrecontaba mucho — en junio el 60% de
      // esas llamadas no eran Zenio y el total de 90 días salía casi al doble.
      //
      // No hay tabla de mensajes con fecha, así que se reparte por la parte del
      // costo que sí es de Zenio. Es una ESTIMACIÓN, no un conteo: la etiqueta
      // del panel lo dice. Para tener el número exacto de aquí en adelante,
      // Zenio ya registra su propio evento en `feature_usage`.
      prisma.$queryRawUnsafe<{ mensajes: number; usuarios: bigint }[]>(`
        SELECT COALESCE(SUM(
                 o."totalCallCount" * (
                   (COALESCE((o."costByFeature"->>'zenio_agents')::numeric, 0)
                    + COALESCE((o."costByFeature"->>'zenio_v2')::numeric, 0))
                   / NULLIF(o."totalCost", 0)
                 )
               ), 0)::float AS mensajes,
               COUNT(DISTINCT o."userId")::bigint AS usuarios
        FROM openai_daily_usage o
        WHERE o."date" >= $1 AND o."date" <= $2
          AND o."costByFeature" IS NOT NULL
          AND (o."costByFeature" ? 'zenio_agents' OR o."costByFeature" ? 'zenio_v2')
      `, from, to),
    ]);

    const activeUsers = activeUsersWithTx.activos;
    const transactionsPerActiveUser = activeUsers > 0
      ? Math.round((totalTransactions / activeUsers) * 100) / 100
      : 0;

    const zenioActiveUsers = Number(zenioActiveUsersData[0]?.cnt ?? 0);
    const referralConversionRate = referralsMade > 0
      ? Math.round((referralsConvertedFromCohort / referralsMade) * 10000) / 100
      : 0;

    // ─── KPIs de Adopción (cohort-consistent) ──────────────────
    //
    // CRÍTICO: numerator y denominator deben compartir el MISMO cohort
    // (users registrados en el período). Sin esto, los ratios pueden exceder
    // 100% porque legacy users (registrados antes) tienen tx/Zenio uso en el
    // período pero no entran en totalUsers.
    //
    // Patrón inspirado en TTFT (timeToFirstTxData arriba): excluimos users
    // registrados en la última hora porque no tuvieron chance de activarse.
    const adoptionData = await prisma.$queryRawUnsafe<{
      cohort_size: bigint;
      with_tx: bigint;
      with_zenio: bigint;
      with_zenio_real: bigint;
    }[]>(`
      WITH cohort AS (
        SELECT id, "createdAt"::date AS reg_day
        FROM users
        WHERE "createdAt" >= $1
          AND "createdAt" <= LEAST($2::timestamp, NOW() - interval '1 hour')
      ),
      tx_users AS (
        SELECT DISTINCT t."userId"
        FROM transactions t
        INNER JOIN cohort c ON c.id = t."userId"
        WHERE t.date >= $1 AND t.date <= $2
      ),
      zenio_users AS (
        SELECT DISTINCT o."userId"
        FROM openai_daily_usage o
        INNER JOIN cohort c ON c.id = o."userId"
        WHERE o."date" >= $1 AND o."date" <= $2
          AND (
            COALESCE((o."costByFeature" ->> 'zenio_v2')::float, 0) > 0
            OR COALESCE((o."costByFeature" ->> 'zenio_agents')::float, 0) > 0
            OR COALESCE((o."costByFeature" ->> 'zenio_transcription')::float, 0) > 0
          )
      ),
      -- Adopción Zenio REAL: uso de Zenio en un día POSTERIOR al registro
      -- (excluye el onboarding conversacional, que cae en el día de registro).
      zenio_real_users AS (
        SELECT DISTINCT o."userId"
        FROM openai_daily_usage o
        INNER JOIN cohort c ON c.id = o."userId"
        WHERE o."date" > c.reg_day
          AND (
            COALESCE((o."costByFeature" ->> 'zenio_v2')::float, 0) > 0
            OR COALESCE((o."costByFeature" ->> 'zenio_agents')::float, 0) > 0
            OR COALESCE((o."costByFeature" ->> 'zenio_transcription')::float, 0) > 0
          )
      )
      SELECT
        (SELECT COUNT(*) FROM cohort)::bigint as cohort_size,
        (SELECT COUNT(*) FROM tx_users)::bigint as with_tx,
        (SELECT COUNT(*) FROM zenio_users)::bigint as with_zenio,
        (SELECT COUNT(*) FROM zenio_real_users)::bigint as with_zenio_real
    `, from, to);

    const adoptionCohortSize = Number(adoptionData[0]?.cohort_size ?? 0);
    const cohortWithTx = Number(adoptionData[0]?.with_tx ?? 0);
    const cohortWithZenio = Number(adoptionData[0]?.with_zenio ?? 0);
    const cohortWithZenioReal = Number(adoptionData[0]?.with_zenio_real ?? 0);
    const pct = (num: number, den: number) =>
      den > 0 ? Math.round((num / den) * 10000) / 100 : 0;

    // % Adopción Tx: del cohort registrado en el período, cuántos hicieron ≥1 tx
    const txAdoptionRate = pct(cohortWithTx, adoptionCohortSize);

    // % Adopción Zenio (incl. onboarding): del cohort, cuántos generaron uso de
    // Zenio en el período. NOTA: incluye el onboarding conversacional → inflado.
    const zenioAdoptionRate = pct(cohortWithZenio, adoptionCohortSize);

    // % Adopción Zenio REAL: cuántos usaron Zenio en un día posterior al registro
    // (uso voluntario, excluye onboarding).
    const zenioRealAdoptionRate = pct(cohortWithZenioReal, adoptionCohortSize);

    // % Racha de Hábito: de los usuarios que REALMENTE usan la app (≥1 transacción
    // en el período), qué % mantiene una racha de HÁBITO real (currentStreak >= 2).
    //
    // Dos correcciones combinadas (el bug original daba ~99.7%, un artefacto):
    //  1. NUMERADOR (clave): `currentStreak >= 2`, no `> 0`. Una racha de 1 la crea
    //     cualquier actividad única (la propia transacción dispara add_tx →
    //     currentStreak=1), así que `> 0` contaba a casi todos. Exigir >= 2 = el
    //     usuario volvió en días consecutivos → señal real de retorno.
    //  2. DENOMINADOR: `activeUsers` (≥1 tx), no `gamification_events` (que está
    //     acoplado a la mecánica de racha y hacía num ≈ denom por construcción).
    //
    // El numerador puede incluir users con racha por daily_open/email_sync sin tx,
    // así que puede superar al denominador → capamos a 100%.
    const streakActiveUsers = Number(streakActiveUsersData[0]?.cnt ?? 0);
    const streakActiveRate = activeUsers > 0
      ? Math.min(100, Math.round((streakActiveUsers / activeUsers) * 10000) / 100)
      : 0;

    // Time-to-first-transaction
    const ttftRow = timeToFirstTxData[0];
    const cohortSize = Number(ttftRow?.cohort_size ?? 0);
    const withFirstTx = Number(ttftRow?.with_first_tx ?? 0);
    const medianHoursRaw = ttftRow?.median_hours;
    const timeToFirstTx = {
      medianHours: medianHoursRaw !== null && medianHoursRaw !== undefined
        ? Math.round(Number(medianHoursRaw) * 10) / 10
        : null,
      firstTxRate: cohortSize > 0
        ? Math.round((withFirstTx / cohortSize) * 10000) / 100
        : 0,
      cohortSize,
    };

    // ── Uso de funcionalidades extra (tabla feature_usage), scoped al período ──
    // Base de adopción según elegibilidad: features de todos los planes vs 'activos';
    // Skip vs Save (Plus+) vs 'base con acceso' = pagando (PREMIUM/PRO activo) + trial.
    const [antRows, calcRows, calcFreeUsersData, accessBaseData, subsRows, trialEligibleData] = await Promise.all([
      prisma.$queryRawUnsafe<{ action: string; calls: bigint; users: bigint }[]>(`
        SELECT action, COUNT(*)::bigint as calls, COUNT(DISTINCT "userId")::bigint as users
        FROM feature_usage
        WHERE feature = 'ant_expense' AND "createdAt" >= $1 AND "createdAt" <= $2
        GROUP BY action
      `, from, to),
      prisma.$queryRawUnsafe<{ action: string; calls: bigint; users: bigint }[]>(`
        SELECT action, COUNT(*)::bigint as calls, COUNT(DISTINCT "userId")::bigint as users
        FROM feature_usage
        WHERE feature = 'calculadora' AND "createdAt" >= $1 AND "createdAt" <= $2
        GROUP BY action
      `, from, to),
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(DISTINCT "userId")::bigint as cnt
        FROM feature_usage
        WHERE feature = 'calculadora' AND action IN ('inversion','meta','inflacion')
          AND "createdAt" >= $1 AND "createdAt" <= $2
      `, from, to),
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(*)::bigint as cnt FROM subscriptions
        WHERE (status = 'ACTIVE' AND plan IN ('PREMIUM','PRO')) OR status = 'TRIALING'
      `),
      // Embudo del trial: ver la pantalla de planes → activar la prueba.
      // 'ver_planes' se registra en GET /subscriptions/plans, que solo llama
      // SubscriptionsScreen, así que equivale a una visita a esa pantalla.
      prisma.$queryRawUnsafe<{ action: string; calls: bigint; users: bigint }[]>(`
        SELECT action, COUNT(*)::bigint as calls, COUNT(DISTINCT "userId")::bigint as users
        FROM feature_usage
        WHERE feature = 'suscripciones' AND "createdAt" >= $1 AND "createdAt" <= $2
        GROUP BY action
      `, from, to),
      // Base elegible: FREE que TODAVÍA puede activar su prueba. No se filtra por
      // período a propósito — es un stock (cuánta gente tiene el trial pendiente),
      // no un flujo del período.
      prisma.$queryRawUnsafe<{ cnt: bigint }[]>(`
        SELECT COUNT(*)::bigint as cnt
        FROM users u JOIN subscriptions s ON s."userId" = u.id
        WHERE s.plan = 'FREE' AND u."hasUsedTrial" = false
      `),
    ]);

    const antByAction: Record<string, { calls: number; users: number }> = {};
    for (const r of antRows) antByAction[r.action] = { calls: Number(r.calls), users: Number(r.users) };
    const calcByAction: Record<string, { calls: number; users: number }> = {};
    for (const r of calcRows) calcByAction[r.action] = { calls: Number(r.calls), users: Number(r.users) };

    const antAnalysisUsers = antByAction['analysis']?.users ?? 0;
    const antConfigUsers = antByAction['config']?.users ?? 0;
    const subsByAction: Record<string, { calls: number; users: number }> = {};
    for (const r of subsRows) subsByAction[r.action] = { calls: Number(r.calls), users: Number(r.users) };
    const trialEligible = Number(trialEligibleData[0]?.cnt ?? 0);

    const calcFreeUsers = Number(calcFreeUsersData[0]?.cnt ?? 0);
    const calcFreeCalls = ['inversion', 'meta', 'inflacion'].reduce((s, a) => s + (calcByAction[a]?.calls ?? 0), 0);
    const accessBase = Number(accessBaseData[0]?.cnt ?? 0);

    const featureUsage = {
      antExpense: {
        users: antAnalysisUsers,                          // corrieron análisis
        calls: antByAction['analysis']?.calls ?? 0,
        openedUsers: antConfigUsers,                       // abrieron la pantalla
        adoptionRate: pct(antAnalysisUsers, activeUsers),  // vs activos
        openedToUsedRate: pct(antAnalysisUsers, antConfigUsers), // embudo abrió→usó
      },
      calculatorsFree: {
        users: calcFreeUsers,
        calls: calcFreeCalls,
        adoptionRate: pct(calcFreeUsers, activeUsers),     // vs activos (son gratis)
        breakdown: [
          { key: 'inversion', label: 'Inversión', calls: calcByAction['inversion']?.calls ?? 0 },
          { key: 'meta', label: 'Meta', calls: calcByAction['meta']?.calls ?? 0 },
          { key: 'inflacion', label: 'Inflación', calls: calcByAction['inflacion']?.calls ?? 0 },
        ],
      },
      skipVsSave: {
        users: calcByAction['skip_vs_save']?.users ?? 0,
        calls: calcByAction['skip_vs_save']?.calls ?? 0,
        accessBase,                                        // pagando + trial
        adoptionRate: pct(calcByAction['skip_vs_save']?.users ?? 0, accessBase),
      },
      // Embudo del trial. Responde dos preguntas distintas, y cada una pide un
      // arreglo opuesto: si casi nadie LLEGA, el problema es de descubrimiento
      // (dónde está la entrada); si llegan y no activan, es de la pantalla.
      trialFunnel: {
        viewedUsers: subsByAction['ver_planes']?.users ?? 0,
        viewedCalls: subsByAction['ver_planes']?.calls ?? 0,
        startedUsers: subsByAction['inicio_trial']?.users ?? 0,
        eligibleBase: trialEligible,                       // FREE con trial pendiente (stock)
        viewRate: pct(subsByAction['ver_planes']?.users ?? 0, trialEligible),
        viewToStartRate: pct(subsByAction['inicio_trial']?.users ?? 0, subsByAction['ver_planes']?.users ?? 0),
      },
    };

    return {
      transactionsPerActiveUser,
      totalTransactions,
      activeUsers,
      activeUsersBreakdown: {
        conAccionPropia: activeUsersWithTx.conAccionPropia,
        soloAutomatico: activeUsersWithTx.soloAutomatico,
      },
      activeUsersDefinitionSince: AdminService.ACTIVOS_DEFINICION_DESDE,
      // Aperturas de la app (desde 2026-11-29), cruzadas con los grupos de activos.
      // Si la medición falla, se omite (la landing lo trata como opcional) en vez de tumbar la pestaña.
      appOpens: await AdminService.aperturasApp(from, to).catch((err) => {
        logger.error('[Admin] Error calculando aperturas de la app:', err);
        return undefined;
      }),
      zenioActiveUsers,
      zenioAdoptionRate,
      zenioRealAdoptionRate,
      txAdoptionRate,
      streakActiveUsers,
      streakActiveRate,
      timeToFirstTx,
      // NOTA (jul-2026): se retiró el bloque `onboarding` (skipRate, unfinished,
      // completedChat, txAdoption por camino) y `onboardingRate` al eliminar el muro
      // definitivamente. Sin muro, entrar a la app marca onboardingCompleted=true
      // (config.ts markAppEntered), así que la "tasa de onboarding" medía "abrió la
      // app"; y el botón de saltar vivía en la pantalla del muro, o sea que nadie
      // vuelve a quedar como 'skipped'. Las columnas siguen en la BD: los datos
      // históricos del experimento no se tocan.
      // Mensajes a Zenio (contadores corridos, all-time / mes en curso — no
      // filtrados por período). zenioMessagesTotal coincide con el total de la
      // columna "Zenio" en la tabla de Usuarios.
      zenioMessagesTotal: zenioMessagesAgg._sum.zenioMessagesTotal ?? 0,
      // Del PERÍODO seleccionado, no "del mes en curso". Es una estimación
      // prorrateada por costo mientras no haya histórico del evento nuevo.
      zenioMessagesThisMonth: Math.round(Number(zenioPeriodoData[0]?.mensajes ?? 0)),
      zenioUsuariosPeriodo: Number(zenioPeriodoData[0]?.usuarios ?? 0),
      referrals: {
        total: referralsMade,
        converted: referralsConvertedFromCohort,
        conversionRate: referralConversionRate,
      },
      registrationsByChannel: registrationsByChannel.map(r => ({
        country: r.country,
        count: r._count.country,
      })),
      // Reparto por señal, con el desglose de a qué país llevó cada una. Lo que
      // hay que vigilar es la fila `default`: ahí el país NO se detectó, se
      // asumió. Solo tiene datos desde que se desplegó `countrySource`; lo
      // anterior sale como `formulario` aunque fuera SSO, porque el campo no
      // existía. Ver la nota del campo en schema.prisma.
      fuenteDelPais: fuenteDelPaisData.map(r => ({
        fuente: r.fuente,
        country: r.pais || '(vacío)',
        count: Number(r.n),
        totalPais: Number(r.total_pais),
      })),
      featureUsage,
      period: { from, to },
    };
  }

  // ─── UNIT ECONOMICS ──────────────────────────────────────
  /**
   * Gasto REAL de marketing en un período: suma costUSD de las campañas
   * (tabla campaign_costs) cuya campaignDate cae dentro de [from, to], excluyendo
   * las ocultas (hidden). Reemplaza el antiguo monto fijo de $175.
   *
   * Ojo: las campañas SIN campaignDate NO se cuentan (decisión de producto). Si el
   * total sin fechar importa, se puede reportar aparte; aquí solo se suman las fechadas.
   */
  static async marketingCostInPeriod(from: Date, to: Date): Promise<number> {
    const agg = await prisma.campaignCost.aggregate({
      where: {
        hidden: false,
        campaignDate: { gte: from, lte: to }, // gte/lte sobre un campo nullable ya excluye los NULL
      },
      _sum: { costUSD: true },
    });
    return agg._sum.costUSD ? Number(agg._sum.costUSD) : 0;
  }

  // ─── COMISIONES DE PAGO ─────────────────────────────────
  private static async cobrosConProveedor(desde: Date, hasta: Date) {
    return prisma.$queryRawUnsafe<{ amount: number; createdAt: Date; provider: 'STRIPE' | 'APPLE' }[]>(`
      SELECT p.amount, p."createdAt", s."paymentProvider" as provider
      FROM payments p
      INNER JOIN subscriptions s ON s.id = p."subscriptionId"
      WHERE p.status = 'SUCCEEDED'
        AND p."createdAt" >= $1 AND p."createdAt" <= $2
        AND s."paymentProvider" IN ('STRIPE', 'APPLE')
    `, desde, hasta);
  }

  /**
   * MRR de las suscripciones de pago ACTIVE, con los anuales a 1/12.
   *
   * Antes el anual se detectaba SOLO por `stripePriceId`, y una suscripción de
   * Apple no tiene: el Pro anual de Apple entraba como mensual (US$9.99 en vez de
   * US$8.33). Ahora es anual si su precio de Stripe es anual O si su último cobro
   * fue ≥ US$40 — la misma regla de clasificarCobros y de las comisiones; ningún
   * mensual llega a US$40 y el Plus anual (US$49.99) sí.
   *
   * `hasta` (opcional) calcula el MRR a esa fecha: solo suscripciones creadas
   * antes y su último cobro hasta entonces. El estado sigue siendo el de hoy
   * (la tabla no guarda historia de estados), igual que antes.
   */
  private static async mrrDeSuscripciones(hasta?: Date): Promise<{
    total: number;
    porPlan: Record<string, number>;
    suscriptoresPorPlan: Record<string, number>;
  }> {
    const filas = await prisma.$queryRawUnsafe<{
      plan: string; stripePriceId: string | null; ultimoCobro: number | null;
    }[]>(`
      SELECT s.plan::text AS plan, s."stripePriceId",
             (SELECT p.amount FROM payments p
               WHERE p."userId" = s."userId" AND p.status = 'SUCCEEDED' AND p.amount > 0
                 -- La regla de US$40 es en dólares: un mensual cobrado en otra moneda no puede pasar por anual
                 AND p.currency ILIKE 'usd'
                 AND ($1::timestamp IS NULL OR p."createdAt" <= $1)
               ORDER BY p."createdAt" DESC LIMIT 1)::float8 AS "ultimoCobro"
      FROM subscriptions s
      WHERE s.status = 'ACTIVE' AND s.plan IN ('PREMIUM', 'PRO')
        AND ($1::timestamp IS NULL OR s."createdAt" < $1)
    `, hasta ?? null);

    const porPlan: Record<string, number> = { PREMIUM: 0, PRO: 0 };
    const suscriptoresPorPlan: Record<string, number> = { PREMIUM: 0, PRO: 0 };
    let total = 0;
    for (const s of filas) {
      const planConfig = PLANS[s.plan as keyof typeof PLANS];
      if (!planConfig) continue;
      // Si Stripe reconoce el precio, manda su período (cubre bajar de anual a
      // mensual antes del primer cobro mensual). El monto solo decide cuando no
      // hay precio reconocido, que es el caso de Apple.
      const periodoStripe = s.stripePriceId ? getPlanFromPriceId(s.stripePriceId)?.billingPeriod : undefined;
      const anual = periodoStripe
        ? periodoStripe === 'yearly'
        : (s.ultimoCobro ?? 0) >= 40;
      // Anual: lo que de verdad pagó ÷ 12 (una oferta de 59.99 el primer año
      // cuenta 5.00, no 8.33). Solo si ese último cobro es anual (≥ 40); si no
      // hay cobro anual registrado, el precio de lista.
      const mensual = anual
        ? ((s.ultimoCobro ?? 0) >= 40 ? s.ultimoCobro! : planConfig.price.yearly) / 12
        : planConfig.price.monthly;
      total += mensual;
      porPlan[s.plan] += mensual;
      suscriptoresPorPlan[s.plan] += 1;
    }
    return { total, porPlan, suscriptoresPorPlan };
  }

  /** Apple cobra 15% desde la aprobación del Small Business Program (no hacia atrás). */
  private static tasaApple(fecha: Date): number {
    const desde = ENV.APPLE_SMALL_BUSINESS_SINCE;
    if (DATE_ONLY_RE.test(desde) && fecha >= rdDayStart(desde)) {
      return PAYMENT_FEES.revenueCat.appleSmallBusiness;
    }
    return PAYMENT_FEES.revenueCat.apple;
  }

  /** Comisión de la pasarela sobre un cobro (Stripe 2.9% + $0.30, o la de Apple). */
  private static comisionDeCobro(c: { amount: number; createdAt: Date; provider: string }): number {
    return c.provider === 'STRIPE'
      ? c.amount * PAYMENT_FEES.stripe.percentage + PAYMENT_FEES.stripe.fixed
      : c.amount * AdminService.tasaApple(c.createdAt);
  }

  /** RevenueCat cobra su 1% solo si lo cobrado por la tienda en el mes pasa del umbral. */
  private static comisionRevenueCat(brutoTiendaMes: number): number {
    return brutoTiendaMes > PAYMENT_FEES.revenueCat.revenueCatFreeUnderMonthly
      ? brutoTiendaMes * PAYMENT_FEES.revenueCat.revenueCat
      : 0;
  }

  /**
   * Comisiones de los 30 días que terminan en `to`, tal cual (sin proyectar).
   * Antes se multiplicaba lo del período por 30/días: una semana con un anual daba
   * US$151 y la siguiente, sin cobros por Apple, US$0.
   * Un cobro anual (≥ US$40, misma regla que clasificarCobros) aporta 1/12 de su
   * comisión cada mes de los 12 que cubre, como el MRR; si no, el mes en que cae salta.
   */
  private static async comisionesUltimos30Dias(to: Date) {
    const DIA = 24 * 60 * 60 * 1000;
    const desde30 = new Date(to.getTime() - 30 * DIA + 1);
    const cobros = await AdminService.cobrosConProveedor(new Date(to.getTime() - 365 * DIA + 1), to);

    let stripe = 0, apple = 0, brutoStripe = 0, brutoApple = 0, brutoAppleDelMes = 0;
    for (const c of cobros) {
      const anual = c.amount >= 40;
      const enElMes = c.createdAt >= desde30;
      if (c.provider === 'APPLE' && enElMes) brutoAppleDelMes += c.amount;
      if (!anual && !enElMes) continue;
      const peso = anual ? 1 / 12 : 1;
      const comision = AdminService.comisionDeCobro(c) * peso;
      if (c.provider === 'STRIPE') {
        stripe += comision;
        brutoStripe += c.amount * peso;
      } else {
        apple += comision;
        brutoApple += c.amount * peso;
      }
    }

    return {
      stripe,
      // "RevenueCat + Apple": la de Apple más el 1% de RevenueCat si aplica
      apple: apple + AdminService.comisionRevenueCat(brutoAppleDelMes),
      bruto: brutoStripe + brutoApple,
    };
  }

  static async getUnitEconomics(query: { from?: string; to?: string }) {
    const { from, to } = parseDateRange(query);

    // Days in selected period (used to scale variable costs to monthly).
    const periodDays = Math.max(1, Math.round((to.getTime() - from.getTime()) / 86400000));
    const monthlyScale = 30 / periodDays;

    // Marketing REAL de los 30 días que terminan en `to` (campañas por fecha de inicio),
    // sin proyectar: escalar el período hacía que una semana con una campaña diera
    // US$187 y la siguiente US$0. Se fusiona en el bucket "fijo" como antes.
    // campaignDate es una fecha de calendario guardada a las 00:00 UTC: los bordes van
    // en UTC de los días RD (con instantes RD se perdía la campaña del primer día).
    const diaFinal = rdDateOf(to);
    const diaInicial = rdDateOf(new Date(rdDayStart(diaFinal).getTime() - 29 * 24 * 60 * 60 * 1000));
    const marketingMonthly = await this.marketingCostInPeriod(
      new Date(`${diaInicial}T00:00:00.000Z`),
      new Date(`${diaFinal}T23:59:59.999Z`),
    );
    const fixedMonthly = TOTAL_FIXED_MONTHLY + marketingMonthly;
    const marketingItem = {
      name: 'Marketing',
      category: 'marketing' as const,
      monthlyAmount: Math.round(marketingMonthly * 100) / 100,
    };
    const fixedCostItems = [...FIXED_OPERATING_COSTS, marketingItem];

    const [
      activeUsersWithTx,
      totalRegisteredUsers,
      totalActiveSubs,
      currentMrrByPlan,
      openAICostInPeriod,
      comisiones,
    ] = await Promise.all([
      // Usuarios activos (mismo número que Engagement; ver usuariosActivosDesglose)
      AdminService.usuariosActivosDesglose(from, to),

      // Total users registered ever (for per-total-user metrics)
      prisma.user.count(),

      // Active paid subscriptions (for ARPU)
      prisma.subscription.count({
        where: { status: 'ACTIVE', plan: { not: 'FREE' } },
      }),

      // MRR actual (anuales a 1/12, incluidos los de Apple)
      AdminService.mrrDeSuscripciones(),

      // OpenAI cost in period
      prisma.openAIDailyUsage.aggregate({
        where: { date: { gte: from, lte: to } },
        _sum: { totalCost: true },
      }),

      // Comisiones de pago: últimos 30 días reales (no el período escalado)
      this.comisionesUltimos30Dias(to),
    ]);

    // ── MRR del período (mensual recurrente actual) ────────────────
    const mrrCurrent = currentMrrByPlan.total;

    // ── Variable costs ─────────────────────────────────────────────
    // OpenAI se consume de a poco todos los días: lo del período escalado a mensual
    // sí representa el mes. Las comisiones caen en cobros sueltos y van con los
    // últimos 30 días reales (ver comisionesUltimos30Dias).
    const openAICostPeriod = Number(openAICostInPeriod._sum.totalCost ?? 0);
    const openAICostMonthly = openAICostPeriod * monthlyScale;

    const stripeFeesMonthly = comisiones.stripe;
    const rcFeesMonthly = comisiones.apple;

    const totalVariableMonthly = openAICostMonthly + stripeFeesMonthly + rcFeesMonthly;

    // ── Costo total mensual ────────────────────────────────────────
    // fixedMonthly ya incluye el marketing real del período.
    const totalCostMonthly = fixedMonthly + totalVariableMonthly;

    // ── Métricas derivadas ─────────────────────────────────────────
    const activeUsers = activeUsersWithTx.activos;
    const totalUsers = totalRegisteredUsers;
    const arpu = totalActiveSubs > 0 ? mrrCurrent / totalActiveSubs : 0;

    // Por usuario activo (los que generan carga real este período)
    const costPerUser = activeUsers > 0 ? totalCostMonthly / activeUsers : 0;
    const costAIPerUser = activeUsers > 0 ? openAICostMonthly / activeUsers : 0;
    const costInfraPerUser = activeUsers > 0 ? fixedMonthly / activeUsers : 0;

    // Por usuario total (incluye dormidos — vista alternativa más conservadora)
    const costPerTotalUser = totalUsers > 0 ? totalCostMonthly / totalUsers : 0;
    const costAIPerTotalUser = totalUsers > 0 ? openAICostMonthly / totalUsers : 0;
    const costInfraPerTotalUser = totalUsers > 0 ? fixedMonthly / totalUsers : 0;

    // Cash flow mensual: MRR menos costo total
    // Negativo = pérdida (burn), positivo = ganancia
    const cashFlowMonthly = mrrCurrent - totalCostMonthly;

    // Margen Bruto = (MRR - costos variables) / MRR × 100.
    // Solo variable costs porque margen bruto excluye fijos por convención SaaS.
    const grossMargin = mrrCurrent > 0
      ? ((mrrCurrent - totalVariableMonthly) / mrrCurrent) * 100
      : 0;

    // Break-Even users: costos fijos mensuales / contribución por user.
    // La "contribución" es lo que cada paying user aporta a cubrir costos fijos
    // DESPUÉS de cubrir su propio costo variable.
    //
    // Costo variable POR PAYING USER ADICIONAL:
    //   1) Su cuota proporcional de OpenAI (asumimos uso similar al activo promedio)
    //   2) Sus fees de pago (calculados como tasa blended observada × ARPU)
    //
    // NOTA: la fórmula anterior dividía TODO el costo variable entre paying users,
    // lo cual era incorrecto porque OpenAI lo consumen también los free users.
    const openAIPerActiveUser = activeUsers > 0 ? openAICostMonthly / activeUsers : 0;

    // Tasa de fees observada (Stripe ~3%, Apple 30%/15%) ponderada por revenue real
    const totalRevenuePeriod = comisiones.bruto;
    const totalFeesPeriod = stripeFeesMonthly + rcFeesMonthly;
    const blendedFeeRate = totalRevenuePeriod > 0
      ? totalFeesPeriod / totalRevenuePeriod
      : PAYMENT_FEES.stripe.percentage; // fallback: solo Stripe %
    const paymentFeePerPayingUser = arpu * blendedFeeRate;

    const variableCostPerPayingUser = openAIPerActiveUser + paymentFeePerPayingUser;
    const contribPerUser = arpu - variableCostPerPayingUser;
    const breakEvenUsers = contribPerUser > 0
      ? Math.ceil(fixedMonthly / contribPerUser)
      : null; // null = imposible (ARPU no cubre ni los costos variables — revisar pricing)

    const progressBreakEven = breakEvenUsers && breakEvenUsers > 0
      ? Math.min(100, Math.round((totalActiveSubs / breakEvenUsers) * 100))
      : 0;

    // ── Cost breakdown para tabla (todos los conceptos) ────────────
    // Marketing va como type 'marketing' (calculado desde campaign_costs), NO 'fixed':
    // los fijos son montos hardcodeados; el marketing se calcula del gasto real.
    const breakdownItems = [
      ...FIXED_OPERATING_COSTS.map(c => ({
        concepto: c.name,
        category: c.category,
        costo: Math.round(c.monthlyAmount * 100) / 100,
        type: 'fixed' as const,
      })),
      {
        concepto: 'Marketing',
        category: 'marketing' as const,
        costo: Math.round(marketingMonthly * 100) / 100,
        type: 'marketing' as const,
      },
      {
        concepto: 'OpenAI API',
        category: 'variable' as const,
        costo: Math.round(openAICostMonthly * 100) / 100,
        type: 'variable' as const,
      },
      {
        concepto: 'Stripe fees',
        category: 'variable' as const,
        costo: Math.round(stripeFeesMonthly * 100) / 100,
        type: 'variable' as const,
      },
      {
        concepto: 'RevenueCat + Apple fees',
        category: 'variable' as const,
        costo: Math.round(rcFeesMonthly * 100) / 100,
        type: 'variable' as const,
      },
    ];

    const totalForPct = breakdownItems.reduce((s, i) => s + i.costo, 0);
    const breakdown = breakdownItems
      .map(i => ({
        ...i,
        porcentaje: totalForPct > 0 ? Math.round((i.costo / totalForPct) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.costo - a.costo);

    return {
      // Costos fijos (incluye el marketing real del período fusionado)
      fixedCosts: {
        items: fixedCostItems,
        total: Math.round(fixedMonthly * 100) / 100,
      },
      // Costos variables (escalados a equivalente mensual)
      variableCosts: {
        openAI: Math.round(openAICostMonthly * 100) / 100,
        stripeFees: Math.round(stripeFeesMonthly * 100) / 100,
        revenueCatFees: Math.round(rcFeesMonthly * 100) / 100,
        total: Math.round(totalVariableMonthly * 100) / 100,
      },
      totalCostMonthly: Math.round(totalCostMonthly * 100) / 100,
      // Cash flow mensual: positivo=profit, negativo=burn
      cashFlowMonthly: Math.round(cashFlowMonthly * 100) / 100,
      // Métricas por usuario activo (con tx en período)
      costPerUser: Math.round(costPerUser * 100) / 100,
      costAIPerUser: Math.round(costAIPerUser * 100) / 100,
      costInfraPerUser: Math.round(costInfraPerUser * 100) / 100,
      // Métricas por usuario total (incluye dormidos)
      costPerTotalUser: Math.round(costPerTotalUser * 100) / 100,
      costAIPerTotalUser: Math.round(costAIPerTotalUser * 100) / 100,
      costInfraPerTotalUser: Math.round(costInfraPerTotalUser * 100) / 100,
      // Margen y break-even
      grossMargin: Math.round(grossMargin * 100) / 100,
      breakEven: {
        usersNeeded: breakEvenUsers,
        currentPayingUsers: totalActiveSubs,
        progressPct: progressBreakEven,
      },
      mrrCurrent: Math.round(mrrCurrent * 100) / 100,
      arpu: Math.round(arpu * 100) / 100,
      activeUsers,
      totalUsers,
      // Tabla de desglose
      breakdown,
      period: { from, to, days: periodDays },
    };
  }

  // ─── FINANCIAL HEALTH ────────────────────────────────────
  // Independiente del selector de período: siempre mira "mes actual" calendario
  // y "bruto acumulado desde lanzamiento" (FINANCIAL_TRACKING_START).
  static async getFinancialHealth() {
    const now = new Date();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
    const endOfMonth = now; // hasta este momento

    const [
      grossTotalAgg,
      incomeThisMonthAgg,
      openAIThisMonthAgg,
      cobrosThisMonth,
    ] = await Promise.all([
      // 1) Ingreso Bruto Total: TODOS los pagos exitosos sin filtro de fecha.
      // Es el dinero total que ha entrado a la empresa desde su existencia.
      prisma.payment.aggregate({
        where: { status: 'SUCCEEDED' },
        _sum: { amount: true },
      }),

      // 2) Ingresos del mes actual
      prisma.payment.aggregate({
        where: {
          status: 'SUCCEEDED',
          createdAt: { gte: startOfMonth, lte: endOfMonth },
        },
        _sum: { amount: true },
      }),

      // 3) Costo OpenAI del mes actual
      prisma.openAIDailyUsage.aggregate({
        where: { date: { gte: startOfMonth, lte: endOfMonth } },
        _sum: { totalCost: true },
      }),

      // 4) Cobros del mes por pasarela (para fees). Aquí es caja del mes: un anual
      // cuenta completo el mes en que se cobró, sin repartir.
      AdminService.cobrosConProveedor(startOfMonth, endOfMonth),
    ]);

    const grossIncomeTotal = Number(grossTotalAgg._sum.amount ?? 0);
    const incomeThisMonth = Number(incomeThisMonthAgg._sum.amount ?? 0);
    const openAIThisMonth = Number(openAIThisMonthAgg._sum.totalCost ?? 0);

    const stripeFeesThisMonth = cobrosThisMonth
      .filter(c => c.provider === 'STRIPE')
      .reduce((sum, c) => sum + AdminService.comisionDeCobro(c), 0);
    const cobrosAppleThisMonth = cobrosThisMonth.filter(c => c.provider === 'APPLE');
    const rcFeesThisMonth =
      cobrosAppleThisMonth.reduce((sum, c) => sum + AdminService.comisionDeCobro(c), 0) +
      AdminService.comisionRevenueCat(cobrosAppleThisMonth.reduce((sum, c) => sum + c.amount, 0));
    const variableExpensesThisMonth = openAIThisMonth + stripeFeesThisMonth + rcFeesThisMonth;
    // Marketing REAL del mes en curso (suma de campañas con fecha en el período),
    // fusionado en el gasto fijo — reemplaza el antiguo monto fijo de $175.
    const marketingThisMonth = await AdminService.marketingCostInPeriod(startOfMonth, endOfMonth);
    const fixedExpensesThisMonth = TOTAL_FIXED_MONTHLY + marketingThisMonth;
    const totalExpensesThisMonth = fixedExpensesThisMonth + variableExpensesThisMonth;

    // Cash flow: positivo = profit, negativo = burn
    const cashFlowThisMonth = incomeThisMonth - totalExpensesThisMonth;
    // Burn rate: positivo = pérdida mensual neta, negativo = ganancia mensual
    const burnRate = -cashFlowThisMonth;

    // Runway: cuántos meses dura el bruto acumulado al ritmo de burn actual
    // Si no hay burn (cashFlow ≥ 0) → infinito (representado como null)
    const runway = burnRate > 0
      ? Math.round((grossIncomeTotal / burnRate) * 10) / 10
      : null;

    // Estado: clasificación cualitativa
    let estado: 'Sostenible' | 'Precaución' | 'Crítico';
    if (cashFlowThisMonth >= 0) {
      estado = 'Sostenible';
    } else if (runway !== null && runway >= 6) {
      estado = 'Precaución';
    } else {
      estado = 'Crítico';
    }

    return {
      grossIncomeTotal: Math.round(grossIncomeTotal * 100) / 100,
      incomeThisMonth: Math.round(incomeThisMonth * 100) / 100,
      expensesThisMonth: Math.round(totalExpensesThisMonth * 100) / 100,
      fixedExpensesThisMonth: Math.round(fixedExpensesThisMonth * 100) / 100,
      variableExpensesThisMonth: Math.round(variableExpensesThisMonth * 100) / 100,
      cashFlowThisMonth: Math.round(cashFlowThisMonth * 100) / 100,
      burnRate: Math.round(burnRate * 100) / 100,
      runway, // meses, o null si no hay burn
      estado,
      currentMonth: {
        from: startOfMonth.toISOString().split('T')[0],
        to: endOfMonth.toISOString().split('T')[0],
      },
    };
  }

  // ─── USERS LIST (CRM) ─────────────────────────────────────
  static async getUsersList(query: UsersListQuery) {
    const page = Math.max(1, parseInt(query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(query.limit || '20', 10)));
    const skip = (page - 1) * limit;
    const search = query.search?.trim() || '';
    const plan = query.plan?.toUpperCase();
    const status = query.status?.toUpperCase();
    const country = query.country || '';
    const sortBy = query.sortBy || 'createdAt';
    const sortOrder = (query.sortOrder || 'desc') as 'asc' | 'desc';

    // Build where clause
    const where: Prisma.UserWhereInput = {};

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { lastName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (plan && ['FREE', 'PREMIUM', 'PRO'].includes(plan)) {
      if (plan === 'FREE') {
        // FREE = no subscription OR subscription.plan = FREE
        where.AND = [
          {
            OR: [
              { subscription: null },
              { subscription: { plan: 'FREE' } },
            ],
          },
        ];
      } else {
        where.subscription = { plan: plan as any };
      }
    }

    if (status && ['NO_VERIFICADO', 'VERIFICADO', 'SIN_ONBOARDING', 'EN_TRIAL', 'ACTIVO', 'CANCELADO'].includes(status)) {
      let filter: any;
      const now = new Date();

      if (status === 'NO_VERIFICADO') {
        filter = { verified: false };
      } else if (status === 'VERIFICADO') {
        // Todos los usuarios con email verificado (independiente de onboarding/trial/plan).
        filter = { verified: true };
      } else if (status === 'SIN_ONBOARDING') {
        filter = { AND: [{ verified: true }, { onboardingCompleted: false }] };
      } else if (status === 'EN_TRIAL') {
        filter = { AND: [
          { verified: true },
          { subscription: {
            AND: [
              { status: 'TRIALING' },
              { trialEndsAt: { not: null } },
              { trialEndsAt: { gt: now } }
            ]
          } }
        ]};
      } else if (status === 'ACTIVO') {
        filter = { AND: [
          { verified: true },
          { onboardingCompleted: true },
          { subscription: {
            status: 'ACTIVE',
            OR: [
              { trialEndsAt: null },
              { trialEndsAt: { lte: now } }
            ]
          } }
        ]};
      } else if (status === 'CANCELADO') {
        filter = { subscription: { status: 'CANCELED' } };
      }

      if (where.AND) {
        (where.AND as any[]).push(filter);
      } else {
        Object.assign(where, filter);
      }
    }

    if (country) {
      where.country = country;
    }

    // Build orderBy
    const allowedSorts = ['createdAt', 'name', 'email', 'country'];
    const orderByField = allowedSorts.includes(sortBy) ? sortBy : 'createdAt';
    const orderBy: Prisma.UserOrderByWithRelationInput = { [orderByField]: sortOrder };

    // Filtro por plataforma (Android/iOS/Desconocido) — se deriva del userAgent
    // del evento `CompleteRegistration` en attribution_events.
    //   Android: UA contiene 'okhttp' o 'Dalvik'
    //   iOS: UA contiene 'CFNetwork' o 'Darwin'
    //   Desconocido: sin CompleteRegistration o UA fuera de los patrones anteriores
    const ANDROID_UA_PATTERNS = ['okhttp', 'Dalvik'];
    const IOS_UA_PATTERNS = ['CFNetwork', 'Darwin'];

    const platformFilter = query.cohort?.trim();
    if (platformFilter && ['Android', 'iOS', 'Desconocido'].includes(platformFilter)) {
      const androidMatch: Prisma.UserWhereInput = {
        attributionEvents: {
          some: {
            eventName: 'CompleteRegistration',
            OR: ANDROID_UA_PATTERNS.map(p => ({ userAgent: { contains: p } })),
          },
        },
      };
      const iosMatch: Prisma.UserWhereInput = {
        attributionEvents: {
          some: {
            eventName: 'CompleteRegistration',
            OR: IOS_UA_PATTERNS.map(p => ({ userAgent: { contains: p } })),
          },
        },
      };

      let platformClause: Prisma.UserWhereInput;
      if (platformFilter === 'Android') {
        platformClause = androidMatch;
      } else if (platformFilter === 'iOS') {
        platformClause = iosMatch;
      } else {
        // Desconocido = NO matchea ni Android ni iOS
        platformClause = { AND: [{ NOT: androidMatch }, { NOT: iosMatch }] };
      }

      const existingAnd = (where.AND as Prisma.UserWhereInput[] | undefined) ?? [];
      where.AND = [...existingAnd, platformClause];
    }

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          lastName: true,
          email: true,
          country: true,
          verified: true,
          createdAt: true,
          subscription: {
            select: {
              plan: true,
              status: true,
              trialEndsAt: true,
              currentPeriodEnd: true,
              zenioMessagesTotal: true,
            },
          },
          _count: {
            select: {
              transactions: true,
              budgets: { where: { is_active: true } },
              emailConnections: { where: { isActive: true } },
            },
          },
        },
        orderBy,
        skip,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    // Get last activity for these users via raw query
    const userIds = users.map(u => u.id);
    let lastActivityMap: Record<string, Date> = {};
    let platformMap: Record<string, 'Android' | 'iOS' | 'Desconocido'> = {};
    let activeDaysMap: Record<string, number> = {};
    let importedTxMap: Record<string, number> = {};

    if (userIds.length > 0) {
      const [lastActivities, registrationUAs, importedTx] = await Promise.all([
        // Última actividad y días activos salen de la misma tabla: la app
        // dispara `daily_open` al abrirse cada día, así que los días distintos
        // con algún evento dicen si el usuario VOLVIÓ, no solo cuándo fue la
        // última vez. Día calculado en hora de RD (UTC-4).
        prisma.$queryRawUnsafe<{ userId: string; lastActivity: Date; activeDays: number }[]>(
          `SELECT "userId", MAX("createdAt") as "lastActivity",
                  COUNT(DISTINCT ("createdAt" - interval '4 hours')::date)::int as "activeDays"
           FROM gamification_events
           WHERE "userId" = ANY($1::text[])
           GROUP BY "userId"`,
          userIds
        ),
        // Tomamos el UA del CompleteRegistration más reciente por user.
        prisma.$queryRawUnsafe<{ userId: string; userAgent: string | null }[]>(
          `SELECT DISTINCT ON ("userId") "userId", "userAgent"
           FROM attribution_events
           WHERE "userId" = ANY($1::text[])
             AND "eventName" = 'CompleteRegistration'
           ORDER BY "userId", "eventTime" DESC`,
          userIds
        ),
        // Transacciones que entraron por el correo (y siguen existiendo), para
        // distinguir 50 TX importadas de 50 escritas a mano.
        prisma.$queryRawUnsafe<{ userId: string; imported: number }[]>(
          `SELECT t."userId", COUNT(DISTINCT t.id)::int as imported
           FROM imported_bank_emails ibe
           JOIN transactions t ON t.id = ibe."transactionId"
           WHERE t."userId" = ANY($1::text[])
           GROUP BY t."userId"`,
          userIds
        ),
      ]);

      lastActivities.forEach(a => {
        lastActivityMap[a.userId] = a.lastActivity;
        activeDaysMap[a.userId] = a.activeDays;
      });

      importedTx.forEach(i => {
        importedTxMap[i.userId] = i.imported;
      });

      registrationUAs.forEach(r => {
        const ua = r.userAgent ?? '';
        if (ANDROID_UA_PATTERNS.some(p => ua.includes(p))) {
          platformMap[r.userId] = 'Android';
        } else if (IOS_UA_PATTERNS.some(p => ua.includes(p))) {
          platformMap[r.userId] = 'iOS';
        } else {
          platformMap[r.userId] = 'Desconocido';
        }
      });
    }

    // El campo se sigue llamando `cohort` para no romper consumidores existentes,
    // pero los valores ahora representan la plataforma (Android / iOS / Desconocido)
    // derivada del userAgent del evento CompleteRegistration.
    const mappedUsers = users.map(u => {
      const cohort: 'Android' | 'iOS' | 'Desconocido' = platformMap[u.id] ?? 'Desconocido';
      return {
        id: u.id,
        name: u.name,
        lastName: u.lastName,
        email: u.email,
        country: u.country,
        verified: u.verified,
        createdAt: u.createdAt,
        plan: u.subscription?.plan || 'FREE',
        subscriptionStatus: u.subscription?.status || null,
        trialEndsAt: u.subscription?.trialEndsAt || null,
        currentPeriodEnd: u.subscription?.currentPeriodEnd || null,
        transactionCount: u._count.transactions,
        zenioQueries: u.subscription?.zenioMessagesTotal || 0,
        importedTxCount: importedTxMap[u.id] || 0,
        budgetCount: u._count.budgets,
        emailConnected: u._count.emailConnections > 0,
        activeDays: activeDaysMap[u.id] || 0,
        lastActivity: lastActivityMap[u.id] || null,
        cohort,
      };
    });

    return {
      users: mappedUsers,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  static async getDistinctCountries() {
    const result = await prisma.user.findMany({
      distinct: ['country'],
      select: { country: true },
      orderBy: { country: 'asc' },
    });
    return result.map(r => r.country).filter(Boolean);
  }

  // ─── ACQUISITION ──────────────────────────────────────────
  // Métricas de adquisición basadas en attribution_events.
  // El "tracking start date" se calcula dinámicamente desde el primer evento
  // capturado, restando 60s de margen para absorber race conditions con
  // eventos server-side (CompleteRegistration se dispara ~200ms después del
  // INSERT del user). Eso permite separar correctamente cohort histórico
  // (users registrados antes del tracking) del cohort attributed.
  static async getAcquisition(query: { from?: string; to?: string }) {
    const { from, to, prevFrom, prevTo } = parseDateRange(query);

    // Tracking start con margen — ver helper para detalles del race condition.
    const trackingStartDate = await AdminService.getTrackingStartDate();

    // Cohort histórico: users registrados ANTES del tracking
    const historicalUsersCount = trackingStartDate
      ? await prisma.user.count({
          where: { createdAt: { lt: trackingStartDate } },
        })
      : await prisma.user.count();

    // Helpers de conteo con semántica correcta:
    //  - countRawEvents: cada disparo cuenta (PageView, Lead — el usuario puede generar varios)
    //  - countUniqueVisitors: distinct anonymousId|userId (visitantes únicos)
    //  - countUniqueUsers: distinct userId (usuarios únicos — para CompleteRegistration y Subscribe,
    //    evita inflar por re-deliveries de webhook o renovaciones)
    //
    // NOISE FILTERS (3 capas):
    //   1. HeadlessChrome UA → bots/crawlers
    //   2. campaign tipo __XXX__ → macros TikTok no resueltas (preview/scan)
    //   3. ttclid con "Preview_" → clicks de preview del advertiser
    // Mantiene userAgent NULL y ttclid NULL (eventos server-side legítimos
    // como Subscribe vía webhook no tienen UA/ttclid).
    const NOISE_SQL_FILTERS = `
      AND ("userAgent" IS NULL OR "userAgent" NOT ILIKE '%HeadlessChrome%')
      AND ("campaign" IS NULL OR "campaign" NOT LIKE '\\_\\_%\\_\\_' ESCAPE '\\')
      AND ("ttclid" IS NULL OR "ttclid" NOT LIKE '%Preview\\_%' ESCAPE '\\')
    `;

    // Cada noise filter se aplica como su propio AND con OR(IS NULL OR NOT...).
    // No usar NOT { OR: [...] } de Prisma: en three-valued logic SQL,
    // FALSE OR NULL = NULL → NOT NULL = NULL → la fila se excluye, lo cual
    // descartaba silenciosamente todos los Leads con campaign o ttclid NULL.
    const countRawEvents = (eventName: string, rangeFrom: Date, rangeTo: Date) =>
      prisma.attributionEvent.count({
        where: {
          eventName,
          eventTime: { gte: rangeFrom, lte: rangeTo },
          AND: [
            {
              OR: [
                { userAgent: null },
                { userAgent: { not: { contains: 'HeadlessChrome' } } },
              ],
            },
            {
              OR: [
                { campaign: null },
                {
                  NOT: {
                    AND: [
                      { campaign: { startsWith: '__' } },
                      { campaign: { endsWith: '__' } },
                    ],
                  },
                },
              ],
            },
            {
              OR: [
                { ttclid: null },
                { NOT: { ttclid: { contains: 'Preview_' } } },
              ],
            },
          ],
        },
      });

    const countUniqueVisitors = async (rangeFrom: Date, rangeTo: Date): Promise<number> => {
      const result = await prisma.$queryRawUnsafe<{ cnt: bigint }[]>(
        `SELECT COUNT(DISTINCT COALESCE("anonymousId", "userId"))::bigint as cnt
         FROM attribution_events
         WHERE "eventName" = 'PageView'
           AND "eventTime" >= $1 AND "eventTime" <= $2
           ${NOISE_SQL_FILTERS}`,
        rangeFrom,
        rangeTo,
      );
      return Number(result[0]?.cnt ?? 0);
    };

    const countUniqueUsersByEvent = async (
      eventName: string,
      rangeFrom: Date,
      rangeTo: Date,
    ): Promise<number> => {
      const result = await prisma.$queryRawUnsafe<{ cnt: bigint }[]>(
        `SELECT COUNT(DISTINCT "userId")::bigint as cnt
         FROM attribution_events
         WHERE "eventName" = $1
           AND "userId" IS NOT NULL
           AND "eventTime" >= $2 AND "eventTime" <= $3
           ${NOISE_SQL_FILTERS}`,
        eventName,
        rangeFrom,
        rangeTo,
      );
      return Number(result[0]?.cnt ?? 0);
    };

    // Suscripciones = altas nuevas (primer cobro exitoso de la persona), con la misma
    // regla que "Nuevas" en Revenue. NO sale del evento `Subscribe`: Stripe lo dispara
    // en cada cobro (renovaciones incluidas, a propósito para Meta), así que el embudo
    // contaba renovaciones web como suscripciones.
    const contarSuscripcionesNuevas = async (rangeFrom: Date, rangeTo: Date): Promise<number> => {
      const cobros = await AdminService.clasificarCobros(rangeFrom, rangeTo);
      return cobros.filter(c => c.tipo === 'nueva').length;
    };

    const [
      pageViews,           // unique visitors
      leads,               // raw clicks (Lead = click en CTA, sí queremos contar todos)
      registrations,       // unique users
      subscriptions,       // unique users
      prevPageViews,
      prevLeads,
      prevRegistrations,
      prevSubscriptions,
    ] = await Promise.all([
      countUniqueVisitors(from, to),
      countRawEvents('Lead', from, to),
      countUniqueUsersByEvent('CompleteRegistration', from, to),
      contarSuscripcionesNuevas(from, to),
      countUniqueVisitors(prevFrom, prevTo),
      countRawEvents('Lead', prevFrom, prevTo),
      countUniqueUsersByEvent('CompleteRegistration', prevFrom, prevTo),
      contarSuscripcionesNuevas(prevFrom, prevTo),
    ]);

    // Funnel — counts en cada etapa con conversion rates
    const funnel = {
      visitors: pageViews,
      leads,
      registrations,
      subscriptions,
      visitorsToLeadsRate: pageViews > 0 ? Math.round((leads / pageViews) * 10000) / 100 : 0,
      leadsToRegistrationsRate: leads > 0 ? Math.round((registrations / leads) * 10000) / 100 : 0,
      registrationsToSubscriptionsRate:
        registrations > 0 ? Math.round((subscriptions / registrations) * 10000) / 100 : 0,
      visitorsToSubscriptionsRate:
        pageViews > 0 ? Math.round((subscriptions / pageViews) * 10000) / 100 : 0,
    };

    // Eventos por día — serie temporal del periodo seleccionado.
    // El bucketing diario refleja el día local del negocio (RD), no UTC.
    //
    // OJO con la doble conversión: eventTime es TIMESTAMP(3) SIN zona y guarda
    // UTC. Un solo `AT TIME ZONE 'America/Santo_Domingo'` sobre esa columna
    // INTERPRETA el valor como si ya fuera hora RD y corre el corte +4h en vez
    // de -4h (todo el tráfico de 8PM-medianoche RD caía en el día siguiente).
    // La forma correcta es marcar primero el valor como UTC y después llevarlo
    // a RD: "eventTime" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santo_Domingo'.
    // Para PageView usamos COUNT(DISTINCT) — los demás eventos cuentan por user único.
    const eventsByDayRaw = await prisma.$queryRawUnsafe<
      { day: string; eventName: string; cnt: bigint }[]
    >(
      `
      SELECT
        TO_CHAR(DATE_TRUNC('day', "eventTime" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santo_Domingo'), 'YYYY-MM-DD') as day,
        "eventName",
        CASE
          WHEN "eventName" = 'PageView' THEN COUNT(DISTINCT COALESCE("anonymousId", "userId"))::bigint
          WHEN "eventName" IN ('CompleteRegistration', 'Subscribe') THEN COUNT(DISTINCT "userId")::bigint
          ELSE COUNT(*)::bigint
        END as cnt
      FROM attribution_events
      WHERE "eventTime" >= $1 AND "eventTime" <= $2
        ${NOISE_SQL_FILTERS}
      GROUP BY day, "eventName"
      ORDER BY day ASC
      `,
      from,
      to,
    );

    // Reagrupar por día con todos los eventos como columnas
    const eventsByDayMap = new Map<
      string,
      { day: string; pageViews: number; leads: number; registrations: number; subscriptions: number }
    >();
    for (const row of eventsByDayRaw) {
      if (!eventsByDayMap.has(row.day)) {
        eventsByDayMap.set(row.day, {
          day: row.day,
          pageViews: 0,
          leads: 0,
          registrations: 0,
          subscriptions: 0,
        });
      }
      const entry = eventsByDayMap.get(row.day)!;
      const cnt = Number(row.cnt);
      if (row.eventName === 'PageView') entry.pageViews = cnt;
      else if (row.eventName === 'Lead') entry.leads = cnt;
      else if (row.eventName === 'CompleteRegistration') entry.registrations = cnt;
    }

    // Suscripciones por día: primer cobro exitoso de cada persona (ver
    // contarSuscripcionesNuevas), con el mismo corte de día RD que los eventos.
    const altasPorDiaRaw = await prisma.$queryRawUnsafe<{ day: string; cnt: bigint }[]>(
      `
      SELECT
        TO_CHAR(DATE_TRUNC('day', primero AT TIME ZONE 'UTC' AT TIME ZONE 'America/Santo_Domingo'), 'YYYY-MM-DD') as day,
        COUNT(*)::bigint as cnt
      FROM (
        SELECT "userId", MIN("createdAt") as primero
        FROM payments
        WHERE status = 'SUCCEEDED' AND amount > 0
        GROUP BY "userId"
      ) f
      WHERE primero >= $1 AND primero <= $2
      GROUP BY day
      `,
      from,
      to,
    );
    for (const row of altasPorDiaRaw) {
      if (!eventsByDayMap.has(row.day)) {
        eventsByDayMap.set(row.day, {
          day: row.day,
          pageViews: 0,
          leads: 0,
          registrations: 0,
          subscriptions: 0,
        });
      }
      eventsByDayMap.get(row.day)!.subscriptions = Number(row.cnt);
    }
    const eventsByDay = Array.from(eventsByDayMap.values()).sort((a, b) =>
      a.day.localeCompare(b.day),
    );

    // Top sources/campañas — agregación LIFETIME (no aplica el filtro de fechas
    // del dashboard). El usuario lo decidió así porque los costos manuales por
    // campaña no tienen granularidad temporal — mezclar costo lifetime con
    // métricas filtradas por fecha generaría CPL/CAC engañosos. Esta tabla y
    // (próximamente) sus columnas de costo viven en el mundo "totales lifetime".
    // Las demás secciones del dashboard de Adquisición SÍ siguen filtradas por
    // el rango de fechas seleccionado.
    //
    // Subscriptions/revenue: dedup por (source, campaign, userId) con MAX(value)
    // para evitar double-counting por re-deliveries del webhook de Stripe.
    // El JOIN usa `IS NOT DISTINCT FROM` para que NULL = NULL en campaña.
    // BOT FILTER: excluye eventos de HeadlessChrome (crawlers/audit bots).
    const bySourceRaw = await prisma.$queryRawUnsafe<
      {
        source: string;
        medium: string | null;
        campaign: string | null;
        visitors: bigint;
        leads: bigint;
        registrations: bigint;
        subscriptions: bigint;
        revenue: number | null;
      }[]
    >(
      `
      WITH events_lifetime AS (
        SELECT
          COALESCE("source", 'Directo') as source,
          "medium",
          "campaign",
          "eventName",
          "userId",
          "anonymousId",
          "value"
        FROM attribution_events
        WHERE ("userAgent" IS NULL OR "userAgent" NOT ILIKE '%HeadlessChrome%')
          -- Filtra macros TikTok no resueltas (ej: __CAMPAIGN_NAME__, __AID_NAME__)
          -- que llegan literales cuando el advertiser previsualiza el ad o un bot
          -- toca la URL antes del replacement.
          AND ("campaign" IS NULL OR "campaign" NOT LIKE '\\_\\_%\\_\\_' ESCAPE '\\')
          -- Filtra macros Meta no resueltas (ej. {{campaign.name}}).
          AND ("campaign" IS NULL OR "campaign" NOT LIKE '%{{%')
          -- Filtra clicks de preview de TikTok (ttclid contiene "Preview_").
          AND ("ttclid" IS NULL OR "ttclid" NOT LIKE '%Preview\\_%' ESCAPE '\\')
      ),
      dedup_subs AS (
        SELECT source, "campaign", "userId", MAX("value") as max_value
        FROM events_lifetime
        WHERE "eventName" = 'Subscribe' AND "userId" IS NOT NULL
        GROUP BY source, "campaign", "userId"
      ),
      revenue_by_source_campaign AS (
        SELECT source, "campaign", COALESCE(SUM(max_value), 0) as revenue, COUNT(*)::bigint as subs
        FROM dedup_subs
        GROUP BY source, "campaign"
      )
      SELECT
        e.source,
        e."medium",
        e."campaign",
        COUNT(DISTINCT CASE WHEN e."eventName" = 'PageView' THEN COALESCE(e."anonymousId", e."userId") END)::bigint as visitors,
        COUNT(CASE WHEN e."eventName" = 'Lead' THEN 1 END)::bigint as leads,
        -- Atribución por source: cada anonymousId único que disparó un Lead
        -- (click al botón "Descargar iOS/Android") cuenta como 1 user atribuido.
        -- No se usa CompleteRegistration porque ese evento se dispara desde la app
        -- mobile sin contexto de UTMs (siempre cae como source=NULL).
        COUNT(DISTINCT CASE WHEN e."eventName" = 'Lead' THEN COALESCE(e."anonymousId", e."userId") END)::bigint as registrations,
        COALESCE(rs.subs, 0)::bigint as subscriptions,
        COALESCE(rs.revenue, 0) as revenue
      FROM events_lifetime e
      LEFT JOIN revenue_by_source_campaign rs
        ON rs.source = e.source AND rs."campaign" IS NOT DISTINCT FROM e."campaign"
      GROUP BY e.source, e."medium", e."campaign", rs.subs, rs.revenue
      ORDER BY visitors DESC
      `,
    );

    // Cruce con costos manuales por (source, campaña): inversión + fecha de inicio.
    // Respeta el borrado lógico (hidden) para ser consistente con la pantalla Costos.
    const acqCosts = await prisma.campaignCost.findMany();
    const costKey = (s: string, c: string | null) => `${s}::${c ?? ''}`;
    type CostInfo = {
      costUSD: number;
      campaignDate: string | null;
      manualVisitors: number | null;
      manualLeads: number | null;
      manualRegistrations: number | null;
    };
    const costMap = new Map<string, CostInfo>();
    const hiddenSet = new Set<string>();
    for (const c of acqCosts) {
      const k = costKey(c.source, c.campaign);
      costMap.set(k, {
        costUSD: Number(c.costUSD),
        campaignDate: c.campaignDate ? c.campaignDate.toISOString() : null,
        manualVisitors: c.manualVisitors,
        manualLeads: c.manualLeads,
        manualRegistrations: c.manualRegistrations,
      });
      if (c.hidden) hiddenSet.add(k);
    }

    // Misma regla que en Costos: si la campaña tiene métricas escritas a mano
    // (copiadas del Ads Manager porque su tráfico no pasó por la landing), esas
    // MANDAN sobre lo que contó el píxel. `manual` dice qué campos vinieron así,
    // para que la tabla los marque y nadie los lea como medidos.
    const vistos = new Set<string>();
    const bySource = bySourceRaw
      .filter(row => !hiddenSet.has(costKey(row.source ?? 'Directo', row.campaign)))
      .map(row => {
        const cost = costMap.get(costKey(row.source ?? 'Directo', row.campaign));
        vistos.add(costKey(row.source ?? 'Directo', row.campaign));
        const visitors = cost?.manualVisitors ?? Number(row.visitors);
        const leads = cost?.manualLeads ?? Number(row.leads);
        const registrations = cost?.manualRegistrations ?? Number(row.registrations);
        const manual = [
          cost?.manualVisitors != null ? 'visitors' : null,
          cost?.manualLeads != null ? 'leads' : null,
          cost?.manualRegistrations != null ? 'registrations' : null,
        ].filter((f): f is string => f !== null);
        return {
          source: row.source ?? 'Directo',
          medium: row.medium ?? null,
          campaign: row.campaign ?? null,
          visitors,
          leads,
          registrations,
          subscriptions: Number(row.subscriptions),
          revenue: Number(row.revenue ?? 0),
          // CR% = atribuidos (Lead) / visitantes. Refleja qué % de quienes vieron
          // la landing decidieron descargar la app — métrica útil de campaña.
          conversionRate: visitors > 0 ? Math.round((registrations / visitors) * 10000) / 100 : 0,
          costUSD: cost?.costUSD ?? 0,
          campaignDate: cost?.campaignDate ?? null,
          manual,
        };
      });

    // Campañas de Costos que el píxel NUNCA vio (p. ej. anuncios al perfil de
    // Instagram): antes no salían aquí aunque tuvieran inversión y métricas a
    // mano. Entran como fila propia, sin subs ni revenue (eso solo lo mide el
    // píxel) y con todo marcado como manual.
    for (const c of acqCosts) {
      const k = costKey(c.source, c.campaign);
      if (c.hidden || vistos.has(k)) continue;
      const tieneManual = c.manualVisitors != null || c.manualLeads != null || c.manualRegistrations != null;
      if (!tieneManual && Number(c.costUSD) === 0) continue;
      const visitors = c.manualVisitors ?? 0;
      const registrations = c.manualRegistrations ?? 0;
      bySource.push({
        source: c.source,
        medium: null,
        campaign: c.campaign || null,
        visitors,
        leads: c.manualLeads ?? 0,
        registrations,
        subscriptions: 0,
        revenue: 0,
        conversionRate: visitors > 0 ? Math.round((registrations / visitors) * 10000) / 100 : 0,
        costUSD: Number(c.costUSD),
        campaignDate: c.campaignDate ? c.campaignDate.toISOString() : null,
        // Solo se marca lo que de verdad se escribió; un 0 por ausencia no es "manual".
        manual: [
          c.manualVisitors != null ? 'visitors' : null,
          c.manualLeads != null ? 'leads' : null,
          c.manualRegistrations != null ? 'registrations' : null,
        ].filter((f): f is string => f !== null),
      });
    }

    bySource
      .sort((a, b) => {
        // Orden por fecha de inicio desc. Las sin fecha van al final, y entre
        // ellas se mantiene el orden por visitors desc.
        if (a.campaignDate && b.campaignDate) return b.campaignDate.localeCompare(a.campaignDate);
        if (a.campaignDate) return -1;
        if (b.campaignDate) return 1;
        return b.visitors - a.visitors;
      });

    return {
      kpis: {
        pageViews,
        leads,
        registrations,
        subscriptions,
        pageViewsChange: pctChange(pageViews, prevPageViews),
        leadsChange: pctChange(leads, prevLeads),
        registrationsChange: pctChange(registrations, prevRegistrations),
        subscriptionsChange: pctChange(subscriptions, prevSubscriptions),
      },
      funnel,
      eventsByDay,
      bySource,
      cohort: {
        trackingStartDate: trackingStartDate ? trackingStartDate.toISOString() : null,
        historicalUsersCount,
      },
      period: { from: from.toISOString(), to: to.toISOString() },
    };
  }

  // ─── ACQUISITION WINDOW (export semanal de KPIs sociales) ─────────────
  /**
   * Adquisición agregada por (source, medium, campaign) DENTRO de una ventana
   * de días en hora RD.
   *
   * Complementa —no reemplaza— a getAcquisition().bySource, que es LIFETIME a
   * propósito: allá se cruzan costos manuales por campaña, que no tienen
   * granularidad temporal, y mezclarlos con métricas por fecha daría CPL/CAC
   * engañosos. Aquí NO se devuelve costo ni revenue (solo adquisición), así que
   * la ventana temporal es segura.
   *
   * from/to son días INCLUSIVOS 'YYYY-MM-DD' en hora RD. Sin parámetros: última
   * semana completa lunes→domingo.
   *
   * `leads` es raw (cada click al CTA de descarga cuenta) y `leadsUnicos` es
   * distinct por identidad — esta última equivale a la columna "Registros" del
   * dashboard de adquisición.
   */
  static async getAcquisitionWindow(query: { from?: string; to?: string }) {
    const fallback = lastCompleteWeekRD();
    const from = query.from || fallback.from;
    const to = query.to || fallback.to;

    if (!DATE_ONLY_RE.test(from) || !DATE_ONLY_RE.test(to)) {
      throw new Error('Los parámetros "from" y "to" deben ser fechas YYYY-MM-DD');
    }
    if (from > to) {
      throw new Error('"from" debe ser anterior o igual a "to"');
    }
    const spanDays =
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
    if (!Number.isFinite(spanDays)) {
      throw new Error('Los parámetros "from" y "to" deben ser fechas YYYY-MM-DD válidas');
    }
    if (spanDays + 1 > MAX_WINDOW_DAYS) {
      throw new Error(`La ventana es demasiado amplia (máximo ${MAX_WINDOW_DAYS} días)`);
    }

    // Mismos 4 filtros de ruido que bySource — si divergen, este export dejaría
    // de cuadrar con el dashboard y el desvío parecería un bug de otro lado.
    const rows = await prisma.$queryRawUnsafe<
      {
        source: string;
        medium: string | null;
        campaign: string | null;
        visitors: bigint;
        leads: bigint;
        leads_unicos: bigint;
      }[]
    >(
      `
      WITH events_window AS (
        SELECT
          COALESCE("source", 'Directo') as source,
          "medium",
          "campaign",
          "eventName",
          "userId",
          "anonymousId"
        FROM attribution_events
        WHERE "eventTime" >= (($1::timestamp AT TIME ZONE 'America/Santo_Domingo') AT TIME ZONE 'UTC')
          AND "eventTime" <  ((($2::timestamp + INTERVAL '1 day') AT TIME ZONE 'America/Santo_Domingo') AT TIME ZONE 'UTC')
          AND ("userAgent" IS NULL OR "userAgent" NOT ILIKE '%HeadlessChrome%')
          AND ("campaign" IS NULL OR "campaign" NOT LIKE '\\_\\_%\\_\\_' ESCAPE '\\')
          AND ("campaign" IS NULL OR "campaign" NOT LIKE '%{{%')
          AND ("ttclid" IS NULL OR "ttclid" NOT LIKE '%Preview\\_%' ESCAPE '\\')
      )
      SELECT
        source,
        "medium",
        "campaign",
        COUNT(DISTINCT CASE WHEN "eventName" = 'PageView' THEN COALESCE("anonymousId", "userId") END)::bigint as visitors,
        COUNT(CASE WHEN "eventName" = 'Lead' THEN 1 END)::bigint as leads,
        COUNT(DISTINCT CASE WHEN "eventName" = 'Lead' THEN COALESCE("anonymousId", "userId") END)::bigint as leads_unicos
      FROM events_window
      GROUP BY source, "medium", "campaign"
      HAVING COUNT(CASE WHEN "eventName" IN ('PageView', 'Lead') THEN 1 END) > 0
      ORDER BY leads DESC, visitors DESC
      `,
      `${from} 00:00:00`,
      `${to} 00:00:00`,
    );

    return {
      window: { from, to, timezone: RD_TIMEZONE },
      rows: rows.map(row => ({
        source: row.source ?? 'Directo',
        medium: row.medium ?? null,
        campaign: row.campaign ?? null,
        visitors: Number(row.visitors),
        leads: Number(row.leads),
        leadsUnicos: Number(row.leads_unicos),
      })),
    };
  }

  // ─── CAMPAIGN COSTS ──────────────────────────────────────
  // Gestión de costos manuales por (source, campaign). Sin granularidad temporal:
  // 1 fila por campaña, costo acumulado total. El listado mergea las (source,
  // campaign) que ya tienen eventos en attribution_events con las que sólo
  // existen como costo manual (sin eventos todavía).

  /**
   * Devuelve todas las (source, campaign) que tienen eventos en attribution_events
   * OR un costo ingresado manualmente. Por cada par incluye métricas lifetime
   * (visitors, leads, registros) y, si hay costo, también CPL/CAC/CPV.
   */
  static async getCampaignCosts(includeHidden = false) {
    // 1. Métricas lifetime por (source, campaign) desde attribution_events.
    //    Mismo criterio que la tabla Top Sources: filtra bots HeadlessChrome.
    //    NOTA: 'Directo' (source NULL) NO se incluye — no tiene sentido asignarle
    //    costo manual de campaña.
    const metrics = await prisma.$queryRawUnsafe<{
      source: string;
      campaign: string;
      visitors: bigint;
      leads: bigint;
      registrations: bigint;
    }[]>(
      `
      SELECT
        "source" as source,
        COALESCE("campaign", '') as campaign,
        COUNT(DISTINCT CASE WHEN "eventName" = 'PageView' THEN COALESCE("anonymousId", "userId") END)::bigint as visitors,
        COUNT(CASE WHEN "eventName" = 'Lead' THEN 1 END)::bigint as leads,
        COUNT(DISTINCT CASE WHEN "eventName" = 'Lead' THEN COALESCE("anonymousId", "userId") END)::bigint as registrations
      FROM attribution_events
      WHERE "source" IS NOT NULL
        AND ("userAgent" IS NULL OR "userAgent" NOT ILIKE '%HeadlessChrome%')
        -- Filtra macros TikTok no resueltas (__CAMPAIGN_NAME__, __AID_NAME__, etc.).
        AND ("campaign" IS NULL OR "campaign" NOT LIKE '\\_\\_%\\_\\_' ESCAPE '\\')
        -- Filtra macros Meta no resueltas (ej. {{campaign.name}}).
        AND ("campaign" IS NULL OR "campaign" NOT LIKE '%{{%')
        -- Filtra clicks de preview de TikTok (ttclid contiene "Preview_").
        AND ("ttclid" IS NULL OR "ttclid" NOT LIKE '%Preview\\_%' ESCAPE '\\')
      GROUP BY "source", COALESCE("campaign", '')
      `,
    );

    // 2. Costos manuales (todos).
    const costs = await prisma.campaignCost.findMany();

    // 3. Merge: usamos un Map para combinar por (source, campaign).
    type Row = {
      id: string | null;
      source: string;
      campaign: string;
      costUSD: number;
      notes: string | null;
      campaignDate: string | null; // ISO; solo filas con costo manual la tienen
      hidden: boolean; // borrado lógico
      // Efectivos: manual si existe, si no automático (píxel). Es lo que se
      // muestra y con lo que se calculan CPV/CPL/CAC.
      visitors: number;
      leads: number;
      registrations: number;
      // Lo que vio el píxel, siempre, para poder compararlo con lo manual.
      autoVisitors: number;
      autoLeads: number;
      autoRegistrations: number;
      // Lo escrito a mano (null = no hay).
      manualVisitors: number | null;
      manualLeads: number | null;
      manualRegistrations: number | null;
      cpv: number | null;
      cpl: number | null;
      cac: number | null;
      hasEvents: boolean;
      isManual: boolean; // true si tiene costo pero NO tiene eventos todavía
    };

    const map = new Map<string, Row>();
    const key = (s: string, c: string) => `${s}::${c}`;

    for (const m of metrics) {
      map.set(key(m.source, m.campaign), {
        id: null,
        source: m.source,
        campaign: m.campaign,
        costUSD: 0,
        notes: null,
        campaignDate: null,
        hidden: false,
        visitors: Number(m.visitors),
        leads: Number(m.leads),
        registrations: Number(m.registrations),
        autoVisitors: Number(m.visitors),
        autoLeads: Number(m.leads),
        autoRegistrations: Number(m.registrations),
        manualVisitors: null,
        manualLeads: null,
        manualRegistrations: null,
        cpv: null,
        cpl: null,
        cac: null,
        hasEvents: true,
        isManual: false,
      });
    }

    for (const c of costs) {
      const k = key(c.source, c.campaign);
      const existing = map.get(k);
      const cost = Number(c.costUSD);
      if (existing) {
        existing.id = c.id;
        existing.costUSD = cost;
        existing.notes = c.notes;
        existing.campaignDate = c.campaignDate ? c.campaignDate.toISOString() : null;
        existing.hidden = c.hidden;
        existing.manualVisitors = c.manualVisitors;
        existing.manualLeads = c.manualLeads;
        existing.manualRegistrations = c.manualRegistrations;
        existing.visitors = c.manualVisitors ?? existing.autoVisitors;
        existing.leads = c.manualLeads ?? existing.autoLeads;
        existing.registrations = c.manualRegistrations ?? existing.autoRegistrations;
        existing.cpv = existing.visitors > 0 ? Math.round((cost / existing.visitors) * 100) / 100 : null;
        existing.cpl = existing.leads > 0 ? Math.round((cost / existing.leads) * 100) / 100 : null;
        existing.cac = existing.registrations > 0 ? Math.round((cost / existing.registrations) * 100) / 100 : null;
      } else {
        // Costo manual sin eventos todavía: si trae métricas a mano, CPV/CPL/CAC
        // salen de ellas (es justo el caso de las campañas directas a la tienda).
        const visitors = c.manualVisitors ?? 0;
        const leads = c.manualLeads ?? 0;
        const registrations = c.manualRegistrations ?? 0;
        map.set(k, {
          id: c.id,
          source: c.source,
          campaign: c.campaign,
          costUSD: cost,
          notes: c.notes,
          campaignDate: c.campaignDate ? c.campaignDate.toISOString() : null,
          hidden: c.hidden,
          visitors,
          leads,
          registrations,
          autoVisitors: 0,
          autoLeads: 0,
          autoRegistrations: 0,
          manualVisitors: c.manualVisitors,
          manualLeads: c.manualLeads,
          manualRegistrations: c.manualRegistrations,
          cpv: visitors > 0 ? Math.round((cost / visitors) * 100) / 100 : null,
          cpl: leads > 0 ? Math.round((cost / leads) * 100) / 100 : null,
          cac: registrations > 0 ? Math.round((cost / registrations) * 100) / 100 : null,
          hasEvents: false,
          isManual: true,
        });
      }
    }

    const allRows = Array.from(map.values()).sort((a, b) => {
      // Por fecha de campaña, de la más reciente a la más antigua. Las que no
      // tienen fecha van al final: primero las que tienen inversión, después
      // por visitors desc.
      if (a.campaignDate && b.campaignDate) return b.campaignDate.localeCompare(a.campaignDate);
      if (a.campaignDate) return -1;
      if (b.campaignDate) return 1;
      if (a.costUSD > 0 && b.costUSD === 0) return -1;
      if (a.costUSD === 0 && b.costUSD > 0) return 1;
      return b.visitors - a.visitors;
    });

    // Las ocultas nunca cuentan en los KPIs. La tabla las muestra solo si se pide.
    const visibleRows = allRows.filter(r => !r.hidden);
    const rows = includeHidden ? allRows : visibleRows;

    // 4. Resumen para el banner KPI (siempre sobre las visibles, no las ocultas).
    const totalInvested = visibleRows.reduce((sum, r) => sum + r.costUSD, 0);
    const totalRegistrations = visibleRows.reduce((sum, r) => sum + (r.costUSD > 0 ? r.registrations : 0), 0);
    const avgCAC = totalRegistrations > 0
      ? Math.round((totalInvested / totalRegistrations) * 100) / 100
      : null;

    return {
      rows,
      summary: {
        totalInvested: Math.round(totalInvested * 100) / 100,
        totalAttributed: totalRegistrations,
        avgCAC,
      },
    };
  }

  /**
   * Upsert de un costo por (source, campaign). Crea si no existe, actualiza si sí.
   */
  static async upsertCampaignCost(input: {
    source: string;
    campaign?: string | null;
    costUSD: number;
    notes?: string | null;
    campaignDate?: string | null;
    // undefined = no tocar; null = borrar (volver al automático); número = fijar.
    manualVisitors?: number | null;
    manualLeads?: number | null;
    manualRegistrations?: number | null;
  }) {
    const source = input.source.trim();
    if (!source) throw new Error('source es requerido');

    const campaign = (input.campaign ?? '').trim();
    const costUSD = Number(input.costUSD);
    if (!isFinite(costUSD) || costUSD < 0) {
      throw new Error('costUSD inválido (debe ser número ≥ 0)');
    }
    const notes = input.notes?.trim() || null;

    // Fecha de inicio (informativa). Acepta "YYYY-MM-DD" o ISO; "" / null la limpian.
    let campaignDate: Date | null = null;
    if (input.campaignDate) {
      const parsed = new Date(input.campaignDate);
      if (isNaN(parsed.getTime())) throw new Error('campaignDate inválida');
      campaignDate = parsed;
    }

    const manual = (v: number | null | undefined, nombre: string): number | null | undefined => {
      if (v === undefined) return undefined;
      if (v === null) return null;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) throw new Error(`${nombre} inválido (entero ≥ 0)`);
      return n;
    };
    const manualVisitors = manual(input.manualVisitors, 'manualVisitors');
    const manualLeads = manual(input.manualLeads, 'manualLeads');
    const manualRegistrations = manual(input.manualRegistrations, 'manualRegistrations');

    return prisma.campaignCost.upsert({
      where: { source_campaign: { source, campaign } },
      create: {
        source, campaign, costUSD, notes, campaignDate,
        manualVisitors: manualVisitors ?? null,
        manualLeads: manualLeads ?? null,
        manualRegistrations: manualRegistrations ?? null,
      },
      // Prisma ignora las claves en undefined: editar el costo no pisa lo manual.
      update: { costUSD, notes, campaignDate, manualVisitors, manualLeads, manualRegistrations },
    });
  }

  /**
   * Borra un costo manual por id.
   */
  static async deleteCampaignCost(id: string) {
    return prisma.campaignCost.delete({ where: { id } });
  }

  /**
   * Oculta/restaura una campaña (borrado lógico) por (source, campaign).
   * Si la campaña solo existe como tráfico (sin costo manual), crea una fila
   * marcadora con costo 0. Si ya tiene costo, solo cambia el flag (lo preserva).
   */
  static async setCampaignHidden(input: {
    source: string;
    campaign?: string | null;
    hidden: boolean;
  }) {
    const source = input.source.trim();
    if (!source) throw new Error('source es requerido');
    const campaign = (input.campaign ?? '').trim();

    return prisma.campaignCost.upsert({
      where: { source_campaign: { source, campaign } },
      create: { source, campaign, costUSD: 0, hidden: input.hidden },
      update: { hidden: input.hidden },
    });
  }

  // ─── EVAL DEL TRIAL PRO DE 21 DÍAS ───────────────────────
  //
  // Cubre lo que pide la eval firmada el 1-sep-2026 (§7): activación de Email
  // Sync (A2), desenlace de cada trial (A3), retención día a día (A4) y el
  // contraste entre quienes activaron el correo y quienes no (A5).
  //
  // Los datos ya se venían registrando desde el 27 de agosto. Esto solo los
  // reúne y los expone: no hizo falta instrumentación nueva.

  /**
   * Inicio de la cohorte limpia del trial nuevo.
   *
   * El 31 de agosto NO sirve como frontera: las variables se encendieron a
   * media tarde, así que ese día quedaron mezclados los dos regímenes (8
   * registros, solo 3 con trial automático). La cohorte sin contaminar empieza
   * el 1 de septiembre.
   */
  private static readonly INICIO_COHORTE_TRIAL_NUEVO = new Date('2026-09-01T00:00:00Z');

  /** Eventos que NO cuentan como "el usuario volvió": los genera el propio
   *  sistema. Sin excluirlos, quien conectó el correo parecería retenido solo
   *  porque le entraron transacciones mientras no abría la app. */
  private static readonly EVENTOS_NO_HUMANOS =
    `'email_sync_daily','email_tx_imported','points_awarded','streak_break'`;

  static async getTrialEval(query: { from?: string; to?: string }) {
    const rango = parseDateRange(query);
    // La eval es del trial de 21 días, que existe desde el 1-sep. El rango del
    // panel (30 días por defecto) arrastraba dos semanas del régimen anterior:
    // la tarjeta decía 328 iniciados / 8 vencidos (trials viejos de 7 días) y
    // la tabla semanal, que ya nacía acotada, 318 / 0. Mismos datos, cohortes
    // distintas, y los números no cerraban entre sí (15-sep-2026). Se acota
    // TODO —tarjeta, denominador de Email Sync, curva, contraste, tabla— a la
    // cohorte limpia, para que cada bloque hable de la misma gente.
    const from = rango.from < AdminService.INICIO_COHORTE_TRIAL_NUEVO
      ? AdminService.INICIO_COHORTE_TRIAL_NUEVO
      : rango.from;
    const to = rango.to;
    const NO_HUMANOS = AdminService.EVENTOS_NO_HUMANOS;

    const [
      nuevosDelPeriodo,
      activadores,
      desenlaces,
      retencionPorDia,
      contrasteD7,
      contrasteD30,
      desenlacePorSemana,
    ] = await Promise.all([
      prisma.user.count({ where: { createdAt: { gte: from, lte: to } } }),

      // A2 — Se cuenta por el EVENTO, no por la fila de EmailConnection: esa se
      // borra en cascada al bajar de plan, así que usarla borraría del
      // histórico justo a quien más interesa seguir.
      prisma.$queryRawUnsafe<{ n: bigint; primera: Date | null }[]>(`
        SELECT COUNT(DISTINCT fu."userId")::bigint AS n, MIN(fu."createdAt") AS primera
        FROM feature_usage fu
        JOIN users u ON u.id = fu."userId"
        WHERE fu.feature = 'email_sync' AND fu.action = 'conecto'
          AND u."createdAt" >= $1 AND u."createdAt" <= $2
      `, from, to),

      // A3 — Desenlace de cada trial.
      //
      // "convirtió" = tiene un pago exitoso posterior al inicio del trial, SIN
      // ventana de corte. Con 21 días mucha gente decide tarde, y exigir que
      // pague antes del día 21 subestimaría justo el régimen que se evalúa.
      // Definición pendiente de que Junior la confirme.
      prisma.$queryRawUnsafe<any[]>(`
        WITH trials AS (
          SELECT s."userId", s.status::text AS estado
          FROM subscriptions s
          JOIN users u ON u.id = s."userId"
          WHERE u."createdAt" >= $1 AND u."createdAt" <= $2
            AND (s."trialStartedAt" IS NOT NULL OR s."trialEndedAt" IS NOT NULL)
        )
        SELECT
          COUNT(*)::bigint AS total,
          COUNT(*) FILTER (WHERE estado = 'TRIALING')::bigint AS activos,
          COUNT(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM payments p WHERE p."userId" = trials."userId" AND p.status = 'SUCCEEDED'
          ))::bigint AS convirtio,
          COUNT(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM feature_usage f WHERE f."userId" = trials."userId"
              AND f.feature = 'suscripciones' AND f.action = 'trial_cancelado'
          ))::bigint AS cancelo,
          COUNT(*) FILTER (WHERE estado <> 'TRIALING'
            AND NOT EXISTS (SELECT 1 FROM payments p WHERE p."userId" = trials."userId" AND p.status = 'SUCCEEDED')
            AND NOT EXISTS (SELECT 1 FROM feature_usage f WHERE f."userId" = trials."userId"
              AND f.feature = 'suscripciones' AND f.action = 'trial_cancelado')
          )::bigint AS vencio
        FROM trials
      `, from, to),

      // A4 — La curva completa, día 1 a 30. Es el guardrail que manda: con solo
      // D7 y D30 el acantilado del día 21 queda escondido dentro de una media.
      prisma.$queryRawUnsafe<any[]>(`
        SELECT d.dia::int AS dia,
               COUNT(DISTINCT u.id)::bigint AS cohorte,
               COUNT(DISTINCT u.id) FILTER (WHERE EXISTS (
                 SELECT 1 FROM gamification_events ge
                 WHERE ge."userId" = u.id
                   AND ge."createdAt" >= u."createdAt" + (d.dia || ' days')::interval
                   AND ge."createdAt" <  u."createdAt" + ((d.dia + 1) || ' days')::interval
                   AND ge."eventType" NOT IN (${NO_HUMANOS})
               ))::bigint AS activos
        FROM generate_series(1, 30) AS d(dia)
        CROSS JOIN users u
        WHERE u."createdAt" >= $1 AND u."createdAt" <= $2
          AND u."createdAt" + ((d.dia + 1) || ' days')::interval <= NOW()
        GROUP BY d.dia ORDER BY d.dia
      `, from, to),

      // A5 — El §4B: D7 partido por si activó Email Sync. No es aleatorizado
      // (hay autoselección), pero es el único contraste posible con un
      // despliegue al 100%.
      prisma.$queryRawUnsafe<any[]>(`
        SELECT activo_sync, COUNT(*)::bigint AS cohorte, COUNT(*) FILTER (WHERE retenido)::bigint AS retenidos
        FROM (
          SELECT u.id,
                 EXISTS (SELECT 1 FROM feature_usage f WHERE f."userId" = u.id
                         AND f.feature='email_sync' AND f.action='conecto') AS activo_sync,
                 EXISTS (SELECT 1 FROM gamification_events ge WHERE ge."userId" = u.id
                         AND ge."createdAt" >= u."createdAt" + interval '7 days'
                         AND ge."eventType" NOT IN (${NO_HUMANOS})) AS retenido
          FROM users u
          WHERE u."createdAt" >= $1 AND u."createdAt" <= LEAST($2::timestamp, NOW() - interval '7 days')
        ) x GROUP BY activo_sync
      `, from, to),

      prisma.$queryRawUnsafe<any[]>(`
        SELECT activo_sync, COUNT(*)::bigint AS cohorte, COUNT(*) FILTER (WHERE retenido)::bigint AS retenidos
        FROM (
          SELECT u.id,
                 EXISTS (SELECT 1 FROM feature_usage f WHERE f."userId" = u.id
                         AND f.feature='email_sync' AND f.action='conecto') AS activo_sync,
                 EXISTS (SELECT 1 FROM gamification_events ge WHERE ge."userId" = u.id
                         AND ge."createdAt" >= u."createdAt" + interval '30 days'
                         AND ge."eventType" NOT IN (${NO_HUMANOS})) AS retenido
          FROM users u
          WHERE u."createdAt" >= $1 AND u."createdAt" <= LEAST($2::timestamp, NOW() - interval '30 days')
        ) x GROUP BY activo_sync
      `, from, to),

      // A6 — Desenlace POR SEMANA de vencimiento (lo pidió Junior el 15-sep para
      // cerrar la identidad iniciados = activos + vencidos + convertidos +
      // cancelados semana a semana). No depende del rango del panel: va desde
      // la semana del 31-ago (arranque del trial de 21 días) hasta la semana en
      // curso, para que "en trial al cierre" se vea crecer y se pueda comprobar
      // que cuadra antes de que empiecen los vencimientos el 21-sep. Semanas ISO
      // (lunes-domingo).
      //
      //  - vencieron:   `trialEndedAt` en la semana y SIN evento trial_cancelado.
      //  - cancelaron:  `trialEndedAt` en la semana CON evento trial_cancelado
      //                 (la cancelación temprana también sella trialEndedAt).
      //  - convirtieron: PRIMER pago SUCCEEDED en la semana, de alguien que tuvo
      //                 trial. Se ancla al pago, no al vencimiento: el que paga
      //                 antes del día 21 cuenta la semana que pagó.
      //  - enTrialAlCierre: seguían TRIALING al terminar la semana. Es lo que
      //                 hace comprobable la identidad: cada semana los activos
      //                 bajan en (vencidos + cancelados + convertidos que
      //                 estaban en trial) y suben con los nuevos registros.
      // Solo columnas existentes: trialStartedAt/trialEndedAt/status de
      // subscriptions, payments y feature_usage. Nada nuevo en el esquema.
      prisma.$queryRawUnsafe<any[]>(`
        WITH semanas AS (
          SELECT gs::date AS inicio, (gs + interval '7 days')::date AS fin
          FROM generate_series(
            date_trunc('week', '2026-08-31'::date),
            date_trunc('week', NOW()),
            interval '7 days'
          ) gs
        ),
        con_trial AS (
          SELECT s."userId", s.status::text AS estado, s."trialStartedAt", s."trialEndedAt",
                 EXISTS (SELECT 1 FROM feature_usage f WHERE f."userId" = s."userId"
                         AND f.feature = 'suscripciones' AND f.action = 'trial_cancelado') AS cancelo,
                 (SELECT MIN(p."createdAt") FROM payments p
                  WHERE p."userId" = s."userId" AND p.status = 'SUCCEEDED') AS primer_pago
          FROM subscriptions s
          JOIN users u ON u.id = s."userId"
          WHERE u."createdAt" >= $1 AND u."createdAt" <= $2
            AND (s."trialStartedAt" IS NOT NULL OR s."trialEndedAt" IS NOT NULL)
        )
        SELECT
          w.inicio,
          w.fin,
          COUNT(*) FILTER (WHERE t."trialEndedAt" >= w.inicio AND t."trialEndedAt" < w.fin AND NOT t.cancelo)::bigint AS vencieron,
          COUNT(*) FILTER (WHERE t."trialEndedAt" >= w.inicio AND t."trialEndedAt" < w.fin AND t.cancelo)::bigint AS cancelaron,
          COUNT(*) FILTER (WHERE t.primer_pago >= w.inicio AND t.primer_pago < w.fin)::bigint AS convirtieron,
          -- En trial al cierre: empezó antes del cierre y (sigue TRIALING o
          -- terminó después del cierre). Como el scheduler pone trialStartedAt en
          -- NULL al vencer, para los ya vencidos se reconstruye con trialEndedAt.
          COUNT(*) FILTER (WHERE
            COALESCE(t."trialStartedAt", t."trialEndedAt" - interval '21 days') < w.fin
            AND (t.estado = 'TRIALING' OR t."trialEndedAt" >= w.fin)
            AND (t.primer_pago IS NULL OR t.primer_pago >= w.fin)
          )::bigint AS en_trial_al_cierre
        FROM semanas w
        CROSS JOIN con_trial t
        GROUP BY w.inicio, w.fin
        ORDER BY w.inicio
      `, from, to),
    ]);

    const n = (v: any) => Number(v ?? 0);
    const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 10000) / 100 : 0);

    const conectaron = n(activadores[0]?.n);
    const d = desenlaces[0] ?? {};

    // El contraste se devuelve ya restado: es el número que la eval compara
    // contra sus umbrales (8 puntos en D7, 5 en D30).
    const partir = (filas: any[]) => {
      const con = filas.find((f) => f.activo_sync === true);
      const sin = filas.find((f) => f.activo_sync === false);
      const pCon = pct(n(con?.retenidos), n(con?.cohorte));
      const pSin = pct(n(sin?.retenidos), n(sin?.cohorte));
      return {
        conEmailSync: { cohorte: n(con?.cohorte), retenidos: n(con?.retenidos), pct: pCon },
        sinEmailSync: { cohorte: n(sin?.cohorte), retenidos: n(sin?.retenidos), pct: pSin },
        diferenciaPuntos: Math.round((pCon - pSin) * 100) / 100,
      };
    };

    return {
      emailSync: {
        activadores: conectaron,
        nuevosDelPeriodo,
        pctActivacion: pct(conectaron, nuevosDelPeriodo),
        primeraActivacion: activadores[0]?.primera ?? null,
      },
      desenlaceTrial: {
        total: n(d.total),
        activos: n(d.activos),
        convirtio: n(d.convirtio),
        vencio: n(d.vencio),
        cancelo: n(d.cancelo),
        // La conversión va sobre trials RESUELTOS, nunca sobre los activos:
        // meterlos en el denominador la hunde artificialmente al principio,
        // cuando casi todos siguen corriendo.
        pctConversion: pct(n(d.convirtio), n(d.convirtio) + n(d.vencio) + n(d.cancelo)),
        pctCancelacionTemprana: pct(n(d.cancelo), n(d.total)),
      },
      retencionPorDia: retencionPorDia.map((r: any) => ({
        dia: n(r.dia),
        cohorte: n(r.cohorte),
        activos: n(r.activos),
        pct: pct(n(r.activos), n(r.cohorte)),
      })),
      contraste: { d7: partir(contrasteD7), d30: partir(contrasteD30) },
      desenlacePorSemana: desenlacePorSemana.map((r: any) => ({
        semana: r.inicio,
        vencieron: n(r.vencieron),
        cancelaron: n(r.cancelaron),
        convirtieron: n(r.convirtieron),
        enTrialAlCierre: n(r.en_trial_al_cierre),
        parcial: new Date(r.fin).getTime() > Date.now(),
      })),
      cohorteLimpiaDesde: AdminService.INICIO_COHORTE_TRIAL_NUEVO,
      period: { from, to },
    };
  }
}
