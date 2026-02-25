'use strict'

// Códigos de color ANSI para la terminal
const colores = {
  reset: '\x1b[0m',
  rojo: '\x1b[31m',
  verde: '\x1b[32m',
  amarillo: '\x1b[33m',
  azul: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gris: '\x1b[90m',
}

// Retorna el timestamp actual en formato ISO
const timestamp = () => new Date().toISOString()

// Formatea un mensaje de log con timestamp, nivel y metadata opcional
const formatear = (nivel, color, mensaje, meta = {}) => {
  const metaStr = Object.keys(meta).length > 0
    ? `\n  ${colores.gris}${JSON.stringify(meta, null, 2)}${colores.reset}`
    : ''
  return `${colores.gris}${timestamp()}${colores.reset} ${color}[${nivel}]${colores.reset} ${mensaje}${metaStr}`
}

const logger = {
  // Información general del servidor
  info: (mensaje, meta) =>
    console.log(formatear('INFO ', colores.verde, mensaje, meta)),

  // Advertencias no críticas
  warn: (mensaje, meta) =>
    console.warn(formatear('WARN ', colores.amarillo, mensaje, meta)),

  // Errores y excepciones
  error: (mensaje, meta) =>
    console.error(formatear('ERROR', colores.rojo, mensaje, meta)),

  // Mensajes de depuración (solo en desarrollo)
  debug: (mensaje, meta) => {
    if (process.env.NODE_ENV !== 'production') {
      console.log(formatear('DEBUG', colores.cyan, mensaje, meta))
    }
  },

  // Logs específicos de llamadas con identificador de la llamada
  llamada: (callSid, mensaje, meta) =>
    console.log(formatear('CALL ', colores.azul, `[${callSid?.slice(-8) || '????????'}] ${mensaje}`, meta)),
}

module.exports = logger
