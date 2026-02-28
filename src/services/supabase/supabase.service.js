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
 * El número de turno es asignado automáticamente por el trigger del DB.
 * @param {Object} params
 * @param {string} params.clienteId - ID del cliente
 * @param {string|null} params.conductorId - ID del conductor (puede ser null)
 * @param {string} params.origen - Dirección de recogida
 * @param {string|null} params.destino - Dirección de destino (opcional)
 * @returns {Promise<{id: string, numero_turno: number, estado: number}>}
 */
async function crearServicio({ clienteId, conductorId, origen, destino }) {
  try {
    // Determinar estado inicial: 1=pendiente (conductor acepta desde la app)
    const estadoInicial = 1
    const ahora = new Date().toISOString()

    const { data: servicio, error } = await supabase
      .from('servicios')
      .insert({
        cliente_id: clienteId,
        conductor_id: conductorId || null,
        origen,
        destino: destino || null,
        estado: estadoInicial,
        solicitado_en: ahora,
      })
      .select('id, numero_turno, estado')
      .single()

    if (error) throw error

    // Incrementar contador de servicios del cliente
    await incrementarServiciosCliente(clienteId)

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

/**
 * Actualiza el nombre de un cliente en la base de datos.
 * Se llama cuando el cliente lo proporciona durante la llamada.
 * @param {string} clienteId
 * @param {string} nombre
 */
async function actualizarNombreCliente(clienteId, nombre) {
  try {
    await supabase
      .from('clientes')
      .update({ nombre, fecha_actualizacion: new Date().toISOString() })
      .eq('id', clienteId)

    logger.info(`Nombre actualizado para cliente ${clienteId}: "${nombre}"`)
  } catch (error) {
    logger.warn(`No se pudo actualizar nombre del cliente ${clienteId}: ${error.message}`)
  }
}

module.exports = {
  supabase,
  buscarOCrearCliente,
  buscarConductorDisponible,
  crearServicio,
  guardarLlamada,
  crearNotificacion,
  actualizarNombreCliente,
}
