#!/usr/bin/env bash
#
# MFA device requests — smoke script (curl sequence)
# ===================================================
# Recorre el flujo de auto-registro de dispositivo de punta a punta, por
# HTTP real (no inyección en proceso):
#
#   1. La app móvil abre una solicitud:
#        POST {BACKOFFICE}/api/v1/mfa/device-requests
#        { "marbete_code": <...>, "serial_number": <...>, "brand": ..., ... }
#        → 201 { "request_id", "status":"pending", "requested_at",
#                "queue_ahead", "queue_total" }
#
#   2. La misma app reintenta (idempotencia): → 200 con el MISMO request_id.
#
#   3. La app consulta el estado:
#        GET {BACKOFFICE}/api/v1/mfa/device-requests/{request_id}?serial_number=…
#        → 200 { "request_id", "status", "requested_at", "queue_ahead", ... }
#
#   4. El operador entra al backoffice (usuario + OTP → cookie de sesión):
#        POST {BACKOFFICE}/api/v1/auth/login { "username": <...>, "otp": <...> }
#
#   5. El operador APRUEBA la solicitud (cookie + X-OTP-Code):
#        POST {BACKOFFICE}/api/v1/mfa/device-requests/{request_id}/decision
#        { "decision": "approve" }
#        → 200; el dispositivo entra a la lista blanca `dispositivos`.
#
#   6. La app vuelve a consultar: → 200 status "approved" (sin queue_*).
#
#   7. Segunda solicitud → el operador RECHAZA con motivo y comentario:
#        { "decision": "reject", "reject_reason": ..., "reject_comment": ... }
#        → la app lee status "rejected" con los campos literales.
#
#   8. Casos de error: request_id desconocido → 404 deny.request_unknown;
#      marbete inexistente → 401 deny.marbete_unknown; exceder el
#      presupuesto del limitador → 429 rate_limited.
#
# Entorno (opcional):
#   BACKOFFICE_BASE_URL     (default http://127.0.0.1:4100 port-forward)
#   OTP_SERVICE_URL         (default http://127.0.0.1:4200 port-forward)
#   MARBETE_CODE            código del marbete con estudiante activo
#   SERIAL_NUMBER           serial del dispositivo a registrar
#   ADMIN_USERNAME          (default admin)
#   ADMIN_OTP               (default 123456 — solo con el mock local)
#   RATE_LIMIT_MAX          presupuesto del limitador (default 5)
set -euo pipefail

for cmd in curl python3; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "ERROR: '$cmd' no está instalado (requerido)." >&2; exit 1; }
done

BACKOFFICE_BASE="${BACKOFFICE_BASE_URL:-http://127.0.0.1:4100}"
BACKOFFICE_BASE="${BACKOFFICE_BASE%/}"
OTP_BASE="${OTP_SERVICE_URL:-http://127.0.0.1:4200}"
OTP_BASE="${OTP_BASE%/}"
MARBETE="${MARBETE_CODE:-VALIDO-2609982468}"
SERIAL="${SERIAL_NUMBER:-f401e1afcfd09b16}"
ADMIN_USERNAME="${ADMIN_USERNAME:-admin}"
ADMIN_OTP="${ADMIN_OTP:-123456}"
RATE_LIMIT_MAX="${RATE_LIMIT_MAX:-5}"

COOKIE_JAR="$(mktemp)"
trap 'rm -f "$COOKIE_JAR"' EXIT

json_get() { printf '%s' "$1" | python3 -c 'import sys,json;print(json.load(sys.stdin)[sys.argv[1]])' "$2"; }
json_has() { printf '%s' "$1" | python3 -c 'import sys,json;print("yes" if sys.argv[1] in json.load(sys.stdin) else "no")' "$2"; }

# call <expected_status(es)> <method> <path> [body] [extra_header...]
# Imprime "<status>\t<body>" en stdout y traza la llamada en stderr.
# `expected_status` admite una lista separada por "|": "201|429" acepta
# cualquiera de los dos códigos (para los pasos cuyo resultado depende
# del presupuesto ya consumido).
call() {
  local expected="$1" method="$2" path="$3" body="${4:-}"; shift 4 || true
  local tmp status extra
  tmp="$(mktemp)"
  extra=("$@")
  echo "-------------------------------------------------------------------------------" >&2
  echo "### ${method} ${path}" >&2
  [ -n "$body" ] && echo "    body: ${body}" >&2
  local args=(-sS -o "$tmp" -w '%{http_code}' -X "${method}" "${BACKOFFICE_BASE}${path}"
    -H 'Content-Type: application/json' -b "$COOKIE_JAR" -c "$COOKIE_JAR")
  local h
  for h in ${extra+"${extra[@]}"}; do args+=(-H "$h"); done
  [ -n "$body" ] && args+=(-d "$body")
  status="$(curl "${args[@]}")"
  echo "    status: ${status}" >&2
  echo "    body: $(cat "$tmp")" >&2
  local ok="no" code
  for code in ${expected//|/ }; do
    [ "$status" = "$code" ] && ok="yes"
  done
  if [ "$ok" = "no" ]; then
    echo "ERROR: esperaba HTTP ${expected} y recibió ${status} en ${method} ${path}" >&2
    echo "       body: $(cat "$tmp")" >&2
    rm -f "$tmp"
    exit 1
  fi
  printf '%s\t%s' "$status" "$(cat "$tmp")"
  rm -f "$tmp"
}

echo "===============================================================================" >&2
echo "### MFA device requests — smoke E2E" >&2
echo "###    backoffice: ${BACKOFFICE_BASE}" >&2
echo "###    marbete:    ${MARBETE}" >&2
echo "###    serial:     ${SERIAL}" >&2
echo "===============================================================================" >&2

# --- 0. La API está viva -------------------------------------------------------------
out="$(call 200 GET /readyz)"
echo "OK  readyz" >&2

# --- 1. La app abre la solicitud ------------------------------------------------------
body="{\"marbete_code\":\"${MARBETE}\",\"serial_number\":\"${SERIAL}\",\"brand\":\"samsung\",\"model\":\"SM-X200\",\"os_version\":\"14\",\"app_version\":\"0.4.0\"}"
out="$(call 201 POST /api/v1/mfa/device-requests "$body")"
created="${out#*$'\t'}"
request_id="$(json_get "$created" request_id)"
status="$(json_get "$created" status)"
[ "$status" = "pending" ] || { echo "ERROR: se esperaba status pending, llegó ${status}" >&2; exit 1; }
[ "$(json_has "$created" queue_ahead)" = "yes" ] || { echo "ERROR: falta queue_ahead" >&2; exit 1; }
[ "$(json_has "$created" queue_total)" = "yes" ] || { echo "ERROR: falta queue_total" >&2; exit 1; }
echo "OK  solicitud creada: ${request_id} (status ${status})" >&2

# --- 2. Reintento idempotente ---------------------------------------------------------
out="$(call 200 POST /api/v1/mfa/device-requests "$body")"
again="${out#*$'\t'}"
again_id="$(json_get "$again" request_id)"
[ "$again_id" = "$request_id" ] || { echo "ERROR: el reintento devolvió otro request_id (${again_id})" >&2; exit 1; }
echo "OK  idempotencia: el reintento devolvió el mismo request_id" >&2

# --- 3. La app consulta el estado -----------------------------------------------------
out="$(call 200 GET "/api/v1/mfa/device-requests/${request_id}?serial_number=${SERIAL}")"
state="${out#*$'\t'}"
[ "$(json_get "$state" status)" = "pending" ] || { echo "ERROR: el estado no es pending" >&2; exit 1; }
echo "OK  estado leído: pending" >&2

# --- 4. request_id desconocido → 404 deny.request_unknown ------------------------------
out="$(call 404 GET "/api/v1/mfa/device-requests/00000000-0000-4000-8000-000000000099?serial_number=${SERIAL}")"
unknown="${out#*$'\t'}"
[ "$(json_get "$unknown" code)" = "deny.request_unknown" ] || { echo "ERROR: no llegó deny.request_unknown" >&2; exit 1; }
echo "OK  404 deny.request_unknown" >&2

# --- 5. marbete inexistente → 401 deny.marbete_unknown --------------------------------
out="$(call 401 POST /api/v1/mfa/device-requests \
  "{\"marbete_code\":\"NO-EXISTE-000000\",\"serial_number\":\"${SERIAL}-NOPE\"}")"
denied="${out#*$'\t'}"
[ "$(json_get "$denied" code)" = "deny.marbete_unknown" ] || { echo "ERROR: no llegó deny.marbete_unknown" >&2; exit 1; }
echo "OK  401 deny.marbete_unknown" >&2

# --- 6. El operador inicia sesión (cookie real) ---------------------------------------
out="$(call 200 POST /api/v1/auth/login "{\"username\":\"${ADMIN_USERNAME}\",\"otp\":\"${ADMIN_OTP}\"}")"
echo "OK  sesión de operador obtenida" >&2

# --- 7. El operador aprueba la solicitud ----------------------------------------------
out="$(call 200 POST "/api/v1/mfa/device-requests/${request_id}/decision" \
  '{"decision":"approve"}' "X-OTP-Code: ${ADMIN_OTP}")"
approved="${out#*$'\t'}"
[ "$(json_get "$approved" status)" = "approved" ] || { echo "ERROR: la decisión no devolvió approved" >&2; exit 1; }
echo "OK  solicitud aprobada (el dispositivo entra a la lista blanca)" >&2

# --- 8. La app ve el estado aprobado ---------------------------------------------------
out="$(call 200 GET "/api/v1/mfa/device-requests/${request_id}?serial_number=${SERIAL}")"
state="${out#*$'\t'}"
[ "$(json_get "$state" status)" = "approved" ] || { echo "ERROR: el estado no es approved" >&2; exit 1; }
[ "$(json_has "$state" queue_ahead)" = "no" ] || { echo "ERROR: una solicitud decidida no debe traer queue_*" >&2; exit 1; }
echo "OK  estado leído: approved (sin queue_*)" >&2

# --- 9. Segunda solicitud → rechazo con motivo y comentario ---------------------------
serial2="${SERIAL}-REJECT"
body2="{\"marbete_code\":\"${MARBETE}\",\"serial_number\":\"${serial2}\",\"brand\":\"samsung\",\"model\":\"SM-X200\"}"
out="$(call 201 POST /api/v1/mfa/device-requests "$body2")"
second="${out#*$'\t'}"
second_id="$(json_get "$second" request_id)"
out="$(call 200 POST "/api/v1/mfa/device-requests/${second_id}/decision" \
  "{\"decision\":\"reject\",\"reject_reason\":\"no es un equipo del salon\",\"reject_comment\":\"usa el tablet de la fila 3\"}" \
  "X-OTP-Code: ${ADMIN_OTP}")"
rejected="${out#*$'\t'}"
[ "$(json_get "$rejected" status)" = "rejected" ] || { echo "ERROR: la decisión no devolvió rejected" >&2; exit 1; }
out="$(call 200 GET "/api/v1/mfa/device-requests/${second_id}?serial_number=${serial2}")"
state="${out#*$'\t'}"
[ "$(json_get "$state" status)" = "rejected" ] || { echo "ERROR: el estado no es rejected" >&2; exit 1; }
[ "$(json_get "$state" reject_reason)" = "no es un equipo del salon" ] || { echo "ERROR: reject_reason no coincide" >&2; exit 1; }
[ "$(json_get "$state" reject_comment)" = "usa el tablet de la fila 3" ] || { echo "ERROR: reject_comment no coincide" >&2; exit 1; }
echo "OK  solicitud rechazada con motivo y comentario literales" >&2

# --- 10. Una solicitud rechazada NO bloquea una nueva para el mismo serial --------------
out="$(call 201 POST /api/v1/mfa/device-requests "$body2")"
reopened="${out#*$'\t'}"
reopened_id="$(json_get "$reopened" request_id)"
[ "$reopened_id" != "$second_id" ] || { echo "ERROR: la solicitud rechazada no debería reutilizarse" >&2; exit 1; }
[ "$(json_get "$reopened" status)" = "pending" ] || { echo "ERROR: la nueva solicitud no está pending" >&2; exit 1; }
echo "OK  tras el rechazo se crea una NUEVA solicitud para el mismo serial" >&2

# --- 11. El limitador responde 429 rate_limited -----------------------------------------
# El presupuesto por marbete es el estrecho (RATE_LIMIT_MAX); el de IP es
# ancho (una clase entera comparte NAT). Los pasos anteriores ya
# consumieron parte del presupuesto por marbete, así que los intentos
# intermedios pueden responder 201 o 429: lo que el contrato exige es
# que aparezca el 429 rate_limited.
limited_seen="no"
for i in $(seq 1 "$((RATE_LIMIT_MAX + 2))"); do
  out="$(call "201|429" POST /api/v1/mfa/device-requests \
    "{\"marbete_code\":\"${MARBETE}\",\"serial_number\":\"${SERIAL}-RL-${i}\"}")"
  limited="${out#*$'\t'}"
  if [ "$(json_get "$limited" code)" = "rate_limited" ]; then
    limited_seen="yes"
    break
  fi
done
[ "$limited_seen" = "yes" ] || { echo "ERROR: el limitador nunca respondió 429 rate_limited" >&2; exit 1; }
echo "OK  429 rate_limited tras exceder el presupuesto" >&2

echo "===============================================================================" >&2
echo "### E2E MFA device requests: OK (todos los pasos)" >&2
echo "===============================================================================" >&2
