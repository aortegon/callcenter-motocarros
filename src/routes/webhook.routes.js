'use strict'

const { manejarLlamadaEntrante, manejarStream } = require('../controllers/webhook.controller')

/**
 * Plugin de rutas para los webhooks de Twilio.
 * Se registra con prefijo /webhook en server.js.
 *
 * Rutas expuestas:
 *   POST /webhook/llamada-entrante  → Recibe la llamada de Twilio, responde con TwiML
 *   GET  /webhook/stream            → WebSocket bidireccional de audio con Twilio
 *
 * @param {import('fastify').FastifyInstance} fastify
 */
async function webhookRoutes(fastify) {
  // POST /webhook/llamada-entrante
  // Twilio envía este request cuando entra una llamada al número configurado.
  // Debe responder con TwiML en menos de 15 segundos o Twilio timeout.
  fastify.post('/llamada-entrante', {
    handler: manejarLlamadaEntrante,
  })

  // GET /webhook/stream (WebSocket)
  // Twilio abre esta conexión WebSocket para el stream de audio bidireccional.
  // Recibe audio del cliente en mulaw 8000hz y envía audio de respuesta en el mismo formato.
  fastify.get('/stream', { websocket: true }, manejarStream)
}

module.exports = webhookRoutes
