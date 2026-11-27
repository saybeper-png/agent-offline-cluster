module.exports = {
  apps: [
    {
      name: 'agent-offline-worker',
      script: 'scripts/worker.js',
      interpreter: 'node',
      node_args: '--use-env-proxy --env-file=.env',
      env: {
        NODE_ENV: 'production'
      },
      autorestart: true,
      watch: false,
      max_memory_restart: '300M',
      error_file: './logs/worker-error.log',
      out_file: './logs/worker-out.log',
      merge_logs: true
    }
  ]
};