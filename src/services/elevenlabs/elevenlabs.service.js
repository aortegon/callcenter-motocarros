'use strict'

const { env } = require('../../config/env')
const logger = require('../../utils/logger')

const ELEVENLABS_API_URL = 'https://api.elevenlabs.io/v1'
const MODELO_ID = 'eleven_turbo_v2_5'

/**
 * Busca el offset donde comienza el audio dentro de un buffer WAV.
 * Busca el marcador 'data' que precede al audio real.
 *
 * @param {Buffer} buffer - Buffer que puede contener un header WAV
 * @returns {number} Offset del primer byte de audio, o -1 si no se encuentra
 */
function encontrarOffsetData(buffer) {
  for (let i = 0; i < buffer.length - 8; i++) {
    if (
      buffer[i] === 0x64 &&     // 'd'
      buffer[i + 1] === 0x61 && // 'a'
      buffer[i + 2] === 0x74 && // 't'
      buffer[i + 3] === 0x61    // 'a'
    ) {
      return i + 8 // saltar 'data' + 4 bytes de tamaño del chunk
    }
  }
  return -1
}

/**
 * Convierte texto a audio usando ElevenLabs con streaming.
 * Solicita formato ulaw_8000 (mulaw G.711 a 8000hz) — el formato
 * nativo de Twilio Media Streams, sin necesidad de conversión.
 *
 * Si ElevenLabs devuelve un contenedor WAV (header RIFF), se detecta
 * y se salta automáticamente para enviar solo los bytes de audio puros.
 *
 * @param {string} texto - Texto a sintetizar
 * @param {Function} onChunk - Callback(chunkBase64: string) por cada chunk de audio
 * @param {Function} onFin - Callback() cuando el audio termina de generarse (no se llama si se aborta)
 * @param {Function|null} abortar - Función opcional que devuelve true para cancelar el streaming
 */
async function textToSpeechStream(texto, onChunk, onFin, abortar = null) {
  // output_format y optimize_streaming_latency van como query params (no en el body)
  const params = new URLSearchParams({
    output_format: 'ulaw_8000',
    optimize_streaming_latency: '3',
  })
  const url = `${ELEVENLABS_API_URL}/text-to-speech/${env.ELEVENLABS_VOICE_ID}/stream?${params}`

  logger.warn(`[DIAG] ElevenLabs TTS URL: ${url.replace(env.ELEVENLABS_VOICE_ID, '***')}`)

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'xi-api-key': env.ELEVENLABS_API_KEY,
    },
    body: JSON.stringify({
      text: texto,
      model_id: MODELO_ID,
      speed: 0.9,
      voice_settings: {
        stability: 0.7,
        similarity_boost: 0.75,
        style: 0.0,
        use_speaker_boost: true,
      },
    }),
  })

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '')
    throw new Error(`ElevenLabs error ${response.status}: ${response.statusText} | ${errorBody}`)
  }

  // Loguear el Content-Type real que devuelve ElevenLabs (clave para diagnóstico)
  const contentType = response.headers.get('content-type') || 'desconocido'
  logger.warn(`[DIAG] ElevenLabs Content-Type: ${contentType}`)

  const reader = response.body.getReader()
  let bytesTotales = 0
  let primerChunk = true
  let abortado = false

  while (true) {
    const { done, value } = await reader.read()

    if (done) break

    // Si se solicita abortar: cancelar la petición HTTP y salir sin llamar onFin
    if (abortar?.()) {
      abortado = true
      reader.cancel().catch(() => {})
      break
    }

    if (value && value.length > 0) {
      let chunk = Buffer.from(value)
      bytesTotales += chunk.length

      // Analizar el primer chunk para detectar el formato real
      if (primerChunk) {
        primerChunk = false
        const hexInicio = chunk.slice(0, 16).toString('hex')
        const asciiInicio = chunk.slice(0, 4).toString('ascii').replace(/[^\x20-\x7E]/g, '.')
        // Usar warn (no debug) para que sea visible en producción
        logger.warn(`[DIAG] ElevenLabs primer chunk: ${chunk.length} bytes | hex[0-15]: ${hexInicio} | ascii[0-3]: "${asciiInicio}"`)

        // Si devuelve contenedor WAV, localizar y saltar el header
        if (asciiInicio === 'RIFF') {
          logger.warn('[DIAG] ElevenLabs devuelve WAV container — saltando header WAV para extraer audio puro')
          const offset = encontrarOffsetData(chunk)

          if (offset > 0) {
            logger.warn(`[DIAG] Header WAV: ${offset} bytes. Audio puro desde byte ${offset}`)
            chunk = chunk.slice(offset)
          } else {
            logger.warn('[DIAG] Marcador "data" no encontrado — saltando 58 bytes por defecto')
            chunk = chunk.slice(Math.min(58, chunk.length))
          }
        }
      }

      if (chunk.length > 0) {
        onChunk(chunk.toString('base64'))
      }
    }
  }

  logger.warn(`[DIAG] ElevenLabs TTS completado: ${bytesTotales} bytes totales | abortado: ${abortado}`)

  // No llamar onFin si se abortó: evita enviar la marca de sincronización a Twilio
  if (!abortado && onFin) onFin()
}

/**
 * Versión simplificada que retorna el audio completo como Buffer mulaw.
 * @param {string} texto
 * @returns {Promise<Buffer>}
 */
async function textToSpeechBuffer(texto) {
  const chunks = []
  await textToSpeechStream(
    texto,
    (chunkBase64) => chunks.push(Buffer.from(chunkBase64, 'base64')),
    () => {}
  )
  return Buffer.concat(chunks)
}

// ─────────────────────────────────────────────────────────────
//  CACHE DEL ACK
// ─────────────────────────────────────────────────────────────

/**
 * Chunks Base64 del audio "Un momento por favor." pre-generado.
 * null = aún no inicializado. [] = generación fallida. [chunks] = listo para usar.
 */
let ackAudioChunks = null

/**
 * Pre-genera el audio del ACK ("Un momento por favor.") usando ElevenLabs
 * y lo almacena en memoria. Se llama una sola vez al cargar el módulo.
 * Así el ACK se envía instantáneamente a Twilio sin latencia de API.
 */
async function inicializarACKCache() {
  const chunks = []
  await textToSpeechStream(
    'Un momento por favor.',
    (chunkBase64) => chunks.push(chunkBase64),
    () => {}
  )
  ackAudioChunks = chunks
  logger.warn(`[ACK] Cache inicializado: ${chunks.length} chunks`)
}

/**
 * Retorna los chunks Base64 del audio ACK pre-generado.
 * Si el cache no está listo, retorna array vacío (ACK se omite silenciosamente).
 * @returns {string[]}
 */
function getACKAudioChunks() {
  return ackAudioChunks || []
}

// Inicializar cache al cargar el módulo (fire-and-forget)
inicializarACKCache().catch((e) => {
  logger.warn(`[ACK] No se pudo pre-generar cache: ${e.message}`)
  ackAudioChunks = []
})

module.exports = {
  textToSpeechStream,
  textToSpeechBuffer,
  getACKAudioChunks,
}
