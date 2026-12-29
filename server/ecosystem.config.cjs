// pm2 process file for BiliToy Hub.
//
// Deployment layout expected by this file:
//   /projects/bili-toy-hub/server/   contents of this server/ directory (server.py, web/, ...)
//   /projects/bili-toy-hub/data/     TOY_HUB_DATA — SQLite DB, created on first start
//   /projects/bili-toy-hub/logs/     pm2 log files (create once: mkdir -p /projects/bili-toy-hub/logs)
//
// Start / reload:
//   cd /projects/bili-toy-hub/server
//   pm2 start ecosystem.config.cjs
//   pm2 save
//
// Environment variables read by server.py:
//   TOY_HUB_HOST (default 127.0.0.1) · TOY_HUB_PORT (default 8788)
//   TOY_HUB_DATA (default ./data)    · TOY_HUB_SUPPORT (default ./support.json)
//   TOY_HUB_AUTH_BASE (default http://127.0.0.1:8080)
//       Site-wide account centre (chat-app).  Toy Hub validates email
//       identities by calling <TOY_HUB_AUTH_BASE>/api/auth/me and stores no
//       passwords or email sessions itself.
//
// If python3 is not on the PATH seen by pm2, replace script with an absolute
// path (e.g. /usr/bin/python3) or use a different `interpreter` setup.
module.exports = {
  apps: [
    {
      name: 'bili-toy-hub',
      script: 'python3',
      args: 'server.py',
      interpreter: 'none', // execute python3 directly; do not wrap it with Node
      cwd: '/projects/bili-toy-hub/server',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '280M',
      env: {
        TOY_HUB_HOST: '127.0.0.1',
        TOY_HUB_PORT: '8788',
        TOY_HUB_DATA: '/projects/bili-toy-hub/data',
        TOY_HUB_AUTH_BASE: 'http://127.0.0.1:8080',
        PYTHONUNBUFFERED: '1',
      },
      out_file: '/projects/bili-toy-hub/logs/toy-hub-out.log',
      error_file: '/projects/bili-toy-hub/logs/toy-hub-error.log',
      merge_logs: true,
      time: true,
    },
  ],
};
