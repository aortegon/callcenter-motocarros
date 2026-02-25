'use strict'

const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk')
const { env } = require('../../config/env')
const logger = require('../../utils/logger')

// Crear cliente global de Deepgram
const deepgramClient = createClient(env.DEEPGRAM_API_KEY)

/**
 * Crea y configura una conexión de transcripción en tiempo real con Deepgram.
 * Usa el modelo nova-2 optimizado para español latinoamericano a 8000hz (formato Twilio).
 *
 * @param {string} callSid - ID de la llamada Twilio para logging
 * @param {Function} onTranscripcionFinal - Callback(texto: string) al detectar fin de frase
 * @param {Function} onError - Callback(error) en caso de error de conexión
 * @returns {Object} Conexión de Deepgram lista para recibir audio
 */
function crearConexionDeepgram(callSid, onTranscripcionFinal, onError) {
  const conexion = deepgramClient.listen.live({
    model: 'nova-2',
    language: 'es',          // Español (incluye variantes latinoamericanas)
    encoding: 'mulaw',        // Formato de audio que envía Twilio
    sample_rate: 8000,        // Frecuencia de muestreo de Twilio
    channels: 1,              // Mono
    smart_format: true,       // Formatea números, fechas, moneda automáticamente
    interim_results: true,    // Resultados parciales para acumulación
    utterance_end_ms: 1200,   // Tiempo de silencio para fin de expresión (mínimo 1000ms)
    vad_events: true,         // Eventos de detección de actividad de voz
    endpointing: 300,         // Tiempo para fin de frase (ms)
  })

  // Texto acumulado de los resultados finales parciales
  let transcripcionAcumulada = ''
  // Timer de fallback: procesa lo acumulado si pasan 1.5s sin speech_final
  let fallbackTimer = null

  // Verificar estado inicial 2s después de crear (para detectar rechazo inmediato)
  setTimeout(() => {
    const state = conexion.getReadyState?.() ?? -1
    if (state !== 1 && state !== 0) {
      logger.error(`Deepgram state anómalo 2s después de crear: ${state} — posible API key inválida o parámetros incorrectos`)
    } else {
      logger.llamada(callSid, `Deepgram state 2s: ${state} (0=conectando, 1=abierto)`)
    }
  }, 2000)

  // Conexión establecida con Deepgram
  conexion.on(LiveTranscriptionEvents.Open, () => {
    logger.llamada(callSid, 'Conexión Deepgram establecida')

    // Mantener la conexión activa con keepalive cada 8 segundos
    const keepAliveInterval = setInterval(() => {
      if (conexion.getReadyState() === 1) {
        conexion.keepAlive()
      } else {
        clearInterval(keepAliveInterval)
      }
    }, 8000)

    // Limpiar el intervalo cuando se cierre la conexión
    conexion.on(LiveTranscriptionEvents.Close, () => {
      clearInterval(keepAliveInterval)
    })
  })

  // Transcripción recibida de Deepgram
  conexion.on(LiveTranscriptionEvents.Transcript, (data) => {
    const alternativa = data?.channel?.alternatives?.[0]
    const esFinal = data.is_final
    const esFraseFinal = data.speech_final
    const textoRaw = alternativa?.transcript?.trim() || ''

    // Log TODOS los eventos finales para diagnóstico (incluyendo texto vacío)
    if (esFinal) {
      logger.warn(`[DG] is_final=${esFinal} speech=${esFraseFinal} texto="${textoRaw.substring(0, 60)}"`)
    }

    if (!alternativa) return

    const texto = alternativa.transcript?.trim()
    if (!texto) return

    if (esFinal) {
      // Acumular texto de segmentos finalizados
      transcripcionAcumulada += (transcripcionAcumulada ? ' ' : '') + texto
      logger.llamada(callSid, `Transcripción parcial acumulada: "${transcripcionAcumulada}"`)

      if (esFraseFinal && transcripcionAcumulada) {
        // speech_final detectado: cancelar fallback y procesar inmediatamente
        if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null }
        const textoCompleto = transcripcionAcumulada.trim()
        transcripcionAcumulada = ''
        logger.llamada(callSid, `Frase detectada (speech_final): "${textoCompleto}"`)
        onTranscripcionFinal(textoCompleto)
      } else {
        // speech_final no llegó aún: iniciar/reiniciar timer de fallback (1.5s)
        if (fallbackTimer) clearTimeout(fallbackTimer)
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null
          if (transcripcionAcumulada.trim()) {
            const textoCompleto = transcripcionAcumulada.trim()
            transcripcionAcumulada = ''
            logger.llamada(callSid, `Frase detectada (fallback_timer): "${textoCompleto}"`)
            onTranscripcionFinal(textoCompleto)
          }
        }, 1500)
      }
    }
  })

  // Fin de expresión por silencio prolongado (utterance_end_ms)
  conexion.on(LiveTranscriptionEvents.UtteranceEnd, () => {
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null }
    if (transcripcionAcumulada.trim()) {
      const textoCompleto = transcripcionAcumulada.trim()
      transcripcionAcumulada = ''
      logger.llamada(callSid, `Frase detectada (utterance_end): "${textoCompleto}"`)
      onTranscripcionFinal(textoCompleto)
    }
  })

  // Error en la conexión de Deepgram
  conexion.on(LiveTranscriptionEvents.Error, (error) => {
    logger.error(`Error Deepgram [${callSid}]: ${error.message || JSON.stringify(error)}`)
    if (onError) onError(error)
  })

  // Conexión cerrada
  conexion.on(LiveTranscriptionEvents.Close, () => {
    logger.llamada(callSid, 'Conexión Deepgram cerrada')
  })

  // Método para descartar texto acumulado (ej: eco del bot)
  conexion.resetearAcumulador = () => {
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null }
    transcripcionAcumulada = ''
    logger.llamada(callSid, 'Acumulador Deepgram reseteado')
  }

  return conexion
}

/**
 * Envía un chunk de audio a Deepgram para transcripción.
 * El audio viene en base64 de Twilio y se convierte a Buffer.
 *
 * @param {Object} conexion - Conexión de Deepgram activa
 * @param {string} audioBase64 - Audio codificado en base64 (mulaw 8000hz)
 * @returns {boolean} true si el audio fue enviado, false si se descartó
 */
function enviarAudio(conexion, audioBase64) {
  try {
    if (!conexion) return false
    const state = conexion.getReadyState()
    if (state !== 1) return false
    const audioBuffer = Buffer.from(audioBase64, 'base64')
    conexion.send(audioBuffer)
    return true
  } catch (error) {
    // Ignorar errores de envío si la conexión ya fue cerrada
    return false
  }
}

/**
 * Cierra la conexión de Deepgram de forma limpia.
 * @param {Object} conexion - Conexión de Deepgram a cerrar
 */
function cerrarConexion(conexion) {
  try {
    if (conexion && conexion.getReadyState() === 1) {
      conexion.requestClose()
    }
  } catch (error) {
    // Ignorar errores al cerrar
  }
}

module.exports = {
  crearConexionDeepgram,
  enviarAudio,
  cerrarConexion,
}
