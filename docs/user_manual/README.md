Manual de usuario de Quorum Backoffice: documento Word, guía HTML y material visual en español.
Incluye capturas reales de la interfaz y un recorrido WebM grabado con Playwright.
Requiere base local migrada y usuarios sembrados; la regeneración inicia un stub OTP local solo para pruebas.
Regenerar desde la raíz del workspace: `node docs/user_manual/generate.mjs` (usa los puertos 3198, 3100 y 3002).
Cada ejecución crea un marbete local con prefijo `MANUAL-`; no ejecutar contra una base de datos de producción.
