'use strict'

const { createClient } = require('@supabase/supabase-js')
const { env } = require('../../config/env')
const logger = require('../../utils/logger')

// Crear cliente de Supabase con la service key para operaciones del servidor
const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_KEY)

/**
 * Busca un cliente por su número de teléfono.
 * Si no existe, lo crea automáticamente.
 * @param {string} telefono - Número de teléfono (puede incluir prefijo internacional)
 * @returns {Promise<{id: string, telefono: string, nombre: string|null, es_nuevo: boolean}>}
 */
async function buscarOCrearCliente(telefono) {
  // Normalizar el teléfono quitando espacios y guiones
  const telefonoNormalizado = telefono.replace(/[\s\-()]/g, '')

  try {
    // Intentar encontrar el cliente por teléfono
    const { data: clienteExistente } = await supabase
      .from('clientes')
      .select('id, telefono, nombre, total_servicios, direccion_frecuente_origen, direccion_frecuente_destino')
      .eq('telefono', telefonoNormalizado)
      .eq('estado', 1)
      .maybeSingle()

    if (clienteExistente) {
      logger.debug(`Cliente existente encontrado: ${clienteExistente.id}`)
      return { ...clienteExistente, es_nuevo: false }
    }

    // Crear nuevo cliente si no existe
    const { data: nuevoCliente, error: errorCreacion } = await supabase
      .from('clientes')
      .insert({
        telefono: telefonoNormalizado,
        estado: 1,
        total_servicios: 0,
      })
      .select('id, telefono, nombre, total_servicios')
      .single()

    if (errorCreacion) throw errorCreacion

    logger.info(`Nuevo cliente registrado: ${nuevoCliente.id} | Tel: ${telefonoNormalizado}`)
    return { ...nuevoCliente, es_nuevo: true }
  } catch (error) {
    logger.error(`Error en buscarOCrearCliente: ${error.message}`)
    throw error
  }
}

/**
 * Calcula el siguiente número de turno del día actual.
 * Cuenta los servicios creados hoy y suma 1.
 * @returns {Promise<number>} Número de turno para el nuevo servicio
 */
async function obtenerSiguienteTurno() {
  try {
    const hoy = new Date()
    // Inicio y fin del día actual en UTC
    const inicioDia = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate(), 0, 0, 0).toISOString()
    const finDia = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate(), 23, 59, 59).toISOString()

    const { count, error } = await supabase
      .from('servicios')
      .select('*', { count: 'exact', head: true })
      .gte('fecha_creacion', inicioDia)
      .lte('fecha_creacion', finDia)

    if (error) throw error

    const siguienteTurno = (count || 0) + 1
    logger.debug(`Siguiente número de turno del día: #${siguienteTurno}`)
    return siguienteTurno
  } catch (error) {
    logger.error(`Error en obtenerSiguienteTurno: ${error.message}`)
    return 1 // Valor por defecto si hay error
  }
}

/**
 * Busca el conductor disponible con mejor calificación.
 * Estado 1 = disponible.
 * @returns {Promise<{id: string, nombre_completo: string, telefono: string}|null>}
 */
async function buscarConductorDisponible() {
  try {
    const { data, error } = await supabase
      .from('conductores')
      .select('id, nombre_completo, telefono, calificacion_promedio')
      .eq('estado', 1) // 1 = disponible
      .order('calificacion_promedio', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (error) throw error

    if (data) {
      logger.debug(`Conductor disponible encontrado: ${data.nombre_completo}`)
    } else {
      logger.warn('No hay conductores disponibles en este momento')
    }

    return data
  } catch (error) {
    logger.error(`Error en buscarConductorDisponible: ${error.message}`)
    return null
  }
}

/**
 * Crea un nuevo servicio de transporte en la base de datos.
 * Asigna conductor y vehículo si están disponibles.
 * @param {Object} params
 * @param {string} params.clienteId - ID del cliente
 * @param {string|null} params.conductorId - ID del conductor (puede ser null)
 * @param {string} params.origen - Dirección de recogida
 * @param {string} params.destino - Dirección de destino
 * @param {number} params.numeroTurno - Número de turno asignado
 * @returns {Promise<{id: string, numero_turno: number, estado: number}>}
 */
async function crearServicio({ clienteId, conductorId, origen, destino, numeroTurno }) {
  try {
    // Buscar el vehículo activo del conductor si hay uno asignado
    let vehiculoId = null
    if (conductorId) {
      const { data: vehiculo } = await supabase
        .from('vehiculos')
        .select('id')
        .eq('conductor_id', conductorId)
        .eq('estado', 1) // 1 = activo
        .maybeSingle()

      vehiculoId = vehiculo?.id || null
    }

    // Determinar estado inicial: 2=asignado si hay conductor, 1=pendiente si no
    const estadoInicial = conductorId ? 2 : 1
    const ahora = new Date().toISOString()

    const { data: servicio, error } = await supabase
      .from('servicios')
      .insert({
        numero_turno: numeroTurno,
        cliente_id: clienteId,
        conductor_id: conductorId || null,
        vehiculo_id: vehiculoId,
        origen,
        destino,
        estado: estadoInicial,
        solicitado_en: ahora,
        asignado_en: conductorId ? ahora : null,
      })
      .select('id, numero_turno, estado')
      .single()

    if (error) throw error

    // Marcar al conductor como ocupado
    if (conductorId) {
      await supabase
        .from('conductores')
        .update({ estado: 2, fecha_actualizacion: ahora }) // 2 = ocupado
        .eq('id', conductorId)
    }

    // Incrementar contador de servicios del cliente
    await incrementarServiciosCliente(clienteId)

    logger.info(`Servicio creado: turno #${numeroTurno} | id: ${servicio.id} | estado: ${estadoInicial}`)
    return servicio
  } catch (error) {
    logger.error(`Error en crearServicio: ${error.message}`)
    throw error
  }
}

/**
 * Incrementa el contador de servicios del cliente.
 * Se ejecuta en segundo plano sin bloquear el flujo principal.
 * @param {string} clienteId
 */
async function incrementarServiciosCliente(clienteId) {
  try {
    // Obtener valor actual y actualizar
    const { data } = await supabase
      .from('clientes')
      .select('total_servicios')
      .eq('id', clienteId)
      .single()

    if (data) {
      await supabase
        .from('clientes')
        .update({
          total_servicios: (data.total_servicios || 0) + 1,
          fecha_actualizacion: new Date().toISOString(),
        })
        .eq('id', clienteId)
    }
  } catch (error) {
    // No lanzar error, es una operación secundaria
    logger.warn(`No se pudo actualizar total_servicios del cliente ${clienteId}: ${error.message}`)
  }
}

/**
 * Guarda el registro completo de una llamada finalizada.
 * @param {Object} params
 * @param {string} params.twilioSid - Identificador único de Twilio
 * @param {string} params.telefonoLlamante - Número del cliente
 * @param {number} params.duracionSegundos - Duración de la llamada en segundos
 * @param {string} params.transcripcion - Texto completo de la conversación
 * @param {string|null} params.servicioId - ID del servicio generado (si aplica)
 * @param {number} params.estado - 1=completada, 2=abandonada, 3=fallida
 * @returns {Promise<{id: string}|null>}
 */
async function guardarLlamada({ twilioSid, telefonoLlamante, duracionSegundos, transcripcion, servicioId, estado }) {
  try {
    const { data, error } = await supabase
      .from('llamadas')
      .insert({
        twilio_sid: twilioSid,
        servicio_id: servicioId || null,
        telefono_llamante: telefonoLlamante,
        duracion_segundos: duracionSegundos || 0,
        transcripcion: transcripcion || null,
        estado: estado || 1,
        idioma_detectado: 'es-CO',
      })
      .select('id')
      .single()

    if (error) throw error

    logger.info(`Llamada guardada: id ${data.id} | twilio_sid: ${twilioSid} | duración: ${duracionSegundos}s`)
    return data
  } catch (error) {
    logger.error(`Error en guardarLlamada: ${error.message}`)
    return null // No lanzar error para no interrumpir el flujo de cierre
  }
}

/**
 * Crea una notificación push para un conductor sobre un nuevo servicio.
 * @param {Object} params
 * @param {string} params.servicioId - ID del servicio
 * @param {string} params.conductorId - ID del conductor destinatario
 * @param {string} params.tipo - Tipo de notificación (nuevo_servicio, cancelacion, recordatorio)
 * @param {string} params.mensaje - Texto del mensaje
 */
async function crearNotificacion({ servicioId, conductorId, tipo, mensaje }) {
  try {
    const { error } = await supabase
      .from('notificaciones')
      .insert({
        servicio_id: servicioId,
        conductor_id: conductorId,
        tipo,
        mensaje,
        estado: 1, // 1 = enviada
        enviado_en: new Date().toISOString(),
      })

    if (error) throw error

    logger.debug(`Notificación creada para conductor ${conductorId} | tipo: ${tipo}`)
  } catch (error) {
    logger.error(`Error en crearNotificacion: ${error.message}`)
    // No lanzar error, la notificación es secundaria al flujo principal
  }
}

module.exports = {
  supabase,
  buscarOCrearCliente,
  obtenerSiguienteTurno,
  buscarConductorDisponible,
  crearServicio,
  guardarLlamada,
  crearNotificacion,
}
