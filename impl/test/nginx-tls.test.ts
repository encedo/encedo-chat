import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Every onchato HTTPS server takes its TLS from one snippet
// (infra/nginx/onchato-tls.conf: TLS 1.3 only, HSTS), and HSTS has one trap:
// add_header does not inherit into a location that has an add_header of its
// own, so such a location answers WITHOUT the server-level HSTS unless it
// includes snippets/onchato-hsts.conf. A new location with its own headers is
// exactly the change that forgets it - this test is what notices.

const root = new URL('../../', import.meta.url)
const read = (p: string) => readFileSync(new URL(p, root), 'utf8')
const SITES = [
  'infra/nginx/onchato.com',
  'infra/nginx/relay-node.conf',
  'node/nginx/home-site.conf',
  'node/nginx/onchato-app.conf',
  'node/nginx/onchato-extra-profile.conf',
  'node/nginx/onchato-extra-store.conf',
  'node/nginx/onchato-extra-enroll.conf',
]

const noComments = (conf: string) => conf.replace(/#[^\n]*/g, '')

/** Blocks opened by a line matching `head`, with the text at their OWN level (nested blocks cut out). */
function blocks(conf: string, head: RegExp): Array<{ where: string; own: string }> {
  const src = noComments(conf), out: Array<{ where: string; own: string }> = []
  const re = new RegExp(head.source + '([^{;]*)\\{', 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    let i = m.index + m[0].length, depth = 1, own = ''
    while (depth && i < src.length) {
      const c = src[i++]
      if (c === '{') depth++
      else if (c === '}') depth--
      else if (depth === 1) own += c
    }
    out.push({ where: (m[0].replace('{', '')).trim(), own })
  }
  return out
}

/** Locations with their own add_header and no HSTS include. */
export function missingHsts(conf: string): string[] {
  return blocks(conf, /\blocation\s+/)
    .filter(({ own }) => /^\s*add_header\s/m.test(own) && !/include\s+snippets\/onchato-hsts\.conf\s*;/.test(own))
    .map(({ where }) => where)
}

/** HTTPS servers that do not take their TLS from the snippet, or set it themselves. */
export function offSnippet(conf: string): string[] {
  return blocks(conf, /\bserver\s*/)
    .filter(({ own }) => /listen\s+[^;]*\b443\b[^;]*\bssl\b/.test(own))
    .filter(({ own }) => !/include\s+snippets\/onchato-tls\.conf\s*;/.test(own)
      || /\bssl_protocols\b|options-ssl-nginx\.conf/.test(own))
    .map(({ own }) => /server_name\s+([^;]+);/.exec(own)?.[1] ?? '?')
}

test('the checks see a location that lost HSTS and a server that sets its own TLS', () => {
  const good = 'server { listen 443 ssl; server_name a; include snippets/onchato-tls.conf;\n'
    + ' location / {\n add_header X-A 1;\n include snippets/onchato-hsts.conf;\n }\n location /r { return 301 /; }\n}'
  assert.deepEqual(missingHsts(good), [])
  assert.deepEqual(offSnippet(good), [])
  const bad = 'server { listen 443 ssl; server_name b; ssl_protocols TLSv1.2 TLSv1.3;\n'
    + ' location /x {\n add_header X-A 1;\n if ($a) { include snippets/onchato-hsts.conf; }\n }\n}'
  assert.deepEqual(missingHsts(bad), ['location /x'], 'an include only inside a nested if does not count')
  assert.deepEqual(offSnippet(bad), ['b'])
  // A commented-out include is no include.
  assert.deepEqual(missingHsts('location /y {\n add_header X 1;\n # include snippets/onchato-hsts.conf;\n}'), ['location /y'])
})

for (const f of SITES) {
  test(`${f}: every location with its own add_header repeats HSTS`, () => {
    assert.deepEqual(missingHsts(read(f)), [])
  })
  test(`${f}: every HTTPS server takes its TLS from onchato-tls.conf`, () => {
    assert.deepEqual(offSnippet(read(f)), [])
  })
}

test('onchato-tls.conf: TLS 1.3 only, no named group, the same HSTS as onchato-hsts.conf', () => {
  const tls = noComments(read('infra/nginx/onchato-tls.conf'))
  assert.match(tls, /^\s*ssl_protocols\s+TLSv1\.3\s*;/m)
  // Naming X25519MLKEM768 stops nginx on OpenSSL 3.0; the default offers it on 3.5.
  assert.doesNotMatch(tls, /ssl_ecdh_curve|ssl_conf_command\s+Groups/)
  const hsts = (s: string) => /add_header\s+Strict-Transport-Security\s+"([^"]+)"\s+always\s*;/.exec(s)?.[1]
  const value = hsts(tls)
  assert.ok(value && /max-age=31536000/.test(value), 'one year')
  assert.doesNotMatch(value!, /preload|includeSubDomains/, 'this host only, no preload (decided 2026-12-31)')
  assert.equal(hsts(noComments(read('infra/nginx/onchato-hsts.conf'))), value)
})

test('the Docker node ships both snippets on an OpenSSL 3.5 base', () => {
  const df = read('node/nginx/Dockerfile'), ignore = read('node/nginx/Dockerfile.dockerignore')
  assert.match(df, /^FROM nginx:[0-9.]+-trixie\s*$/m)
  for (const f of ['onchato-tls.conf', 'onchato-hsts.conf']) {
    assert.match(df, new RegExp(`COPY [^\\n]*infra/nginx/${f.replace('.', '\\.')}[^\\n]*/etc/nginx/snippets/`))
    assert.match(ignore, new RegExp(`^!infra/nginx/${f.replace('.', '\\.')}$`, 'm'))
  }
})
