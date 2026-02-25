'use strict'

const logger = require('../utils/logger')
const { generarTwiMLStream, generarTwiMLError } = require('../services/twilio/twilio.service')
const { crearConexionDeepgram, enviarAudio, cerrarConexion: cerrarDeepgram } = require('../services/deepgram/deepgram.service')
const { generarRespuesta } = require('../services/openrouter/openrouter.service')
const { textToSpeechStream } = require('../services/elevenlabs/elevenlabs.service')
const {
  buscarOCrearCliente,
  obtenerSiguienteTurno,
  buscarConductorDisponible,
  crearServicio,
  guardarLlamada,
  crearNotificacion,
} = require('../services/supabase/supabase.service')
const { env } = require('../config/env')

// ─────────────────────────────────────────────────────────────
//  WEBHOOK LLAMADA ENTRANTE
// ─────────────────────────────────────────────────────────────

/**
 * POST /webhook/llamada-entrante
 * Twilio llama este endpoint cuando entra una llamada al número registrado.
 * Responde con TwiML que indica a Twilio abrir un stream WebSocket de audio.
 */
async function manejarLlamadaEntrante(request, reply) {
  const { CallSid, From, To } = request.body || {}

  logger.llamada(CallSid, `Nueva llamada | de: ${From} → a: ${To}`)

  try {
    // Construir la URL WebSocket usando el protocolo correcto según si es HTTPS o HTTP
    const esHttps = env.SERVER_URL.startsWith('https')
    const host = env.SERVER_URL.replace(/^https?:\/\//, '')
    const streamUrl = `${esHttps ? 'wss' : 'ws'}://${host}/webhook/stream`

    logger.llamada(CallSid, `Iniciando stream en: ${streamUrl}`)

    const twiml = generarTwiMLStream(streamUrl, From)

    reply.header('Content-Type', 'text/xml; charset=utf-8')
    return reply.send(twiml)
  } catch (error) {
    logger.error(`Error en manejarLlamadaEntrante [${CallSid}]: ${error.message}`)
    reply.header('Content-Type', 'text/xml; charset=utf-8')
    return reply.send(generarTwiMLError())
  }
}

// ─────────────────────────────────────────────────────────────
//  WEBSOCKET STREAM (núcleo del sistema)
// ─────────────────────────────────────────────────────────────

/**
 * GET /webhook/stream (WebSocket)
 * Twilio se conecta aquí después de recibir el TwiML con <Stream>.
 * Flujo: audio Twilio → Deepgram STT → Gemini LLM → ElevenLabs TTS → audio Twilio
 *
 * @param {import('@fastify/websocket').WebSocket} connection
 * @param {import('fastify').FastifyRequest} request
 */
async function manejarStream(connection, request) {
  /**
   * Estado de sesión de cada llamada (aislado por conexión WebSocket).
   * Cada llamada tiene su propio contexto independiente.
   */
  const sesion = {
    callSid: null,
    streamSid: null,
    telefonoLlamante: null,

    // Datos del cliente y servicio
    clienteId: null,
    servicioId: null,
    conductorAsignado: null,
    turnoAsignado: null,

    // Datos extraídos de la conversación
    origenExtractado: null,
    destinoExtractado: null,

    // Historial de mensajes para Gemini (mantiene contexto)
    historialConversacion: [],
    // Transcripción completa para guardar en BD
    transcripcionCompleta: [],

    // Control de flujo
    tiempoInicio: Date.now(),
    deepgramConexion: null,
    procesando: false,       // Evita respuestas simultáneas
    llamadaActiva: true,
    _finalizando: false,     // Flag para evitar doble finalización
    botHablando: false,      // True mientras el bot reproduce audio (silencia Deepgram)
    _botHablandoTimer: null, // Timer para reactivar Deepgram tras el audio del bot
    _audioPackets: 0,        // Contador de paquetes de audio (diagnóstico)
  }

  logger.info('Nueva conexión WebSocket de Twilio aceptada')

  // ── Recepción de mensajes Twilio ──────────────────────────
  connection.socket.on('message', async (rawData) => {
    let mensaje
    try {
      mensaje = JSON.parse(rawData)
    } catch {
      logger.warn('Mensaje WebSocket no es JSON válido, ignorando')
      return
    }

    try {
      switch (mensaje.event) {
        case 'connected':
          // WebSocket establecido, esperando evento 'start'
          logger.info('Twilio Media Stream: WebSocket conectado')
          break

        case 'start':
          await manejarInicio(sesion, mensaje, connection)
          break

        case 'media':
          // Reenviar audio del cliente a Deepgram para transcripción
          manejarMedia(sesion, mensaje)
          break

        case 'stop':
          // Llamada terminada (cliente colgó o llamada finalizada)
          logger.llamada(sesion.callSid, 'Evento stop recibido de Twilio')
          sesion.llamadaActiva = false
          await finalizarSesion(sesion)
          break

        case 'mark':
          // Marca de sincronización: audio del bot terminó de reproducirse
          logger.llamada(sesion.callSid, `Marca recibida: ${mensaje.mark?.name}`)
          if (mensaje.mark?.name === 'audio-completado') {
            // Esperar 400ms para que desaparezca el eco, luego aceptar transcripciones
            if (sesion._botHablandoTimer) clearTimeout(sesion._botHablandoTimer)
            sesion._botHablandoTimer = setTimeout(() => {
              sesion.botHablando = false
              sesion._botHablandoTimer = null
              // Descartar texto acumulado durante el habla del bot (eco)
              if (sesion.deepgramConexion?.resetearAcumulador) {
                sesion.deepgramConexion.resetearAcumulador()
              }
              logger.llamada(sesion.callSid, 'Escuchando al cliente...')
            }, 400)
          }
          break

        default:
          logger.debug(`Evento WebSocket desconocido: ${mensaje.event}`)
      }
    } catch (error) {
      logger.error(`Error procesando evento '${mensaje.event}' [${sesion.callSid}]: ${error.message}`, {
        stack: error.stack,
      })
    }
  })

  // ── Cierre del WebSocket ──────────────────────────────────
  connection.socket.on('close', async () => {
    logger.llamada(sesion.callSid || 'unknown', 'WebSocket cerrado')
    if (!sesion._finalizando) {
      await finalizarSesion(sesion)
    }
  })

  // ── Error del WebSocket ───────────────────────────────────
  connection.socket.on('error', (error) => {
    logger.error(`Error WebSocket [${sesion.callSid}]: ${error.message}`)
  })
}

// ─────────────────────────────────────────────────────────────
//  MANEJADORES DE EVENTOS DEL STREAM
// ─────────────────────────────────────────────────────────────

/**
 * Procesa el evento 'start' de Twilio.
 * Extrae los metadatos de la llamada, conecta Deepgram y envía el saludo inicial.
 */
async function manejarInicio(sesion, mensaje, connection) {
  const { streamSid, callSid, customParameters } = mensaje.start

  sesion.streamSid = streamSid
  sesion.callSid = callSid
  // El teléfono llamante viene del parámetro personalizado que pasamos en el TwiML
  sesion.telefonoLlamante = customParameters?.from || 'desconocido'

  logger.llamada(callSid, `Stream iniciado | streamSid: ${streamSid} | tel: ${sesion.telefonoLlamante}`)

  // Conectar a Deepgram para transcripción en tiempo real
  sesion.deepgramConexion = crearConexionDeepgram(
    callSid,
    // Callback: frase del cliente detectada → procesar con IA
    async (texto) => {
      await procesarTranscripcion(sesion, texto, connection)
    },
    // Callback: error en Deepgram
    (error) => {
      logger.error(`Error crítico Deepgram [${callSid}]: ${error.message}`)
    }
  )

  // Buscar o crear cliente en Supabase de forma asíncrona (no bloquea el saludo)
  if (sesion.telefonoLlamante !== 'desconocido') {
    buscarOCrearCliente(sesion.telefonoLlamante)
      .then((cliente) => {
        sesion.clienteId = cliente.id
        logger.llamada(callSid, `Cliente: ${cliente.id} | nuevo: ${cliente.es_nuevo}`)
      })
      .catch((error) => {
        logger.error(`Error al identificar cliente [${callSid}]: ${error.message}`)
      })
  }

  // Enviar saludo inicial con un pequeño delay para que el stream esté listo
  setTimeout(async () => {
    if (sesion.llamadaActiva) {
      await enviarSaludoInicial(sesion, connection)
    }
  }, 800)
}

/**
 * Procesa el evento 'media' de Twilio.
 * SIEMPRE envía audio a Deepgram para mantener la conexión activa.
 * Las transcripciones durante el habla del bot son descartadas en procesarTranscripcion.
 */
function manejarMedia(sesion, mensaje) {
  if (!sesion.llamadaActiva || !sesion.deepgramConexion) return

  const audioPayload = mensaje.media?.payload
  if (!audioPayload) return

  sesion._audioPackets++
  const enviado = enviarAudio(sesion.deepgramConexion, audioPayload)

  // Cada 200 paquetes: confirmar que Deepgram está recibiendo audio real
  if (sesion._audioPackets % 200 === 0) {
    const state = sesion.deepgramConexion.getReadyState?.() ?? -1
    logger.warn(`[DIAG] Paquetes Twilio: ${sesion._audioPackets} | Deepgram state: ${state} | último envío OK: ${enviado}`)
  }
}

// ─────────────────────────────────────────────────────────────
//  FLUJO DE CONVERSACIÓN
// ─────────────────────────────────────────────────────────────

/**
 * Genera y envía el saludo inicial al cliente cuando comienza la llamada.
 * Gemini recibirá un mensaje de sistema indicando que acaba de conectar.
 */
async function enviarSaludoInicial(sesion, connection) {
  try {
    logger.llamada(sesion.callSid, 'Generando saludo inicial...')

    // Mensaje ficticio de inicio para que Gemini genere el saludo
    const mensajeInicio = { role: 'user', content: '[INICIO_LLAMADA: el cliente acaba de conectar, saluda y pregunta por origen y destino]' }
    sesion.historialConversacion.push(mensajeInicio)

    const respuesta = await generarRespuesta(sesion.historialConversacion)

    // Agregar respuesta de la IA al historial
    sesion.historialConversacion.push({ role: 'assistant', content: respuesta.texto })
    sesion.transcripcionCompleta.push(`Operador: ${respuesta.texto}`)

    // Actualizar datos si Gemini ya detectó algo (poco probable en el saludo)
    actualizarDatosExtraidos(sesion, respuesta)

    logger.llamada(sesion.callSid, `Saludo: "${respuesta.texto}"`)

    await enviarAudioATwilio(sesion, respuesta.texto, connection)
  } catch (error) {
    logger.error(`Error enviando saludo inicial [${sesion.callSid}]: ${error.message}`)
    // Intentar con mensaje de fallback directo
    await enviarAudioATwilio(sesion, 'Buenas, servicio de mototaxis. En que le puedo ayudar hoy?', connection)
      .catch(() => {})
  }
}

/**
 * Procesa la transcripción de una frase del cliente.
 * Es el núcleo de la lógica de conversación: transcripción → Gemini → ElevenLabs → Twilio.
 *
 * @param {Object} sesion - Estado de la sesión actual
 * @param {string} texto - Texto transcrito por Deepgram
 * @param {Object} connection - Conexión WebSocket con Twilio
 */
async function procesarTranscripcion(sesion, texto, connection) {
  // Ignorar si el bot está hablando (eco del bot captado por el micrófono)
  if (sesion.botHablando) {
    logger.llamada(sesion.callSid, `Transcripción ignorada (bot hablando, eco): "${texto}"`)
    return
  }

  // Protección: no procesar si la llamada terminó o ya hay una respuesta en curso
  if (!sesion.llamadaActiva || sesion.procesando) {
    logger.llamada(sesion.callSid, `Transcripción descartada (procesando: ${sesion.procesando}, activa: ${sesion.llamadaActiva})`)
    return
  }

  sesion.procesando = true
  sesion.transcripcionCompleta.push(`Cliente: ${texto}`)
  logger.llamada(sesion.callSid, `Procesando: "${texto}"`)

  try {
    // Agregar mensaje del cliente al historial de conversación
    sesion.historialConversacion.push({ role: 'user', content: texto })

    // Preparar contexto para Gemini (turno ya conocido de un intercambio anterior)
    let contexto = {}
    if (sesion.turnoAsignado) {
      contexto = {
        turnoAsignado: sesion.turnoAsignado,
        conductorDisponible: sesion.conductorAsignado !== null,
      }
    }

    // Primera llamada a Gemini: extrae origen/destino o responde con contexto ya existente
    let respuesta = await generarRespuesta(sesion.historialConversacion, contexto)

    // Actualizar datos extraídos (origen, destino, turno, finalizar)
    actualizarDatosExtraidos(sesion, respuesta)

    // Si Gemini acaba de extraer origen+destino por primera vez, consultar la BD
    // de inmediato y regenerar la respuesta con el número de turno real.
    // Esto evita que Gemini invente el número o que requiera un segundo mensaje del cliente.
    if (sesion.origenExtractado && sesion.destinoExtractado && !sesion.turnoAsignado) {
      logger.llamada(sesion.callSid, 'Origen y destino extraídos, consultando turno y conductor...')

      const [turno, conductor] = await Promise.all([
        obtenerSiguienteTurno(),
        buscarConductorDisponible(),
      ])

      sesion.turnoAsignado = turno
      sesion.conductorAsignado = conductor
      logger.llamada(sesion.callSid, `Turno #${turno} | Conductor: ${conductor?.nombre_completo || 'ninguno'}`)

      // Regenerar la respuesta con el turno real (la primera respuesta no se guarda)
      const contextoConTurno = {
        turnoAsignado: turno,
        conductorDisponible: conductor !== null,
      }
      respuesta = await generarRespuesta(sesion.historialConversacion, contextoConTurno)
      actualizarDatosExtraidos(sesion, respuesta)
    }

    // Agregar la respuesta final al historial (una sola vez, con o sin turno)
    sesion.historialConversacion.push({ role: 'assistant', content: respuesta.texto })
    sesion.transcripcionCompleta.push(`Operador: ${respuesta.texto}`)

    // Crear el servicio en BD cuando ya tenemos todos los datos y aún no se ha creado
    if (
      sesion.origenExtractado &&
      sesion.destinoExtractado &&
      sesion.clienteId &&
      sesion.turnoAsignado &&
      !sesion.servicioId
    ) {
      // No esperar: crear en segundo plano para no aumentar la latencia
      crearServicioEnBD(sesion).catch((error) => {
        logger.error(`Error creando servicio en BD [${sesion.callSid}]: ${error.message}`)
      })
    }

    // Enviar la respuesta de audio al cliente
    if (respuesta.texto) {
      await enviarAudioATwilio(sesion, respuesta.texto, connection)
    }

    // Si Gemini indica que la conversación terminó, programar el cierre
    if (respuesta.finalizar) {
      logger.llamada(sesion.callSid, 'IA indica fin de conversación')
      sesion.llamadaActiva = false

      // Esperar que el audio termine de reproducirse antes de finalizar
      setTimeout(async () => {
        await finalizarSesion(sesion)
      }, 4000)
    }
  } catch (error) {
    logger.error(`Error procesando transcripción [${sesion.callSid}]: ${error.message}`, {
      stack: error.stack,
    })
    // Respuesta de error amigable para el cliente
    await enviarAudioATwilio(
      sesion,
      'Disculpe, tuve un inconveniente. Podria repetir por favor?',
      connection
    ).catch(() => {})
  } finally {
    sesion.procesando = false
  }
}

// ─────────────────────────────────────────────────────────────
//  UTILIDADES DE SESIÓN
// ─────────────────────────────────────────────────────────────

/**
 * Actualiza los datos extraídos de la conversación en el estado de sesión.
 * Solo actualiza si el valor nuevo no es null y el campo aún no se ha rellenado.
 */
function actualizarDatosExtraidos(sesion, respuesta) {
  if (respuesta.origen && !sesion.origenExtractado) {
    sesion.origenExtractado = respuesta.origen
    logger.llamada(sesion.callSid, `Origen capturado: "${respuesta.origen}"`)
  }
  if (respuesta.destino && !sesion.destinoExtractado) {
    sesion.destinoExtractado = respuesta.destino
    logger.llamada(sesion.callSid, `Destino capturado: "${respuesta.destino}"`)
  }
  if (respuesta.turno && !sesion.turnoAsignado) {
    sesion.turnoAsignado = respuesta.turno
  }
}

/**
 * Crea el registro de servicio en Supabase y notifica al conductor.
 */
async function crearServicioEnBD(sesion) {
  const servicio = await crearServicio({
    clienteId: sesion.clienteId,
    conductorId: sesion.conductorAsignado?.id || null,
    origen: sesion.origenExtractado,
    destino: sesion.destinoExtractado,
    numeroTurno: sesion.turnoAsignado,
  })

  sesion.servicioId = servicio.id
  logger.llamada(sesion.callSid, `Servicio en BD: id=${servicio.id} | turno #${servicio.numero_turno}`)

  // Notificar al conductor si fue asignado
  if (sesion.conductorAsignado) {
    await crearNotificacion({
      servicioId: servicio.id,
      conductorId: sesion.conductorAsignado.id,
      tipo: 'nuevo_servicio',
      mensaje: `Nuevo servicio turno #${sesion.turnoAsignado}. Recoge en: ${sesion.origenExtractado}. Destino: ${sesion.destinoExtractado}. Tel cliente: ${sesion.telefonoLlamante}`,
    })
  }
}

/**
 * Convierte texto a audio con ElevenLabs y lo envía en streaming a Twilio.
 * Primero limpia el buffer de audio de Twilio para interrumpir cualquier audio anterior.
 *
 * @param {Object} sesion - Estado de la sesión
 * @param {string} texto - Texto a sintetizar
 * @param {Object} connection - Conexión WebSocket con Twilio
 */
async function enviarAudioATwilio(sesion, texto, connection) {
  if (!sesion.llamadaActiva || !sesion.streamSid) return
  if (connection.socket.readyState !== 1) return // 1 = OPEN

  try {
    // Silenciar Deepgram: el bot va a hablar, no procesar eco
    if (sesion._botHablandoTimer) { clearTimeout(sesion._botHablandoTimer); sesion._botHablandoTimer = null }
    sesion.botHablando = true

    // Limpiar audio en cola de Twilio (interrumpir si había algo reproduciéndose)
    connection.socket.send(JSON.stringify({
      event: 'clear',
      streamSid: sesion.streamSid,
    }))

    // Generar audio con ElevenLabs y enviarlo en streaming
    await textToSpeechStream(
      texto,
      // Por cada chunk de audio: enviar a Twilio inmediatamente
      (chunkBase64) => {
        if (!sesion.llamadaActiva || connection.socket.readyState !== 1) return

        connection.socket.send(JSON.stringify({
          event: 'media',
          streamSid: sesion.streamSid,
          media: { payload: chunkBase64 },
        }))
      },
      // Al terminar el audio: enviar marca de sincronización
      () => {
        if (!sesion.llamadaActiva || connection.socket.readyState !== 1) return

        connection.socket.send(JSON.stringify({
          event: 'mark',
          streamSid: sesion.streamSid,
          mark: { name: 'audio-completado' },
        }))
      }
    )
  } catch (error) {
    logger.error(`Error enviando audio a Twilio [${sesion.callSid}]: ${error.message}`)
  }
}

/**
 * Finaliza la sesión de llamada:
 * 1. Cierra la conexión con Deepgram
 * 2. Guarda el registro de la llamada en Supabase con transcripción completa
 */
async function finalizarSesion(sesion) {
  // Protección contra doble ejecución
  if (sesion._finalizando) return
  sesion._finalizando = true

  logger.llamada(sesion.callSid, 'Finalizando sesión...')

  // Cancelar timer pendiente de reactivación de Deepgram
  if (sesion._botHablandoTimer) { clearTimeout(sesion._botHablandoTimer); sesion._botHablandoTimer = null }

  // Cerrar conexión con Deepgram
  if (sesion.deepgramConexion) {
    cerrarDeepgram(sesion.deepgramConexion)
    sesion.deepgramConexion = null
  }

  // Calcular duración total de la llamada
  const duracionSegundos = Math.floor((Date.now() - sesion.tiempoInicio) / 1000)

  // Guardar registro de llamada en Supabase
  if (sesion.callSid) {
    const transcripcionTexto = sesion.transcripcionCompleta.length > 0
      ? sesion.transcripcionCompleta.join('\n')
      : null

    await guardarLlamada({
      twilioSid: sesion.callSid,
      telefonoLlamante: sesion.telefonoLlamante,
      duracionSegundos,
      transcripcion: transcripcionTexto,
      servicioId: sesion.servicioId,
      estado: 1, // 1 = completada
    })
  }

  logger.llamada(
    sesion.callSid,
    `Sesión finalizada | duración: ${duracionSegundos}s | servicio: ${sesion.servicioId || 'no creado'} | origen: ${sesion.origenExtractado || 'no capturado'}`
  )
}

module.exports = {
  manejarLlamadaEntrante,
  manejarStream,
}
