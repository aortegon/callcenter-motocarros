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
 * Instruye a Gemini para actuar como operador de mototaxis colombiano.
 * Incluye instrucción para extraer datos estructurados al final de cada respuesta.
 */
const PROMPT_SISTEMA = `Eres un operador de servicio de mototaxis en Colombia. Cuando el cliente llame, salúdalo cordialmente y pregúntale su lugar de origen y destino. Una vez el cliente responda, confirma el número de turno asignado según disponibilidad y despídete amablemente. Sé conciso, natural y usa español colombiano. No uses emojis ni caracteres especiales.

INSTRUCCION INTERNA DEL SISTEMA (no leer en voz alta, no mencionar al cliente):
Al final de CADA respuesta tuya, agrega en una nueva linea un objeto JSON con los datos recopilados:
{"origen":null,"destino":null,"turno":null,"finalizar":false}

Reglas del JSON:
- "origen": lugar o direccion de recogida del cliente (texto exacto como lo dijo, o null si no se conoce aun)
- "destino": lugar o direccion a donde va el cliente (texto exacto como lo dijo, o null si no se conoce aun)
- "turno": numero de turno asignado (numero entero, o null si el sistema aun no lo ha proporcionado)
- "finalizar": true SOLO cuando hayas dicho el numero de turno y te hayas despedido del cliente

El JSON debe ser la ultima linea de tu respuesta. No escribas nada despues del JSON.`

/**
 * Genera una respuesta de la IA usando Gemini 2.0 Flash vía OpenRouter.
 * Maneja el historial completo de la conversación para mantener contexto.
 *
 * @param {Array<{role: string, content: string}>} historial - Historial de mensajes
 * @param {Object} contexto - Información adicional del sistema
 * @param {number|null} contexto.turnoAsignado - Número de turno calculado
 * @param {boolean} contexto.conductorDisponible - Si hay conductor disponible
 * @returns {Promise<{texto: string, origen: string|null, destino: string|null, turno: number|null, finalizar: boolean}>}
 */
async function generarRespuesta(historial, contexto = {}) {
  try {
    // Construir prompt del sistema con contexto dinámico si hay turno asignado
    let promptSistema = PROMPT_SISTEMA

    if (contexto.turnoAsignado) {
      const estadoConductor = contexto.conductorDisponible
        ? 'Hay un conductor disponible y ya fue asignado al servicio.'
        : 'No hay conductores disponibles en este momento, el servicio queda en lista de espera.'

      promptSistema += `\n\nINFO DEL SISTEMA: El numero de turno asignado es el ${contexto.turnoAsignado}. ${estadoConductor} Comunica el numero de turno al cliente y despidete.`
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
      turno: datos.turno || null,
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
  const datosDefault = { origen: null, destino: null, turno: null, finalizar: false }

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
