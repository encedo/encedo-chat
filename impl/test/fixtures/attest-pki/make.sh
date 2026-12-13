#!/bin/sh
# A test PKI for test/attest.test.ts, shaped like Encedo's: a root, the two
# device CAs under their real common names, a third CA of another branch, and
# one device key with a certificate from each. P-256 throughout. Never trusted
# by the app: the test passes this root's fingerprint explicitly.
#   sh make.sh   (writes pki.json next to this file)
set -e
d=$(mktemp -d); cd "$d"
ec() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1.key" 2>/dev/null; }
ca_ext="basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash"
dev_ext="basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
subjectKeyIdentifier=hash"
printf '%s\n' "$ca_ext" > ca.ext; printf '%s\n' "$dev_ext" > dev.ext
ec root; openssl req -new -x509 -key root.key -subj "/C=UK/O=Test/CN=Test Root CA" -days 3650 -out root.crt -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
sub() { # name cn issuer ext
  ec "$1"; openssl req -new -key "$1.key" -subj "/C=UK/O=Test/CN=$2" -out "$1.csr"
  openssl x509 -req -in "$1.csr" -CA "$3.crt" -CAkey "$3.key" -set_serial 0x$(openssl rand -hex 8) -days 3650 -extfile "$4" -out "$1.crt" 2>/dev/null
}
sub custody "Encedo Custody CA" root ca.ext
sub epa "Encedo EPA Custody CA" root ca.ext
sub signer "Encedo Signer CA" root ca.ext
ec device; openssl req -new -key device.key -subj "/C=UK/O=Test/CN=HEM test device" -out device.csr
for i in custody epa signer root; do
  openssl x509 -req -in device.csr -CA "$i.crt" -CAkey "$i.key" -set_serial 0x$(openssl rand -hex 8) -days 3650 -extfile dev.ext -out "dev-$i.crt" 2>/dev/null
done
openssl pkcs8 -topk8 -nocrypt -in device.key -out device.p8
out="$OLDPWD/pki.json"
node -e '
const fs = require("fs"), c = require("crypto")
const der = (f) => Buffer.from(fs.readFileSync(f, "utf8").replace(/-----[^-]+-----|\s/g, ""), "base64")
const pem = (f) => fs.readFileSync(f, "utf8").trim()
const o = { cas: { root: pem("root.crt"), custody: pem("custody.crt"), epa: pem("epa.crt"), signer: pem("signer.crt") },
  rootSha256: c.createHash("sha256").update(der("root.crt")).digest("hex"),
  device: { pkcs8: pem("device.p8") },
  certs: Object.fromEntries(["custody", "epa", "signer", "root"].map((i) => [i, der("dev-" + i + ".crt").toString("base64")])) }
fs.writeFileSync(process.argv[1], JSON.stringify(o, null, 1) + "\n")
' "$out"
rm -rf "$d"
echo "wrote $out"
