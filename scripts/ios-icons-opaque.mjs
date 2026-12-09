/**
 * ios-icons-opaque.mjs - make every iOS app icon an opaque RGB PNG.
 *
 * App Store Connect refuses an upload whose large app icon carries an alpha
 * channel ("Invalid large app icon ... can't be transparent or contain an alpha
 * channel"), whatever the alpha values are. `tauri icon` flattens `bg_color`
 * under the iOS set but still writes RGBA, with a few edge pixels at 254, so
 * the set it writes would be refused. Run after it (`make icons-app`).
 *
 * The background is the icon's own black (scripts/build-icons.mjs, COLORS),
 * so the few near-opaque pixels land on the colour already under them.
 * `test/ios-patch.test.ts` checks the committed set is RGB.
 *
 * usage: node scripts/ios-icons-opaque.mjs <dir with the iOS .png files>
 */

import sharp from 'sharp'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const BLACK = '#0A0A0A'

const dir = process.argv[2]
if (!dir) { console.error('usage: node scripts/ios-icons-opaque.mjs <dir>'); process.exit(2) }

const names = readdirSync(dir).filter((n) => n.endsWith('.png'))
if (!names.length) throw new Error(`ios icons: no .png in ${dir}`)

for (const n of names) {
  const f = join(dir, n)
  const out = await sharp(readFileSync(f)).flatten({ background: BLACK }).removeAlpha()
    .png({ compressionLevel: 9, palette: false }).toBuffer()
  // PNG colour type sits at byte 25: 2 = RGB, 6 = RGBA.
  if (out[25] !== 2) throw new Error(`ios icons: ${n} is still not plain RGB (colour type ${out[25]})`)
  writeFileSync(f, out)
}
console.log(`ios: ${names.length} icon(s) flattened to opaque RGB`)
