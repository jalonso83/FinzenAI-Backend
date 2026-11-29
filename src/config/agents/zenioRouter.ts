/**
 * Zenio Router — Clasificador de intención basado en reglas
 * No usa LLM, clasifica por patrones en el mensaje del usuario
 * Determina qué agente especializado debe responder
 */

export type AgentType = 'asistente' | 'educativo' | 'analista';

// Patrones para detectar intención de ANÁLISIS (ANALISTA)
const ANALYSIS_PATTERNS = [
  // "cómo voy" con o sin tilde — sin \b al inicio para evitar problemas Unicode
  /como\s+voy/i,
  /como\s+estoy/i,
  /como\s+ando/i,
  /que\s+tal\s+voy/i,
  /como\s+van\s+mis/i,
  // Resumen/análisis
  /resumen\s+(de\s+)?(mis\s+)?(finanza|gasto|presupuesto|meta|dinero)/i,
  /analiz|analisis/i,
  // Estado de gastos
  /estoy\s+gastando\s+(mucho|demasiado|poco|bien|mal)/i,
  /voy\s+bien|voy\s+mal|voy\s+atrasado/i,
  /cuanto\s+(llevo|he)\s+(gastado|ahorrado)/i,
  // Comparaciones
  /compar.*mes|vs\s+mes|versus/i,
  /tendencia|patron.*gasto|comportamiento.*financ/i,
  // Progreso
  /progreso\s+(de\s+)?(mi|mis)/i,
  /avance\s+(de\s+)?(mi|mis)/i,
  // Alcance
  /me\s+alcanza|no\s+me\s+alcanza|me\s+sobra|me\s+falta/i,
  // Solicitudes directas
  /dame\s+(un\s+)?(resumen|analisis|reporte|informe)/i,
  /evalua.*mis|diagnostica.*mis/i,
  // Variantes comunes
  /como\s+voy\s+(este|en\s+el)\s+mes/i,
  /cuanto\s+gaste|cuanto\s+he\s+gastado/i,

  // ─── Ingresos y facturación ────────────────────────────────────────────────
  // Toda la batería de arriba está escrita en clave de GASTO o ahorro. Quien usa
  // presupuestos de ingreso —freelancers, gente que factura— pregunta con otro
  // vocabulario, y esas preguntas caían en el Asistente, que no tiene
  // `analizar_finanzas` y por tanto no puede responderlas.
  //
  // Ojo con "cobré": eso es registrar un ingreso y lo atrapa OPERATION_PATTERNS.
  // Aquí solo entran las formas de CONSULTA ("llevo cobrado", "he facturado").
  /cuanto\s+(llevo|he|voy)\b.{0,20}(facturad|cobrad|ingresad|recibid)/i,
  /(llevo|he)\s+(facturado|cobrado|ingresado|recibido)/i,
  // OJO: aquí NO va /meta de ingresos/. "Meta" pertenece a las metas de ahorro,
  // que son otro objeto del producto. Ese patrón mandaba "mi meta de ingresos"
  // al analista de presupuestos y contradecía la regla del prompt, que enruta
  // "meta" a metas. Ahora la ambigüedad se resuelve preguntando, no adivinando.
  /presupuestos?\s+de\s+ingreso/i,
  /\bvoy\s+corto\b/i,
  /cuanto\s+me\s+falta\s+(por\s+)?(facturar|cobrar|ingresar)/i,
  /como\s+va\s+mi/i,

  // ─── Compartidos (2026-10) ─────────────────────────────────────────────────
  // Preguntas en plural o por otra persona: "¿cómo vamos con el súper?",
  // "¿cuánto ha gastado Juan?", "¿cuánto he aportado al viaje?".
  /como\s+vamos/i,
  /cuanto\s+(ha|han)\s+(gastado|aportado|puesto)/i,
  /cuanto\s+(he|llevo|hemos|llevamos)\s+(aportado|puesto|juntado|ahorrado)/i,
  /cuanto\s+(llevamos|hemos\s+gastado)/i,
];

// Patrones para detectar intención operativa (ASISTENTE)
const OPERATION_PATTERNS = [
  // Transacciones — verbos naturales dominicanos
  /\b(gast[éeao]|ingres[éeao]|cobr[éeao]|pagu[ée]|compr[ée]|pag[ué]|deposit[éeao]|transfer[ií]|me\s+(cobrar|pagar|descontar|depositar|transfirier|mandar)\w*|recib[ií]|invert[ií]|ahorr[ée]|prest[ée]|saqu[ée]|met[ií]|apart[ée]|bot[ée])\b/i,
  /\b(registr|anot|agreg|cre[ao]|elimin|borr|actualiz|modific|edit)\w*\b/i,
  /\b(transacci[oó]n|gasto|ingreso)\b/i,
  // Presupuestos
  /\b(presupuesto)\b/i,
  // Metas
  /\b(meta|objetivo)\s+(de\s+)?(ahorro|pago|inversión|retiro|emergencia|deuda)/i,
  /\b(crear|nueva|agregar|eliminar|borrar|actualizar|modificar)\s+(una?\s+)?(meta|presupuesto|transacci[oó]n|gasto|ingreso)/i,
  // Montos directos (señal fuerte de operación)
  /\bRD\$[\d,.]+/i,
  /\b\d+\s*(mil|pesos|dolares)\b/i,
  // Listar/consultar datos propios
  /\b(cu[aá]nto|cu[aá]les|mis|lista|listar|ver|muestra|mostrar)\s+(gasto|ingreso|meta|presupuesto|transacci[oó]n)/i,
  // Categorías
  /\b(categor[ií]a)/i,
  // Compartidos: aportar, invitar, "ese es personal", confirmar automáticos
  /\b(aport[eéoa]|aportar|abon[eéoa]|ponle|ponerle)\b/i,
  /\binvit\w*/i,
  /\b(es\s+personal|no\s+(lo\s+)?cuentes|sac(a|alo|ar)\s+del\s+compartid|por\s+confirmar|confirm(a|ar|alos|o)\b)/i,
  // Gastos hormiga (redirección, pero el Asistente la maneja)
  /\b(gastos?\s+hormiga|detective|peque[ñn]os\s+gastos|donde\s+se\s+va\s+mi\s+dinero)/i,
];

// Señales de que el usuario quiere ESCRIBIR algo (registrar, crear, borrar,
// aportar, confirmar). Son un subconjunto de OPERATION_PATTERNS: las que solo
// el Asistente puede atender. Nombrar un objeto ("mis gastos", "presupuesto")
// o un monto NO cuenta: eso también lo hace quien solo pregunta.
const WRITE_PATTERNS = [
  OPERATION_PATTERNS[0], // verbos en pasado: gasté, pagué, cobré, compré…
  OPERATION_PATTERNS[1], // registra, anota, agrega, crea, elimina, borra, actualiza…
  /\b(crear|nueva|agregar|eliminar|borrar|actualizar|modificar)\s+(una?\s+)?(meta|presupuesto|transacci[oó]n|gasto|ingreso)/i,
  /\b(aport[eéoa]|aportar|abon[eéoa]|ponle|ponerle)\b/i,
  /\binvit\w*/i,
  /\b(es\s+personal|no\s+(lo\s+)?cuentes|sac(a|alo|ar)\s+del\s+compartid|por\s+confirmar|confirm(a|ar|alos|o)\b)/i,
  // Imperativos de edición: "sube el presupuesto, me falta", "quita 2 mil, me sobra".
  // Sin esto, el "me falta / me sobra" mandaba la orden al Analista, que no escribe.
  /\b(pon|ponme|ponle|ponlo|mete|metele|metelo|quita|quitale|quitalo|saca|sacale|cambia|cambiale|cambialo|sube|subele|subelo|baja|bajale|bajalo|ajusta|mueve|cancela|renueva|aumenta|reduce)\b/i,
  /\bhaz(me)?\s+(un|una)\s+(meta|presupuesto)/i,
  /\bquiero\s+(un|una)\s+(presupuesto|meta)/i,
  // Plural (compartidos): "gastamos 3 mil en el súper, ¿cómo vamos?"
  /\b(gastamos|pagamos|compramos|cobramos|aportamos|ingresamos)\b/i,
  // Pasados coloquiales que no están arriba: "puse 500 en la meta", "eché 1,000 de gasolina".
  /\b(puse|pusimos|eche|echamos)\b/i,
];

// "¿Cuánto gasté en noviembre?" es una PREGUNTA aunque lleve el verbo en pasado:
// se quita antes de buscar señales de escritura.
const PREGUNTA_CUANTO = /cuanto\s+(gaste|gastamos|pague|pagamos|cobre|cobramos|compre|compramos|ingrese|recibi)\b/g;

// Patrones para detectar intención educativa (EDUCATIVO)
const EDUCATION_PATTERNS = [
  // Preguntas conceptuales
  /\b(qu[ée]\s+(es|son|significa)|c[oó]mo\s+funciona|expl[ií]c(ame|a)|ense[ñn]a|aprend)/i,
  /\b(qu[ée]\s+me\s+recomiend|consejo|sugerencia|tip|estrategia|t[ée]cnica)/i,
  // Temas educativos específicos
  /\b(inter[ée]s\s+compuesto|inflaci[oó]n|diversific|portafolio|inversi[oó]n|invertir)\b/i,
  /\b(retiro|jubilaci[oó]n|AFP|pensi[oó]n|fideicomiso)\b/i,
  /\b(impuesto|DGII|fiscal|tributar|deducci[oó]n)\b/i,
  /\b(seguro|p[oó]liza|cobertura|prima|deducible)\b/i,
  /\b(cripto|bitcoin|blockchain|ethereum|token|DeFi)\b/i,
  /\b(trading|broker|acci[oó]n|bono|fondo\s+indexado|ETF)\b/i,
  /\b(cr[ée]dito|score|historial\s+credit|DataCr[ée]dito)\b/i,
  /\b(50.30.20|bola\s+de\s+nieve|avalancha|SMART)\b/i,
  /\b(tarjeta\s+de\s+cr[ée]dito|APR|tasa\s+de\s+inter[ée]s|comisi[oó]n)\b/i,
  // Preguntas abiertas sobre finanzas
  /\b(c[oó]mo\s+(ahorr|invert|pag|manejar|mejora|reduc|aument))/i,
  /\b(por\s+qu[ée]\s+(es\s+importante|deber[ií]a|conviene))/i,
  /\b(diferencia\s+entre|ventajas?\s+de|desventajas?\s+de)/i,
  // Principios financieros
  /\b(principio|regla|ley)\s+(financier|de\s+oro|b[aá]sic)/i,
  /\b(p[aá]gate\s+primero|fondo\s+de\s+emergencia|presupuesto\s+base\s+cero)/i,
];

/**
 * Clasifica la intención del mensaje del usuario
 * Retorna el tipo de agente que debe responder
 */
export function classifyIntent(message: string): AgentType {
  if (!message || message.trim().length === 0) return 'asistente';

  // Normalizar: lowercase + quitar tildes para que los regex funcionen siempre
  const msg = message.toLowerCase().trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // Contar matches en cada categoría
  let operationScore = 0;
  let educationScore = 0;
  let analysisScore = 0;

  for (const pattern of ANALYSIS_PATTERNS) {
    if (pattern.test(msg)) analysisScore++;
  }

  for (const pattern of OPERATION_PATTERNS) {
    if (pattern.test(msg)) operationScore++;
  }

  for (const pattern of EDUCATION_PATTERNS) {
    if (pattern.test(msg)) educationScore++;
  }

  // Pregunta de análisis sin orden de escribir → Analista.
  //
  // Antes bastaba con que apareciera "mis gastos", "presupuesto" o un monto
  // ("6 mil") para empatar con el análisis y mandar el mensaje al Asistente,
  // que NO tiene `analizar_finanzas`: "compara mis gastos de este mes con el
  // mes pasado" y "¿me alcanza pa unos tenis de 6 mil?" se respondían sin los
  // totales reales (prueba de 50 mensajes, 29-nov-2026). Lo que de verdad
  // necesita al Asistente es una ESCRITURA (pagué, anota, crea, aporta…), no
  // que se nombre un objeto o un monto.
  // Y al revés: si pide escribir, va al Asistente aunque también pregunte
  // ("pon 500 en comida, ¿cómo voy?"), porque el Analista no puede escribir.
  const msgEscritura = msg.replace(PREGUNTA_CUANTO, '');
  if (analysisScore > 0) {
    return WRITE_PATTERNS.some((p) => p.test(msgEscritura)) ? 'asistente' : 'analista';
  }

  // Si hay señales operativas claras (monto + acción), priorizar Asistente
  if (operationScore > 0 && /\d/.test(msg)) return 'asistente';

  // Si solo hay señales educativas, enviar a Educativo
  if (educationScore > 0 && operationScore === 0 && analysisScore === 0) return 'educativo';

  // Si hay ambas (educativo vs operativo), el que tenga más score gana
  if (educationScore > operationScore) return 'educativo';

  // Default: Asistente (el más versátil)
  return 'asistente';
}
