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
 * @param {Function} [onPrimerInterim] - Callback() al recibir el primer interim de cada turno (para ACK inmediato)
 * @returns {Object} Conexión de Deepgram lista para recibir audio
 */
function crearConexionDeepgram(callSid, onTranscripcionFinal, onError, onPrimerInterim) {
  const conexion = deepgramClient.listen.live({
    model: 'nova-3',           // Modelo más reciente de Deepgram, mejor soporte español y VAD
    language: 'es',            // Español (incluye variantes latinoamericanas)
    encoding: 'mulaw',         // Formato de audio que envía Twilio
    sample_rate: 8000,         // Frecuencia de muestreo de Twilio
    channels: 1,               // Mono
    smart_format: true,        // Formatea números, fechas, moneda automáticamente
    interim_results: true,     // Resultados parciales para acumulación
    utterance_end_ms: 1500,    // Silencio para UtteranceEnd — reducido para respuesta más rápida
    vad_events: true,          // Eventos de detección de actividad de voz
    endpointing: 150,          // Silencio para speech_final — más agresivo, detecta pausas naturales del habla
  })

  // Texto acumulado de segmentos is_final (más confiable que interim)
  let transcripcionAcumulada = ''
  // Último texto interim recibido (respaldo si no hay is_final aún)
  let ultimoInterim = ''
  // Timer de respaldo: se reinicia solo en is_final. Dispara 1500ms después del último is_final.
  let fallbackTimer = null
  // Timer post-ACK: arranca cuando se envía el ACK (primer interim). Se reinicia en cada nuevo
  // interim. Si el usuario para de hablar 2000ms sin que llegue is_final, procesa ultimoInterim.
  // Evita que la llamada quede muda mientras Deepgram acumula 20s de audio sin enviar is_final.
  let postACKTimer = null
  // Controla que onPrimerInterim se dispare solo una vez por turno
  let primerInterimEnviado = false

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
      // Segmento is_final: acumular y limpiar interim (is_final > interim)
      transcripcionAcumulada += (transcripcionAcumulada ? ' ' : '') + texto
      ultimoInterim = ''
      logger.llamada(callSid, `Acumulado (is_final): "${transcripcionAcumulada}"`)

      if (esFraseFinal) {
        // speech_final: señal definitiva — procesar de inmediato, cancelar todos los timers.
        if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null }
        if (postACKTimer) { clearTimeout(postACKTimer); postACKTimer = null }
        const textoCompleto = transcripcionAcumulada.trim()
        transcripcionAcumulada = ''
        logger.llamada(callSid, `Frase detectada (speech_final): "${textoCompleto}"`)
        onTranscripcionFinal(textoCompleto)
        return
      }

      // Timer de respaldo: solo se activa/reinicia tras is_final confirmado (nunca en interim).
      // Solo procesa texto is_final acumulado — nunca interim.
      // Si solo hay interim sin is_final, UtteranceEnd es el único disparador.
      if (fallbackTimer) clearTimeout(fallbackTimer)
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null
        const textoCompleto = transcripcionAcumulada.trim()
        if (textoCompleto) {
          transcripcionAcumulada = ''
          ultimoInterim = ''
          logger.llamada(callSid, `Frase detectada (fallback 1500ms): "${textoCompleto}"`)
          onTranscripcionFinal(textoCompleto)
        }
      }, 1500)
    } else {
      // Interim: usuario hablando — guardar por si no llega is_final.
      // NO se reinicia el fallbackTimer aquí: evita procesar texto parcial no confirmado.
      ultimoInterim = texto
      // Primer interim del turno: notificar para enviar ACK inmediato al usuario
      if (!primerInterimEnviado && onPrimerInterim) {
        primerInterimEnviado = true
        onPrimerInterim()
      }
      // Post-ACK timer: se reinicia en cada interim tras el primer ACK.
      // Captura el mejor texto disponible en el momento que arranca y lo envía si el usuario
      // para de hablar 2000ms sin que llegue is_final.
      // Caso real: usuario dice "para la galería" (interims, sin is_final aún) y luego "Aló Aló"
      // esperando respuesta — cada "Aló" reinicia el contador de silencio de Deepgram, pero aquí
      // el timer simplemente espera a que pare de hablar.
      if (primerInterimEnviado) {
        if (postACKTimer) clearTimeout(postACKTimer)
        postACKTimer = setTimeout(() => {
          postACKTimer = null
          // Si ya hay is_final acumulado, el fallbackTimer lo manejará — no interferir
          if (transcripcionAcumulada.trim()) return
          const textoInterim = ultimoInterim.trim()
          if (textoInterim) {
            ultimoInterim = ''
            logger.llamada(callSid, `Frase detectada (post-ACK 2000ms): "${textoInterim}"`)
            onTranscripcionFinal(textoInterim)
          }
        }, 2000)
      }
    }
  })

  // UtteranceEnd: silencio prolongado confirmado por Deepgram (1500ms).
  // Cancela todos los timers y procesa inmediatamente.
  conexion.on(LiveTranscriptionEvents.UtteranceEnd, () => {
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null }
    if (postACKTimer) { clearTimeout(postACKTimer); postACKTimer = null }
    const textoFinal = transcripcionAcumulada.trim() || ultimoInterim.trim()
    logger.warn(`[DG] UtteranceEnd recibido | texto: "${textoFinal.substring(0, 60)}"`)
    if (textoFinal) {
      transcripcionAcumulada = ''
      ultimoInterim = ''
      logger.llamada(callSid, `Frase detectada (utterance_end): "${textoFinal}"`)
      onTranscripcionFinal(textoFinal)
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
    if (postACKTimer) { clearTimeout(postACKTimer); postACKTimer = null }
    transcripcionAcumulada = ''
    ultimoInterim = ''
    primerInterimEnviado = false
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
