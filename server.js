'use strict'

require('dotenv').config()

const { env } = require('./src/config/env')
const logger = require('./src/utils/logger')
const Fastify = require('fastify')
const websocketPlugin = require('@fastify/websocket')
const formbodyPlugin = require('@fastify/formbody')
const webhookRoutes = require('./src/routes/webhook.routes')

// Crear instancia de Fastify con soporte para proxy reverso (Nginx)
const fastify = Fastify({
  logger: false,    // Usamos nuestro propio logger con formato personalizado
  trustProxy: true, // Requerido para que Nginx funcione correctamente
})

async function iniciarServidor() {
  try {
    // Plugin para parsear bodies de tipo application/x-www-form-urlencoded
    // Twilio envía los webhooks en este formato
    await fastify.register(formbodyPlugin)

    // Plugin para soporte de WebSockets (audio bidireccional con Twilio)
    await fastify.register(websocketPlugin, {
      options: {
        maxPayload: 1048576, // 1MB máximo por mensaje WebSocket
      },
    })

    // Registrar rutas del webhook con prefijo /webhook
    await fastify.register(webhookRoutes, { prefix: '/webhook' })

    // Ruta de verificación de salud del servidor
    fastify.get('/health', async (request, reply) => {
      return {
        status: 'ok',
        servicio: 'callcenter-motocarros',
        timestamp: new Date().toISOString(),
      }
    })

    // Manejador de errores global
    fastify.setErrorHandler((error, request, reply) => {
      logger.error(`Error no manejado: ${error.message}`, { stack: error.stack, url: request.url })
      reply.status(500).send({ error: 'Error interno del servidor' })
    })

    // Iniciar servidor en todas las interfaces de red
    await fastify.listen({ port: env.PORT, host: '0.0.0.0' })
    logger.info(`Servidor iniciado en http://0.0.0.0:${env.PORT}`)
    logger.info(`URL pública configurada: ${env.SERVER_URL}`)
  } catch (error) {
    logger.error(`Error fatal al iniciar el servidor: ${error.message}`, { stack: error.stack })
    process.exit(1)
  }
}

// Manejo de señales del sistema para cierre limpio con PM2
process.on('SIGTERM', async () => {
  logger.info('Señal SIGTERM recibida, cerrando servidor...')
  await fastify.close()
  process.exit(0)
})

process.on('SIGINT', async () => {
  logger.info('Señal SIGINT recibida, cerrando servidor...')
  await fastify.close()
  process.exit(0)
})

iniciarServidor()
