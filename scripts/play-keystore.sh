#!/usr/bin/env bash
# scripts/play-keystore.sh -- the Google Play UPLOAD key: check it, or sign an AAB with it.
#
#   scripts/play-keystore.sh check
#   scripts/play-keystore.sh sign <unsigned.aab> <signed.aab>
#
# From the environment (CI: the `release` environment's secrets):
#   PLAY_UPLOAD_KEYSTORE_B64       base64 of the .jks (base64 -w0 onchato-upload.jks)
#   PLAY_UPLOAD_KEYSTORE_PASSWORD  the keystore's password
#   PLAY_UPLOAD_KEY_ALIAS          the key's alias (upload)
#   PLAY_UPLOAD_KEY_PASSWORD       only if the key's own password differs
#
# The certificate is PINNED: whatever keystore arrives, its key must be the one
# Play registered as our upload key (first upload, 2026-12-07). A wrong secret
# - the sideload key, a test key - then stops here with its fingerprint named,
# instead of an upload Play would refuse with a less useful message, or worse,
# a key we would not notice we had started depending on. It is not the APK
# signing key (onchato-dev.jks): Play App Signing holds the app's own key.
set -euo pipefail
PIN=${PLAY_UPLOAD_CERT_SHA256:-8C:09:F8:C5:F2:13:DA:93:29:4D:6D:7B:C2:B0:65:7A:99:F6:14:CA:71:38:CD:EC:4F:F4:01:B0:4D:5C:20:F8}

die() { echo "::error::play-keystore: $*" >&2; exit 1; }
for v in PLAY_UPLOAD_KEYSTORE_B64 PLAY_UPLOAD_KEYSTORE_PASSWORD PLAY_UPLOAD_KEY_ALIAS; do
  [ -n "${!v:-}" ] || die "$v is not set"
done
export PLAY_UPLOAD_KEY_PASSWORD="${PLAY_UPLOAD_KEY_PASSWORD:-$PLAY_UPLOAD_KEYSTORE_PASSWORD}"

KS=$(mktemp "${RUNNER_TEMP:-/tmp}/play-upload.XXXXXX.jks")
trap 'rm -f "$KS"' EXIT
printf '%s' "$PLAY_UPLOAD_KEYSTORE_B64" | base64 -d > "$KS" 2>/dev/null || die "PLAY_UPLOAD_KEYSTORE_B64 is not base64"

# keytool and jarsigner read the passwords from the environment (:env), never argv.
OUT=$(keytool -list -v -keystore "$KS" -storepass:env PLAY_UPLOAD_KEYSTORE_PASSWORD -alias "$PLAY_UPLOAD_KEY_ALIAS" 2>&1) \
  || die "the keystore does not open with this password and alias: $(printf '%s' "$OUT" | tail -1)"
FP=$(printf '%s\n' "$OUT" | awk '/SHA256:/{print $2; exit}')
[ "$FP" = "$PIN" ] || die "the key under alias '$PLAY_UPLOAD_KEY_ALIAS' is $FP, not the registered upload key $PIN"

case "${1:-}" in
  check)
    echo "ok: the upload key opens, alias '$PLAY_UPLOAD_KEY_ALIAS', certificate $FP" ;;
  sign)
    IN=${2:-}; DST=${3:-}
    [ -f "$IN" ] && [ -n "$DST" ] || die "usage: sign <unsigned.aab> <signed.aab>"
    jarsigner -sigalg SHA256withRSA -digestalg SHA-256 -keystore "$KS" \
      -storepass:env PLAY_UPLOAD_KEYSTORE_PASSWORD -keypass:env PLAY_UPLOAD_KEY_PASSWORD \
      -signedjar "$DST" "$IN" "$PLAY_UPLOAD_KEY_ALIAS" >/dev/null || die "jarsigner refused"
    GOT=$(keytool -printcert -jarfile "$DST" | awk '/SHA256:/{print $2; exit}')
    [ "$GOT" = "$PIN" ] || die "the signed bundle carries $GOT, not $PIN"
    echo "ok: $DST signed with the upload key ($GOT)" ;;
  *) die "usage: $0 check | sign <unsigned.aab> <signed.aab>" ;;
esac
