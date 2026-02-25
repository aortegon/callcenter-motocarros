'use strict'

// Validar que todas las variables de entorno requeridas estén presentes
const variablesRequeridas = [
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_PHONE_NUMBER',
  'DEEPGRAM_API_KEY',
  'ELEVENLABS_API_KEY',
  'ELEVENLABS_VOICE_ID',
  'OPENROUTER_API_KEY',
  'SUPABASE_URL',
  'SUPABASE_KEY',
  'SERVER_URL',
]

for (const variable of variablesRequeridas) {
  if (!process.env[variable]) {
    throw new Error(`Variable de entorno requerida no encontrada: ${variable}`)
  }
}

const env = {
  PORT: parseInt(process.env.PORT || '3000', 10),

  // Twilio
  TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
  TWILIO_PHONE_NUMBER: process.env.TWILIO_PHONE_NUMBER,

  // Deepgram
  DEEPGRAM_API_KEY: process.env.DEEPGRAM_API_KEY,

  // ElevenLabs
  ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY,
  ELEVENLABS_VOICE_ID: process.env.ELEVENLABS_VOICE_ID,

  // OpenRouter
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,

  // Supabase
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_KEY: process.env.SUPABASE_KEY,

  // URL pública del servidor (usada para construir la URL del WebSocket en el TwiML)
  // Ejemplo: https://callcenter.tudominio.com
  SERVER_URL: process.env.SERVER_URL,
}

module.exports = { env }
