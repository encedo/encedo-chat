#!/usr/bin/env bash
# scripts/check-16k.sh <app.apk|app.aab> -- every native library in the package
# must have its LOAD segments aligned to at least 16 KB (0x4000), or a phone with
# 16 KB pages cannot load it and Google Play refuses the bundle. See
# impl/src-tauri/.cargo/config.toml for why our own library needs a flag.
set -euo pipefail
PKG=${1:?usage: check-16k.sh <apk|aab>}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
unzip -q -o "$PKG" '*.so' -d "$T" 2>/dev/null || true
mapfile -t SOS < <(find "$T" -name '*.so' | sort)
[ "${#SOS[@]}" -gt 0 ] || { echo "::error::check-16k: no native library in $PKG"; exit 1; }
bad=0
for so in "${SOS[@]}"; do
  name=${so#"$T"/}
  min=$(readelf -lW "$so" | awk '/^ *LOAD/{print $NF}' | sort -u | while read -r a; do printf '%d\n' "$a"; done | sort -n | head -1)
  if [ -z "$min" ] || [ "$min" -lt 16384 ]; then
    echo "::error::check-16k: $name has LOAD alignment $(printf '0x%x' "${min:-0}"), needs 0x4000"; bad=1
  else
    echo "ok: $name aligned to $(printf '0x%x' "$min")"
  fi
done
# In an APK the libraries are stored uncompressed and mapped straight from the
# file, so where they START inside the zip must be a 16 KB boundary too. (An AAB
# is not installed as-is: Play builds the APKs and aligns them itself.)
case "$PKG" in *.apk)
  python3 - "$PKG" <<'PY' || bad=1
import struct, sys, zipfile
p = sys.argv[1]; z = zipfile.ZipFile(p); f = open(p, 'rb'); bad = 0
for i in z.infolist():
    if not i.filename.endswith('.so') or i.compress_type != 0:
        continue
    f.seek(i.header_offset); h = f.read(30); n, e = struct.unpack('<HH', h[26:30])
    off = i.header_offset + 30 + n + e
    if off % 16384:
        print(f'::error::check-16k: {i.filename} starts at {off} in the APK, not on a 16 KB boundary (zipalign -P 16)'); bad = 1
    else:
        print(f'ok: {i.filename} starts on a 16 KB boundary in the APK')
sys.exit(bad)
PY
  ;;
esac
exit $bad
