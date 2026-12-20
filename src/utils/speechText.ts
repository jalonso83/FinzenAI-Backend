/**
 * Prepara el texto de Zenio para leerlo en voz alta.
 * Funciones puras (sin red ni BD) para poder probarlas solas.
 */

// Código ISO -> [singular, plural] tal como se dice en voz alta.
const MONEDAS: Record<string, [string, string]> = {
  DOP: ['peso dominicano', 'pesos dominicanos'],
  USD: ['dólar', 'dólares'],
  EUR: ['euro', 'euros'],
  GBP: ['libra esterlina', 'libras esterlinas'],
  MXN: ['peso mexicano', 'pesos mexicanos'],
  ARS: ['peso argentino', 'pesos argentinos'],
  CLP: ['peso chileno', 'pesos chilenos'],
  COP: ['peso colombiano', 'pesos colombianos'],
  BRL: ['real', 'reales'],
  PEN: ['sol', 'soles'],
  VES: ['bolívar', 'bolívares'],
  JPY: ['yen', 'yenes'],
  CAD: ['dólar canadiense', 'dólares canadienses'],
  AUD: ['dólar australiano', 'dólares australianos'],
};

// En su propia moneda nadie dice el país: "400 pesos", no "400 pesos dominicanos".
const PESOS = new Set(['DOP', 'MXN', 'ARS', 'CLP', 'COP']);

// Símbolos que escribe Zenio -> código ISO. "$" solo es la moneda del usuario.
// "RD" sin "$" NO es un símbolo: "En RD 3 de cada 10..." habla del país.
const SIMBOLOS: Record<string, string> = {
  'RD$': 'DOP',
  'US$': 'USD',
  'U$': 'USD',
  'R$': 'BRL',
  'S/': 'PEN',
  '€': 'EUR',
  '£': 'GBP',
};

// `user.currency` trae a veces el código de país en vez del de moneda.
const ALIAS_USUARIO: Record<string, string> = {
  DO: 'DOP', MX: 'MXN', AR: 'ARS', CL: 'CLP', CO: 'COP', BR: 'BRL', BRR: 'BRL', PE: 'PEN', VE: 'VES', US: 'USD',
};

const escapar = (s: string) => s.replace(/[$/]/g, '\\$&');
const alternar = (lista: string[]) => [...lista].sort((a, b) => b.length - a.length).map(escapar).join('|');

const CODIGOS = Object.keys(MONEDAS);
const MARCA_EXPLICITA = alternar([...CODIGOS.map((c) => `${c}$`), ...CODIGOS, ...Object.keys(SIMBOLOS)]);
const CODIGO = alternar(CODIGOS);

// "1,500.50" | "1.500,50" (punto de miles) | "350.75"
const NUMERO = '\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d+(?:\\.\\d+)?';
const SIN_LETRA_ANTES = '(?<![\\p{L}\\d])';
const SIN_LETRA_DESPUES = '(?![\\p{L}\\d])';
// El número tiene que terminar ahí: "RD$1,5000" no se toca antes que leerlo a medias.
const FIN_NUMERO = '(?![\\p{L}\\d]|[.,]\\d)';
// "RD$50K", "RD$1.5 millones", o nada.
const ESCALA = `(?:(?<k>[kK])${SIN_LETRA_DESPUES}|[ \\t]+(?<escala>[Mm]il|[Mm]ill[oó]n|[Mm]illones)${SIN_LETRA_DESPUES}|${FIN_NUMERO})`;
// "RD$500 pesos": la moneda ya viene escrita; solo se mira, no se consume.
const YA_DICHA = `(?=(?<ya>[ \\t]+(?:de[ \\t]+)?(?:[Pp]esos?|[Dd][oó]lar(?:es)?|[Ee]uros?)${SIN_LETRA_DESPUES})?)`;
// El guion es signo negativo solo pegado a la moneda ("-RD$500"). Con espacio
// es un separador: "Colmado - RD$350" y "RD$500 - RD$800" no son restas.
const MENOS = '[-\\u2212]';
const monto = (marca: string, cola: string) =>
  `(?:${SIN_LETRA_ANTES}(?<menos1>${MENOS}))?${SIN_LETRA_ANTES}(?<marca>${marca})[ \\t]*(?<menos2>${MENOS})?[ \\t]*(?<numero>${NUMERO})${ESCALA}${cola}${YA_DICHA}`;

// "RD$450 DOP": el código de atrás sobra, salvo que sea el arranque del monto siguiente.
const RE_MARCA_EXPLICITA = new RegExp(monto(MARCA_EXPLICITA, `(?:[ \\t]*(?<cola>${CODIGO})(?![\\p{L}\\d$])(?![ \\t]*\\d))?`), 'gu');
// "$30 USD": con "$" solo, el código de atrás es el que dice la moneda.
const RE_DOLAR_SOLO = new RegExp(monto('\\$', `(?:[ \\t]*(?<cola>${CODIGO})(?![\\p{L}\\d$]))?`), 'gu');
// "450 DOP", "500$", "20€"
const RE_NUMERO_MARCA = new RegExp(
  `(?<![\\p{L}\\d.,])(?<numero>${NUMERO})[ \\t]*(?<marca>${alternar([...CODIGOS, 'RD$', 'US$', '€', '£', '$'])})(?![\\p{L}\\d$])`,
  'gu',
);
// Marca suelta, sin monto ("el cambio a USD"). Solo las que no se confunden con
// una palabra o una sigla: "PEN", "CAD" o "RD" sin número pueden ser otra cosa.
const RE_MARCA_SUELTA = new RegExp(`${SIN_LETRA_ANTES}(${alternar(['RD$', 'US$', 'DOP', 'USD', 'EUR', 'GBP', 'MXN'])})(?![\\p{L}\\d]|[ \\t]*${MENOS}?\\d)`, 'gu');
const RE_MINUSCULAS = /(?<![\p{L}\d])(rd|us)\$/giu;

/**
 * Deja el número con coma de miles y punto decimal. Devuelve null si no se
 * puede saber qué cifra es ("1,000.000").
 */
function normalizarNumero(numero: string): { limpio: string; valor: number } | null {
  let n = numero;
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(n)) {
    // Punto de miles: "20.000" son veinte mil, no veinte.
    n = n.replace(/\./g, '#').replace(',', '.').replace(/#/g, ',');
  } else if (/,\d{3}\.\d{3,}$/.test(n)) {
    return null;
  }
  const limpio = n.replace(/\.0{1,2}$/, '');
  return { limpio, valor: Number(limpio.replace(/,/g, '')) };
}

function monedaDelUsuario(currency: string | undefined): string {
  const c = (currency || 'USD').trim().toUpperCase();
  const iso = ALIAS_USUARIO[c] || c;
  return MONEDAS[iso] ? iso : 'USD';
}

/**
 * "RD$400" -> "400 pesos". El monto va primero y la moneda después, que es como
 * se dice; antes salía "pesos dominicanos 400".
 */
export function expandirMontos(texto: string, currency?: string): string {
  const propia = monedaDelUsuario(currency);

  const codigo = (marca: string, cola?: string): string => {
    if (marca === '$') return cola || propia;
    return SIMBOLOS[marca] || marca.replace('$', '');
  };

  const nombre = (iso: string, singular: boolean): string => {
    if (iso === propia && PESOS.has(iso)) return singular ? 'peso' : 'pesos';
    return MONEDAS[iso][singular ? 0 : 1];
  };

  const decir = (numero: string, iso: string, g: { k?: string; escala?: string; ya?: string } = {}): string | null => {
    const n = normalizarNumero(numero);
    if (!n) return null;
    let { limpio, valor } = n;
    if (g.k) {
      valor *= 1000;
      limpio = valor.toLocaleString('en-US', { maximumFractionDigits: 2 });
    }
    if (g.escala) {
      const escala = g.escala.toLowerCase();
      const millones = escala !== 'mil';
      if (g.ya) return `${limpio} ${escala}${millones && !/^\s+de\s/.test(g.ya) ? ' de' : ''}`;
      return `${limpio} ${escala} ${millones ? 'de ' : ''}${nombre(iso, false)}`;
    }
    if (g.ya) return limpio;
    const de = valor >= 1_000_000 && valor % 1_000_000 === 0 ? 'de ' : '';
    return `${limpio} ${de}${nombre(iso, valor === 1)}`;
  };

  const marcaPrimero = (...args: any[]): string => {
    const g = args[args.length - 1] as Record<string, string | undefined>;
    const dicho = decir(g.numero as string, codigo(g.marca as string, g.cola), g);
    if (dicho === null) return args[0];
    return (g.menos1 || g.menos2 ? 'menos ' : '') + dicho;
  };

  return texto
    .replace(RE_MINUSCULAS, (m) => m.toUpperCase())
    // "$" solo va primero: en "$9.99 USD 2 veces" el USD es de los 9.99, no del 2.
    .replace(RE_DOLAR_SOLO, marcaPrimero)
    .replace(RE_MARCA_EXPLICITA, marcaPrimero)
    .replace(RE_NUMERO_MARCA, (...args) => {
      const g = args[args.length - 1] as Record<string, string>;
      return decir(g.numero, codigo(g.marca)) ?? args[0];
    })
    .replace(RE_MARCA_SUELTA, (_m, marca: string) => nombre(codigo(marca), false));
}

/**
 * Limpia el texto para que suene bien en voz: markdown, montos, emojis, URLs.
 */
/**
 * Escribe los millones con palabra: "2,500,000" -> "2 millones 500,000".
 *
 * El modelo de voz pronuncia mal las cifras de siete dígitos o más escritas
 * con números ("1,000,000" lo dijo "mil millones"; "1,234,567", dígito a
 * dígito) y su propia transcripción no lo delata, así que la verificación no
 * lo atrapa. Medido el 18-dic-2026 oyendo el audio con dos transcriptores:
 * con cifras falló 9 de 15 lecturas; con la palabra "millones", 0 de 12.
 * Solo toca números agrupados con comas: un teléfono o un número de cuenta
 * van sin comas y se quedan como están.
 */
const RE_MILLONES = /(?<![\p{L}\d.,$])(\d{1,3}(?:,\d{3}){2,})(\.\d{1,2})?(?![\p{L}\d]|[.,]\d)/gu;

// "1000000 pesos": un monto sin comas también cuenta (solo si le sigue la moneda).
const RE_MILLONES_SIN_COMAS = /(?<![\p{L}\d.,$])(\d{7,12})(?=(?:\.\d{1,2})?[ \t]+(?:de[ \t]+)?(?:pesos?|d[oó]lar(?:es)?|euros?|libras?|soles|reales)(?![\p{L}\d]))/giu;

// "1,000,000.50 pesos": millón redondo con centavos. Se dice la moneda antes
// de los centavos para no dejar la cifra en números.
const RE_MILLON_CON_CENTAVOS = /(?<![\p{L}\d.,$])(\d{1,3}(?:,\d{3})*),000,000\.(\d{1,2})(?!\d)[ \t]+(?:de[ \t]+)?((?:pesos|d[oó]lares|euros|libras|soles|reales)(?:[ \t]+(?:dominicanos|mexicanos|argentinos|chilenos|colombianos|esterlinas|canadienses|estadounidenses|australianos|brasile[ñn]os))?)(?![\p{L}\d])/giu;

const RE_SIGUE_MONEDA = /^[ \t]+(?:pesos?|d[oó]lar(?:es)?|euros?|libras?|soles|reales|yenes)(?![\p{L}\d])/iu;

function cabezaMillones(millones: number): string {
  return `${millones.toLocaleString('en-US')} ${millones === 1 ? 'millón' : 'millones'}`;
}

export function decirMillones(texto: string): string {
  let t = texto.replace(RE_MILLONES_SIN_COMAS, (n: string) => Number(n).toLocaleString('en-US'));
  t = t.replace(RE_MILLON_CON_CENTAVOS, (todo: string, cabeza: string, dec: string, moneda: string) => {
    const millones = Number(cabeza.replace(/,/g, ''));
    const centavos = Number(dec.padEnd(2, '0'));
    if (!millones || millones >= 1_000_000 || !centavos) return todo;
    return `${cabezaMillones(millones)} de ${moneda} con ${centavos} ${centavos === 1 ? 'centavo' : 'centavos'}`;
  });
  return t.replace(RE_MILLONES, (todo: string, entero: string, decimales: string | undefined, pos: number) => {
    const grupos = entero.split(',');
    const millones = Number(grupos.slice(0, -2).join(''));
    const resto = Number(grupos.slice(-2).join(''));
    // Un billón o más dejaría otra cifra de siete dígitos: no se toca.
    if (!millones || millones >= 1_000_000) return todo;
    const conCentavos = !!decimales && Number(decimales) > 0;
    if (!resto && conCentavos) return todo;
    if (resto) return `${cabezaMillones(millones)} ${resto.toLocaleString('en-US')}${conCentavos ? decimales : ''}`;
    // "1,000,000 pesos" -> "1 millón de pesos". Solo ante la moneda: delante de
    // cualquier otra palabra el "de" sobra ("1 millón de y 2 millones").
    const despues = t.slice(pos + todo.length);
    return RE_SIGUE_MONEDA.test(despues) ? `${cabezaMillones(millones)} de` : cabezaMillones(millones);
  });
}

export function cleanTextForSpeech(text: string, currency: string = 'usd'): string {
  let clean = text;

  // Quitar markdown headers
  clean = clean.replace(/#{1,6}\s*/g, '');

  // Quitar bold/italic
  clean = clean.replace(/\*\*([^*]+)\*\*/g, '$1');
  clean = clean.replace(/\*([^*]+)\*/g, '$1');
  clean = clean.replace(/__([^_]+)__/g, '$1');
  clean = clean.replace(/_([^_]+)_/g, '$1');

  // Quitar bullets y números de lista. "1. Texto" es una lista; "350.75" no.
  clean = clean.replace(/^[ \t]*[-·•][ \t]+/gm, '');
  clean = clean.replace(/^[ \t]*\d{1,2}\.(?!\d)[ \t]+/gm, '');

  // Los montos van DESPUÉS de quitar las listas: "- RD$350.75" pasa a empezar
  // la línea con "350.75 pesos" y no puede confundirse con un ítem "350.".
  clean = expandirMontos(clean, currency);
  clean = decirMillones(clean);

  // Quitar emojis (los de tecla, "1️⃣", enteros: si no, queda el dígito suelto)
  clean = clean.replace(/[0-9#*]️?⃣/gu, '');
  clean = clean.replace(/(?![0-9#*])\p{Extended_Pictographic}/gu, '');
  clean = clean.replace(/[\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu, '');

  // Quitar la firma de Zenio
  clean = clean.replace(/—\s*Zenio,?\s*tu copiloto financiero\.?/gi, '');

  // Quitar URLs
  clean = clean.replace(/https?:\/\/[^\s]+/g, '');

  // Los paréntesis pasan a ser comas: con "(86%)" el modelo de voz cambia la
  // frase ("es decir, el 86%") y la verificación la rechaza. Medido 18-dic-2026:
  // con paréntesis leyó bien 1 de 6 veces; con comas, 6 de 6.
  // Antes, los paréntesis que no son un inciso: "gasto(s)", "Estimado(a)", "(809) 555-1234".
  clean = clean.replace(/(?<=\p{L})\((s|es)\)/giu, '$1');
  clean = clean.replace(/(?<=\p{L})\((?:a|o|as|os)\)/giu, '');
  clean = clean.replace(/\((\d{3})\)[ \t]*(?=\d)/g, '$1 ');
  // De dentro hacia fuera, por si vienen anidados. ":(" y ":)" son caritas, no incisos.
  for (let i = 0; i < 3 && /\([^()\n]*\)/.test(clean); i++) {
    clean = clean.replace(/(?<![ \t])[ \t]*(?<![:;=])\(([^()\n]*)\)/g, (_m, dentro: string) =>
      dentro.trim() ? `, ${dentro.trim()},` : ''
    );
  }
  // Ordenar las comas que quedaron pegadas a otro signo.
  for (let i = 0; i < 3; i++) {
    const antes = clean;
    clean = clean.replace(/([¿¡])[ \t]*,[ \t]*/g, '$1');
    clean = clean.replace(/([.;:!?])[ \t]*,[ \t]*/g, '$1 ');
    clean = clean.replace(/,[ \t]*([.,;:!?])/g, '$1');
    if (clean === antes) break;
  }
  clean = clean.replace(/,(?=\p{L})/gu, ', ');
  clean = clean.replace(/^[ \t]*,[ \t]*/gm, '');
  clean = clean.replace(/,[ \t]*$/gm, '');

  // Quitar líneas vacías múltiples
  clean = clean.replace(/\n{3,}/g, '\n\n');

  return clean.trim();
}

/** ¿Queda algo que se pueda leer en voz alta? */
export function tieneAlgoQueLeer(texto: string): boolean {
  return /[\p{L}\d]/u.test(texto);
}

// Palabras que cambian el sentido o la moneda: no entran en la tolerancia.
const CRITICAS = new Set([
  'no', 'nunca', 'sin', 'ni', 'tampoco', 'menos', 'mas',
  'peso', 'pesos', 'dolar', 'dolares', 'euro', 'euros', 'mil', 'millon', 'millones',
]);

/**
 * Pasa el texto a palabras comparables. El modelo puede escribir lo mismo que
 * dijo con otro formato ("1500" por "1,500", "pm" por "p.m."), y eso no es un
 * error de lectura.
 */
function palabras(s: string): string[] {
  const tokens = (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/%/g, ' por ciento ')
    .replace(/porciento/g, 'por ciento')
    .replace(/(?<![a-z\d])-(?=\d)/g, ' menos ')
    // separador de miles fuera: 1,500 -> 1500
    .replace(/(\d)[.,](?=\d{3}(?!\d))/g, '$1')
    // decimales sin ceros de relleno: 38750.50 -> 38750p5
    .replace(/(\d+)[.,](\d+)/g, (_m, a: string, b: string) => {
      const dec = b.replace(/0+$/, '');
      return dec ? `${a}p${dec}` : a;
    })
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => (/^\d+$/.test(t) ? String(Number(t)) : t))
    .map((t) => (t === '1' ? 'un' : t));

  // "p m" y "pm" son lo mismo.
  const salida: string[] = [];
  for (const t of tokens) {
    const ultimo = salida[salida.length - 1];
    if (t.length === 1 && /[a-z]/.test(t) && ultimo && /^[a-z]$/.test(ultimo)) salida[salida.length - 1] = ultimo + t;
    else salida.push(t);
  }
  return salida;
}

/**
 * ¿Lo que dijo el modelo es el texto que le dimos?
 * Las cifras y las palabras que cambian el sentido (no, sin, menos, la moneda)
 * tienen que ser las mismas y en el mismo orden. En el resto, los textos de
 * menos de 50 palabras tienen que salir idénticos y los largos toleran 1 o 2.
 */
export function lecturaCoincide(esperado: string, dicho: string): boolean {
  // Una transcripción varias veces más larga que el texto no es una lectura.
  if ((dicho || '').length > (esperado || '').length * 3 + 200) return false;

  const a = palabras(esperado);
  const b = palabras(dicho);
  if (a.length === 0 || b.length === 0) return false;

  const fijas = (p: string[]) => p.filter((x) => /\d/.test(x) || CRITICAS.has(x)).join(' ');
  if (fijas(a) !== fijas(b)) return false;

  // Distancia de edición por palabras.
  let prev = Array.from({ length: b.length + 1 }, (_v, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length] <= Math.min(2, Math.floor(a.length / 50));
}
