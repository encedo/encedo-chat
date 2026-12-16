const path = require('path')
const webpack = require('webpack')
const HtmlWebpackPlugin = require('html-webpack-plugin')
const crypto = require('crypto')
const { execSync } = require('child_process')

// Which build is this? Stamped in so a screenshot or a bug report identifies the
// code that produced it — the version alone cannot, because several builds carry
// one version. A tree with no git (a tarball, a container without .git) still
// builds; it just says `nogit` instead of a hash.
const VERSION = require('../package.json').version
const COMMIT = (() => {
  try {
    const h = execSync('git rev-parse --short=8 HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    // A dirty tree is not the commit it claims to be, and saying so costs one character.
    const dirty = execSync('git status --porcelain', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    return h + (dirty ? '+' : '')
  } catch { return 'nogit' }
})()

// Browser build of the web GUI. No node polyfills (engine is WebCrypto),
// top-level await. Minified in production, readable in development.
module.exports = (_env, argv) => {
  const prod = argv.mode === 'production'
  // `?keys=1` prints the protocol's secret material (lib/protolog.ts). It is an
  // auditor's tool, and the switch is compile-time: built without it the branch
  // is `false && ...`, the minifier removes it, and no URL can bring it back.
  // A production build leaves it OUT unless asked - that is what the host
  // deploys and what CI and approve-web reproduce, all three with no variable
  // set, so the CID of a release is the CID of a bundle without it.
  // EC_ALLOW_KEYS=1 makes an audit build that has it (a different bundle, a
  // different CID, never the release); the dev server has it unless =0.
  const allowKeys = process.env.EC_ALLOW_KEYS === '1' || (!prod && process.env.EC_ALLOW_KEYS !== '0')
  if (prod) console.log(allowKeys
    ? '[build] AUDIT BUILD: ?keys=1 prints key material - never deploy this bundle as a release'
    : '[build] ?keys=1 compiled out - no key material can be printed by this bundle')
  // The network profile (lib/network.ts): the store, the manifest, the feedback
  // sink, where invite links point. `infra/network.json` is the public network;
  // EC_NETWORK_PROFILE=<file> builds for another one. Read as text here and
  // validated by the app at start, so a broken file stops the app with the
  // reason instead of half-pointing it somewhere.
  const profilePath = process.env.EC_NETWORK_PROFILE
    ? path.resolve(process.env.EC_NETWORK_PROFILE)
    : path.resolve(__dirname, '..', '..', 'infra', 'network.json')
  const profileText = require('fs').readFileSync(profilePath, 'utf8')
  const profile = JSON.parse(profileText)
  if (process.env.EC_NETWORK_PROFILE) console.log(`[build] network profile ${profilePath} (network ${profile.networkId})`)
  // EC_OPERATOR_BUILD=1: the copy an operator's node serves (release asset
  // onchato-web-operator-<tag>.tar.gz). Same code; the page also loads
  // network.js, the node's signed network profile, which app.ts adopts.
  const operatorBuild = process.env.EC_OPERATOR_BUILD === '1'
  if (operatorBuild) console.log('[build] operator copy: reads network.js beside the page')
  return {
    context: path.resolve(__dirname),
    entry: { app: './src/app.ts' },
    // content-hash in prod so every deploy busts the browser cache (index.html,
    // served fresh, points at the new name); stable name in dev for clean HMR.
    // EC_OUT builds somewhere else than dist/ (the network-neutrality check builds
    // a throwaway bundle and must not overwrite the one the harness serves).
    output: { filename: prod ? '[name].[contenthash].bundle.js' : '[name].bundle.js', path: process.env.EC_OUT ? path.resolve(process.env.EC_OUT) : path.resolve(__dirname, 'dist'), clean: true },
    resolve: {
      extensions: ['.ts', '.js', '.mjs'],
      // The HEM SDK dynamically imports node:https/http/url only in its Node path
      // (the browser uses fetch). Strip the node: scheme, then map to empty.
      fallback: {
        crypto: false, stream: false, buffer: false, path: false, fs: false, os: false,
        https: false, http: false, url: false, net: false, tls: false, zlib: false,
      },
    },
    module: {
      rules: [
        {
          test: /\.ts$/,
          use: { loader: 'babel-loader', options: { presets: ['@babel/preset-typescript'], plugins: ['@babel/plugin-transform-block-scoping'], compact: prod } },
          resolve: { fullySpecified: false },
        },
        {
          test: /\.(js|mjs)$/,
          use: { loader: 'babel-loader', options: { plugins: ['@babel/plugin-transform-block-scoping'], compact: prod } },
          resolve: { fullySpecified: false },
        },
        // core-rs (eh2/wasm.ts): INLINED into the bundle as a data: URL, so the
        // encryption engine is covered by the bundle's SRI like every line of
        // JS. As a separate file it was fetched and instantiated with nothing
        // checking it: a host could swap core.wasm and leave index.html - and
        // its signed CID - unchanged. ~140 KB of module, ~190 KB as base64.
        { test: /\.wasm$/, type: 'asset/inline' },
      ],
    },
    plugins: [
      // The favicon, into a directory the build empties on every run.
      //
      // `output.clean` wipes dist/, and dist/ IS the web root — so a favicon
      // copied there by hand lives until the next deploy and then 404s, quietly,
      // for as long as it takes somebody to notice a missing tab icon. Copying
      // it here makes it part of the build rather than part of somebody's
      // memory. A hand-written plugin rather than copy-webpack-plugin: this is
      // one file, and the dependency would be the larger thing.
      {
        apply(compiler) {
          compiler.hooks.afterEmit.tap('copy-favicon', () => {
            const fs = require('fs')
            fs.copyFileSync(
              path.resolve(__dirname, 'favicon.ico'),
              path.resolve(compiler.options.output.path, 'favicon.ico'),
            )
            // The rest of the icon set travels the same way, for the same
            // reason. `icons/` is generated (scripts/build-icons.mjs) and is
            // small enough that copying it whole beats listing names that will
            // change the next time somebody adds a size.
            fs.cpSync(
              path.resolve(__dirname, 'icons'),
              path.resolve(compiler.options.output.path, 'icons'),
              { recursive: true },
            )
          })
        },
      },
      new webpack.DefinePlugin({
        __EC_ALLOW_KEYS__: JSON.stringify(allowKeys),
        __EC_OPERATOR__: JSON.stringify(operatorBuild),
        // The network this build derives its topics for (SPEC.md 5.1): the
        // profile's, unless EC_NETWORK overrides it for development. The
        // installed app has no flag for it, by design.
        __EC_NETWORK__: JSON.stringify(process.env.EC_NETWORK || profile.networkId),
        __EC_NETWORK_PROFILE__: JSON.stringify(profileText),
        // The desktop's connection diary on disk (SPEC.md 10). On by
        // default - it is the one witness to "no dot in the morning" - and a
        // deployment that wants no plain record of contact presence on disk
        // builds with EC_DIARY=0: the writes are compiled out, the in-memory
        // ring and the copy button stay.
        __EC_DIARY__: JSON.stringify(process.env.EC_DIARY !== '0'),
        // The operator's offline root key, public half (ARCHITECTURE.md,
        // Distribution): what the release manifest is verified against.
        __EC_ROOT_PUB__: JSON.stringify(require('fs').readFileSync(path.resolve(__dirname, '..', '..', 'infra', 'root.pub'), 'utf8').trim()),
        __EC_VERSION__: JSON.stringify(VERSION),
        __EC_COMMIT__: JSON.stringify(COMMIT),
      }),
      new webpack.NormalModuleReplacementPlugin(/^node:/, (r) => { r.request = r.request.replace(/^node:/, '') }),
      // EC_NODES=<file> compiles in another node list than infra/nodes.json -
      // with EC_NETWORK_PROFILE, everything a build for another network changes.
      ...(process.env.EC_NODES ? [new webpack.NormalModuleReplacementPlugin(/infra[\\/]nodes\.json$/, (r) => { r.request = path.resolve(process.env.EC_NODES) })] : []),
      // ONE bundle, no lazily loaded chunks. The SRI below pins only the
      // <script> tags of index.html; a chunk the webpack runtime fetches later
      // carries no integrity, and `script-src 'self'` lets any file from this
      // origin run. The engines' glue (eh2/wasm.ts, eh2/native.ts) was exactly
      // such a chunk, so a host could swap the encryption engine and leave
      // index.html - and its signed CID - byte for byte the same. With one
      // bundle, index.html's CID covers every line of JS. Cost: ~7 KB loaded
      // up front that used to load on demand.
      new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 }),
      // The app page takes two values from the network profile: the home link
      // the markup carries so that it survives a dead bundle (app.ts sets the
      // same one at start).
      new HtmlWebpackPlugin({ template: './index.html', filename: 'index.html', chunks: ['app'],
        templateParameters: { netHome: profile.home, netHomeHost: new URL(profile.home).host, operatorBuild } }),
      // The CSP in index.html names the inline script by HASH, and the hash has
      // to be of what is EMITTED: html-webpack-plugin minifies the page, so a
      // hash taken from the source file is wrong by a few characters and the
      // browser silently refuses the script — the theme then applies from the
      // bundle instead, one frame late, which looks like a flash rather than
      // like a policy error. So it is computed here, after the page is final.
      //
      // Deliberately not a dependency: twenty lines against a package, on a
      // step that has to stay understandable — the whole point of the policy is
      // that somebody can read what it allows.
      {
        apply(compiler) {
          // Subresource Integrity, liczone na SAMYM KOŃCU potoku.
          //
          // Bez SRI `index.html` zobowiązuje się tylko do NAZWY pliku: hash w
          // nazwie jest webpacka i nikt go nie sprawdza, więc serwer może pod tą
          // samą nazwą oddać co innego. Z SRI przeglądarka sama odmawia
          // wykonania niezgodnego skryptu — a wtedy opublikowanie CID-a samego
          // `index.html` domyka cały łańcuch: jeden mały plik ręczy
          // kryptograficznie za 1,4 MB reszty.
          //
          // Etap REPORT, a nie hak html-webpack-plugin: w trybie produkcyjnym
          // zawartość assetów jest finalizowana PÓŹNIEJ (minifikacja, wyciąganie
          // licencji, `realContentHash`), więc hash policzony wcześniej nie
          // zgadza się z plikiem, który wyjdzie na dysk. Sprawdzone — pierwsza
          // wersja tego kodu wpisywała do HTML-a hash nieistniejącej treści.
          compiler.hooks.compilation.tap('Sri', (compilation) => {
            const { Compilation, sources } = compiler.webpack
            compilation.hooks.processAssets.tap(
              { name: 'Sri', stage: Compilation.PROCESS_ASSETS_STAGE_REPORT },
              (assets) => {
                for (const name of Object.keys(assets)) {
                  if (!name.endsWith('.html')) continue
                  const before = assets[name].source().toString()
                  const after = before.replace(/<script([^>]*?)src="([^"]+\.bundle\.js)"([^>]*)>/g,
                    (tag, pre, src, post) => {
                      const asset = assets[src]
                      if (!asset) throw new Error(`SRI: brak assetu ${src}`)
                      const sri = crypto.createHash('sha384').update(asset.source()).digest('base64')
                      return `<script${pre}src="${src}"${post} integrity="sha384-${sri}">`
                    })
                  if (after !== before) compilation.updateAsset(name, new sources.RawSource(after))
                }
              })
          })
          compiler.hooks.compilation.tap('CspHashes', (compilation) => {
            HtmlWebpackPlugin.getHooks(compilation).beforeEmit.tapAsync('CspHashes', (data, cb) => {
              const hashes = []
              data.html = data.html.replace(/<script>([\s\S]*?)<\/script>/g, (m, body) => {
                hashes.push(`'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`)
                return m
              })
              if (data.html.includes('__CSP_SCRIPT_HASHES__')) {
                data.html = data.html.replace('__CSP_SCRIPT_HASHES__', hashes.join(' '))
              } else if (hashes.length && data.outputName === 'index.html') {
                // The placeholder is how the policy learns about inline scripts.
                // Losing it means shipping a page whose own script is refused.
                cb(new Error('index.html has inline scripts but no __CSP_SCRIPT_HASHES__ in its CSP'))
                return
              }
              cb(null, data)
            })
          })
        },
      },
      // The companion page, beside the landing rather than in `docs/`: pages
      // that get SERVED live where the build looks for them, and `docs/` holds
      // the three specifications that go to the cryptographer. It was in the
      // wrong tree, which is why it had no URL for six days.
      new HtmlWebpackPlugin({ template: './how.html', filename: 'how.html', chunks: [], inject: false, minify: false }),
      new HtmlWebpackPlugin({ template: './privacy.html', filename: 'privacy.html', chunks: [], inject: false, minify: false }),
      new HtmlWebpackPlugin({ template: './terms.html', filename: 'terms.html', chunks: [], inject: false, minify: false }),
      // Where a company network's sign-in comes back (relay/oidc.mjs): hands the
      // code to the app's window and closes. Its own inline script, hashed into its CSP.
      new HtmlWebpackPlugin({ template: './oidc.html', filename: 'oidc.html', chunks: [], inject: false, minify: false }),
      // The public landing page, carried through verbatim: no chunks, no
      // injection, no minifier. It has no bundle — the whole point is that a
      // first-time visitor downloads a few KB of HTML rather than 1.2 MiB of
      // libp2p — and `index.html` deliberately stays the APP, so the desktop
      // and Android builds, which load dist/index.html, are untouched by this.
      // Which page is served at `/` is a decision for the WEB deploy alone; see
      // infra/README.md for the nginx mapping.
      new HtmlWebpackPlugin({ template: './landing.html', filename: 'landing.html', chunks: [], inject: false, minify: false,
        // The one substitution the landing takes: the version is known HERE, at
        // build time, so the page does not have to ask a third party what it is.
        templateParameters: { version: VERSION } }),
    ],
    // Every build was cold, and the work is not small: the .js/.mjs rule below
    // has no `exclude`, so ~920 node_modules files (libp2p, 3.3 MiB) go through
    // Babel and then Terser each time — ~40 CPU-seconds, which is ~3 minutes on
    // the 2-vCPU deploy host. Caching that costs nothing: same input, same
    // output, just not recomputed.
    //
    // The directory is deliberately NOT the default (`node_modules/.cache`):
    // deploying runs `npm ci`, which DELETES node_modules, so the default cache
    // could never survive to the build that needs it. `buildDependencies` makes
    // a change to this file invalidate everything, so the cache cannot serve a
    // stale config.
    cache: {
      type: 'filesystem',
      cacheDirectory: path.resolve(__dirname, '../.webpack-cache'),
      buildDependencies: { config: [__filename] },
      // A build with another node list (EC_NODES) keeps its own cache: a module
      // replacement is not part of what the cache keys on, so a shared one could
      // hand the public list to a build for another network, or the reverse.
      name: `${argv.mode || 'none'}${process.env.EC_NODES ? '-nodes-' + crypto.createHash('sha256').update(path.resolve(process.env.EC_NODES)).digest('hex').slice(0, 8) : ''}`,
    },
    optimization: { minimize: prod },
    performance: { hints: false },
    experiments: { topLevelAwait: true },
    devServer: {
      port: 3000,
      hot: true,
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
    },
  }
}
