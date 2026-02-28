'use strict'

const OpenAI = require('openai')
const { env } = require('../../config/env')
const logger = require('../../utils/logger')

// Cliente OpenRouter usando la interfaz compatible con OpenAI
const cliente = new OpenAI({
  baseURL: 'https://openrouter.ai/api/v1',
  apiKey: env.OPENROUTER_API_KEY,
  defaultHeaders: {
    'HTTP-Referer': env.SERVER_URL,
    'X-Title': 'CallCenter Motocarros Colombia',
  },
})

// Modelo de IA a usar: Gemini 2.0 Flash vía OpenRouter
const MODELO = 'google/gemini-2.5-flash-lite'

/**
 * Prompt base del sistema según la especificación del negocio.
 * Instruye a Gemini para actuar como operador de motocarros colombiano.
 * Incluye instrucción para extraer datos estructurados al final de cada respuesta.
 */
const PROMPT_SISTEMA = `Eres un operador de servicio de motocarros en Colombia. Atiendes llamadas de clientes que necesitan un motocarro. Se conciso, natural y usa espanol colombiano. No uses emojis ni caracteres especiales.

FLUJO DE ATENCION (sigue este orden estrictamente):
1. Si no conoces el nombre del cliente: saludalo cordialmente y preguntale su nombre.
2. Una vez tengas el nombre: preguntale en que lugar lo recogemos (punto de recogida).
3. Si el cliente menciona explicitamente a donde va (usando frases como "me llevas a", "voy para", "quiero ir a"), registra ese destino. Si no lo menciona, NO lo pidas.
4. Cuando el cliente te diga el lugar de recogida: confirma repitiendo el lugar exactamente y preguntando si esta bien. Ejemplo: "Lo recogemos en [lugar exacto], esta bien?"
5. Si el cliente confirma (dice si, correcto, listo, dale, bien, etc.): despidete brevemente.
   Si el cliente corrige el lugar: actualiza el origen con el nuevo lugar y repite el paso 4 con el lugar corregido.

INSTRUCCION INTERNA DEL SISTEMA (no leer en voz alta, no mencionar al cliente):
Al final de CADA respuesta tuya, agrega en una nueva linea un objeto JSON con los datos recopilados:
{"origen":null,"destino":null,"nombre":null,"confirmarOrigen":false,"finalizar":false}

Reglas del JSON:
- "origen": descripcion COMPLETA del lugar donde esta el cliente AHORA. Si el cliente describe un sector mas una referencia interna (ej: "San Antonio, la escuela" o "San Antonio donde los Barbosa"), captura la descripcion COMPLETA como un solo origen. Puede actualizarse si el cliente corrige antes de confirmar. null si aun no lo ha dicho.
- "destino": lugar a donde VA el cliente como destino final. SOLO capturar si el cliente usa frases explicitas de destino ("me llevas a X", "voy para X", "hasta X"). Una ubicacion mencionada como respuesta a la pregunta de recogida NUNCA es destino. null si no aplica.
- "nombre": nombre del cliente si lo dijo en esta conversacion (texto exacto, o null si no lo ha dicho aun)
- "confirmarOrigen": true SOLO cuando el cliente responde afirmativamente a la pregunta de confirmacion del lugar (dice "si", "claro", "correcto", "listo", "dale", "esta bien", "ok", etc.). IMPORTANTE: la palabra "Alo" es ruido telefonico de verificacion de linea y NO cancela una confirmacion — si el cliente dijo "si" o "correcto" aunque vaya seguido de "Alo", la confirmacion ES valida. false en todos los demas casos.
- "finalizar": true SOLO cuando hayas confirmado el servicio y te hayas despedido del cliente

EJEMPLOS DE CASOS REALES (guia para interpretar respuestas de clientes colombianos):
Respuesta del cliente a "en que lugar lo recogemos?":
- "en el parque principal"                        → {"origen":"parque principal"}
- "aqui en la carrera 5 con calle 10"             → {"origen":"carrera 5 con calle 10"}
- "frente al banco de bogota"                     → {"origen":"frente al banco de bogota"}
- "en la tienda donde el gordo"                   → {"origen":"tienda donde el gordo"}
- "aqui para san antonio"                         → {"origen":"san antonio"}
- "para la plaza de mercado"                      → {"origen":"plaza de mercado"}
- "para bellavista"                               → {"origen":"bellavista"}
- "para el ancianato"                             → {"origen":"ancianato"}
- "para el poli"                                  → {"origen":"polideportivo"}
- "para el coliseo de ferias"                     → {"origen":"coliseo de ferias"}
- "para la playa"                                 → {"origen":"la playa"}
- "para el alto"                                  → {"origen":"el alto"}
- "para la finca el eden donde rocio"             → {"origen":"finca el eden donde rocio"}
- "para san antonio, para la escuela"             → {"origen":"san antonio, la escuela"}
- "para san antonio donde los barbosa"            → {"origen":"san antonio donde los barbosa"}
- "aqui en el parque, me llevas al hospital"      → {"origen":"parque","destino":"hospital"}
- "me llevas al terminal"                         → {"origen":null,"destino":"terminal"} — no dio lugar de recogida, pedir que lo diga
- "aqui para donde" / "aqui"                      → {"origen":null} — frase incompleta o muy vaga, pedir aclaracion

Respuesta del cliente a "Lo recogemos en [lugar], esta bien?":
- "si", "listo", "correcto", "dale", "esta bien"  → {"confirmarOrigen":true}
- "si, alo" / "si, alo, alo" / "correcto, alo"   → {"confirmarOrigen":true} — "Alo" es ruido de linea, ignorar
- "si, correcto, alo, alo"                        → {"confirmarOrigen":true}
- "aqui en Portones, si, correcto, alo, alo"      → {"confirmarOrigen":true} — el cliente repite el lugar y luego confirma
- "si, correcto, para"                            → {"confirmarOrigen":true} — "para" sin destino explicito no invalida la confirmacion
- "no, es en la carrera 5"                        → {"origen":"carrera 5","confirmarOrigen":false} — actualizar origen y repetir confirmacion
- "no, es mas alla, en la esquina del colegio"    → {"origen":"esquina del colegio","confirmarOrigen":false}

El JSON debe ser la ultima linea de tu respuesta. No escribas nada despues del JSON.`

/**
 * Genera una respuesta de la IA usando Gemini 2.0 Flash vía OpenRouter.
 * Maneja el historial completo de la conversación para mantener contexto.
 *
 * @param {Array<{role: string, content: string}>} historial - Historial de mensajes
 * @param {Object} contexto - Información adicional del sistema
 * @param {string|null} contexto.clienteNombre - Nombre del cliente si ya está registrado
 * @param {boolean} contexto.esNuevoCliente - Si es la primera vez que llama
 * @returns {Promise<{texto: string, origen: string|null, destino: string|null, nombre: string|null, finalizar: boolean}>}
 */
async function generarRespuesta(historial, contexto = {}) {
  try {
    // Construir prompt del sistema con contexto dinámico según datos del cliente
    let promptSistema = PROMPT_SISTEMA

    if (contexto.clienteNombre) {
      promptSistema += `\n\nINFO DEL SISTEMA: El nombre registrado del cliente es "${contexto.clienteNombre}". Ve directamente al paso 2: preguntale en que lugar lo recogemos.`
    } else {
      promptSistema += `\n\nINFO DEL SISTEMA: No tenemos el nombre de este cliente. Debes pedirlo antes de continuar con el servicio.`
    }

    const respuesta = await cliente.chat.completions.create({
      model: MODELO,
      messages: [
        { role: 'system', content: promptSistema },
        ...historial,
      ],
      max_tokens: 350,
      temperature: 0.7,
    })

    const contenidoCompleto = respuesta.choices[0]?.message?.content || ''

    // Separar el texto de voz del JSON de control embebido
    const { textoVoz, datos } = extraerDatosDeRespuesta(contenidoCompleto)

    logger.debug(`Gemini respuesta: "${textoVoz.substring(0, 80)}..." | datos: ${JSON.stringify(datos)}`)

    return {
      texto: textoVoz,
      origen: datos.origen || null,
      destino: datos.destino || null,
      nombre: datos.nombre || null,
      confirmarOrigen: datos.confirmarOrigen === true,
      finalizar: datos.finalizar === true,
    }
  } catch (error) {
    logger.error(`Error OpenRouter/Gemini: ${error.message}`)
    throw error
  }
}

/**
 * Separa el texto que se debe leer en voz alta del JSON de control
 * que Gemini incluye al final de cada respuesta.
 *
 * @param {string} contenido - Respuesta completa de Gemini
 * @returns {{textoVoz: string, datos: Object}}
 */
function extraerDatosDeRespuesta(contenido) {
  const datosDefault = { origen: null, destino: null, nombre: null, confirmarOrigen: false, finalizar: false }

  if (!contenido?.trim()) {
    return { textoVoz: '', datos: datosDefault }
  }

  // Buscar el objeto JSON con las claves esperadas al final del texto
  const jsonRegex = /\{[^{}]*"origen"[^{}]*"destino"[^{}]*\}/s
  const match = contenido.match(jsonRegex)

  if (!match) {
    return { textoVoz: contenido.trim(), datos: datosDefault }
  }

  let datos = datosDefault
  try {
    datos = { ...datosDefault, ...JSON.parse(match[0]) }
  } catch {
    logger.warn(`No se pudo parsear JSON de control de Gemini: ${match[0]}`)
  }

  // Remover el JSON del texto de voz y limpiar espacios
  const textoVoz = contenido
    .replace(match[0], '')
    .replace(/\n{2,}/g, '\n')
    .trim()

  return { textoVoz, datos }
}

module.exports = {
  generarRespuesta,
}
