'use strict'

const twilio = require('twilio')

const { VoiceResponse } = twilio.twiml

/**
 * Genera el TwiML para conectar la llamada al stream de audio bidireccional.
 * Twilio abrirá una conexión WebSocket a la URL indicada e iniciará el streaming.
 * Se pasa el número llamante como parámetro personalizado para identificar al cliente.
 *
 * @param {string} streamUrl - URL WebSocket del servidor (wss://dominio/webhook/stream)
 * @param {string} telefonoLlamante - Número de teléfono de quien llama
 * @returns {string} XML TwiML completo
 */
function generarTwiMLStream(streamUrl, telefonoLlamante) {
  const response = new VoiceResponse()
  const connect = response.connect()

  // Crear stream bidireccional (inbound + outbound)
  const stream = connect.stream({ url: streamUrl })

  // Pasar el número llamante como parámetro personalizado
  // Estará disponible en el evento 'start' del WebSocket como customParameters.from
  stream.parameter({ name: 'from', value: telefonoLlamante || 'desconocido' })

  return response.toString()
}

/**
 * Genera TwiML de error cuando no se puede procesar la llamada.
 * Le indica al cliente que intente más tarde y cuelga.
 * @returns {string} XML TwiML
 */
function generarTwiMLError() {
  const response = new VoiceResponse()
  response.say(
    { language: 'es-MX' },
    'Lo sentimos, en este momento no podemos atender su llamada. Por favor intente mas tarde.'
  )
  response.hangup()
  return response.toString()
}

module.exports = {
  generarTwiMLStream,
  generarTwiMLError,
}
