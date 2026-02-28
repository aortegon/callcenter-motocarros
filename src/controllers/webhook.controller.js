'use strict'

const logger = require('../utils/logger')
const { generarTwiMLStream, generarTwiMLError } = require('../services/twilio/twilio.service')
const { crearConexionDeepgram, enviarAudio, cerrarConexion: cerrarDeepgram } = require('../services/deepgram/deepgram.service')
const { generarRespuesta } = require('../services/openrouter/openrouter.service')
const { textToSpeechStream, getACKAudioChunks } = require('../services/elevenlabs/elevenlabs.service')
const {
  buscarOCrearCliente,
  crearServicio,
  guardarLlamada,
  actualizarNombreCliente,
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
    clienteNombre: null,       // Nombre del cliente (si está registrado o lo proporciona)
    esNuevoCliente: false,     // true si es la primera llamada
    _promesaCliente: null,     // Promise de buscarOCrearCliente (para await en saludo)
    servicioId: null,
    servicioRegistrado: false, // true cuando el servicio ya fue creado en BD
    cerrarTrasAudio: false,    // true cuando hay que colgar al terminar el audio de despedida

    // Datos extraídos de la conversación
    origenExtractado: null,
    origenConfirmado: false,   // true cuando el cliente confirmó explícitamente el lugar de recogida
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
    botHablando: false,        // True mientras el bot reproduce audio (silencia Deepgram)
    _botHablandoTimer: null,   // Timer para reactivar Deepgram tras el audio del bot
    _ackInterimEnviado: false, // True si ya se envió ACK al detectar el primer interim del turno
    _audioPackets: 0,          // Contador de paquetes de audio (diagnóstico)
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
          // Marca de sincronización: audio del bot terminó de reproducirse en Twilio
          logger.llamada(sesion.callSid, `Marca recibida: ${mensaje.mark?.name}`)
          if (mensaje.mark?.name === 'audio-completado') {
            if (sesion._botHablandoTimer) clearTimeout(sesion._botHablandoTimer)

            if (sesion.cerrarTrasAudio) {
              // El audio de despedida terminó de reproducirse — ahora sí cerramos.
              // Esperamos 500ms extra para que el parlante del teléfono termine.
              sesion._botHablandoTimer = setTimeout(async () => {
                sesion._botHablandoTimer = null
                logger.llamada(sesion.callSid, 'Audio de despedida completado — colgando')
                await finalizarSesion(sesion)
                try {
                  if (connection.socket.readyState === 1) {
                    connection.socket.close()
                  }
                } catch {
                  // El cliente ya colgó primero
                }
              }, 500)
            } else {
              // Audio normal: reactivar Deepgram después de 800ms (eco del altavoz)
              sesion._botHablandoTimer = setTimeout(() => {
                sesion.botHablando = false
                sesion._botHablandoTimer = null
                sesion._ackInterimEnviado = false
                if (sesion.deepgramConexion?.resetearAcumulador) {
                  sesion.deepgramConexion.resetearAcumulador()
                }
                logger.llamada(sesion.callSid, 'Escuchando al cliente...')
              }, 800)
            }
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
    },
    // Callback: primer interim del turno → ACK inmediato sin esperar is_final
    () => {
      if (!sesion.procesando && !sesion.botHablando && !sesion._ackInterimEnviado) {
        sesion._ackInterimEnviado = true
        enviarACKInterim(sesion, connection)
      }
    }
  )

  // Buscar o crear cliente en Supabase. Guardamos la promesa para que
  // enviarSaludoInicial pueda esperarla y personalizar el saludo con el nombre.
  if (sesion.telefonoLlamante !== 'desconocido') {
    sesion._promesaCliente = buscarOCrearCliente(sesion.telefonoLlamante)
      .then((cliente) => {
        sesion.clienteId = cliente.id
        sesion.clienteNombre = cliente.nombre || null
        sesion.esNuevoCliente = cliente.es_nuevo
        logger.llamada(callSid, `Cliente: ${cliente.id} | nuevo: ${cliente.es_nuevo} | nombre: ${cliente.nombre || 'sin nombre'}`)
        return cliente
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
 * Retorna el saludo horario correcto según la hora actual en Bogotá (UTC-5, sin horario de verano).
 * @returns {'buenos días'|'buenas tardes'|'buenas noches'}
 */
function obtenerSaludoHorario() {
  const horaBogota = new Date(Date.now() - 5 * 60 * 60 * 1000).getUTCHours()
  if (horaBogota >= 6 && horaBogota < 12) return 'buenos días'
  if (horaBogota >= 12 && horaBogota < 19) return 'buenas tardes'
  return 'buenas noches'
}

/**
 * Genera y envía el saludo inicial al cliente cuando comienza la llamada.
 * El texto del saludo se construye en código (formato fijo) para garantizar
 * consistencia — Gemini no participa en esta parte.
 */
async function enviarSaludoInicial(sesion, connection) {
  try {
    logger.llamada(sesion.callSid, 'Enviando saludo inicial...')

    // Esperar datos del cliente con un máximo de 1500ms.
    // El lookup de BD suele completarse en <200ms, así que casi siempre llega a tiempo.
    if (sesion._promesaCliente) {
      await Promise.race([
        sesion._promesaCliente,
        new Promise((r) => setTimeout(r, 1500)),
      ])
    }

    const saludo = obtenerSaludoHorario()

    // Construir saludo estandarizado según si conocemos el nombre o no
    const textoSaludo = sesion.clienteNombre
      ? `Hola ${sesion.clienteNombre}, ${saludo}. En que lugar lo recogemos?`
      : `Hola, ${saludo}. Servicio de motocarros. Me regala su nombre, por favor?`

    // Agregar al historial para que Gemini tenga contexto en los turnos siguientes
    sesion.historialConversacion.push({ role: 'user', content: '[INICIO_LLAMADA: el cliente acaba de conectar]' })
    sesion.historialConversacion.push({ role: 'assistant', content: textoSaludo })
    sesion.transcripcionCompleta.push(`Operador: ${textoSaludo}`)

    logger.llamada(sesion.callSid, `Saludo: "${textoSaludo}"`)

    await enviarAudioATwilio(sesion, textoSaludo, connection)
  } catch (error) {
    logger.error(`Error enviando saludo inicial [${sesion.callSid}]: ${error.message}`)
    await enviarAudioATwilio(sesion, 'Hola, buenas. Servicio de motocarros, en que le puedo ayudar?', connection)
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

  // ACK: si ya se envió al detectar el primer interim, no repetirlo.
  // Si no se envió (is_final llegó muy rápido sin interim previo), enviarlo ahora.
  if (sesion._ackInterimEnviado) {
    // ACK ya está en el buffer de Twilio — solo activar botHablando para suprimir eco
    sesion._ackInterimEnviado = false
    if (sesion._botHablandoTimer) { clearTimeout(sesion._botHablandoTimer); sesion._botHablandoTimer = null }
    sesion.botHablando = true
  } else {
    enviarACKDesdeCache(sesion, connection)
  }

  try {
    // Agregar mensaje del cliente al historial de conversación
    sesion.historialConversacion.push({ role: 'user', content: texto })

    // Preparar contexto para Gemini
    const contexto = {
      clienteNombre: sesion.clienteNombre,
      esNuevoCliente: sesion.esNuevoCliente,
    }

    // Llamada a Gemini: extrae nombre/origen/destino y genera respuesta conversacional
    let respuesta = await generarRespuesta(sesion.historialConversacion, contexto)

    // Actualizar datos extraídos (nombre, origen, destino)
    const origenAntes = sesion.origenExtractado
    actualizarDatosExtraidos(sesion, respuesta)

    // Safety net: si Gemini no detectó la confirmación (ej: "sí, correcto, Aló, Aló" confunde al modelo),
    // verificar por keywords en el texto del cliente.
    // Solo aplica si el origen no cambió en este turno (eso sería una corrección, no confirmación).
    const origenNoEsCambio = !(origenAntes && sesion.origenExtractado && origenAntes !== sesion.origenExtractado)
    // origenAntes garantiza que ya había un origen antes de este turno (no es la primera captura)
    if (!sesion.origenConfirmado && origenAntes && sesion.origenExtractado && !sesion.servicioRegistrado && origenNoEsCambio) {
      const KEYWORDS_CONFIRMACION = /\b(s[íi]|correcto|listo|dale|claro|ok)\b/i
      if (KEYWORDS_CONFIRMACION.test(texto)) {
        sesion.origenConfirmado = true
        logger.llamada(sesion.callSid, `Origen confirmado (safety net keyword): "${sesion.origenExtractado}"`)
      }
    }

    // Ignorar siempre el 'finalizar' que Gemini devuelve en su JSON.
    // La llamada SOLO termina cuando el CÓDIGO confirma el servicio (origen capturado).
    // Esto evita que Gemini cierre la llamada prematuramente por confusión de contexto.
    respuesta.finalizar = false

    // Registrar el servicio SOLO cuando el cliente haya confirmado explícitamente el origen.
    // Esto permite que el cliente corrija el lugar antes de que quede registrado.
    if (sesion.origenExtractado && sesion.origenConfirmado && !sesion.servicioRegistrado) {
      sesion.servicioRegistrado = true

      const saludo = sesion.clienteNombre ? `${sesion.clienteNombre}, ` : ''
      respuesta = {
        texto: `Listo ${saludo}su servicio quedo registrado. Estaremos enviando un motocarro en la mayor brevedad posible. Muchas gracias.`,
        origen: sesion.origenExtractado,
        destino: sesion.destinoExtractado,
        finalizar: true,
      }
      logger.llamada(sesion.callSid, `Confirmación generada en código: "${respuesta.texto}"`)
    }

    // Agregar la respuesta final al historial (una sola vez, con o sin turno)
    sesion.historialConversacion.push({ role: 'assistant', content: respuesta.texto })
    sesion.transcripcionCompleta.push(`Operador: ${respuesta.texto}`)

    // Crear el servicio en BD (destino puede ser null, no es obligatorio)
    if (
      sesion.origenExtractado &&
      sesion.clienteId &&
      sesion.servicioRegistrado &&
      !sesion.servicioId
    ) {
      // No esperar: crear en segundo plano para no aumentar la latencia
      crearServicioEnBD(sesion).catch((error) => {
        logger.error(`Error creando servicio en BD [${sesion.callSid}]: ${error.message}`)
      })
    }

    // Enviar la respuesta real sin 'clear': los chunks se encolan en Twilio
    // después de los del ACK, que ya están en el buffer desde el inicio.
    // El usuario oye: ACK ("Un momento...") → respuesta real, en secuencia.
    if (respuesta.texto) {
      await enviarAudioATwilio(sesion, respuesta.texto, connection, 'audio-completado', null, true)
    }

    // Si la conversación terminó, señalizar para colgar cuando el audio de despedida
    // termine de reproducirse en Twilio (evento mark 'audio-completado').
    // El cierre lo maneja el mark handler para garantizar que el audio se oiga completo.
    if (respuesta.finalizar) {
      logger.llamada(sesion.callSid, 'Conversación finalizada — esperando fin de audio para colgar')
      sesion.llamadaActiva = false
      sesion.cerrarTrasAudio = true

      // Seguridad: si el mark nunca llega (llamada caída, etc.), cerrar a los 15s
      setTimeout(async () => {
        if (!sesion._finalizando) {
          logger.llamada(sesion.callSid, 'Timeout de seguridad — colgando')
          await finalizarSesion(sesion)
          try {
            if (connection.socket.readyState === 1) connection.socket.close()
          } catch {}
        }
      }, 15000)
    }
  } catch (error) {
    logger.error(`Error procesando transcripción [${sesion.callSid}]: ${error.message}`, {
      stack: error.stack,
    })
    // El error viene después del ACK, enviamos la respuesta de error sin 'clear'
    // para que suene después del ACK si aún está en reproducción.
    await enviarAudioATwilio(
      sesion,
      'Disculpe, tuve un inconveniente. Podria repetir por favor?',
      connection,
      'audio-completado',
      null,
      true
    ).catch(() => {})
  } finally {
    sesion.procesando = false
  }
}

// ─────────────────────────────────────────────────────────────
//  UTILIDADES DE SESIÓN
// ─────────────────────────────────────────────────────────────

/**
 * Palabras con las que NO puede terminar un origen válido.
 * Si el texto extraído termina con alguna de estas, es una frase incompleta
 * o una pregunta — no una ubicación real.
 */
const PALABRAS_FRASE_INCOMPLETA = new Set([
  'donde', 'adonde', 'dónde',
  'que', 'qué', 'cual', 'cuál', 'cuales', 'cuáles',
  'para', 'hacia', 'hasta',
  'con', 'sin', 'de', 'del', 'en', 'al', 'a',
  'y', 'o', 'pero', 'sino',
  'como', 'cómo', 'cuando', 'cuándo',
  'si', 'porque', 'porqué',
])

/**
 * Valida que el texto extraído por Gemini sea un origen geográfico plausible.
 * Rechaza frases incompletas, preguntas y textos demasiado cortos.
 *
 * @param {string} texto - Texto candidato a origen
 * @returns {boolean} true si parece una ubicación válida
 */
function esOrigenValido(texto) {
  if (!texto || texto.trim().length < 4) return false

  const palabras = texto.trim().toLowerCase().split(/\s+/)
  const ultimaPalabra = palabras[palabras.length - 1].replace(/[?.,!;:]$/, '')

  if (PALABRAS_FRASE_INCOMPLETA.has(ultimaPalabra)) return false

  return true
}

/**
 * Actualiza los datos extraídos de la conversación en el estado de sesión.
 * - El origen se puede ACTUALIZAR (corrección) mientras el servicio no esté registrado.
 * - Si el origen cambia, se resetea origenConfirmado para pedir confirmación del nuevo lugar.
 * - confirmarOrigen solo se acepta si ya hay un origenExtractado válido.
 */
function actualizarDatosExtraidos(sesion, respuesta) {
  if (respuesta.nombre && !sesion.clienteNombre) {
    sesion.clienteNombre = respuesta.nombre
    logger.llamada(sesion.callSid, `Nombre capturado: "${respuesta.nombre}"`)
    // Persistir en BD en segundo plano (no bloquear el flujo)
    if (sesion.clienteId) {
      actualizarNombreCliente(sesion.clienteId, respuesta.nombre).catch(() => {})
    }
  }

  // Origen: aceptar mientras el servicio no esté registrado (permite correcciones)
  let origenCambioEnEsteTurno = false
  if (respuesta.origen && !sesion.servicioRegistrado) {
    if (esOrigenValido(respuesta.origen)) {
      if (sesion.origenExtractado && sesion.origenExtractado !== respuesta.origen) {
        // El cliente corrigió el lugar — resetear confirmación
        logger.llamada(sesion.callSid, `Origen CORREGIDO: "${sesion.origenExtractado}" → "${respuesta.origen}"`)
        sesion.origenConfirmado = false
        origenCambioEnEsteTurno = true
      } else if (!sesion.origenExtractado) {
        logger.llamada(sesion.callSid, `Origen capturado: "${respuesta.origen}"`)
      }
      sesion.origenExtractado = respuesta.origen
    } else {
      logger.warn(`[VALIDACION] Origen rechazado (frase incompleta o inválida): "${respuesta.origen}"`)
    }
  }

  // Confirmación del origen: no se acepta si el origen cambió en este mismo turno
  // (evita confirmar automáticamente un lugar recién corregido)
  if (respuesta.confirmarOrigen && sesion.origenExtractado && !sesion.origenConfirmado && !origenCambioEnEsteTurno) {
    sesion.origenConfirmado = true
    logger.llamada(sesion.callSid, `Origen confirmado por el cliente: "${sesion.origenExtractado}"`)
  }

  if (respuesta.destino && !sesion.destinoExtractado) {
    sesion.destinoExtractado = respuesta.destino
    logger.llamada(sesion.callSid, `Destino capturado: "${respuesta.destino}"`)
  }
}

/**
 * Crea el registro de servicio en Supabase.
 * El conductor NO se asigna automáticamente — lo aceptará desde la app móvil.
 */
async function crearServicioEnBD(sesion) {
  const servicio = await crearServicio({
    clienteId: sesion.clienteId,
    conductorId: null, // Los conductores aceptan el servicio desde la app
    origen: sesion.origenExtractado,
    destino: sesion.destinoExtractado || null,
    // numeroTurno omitido — el trigger del DB lo asigna automáticamente
  })

  sesion.servicioId = servicio.id
  logger.llamada(sesion.callSid, `Servicio en BD: id=${servicio.id} | turno #${servicio.numero_turno} | estado: ${servicio.estado}`)
}

/**
 * Envía el ACK pre-cacheado al detectar el PRIMER INTERIM del turno.
 * A diferencia de enviarACKDesdeCache, NO activa botHablando — el usuario puede
 * seguir hablando y el sistema procesará el is_final cuando llegue.
 * botHablando se activa después en procesarTranscripcion cuando llega el is_final.
 */
function enviarACKInterim(sesion, connection) {
  if (!sesion.llamadaActiva || !sesion.streamSid) return
  if (connection.socket.readyState !== 1) return

  const chunks = getACKAudioChunks()
  if (!chunks.length) return

  connection.socket.send(JSON.stringify({ event: 'clear', streamSid: sesion.streamSid }))

  for (const chunkBase64 of chunks) {
    if (connection.socket.readyState !== 1) break
    connection.socket.send(JSON.stringify({
      event: 'media',
      streamSid: sesion.streamSid,
      media: { payload: chunkBase64 },
    }))
  }

  connection.socket.send(JSON.stringify({
    event: 'mark',
    streamSid: sesion.streamSid,
    mark: { name: 'ack-completado' },
  }))

  logger.llamada(sesion.callSid, `ACK interim enviado (${chunks.length} chunks) — esperando is_final`)
}

/**
 * Envía el ACK pre-cacheado ("Un momento por favor.") directamente a Twilio
 * sin llamar a ElevenLabs. Al estar en memoria, los chunks se envían de forma
 * síncrona e instantánea, garantizando que Twilio los reciba antes de que
 * llegue la respuesta real de Gemini.
 *
 * @param {Object} sesion - Estado de la sesión
 * @param {Object} connection - Conexión WebSocket con Twilio
 */
function enviarACKDesdeCache(sesion, connection) {
  if (!sesion.llamadaActiva || !sesion.streamSid) return
  if (connection.socket.readyState !== 1) return

  const chunks = getACKAudioChunks()
  if (!chunks.length) {
    logger.warn(`[ACK] Cache no disponible — omitiendo ACK`)
    return
  }

  // Silenciar Deepgram y limpiar audio anterior
  if (sesion._botHablandoTimer) { clearTimeout(sesion._botHablandoTimer); sesion._botHablandoTimer = null }
  sesion.botHablando = true
  connection.socket.send(JSON.stringify({ event: 'clear', streamSid: sesion.streamSid }))

  // Enviar todos los chunks del ACK en un solo ciclo síncrono
  for (const chunkBase64 of chunks) {
    if (connection.socket.readyState !== 1) break
    connection.socket.send(JSON.stringify({
      event: 'media',
      streamSid: sesion.streamSid,
      media: { payload: chunkBase64 },
    }))
  }

  // Marca de sincronización (ignorada por el mark handler, solo para orden de cola)
  connection.socket.send(JSON.stringify({
    event: 'mark',
    streamSid: sesion.streamSid,
    mark: { name: 'ack-completado' },
  }))

  logger.llamada(sesion.callSid, `ACK enviado desde cache (${chunks.length} chunks)`)
}

/**
 * Convierte texto a audio con ElevenLabs y lo envía en streaming a Twilio.
 *
 * @param {Object} sesion - Estado de la sesión
 * @param {string} texto - Texto a sintetizar
 * @param {Object} connection - Conexión WebSocket con Twilio
 * @param {string} markName - Nombre de la marca de sincronización (default: 'audio-completado')
 * @param {Function|null} abortar - Función que devuelve true para cancelar el streaming en curso
 * @param {boolean} sinClear - Si true, no envía 'clear' a Twilio (para encolar después del ACK)
 */
async function enviarAudioATwilio(sesion, texto, connection, markName = 'audio-completado', abortar = null, sinClear = false) {
  if (!sesion.llamadaActiva || !sesion.streamSid) return
  if (connection.socket.readyState !== 1) return // 1 = OPEN

  try {
    if (!sinClear) {
      // Silenciar Deepgram: el bot va a hablar, no procesar eco
      if (sesion._botHablandoTimer) { clearTimeout(sesion._botHablandoTimer); sesion._botHablandoTimer = null }
      sesion.botHablando = true

      // Limpiar audio en cola de Twilio (interrumpir si había algo reproduciéndose)
      connection.socket.send(JSON.stringify({
        event: 'clear',
        streamSid: sesion.streamSid,
      }))
    }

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
      // Al terminar el audio: enviar marca de sincronización (solo si no fue abortado)
      () => {
        if (!sesion.llamadaActiva || connection.socket.readyState !== 1) return

        connection.socket.send(JSON.stringify({
          event: 'mark',
          streamSid: sesion.streamSid,
          mark: { name: markName },
        }))
      },
      abortar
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
