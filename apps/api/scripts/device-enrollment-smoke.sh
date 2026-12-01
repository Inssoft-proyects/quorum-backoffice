#!/usr/bin/env bash
#
# Device enrollment — real HTTP/Postgres/Redis smoke
# ==================================================
# Prerequisites: a running API backed by real Postgres and Redis; an existing
# administrator account and an OTP accepted by both login and enrollment/delivery
# scopes; an existing, assignable marbete code. The script does not start services
# or seed data. The default OTP is useful only where the local OTP provider accepts
# it. Run with: apps/api/scripts/device-enrollment-smoke.sh [--help]
#
# Variables (all optional):
#   API_BASE_URL       API origin (default http://127.0.0.1:3100)
#   ADMIN_USERNAME     Admin login username (default admin)
#   ADMIN_OTP          OTP for login, enrollment, and return (default 123456)
#   MARBETE_CODE       Existing assignable marbete/SIS (default SIS000001)
#   SERIAL_NUMBER      Device serial to register (default enrollment-smoke-device)
#
set -euo pipefail

usage() {
  printf '%s\n' 'Usage: device-enrollment-smoke.sh [--help]' '' \
    'Runs an end-to-end administrator device-enrollment journey against a running API.' \
    'Requires real Postgres/Redis, an admin account, an OTP accepted for all required' \
    'scopes, and an existing assignable marbete. See the header for variables.'
}
if [[ "${1:-}" == "--help" ]]; then usage; exit 0; fi
if [[ $# -ne 0 ]]; then printf 'FAIL arguments: unexpected argument\n' >&2; exit 2; fi

for cmd in curl python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then printf 'FAIL prerequisites: %s is not installed\n' "$cmd" >&2; exit 1; fi
done

API_BASE="${API_BASE_URL:-http://127.0.0.1:3100}"
API_BASE="${API_BASE%/}"
ADMIN="${ADMIN_USERNAME:-admin}"
OTP="${ADMIN_OTP:-123456}"
MARBETE="${MARBETE_CODE:-SIS000001}"
SERIAL="${SERIAL_NUMBER:-enrollment-smoke-device}"
TMP_DIR="$(mktemp -d)"
COOKIE_JAR="$TMP_DIR/cookies"
trap 'rm -f "$COOKIE_JAR" "$TMP_DIR/response"; rmdir "$TMP_DIR"' EXIT

fail() { printf 'FAIL %s: %s\n' "$1" "$2" >&2; exit 1; }
# request <label> <method> <path> <expected status> <body> [cookie] [header]
request() {
  local label="$1" method="$2" path="$3" expected="$4" body="$5" use_cookie="$6" header="${7:-}"
  local response="$TMP_DIR/response" status curl_rc
  local args=(-sS -o "$response" -w '%{http_code}' -X "$method" "${API_BASE}${path}" -H 'Content-Type: application/json')
  [[ "$use_cookie" == yes ]] && args+=(-b "$COOKIE_JAR" -c "$COOKIE_JAR")
  [[ -n "$header" ]] && args+=(-H "$header")
  [[ -n "$body" ]] && args+=(-d "$body")
  if status="$(curl "${args[@]}")"; then :; else
    curl_rc=$?; fail "$label" "HTTP request failed (curl exit $curl_rc); API reachable at configured URL?"
  fi
  if [[ "$status" != "$expected" ]]; then fail "$label" "expected HTTP $expected, received $status"; fi
  LAST_BODY="$(<"$response")"
  LAST_STATUS="$status"
}
assert_json() {
  local label="$1" expression="$2"
  if ! printf '%s' "$LAST_BODY" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert eval(sys.argv[1], {"__builtins__":{"isinstance":isinstance,"bool":bool,"len":len,"str":str,"int":int,"float":float,"all":all,"any":any,"type":type,"dict":dict,"list":list}}, {"d":d})' "$expression" >/dev/null 2>&1; then
    fail "$label" 'JSON body did not contain the expected field/value'
  fi
}
pass() { printf 'PASS %s\n' "$1"; }

request 'API readiness' GET /readyz 200 '' no || fail 'API readiness' 'API not reachable or not ready'
pass 'API reachable and ready'
# `yes` on the cookie: the login response sets the session cookie, and every
# administrator call below depends on it. Without it the journey dies at 401.
request 'admin login' POST /api/v1/auth/login 200 "{\"username\":\"${ADMIN}\",\"otp\":\"${OTP}\"}" yes
assert_json 'admin login' 'isinstance(d.get("user"), dict) and d["user"].get("role") == "admin"'
pass 'admin session obtained'
request 'open registration' POST /api/v1/dispositivos/registros 201 '{}' yes "X-OTP-Code: ${OTP}"
assert_json 'open registration' 'bool(d.get("registro_id"))'
REG_ID="$(printf '%s' "$LAST_BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["registro_id"])')"
pass 'registro abierto'
request 'registration QR' GET "/api/v1/dispositivos/registros/${REG_ID}/qr.svg" 200 '' yes
if ! python3 -c 'import sys; assert "<svg" in open(sys.argv[1], encoding="utf-8").read()' "$TMP_DIR/response" >/dev/null 2>&1; then fail 'registration QR' 'response is not SVG'; fi
pass 'QR recibido'
request 'registration chain' GET "/api/v1/dispositivos/registros/${REG_ID}/cadena" 200 '' yes
assert_json 'registration chain' 'isinstance(d.get("chain"), str) and len(d["chain"]) > 0'
CHAIN="$(printf '%s' "$LAST_BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["chain"])')"
pass 'cadena obtenida'
DEVICE_BODY="{\"chain\":\"${CHAIN}\",\"serial_number\":\"${SERIAL}\",\"brand\":\"smoke\",\"model\":\"test\"}"
request 'device registration' POST "/api/v1/dispositivos/registros/${REG_ID}/equipo" 201 "$DEVICE_BODY" no
assert_json 'device registration' 'isinstance(d.get("dispositivo"), dict) and bool(d["dispositivo"].get("id"))'
DEVICE_ID="$(printf '%s' "$LAST_BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["dispositivo"]["id"])')"
pass 'equipo registrado <serial>'
request 'delivery' POST "/api/v1/dispositivos/registros/${REG_ID}/asignacion" 201 "{\"chain\":\"${CHAIN}\",\"serial_number\":\"${SERIAL}\",\"marbete_code\":\"${MARBETE}\"}" no
assert_json 'delivery' 'd.get("asignacion", {}).get("estado") == "entregado"'
pass 'entrega contra <marbete>'
request 'return' DELETE "/api/v1/dispositivos/${DEVICE_ID}/asignaciones/actual" 200 '{"reason":"device-enrollment smoke return"}' yes "X-OTP-Code: ${OTP}"
assert_json 'return' 'd.get("asignacion", {}).get("estado") == "devuelto"'
pass 'devolución completada'
request 'invalid chain' POST "/api/v1/dispositivos/registros/${REG_ID}/equipo" 422 "{\"chain\":\"invalid-smoke-chain\",\"serial_number\":\"${SERIAL}-invalid\"}" no
assert_json 'invalid chain' 'd.get("code") == "deny.cadena_invalida"'
pass 'cadena inválida rechazada (422)'
request 'serial outside registration' POST "/api/v1/dispositivos/registros/${REG_ID}/asignacion" 403 "{\"chain\":\"${CHAIN}\",\"serial_number\":\"${SERIAL}-outside\",\"marbete_code\":\"${MARBETE}\"}" no
assert_json 'serial outside registration' 'd.get("code") == "deny.serial_fuera_del_registro"'
pass 'serial fuera del registro rechazado (403)'
request 'device replay' POST "/api/v1/dispositivos/registros/${REG_ID}/equipo" 200 "$DEVICE_BODY" no
assert_json 'device replay' 'd.get("already_registered") is True'
pass 'replay idempotente (200 + already_registered)'
