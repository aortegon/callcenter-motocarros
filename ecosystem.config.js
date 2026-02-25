module.exports = {
  apps: [
    {
      name: 'callcenter-motocarros',
      script: 'server.js',

      // Una sola instancia para mantener estado coherente de las llamadas activas.
      // Para escalar, se requeriría Redis para compartir estado entre instancias.
      instances: 1,
      exec_mode: 'fork',

      // Reiniciar automáticamente si el proceso cae
      autorestart: true,
      watch: false,

      // Reiniciar si supera 500MB de RAM
      max_memory_restart: '500M',

      // Variables de entorno de producción
      env: {
        NODE_ENV: 'production',
      },

      // Archivos de log
      error_file: '/var/log/pm2/callcenter-error.log',
      out_file: '/var/log/pm2/callcenter-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',

      // Tiempo de espera para que el proceso termine limpiamente
      kill_timeout: 5000,

      // Tiempo de espera antes de considerar que el proceso arrancó correctamente
      wait_ready: false,
      listen_timeout: 10000,
    },
  ],
}
