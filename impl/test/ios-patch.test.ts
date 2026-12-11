import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { planIcons, privacyInResources, iphoneOnly, iphoneOnlyInProject, pushEntitlement, hasPush, keepGzip, KEEP_GZIP, ringInProject } from '../src-tauri/ios/patch.mjs'

/**
 * The 18 names `tauri ios init` writes into AppIcon.appiconset, taken from the
 * real generated project (tauri-cli 2.11.x) on 2026-09-22. They live here so a
 * template change breaks a test on a laptop rather than an iOS build on a Mac
 * — and so the set this patcher depends on is written down where a reader can
 * see it without an Apple toolchain.
 */
const GENERATED = [
  'AppIcon-20x20@1x.png', 'AppIcon-20x20@2x-1.png', 'AppIcon-20x20@2x.png', 'AppIcon-20x20@3x.png',
  'AppIcon-29x29@1x.png', 'AppIcon-29x29@2x-1.png', 'AppIcon-29x29@2x.png', 'AppIcon-29x29@3x.png',
  'AppIcon-40x40@1x.png', 'AppIcon-40x40@2x-1.png', 'AppIcon-40x40@2x.png', 'AppIcon-40x40@3x.png',
  'AppIcon-60x60@2x.png', 'AppIcon-60x60@3x.png',
  'AppIcon-76x76@1x.png', 'AppIcon-76x76@2x.png',
  'AppIcon-83.5x83.5@2x.png',
  'AppIcon-512@2x.png',
  'Contents.json',
]

test('every icon the generated set references is one we actually ship', () => {
  const ours = readdirSync(new URL('../src-tauri/icons/ios', import.meta.url))
  const planned = planIcons(ours, GENERATED)
  // Contents.json is the manifest, not an icon: it names the files and must not
  // be overwritten, so it has no business in the copy list.
  assert.ok(!planned.includes('Contents.json'))
  assert.equal(planned.length, GENERATED.length - 1)
})

test('a template that asks for an icon we do not have stops the build', () => {
  assert.throws(
    () => planIcons(['AppIcon-20x20@1x.png'], ['AppIcon-20x20@1x.png', 'AppIcon-1024x1024@1x.png']),
    /do not have: AppIcon-1024x1024@1x\.png/,
  )
})

test('an icon of ours the template never references stops the build too', () => {
  // The dangerous direction: copying a file into a set nothing reads looks like
  // it worked and leaves the home screen unchanged.
  assert.throws(
    () => planIcons(['AppIcon-20x20@1x.png', 'AppIcon-ancient@1x.png'], ['AppIcon-20x20@1x.png']),
    /does not reference: AppIcon-ancient@1x\.png/,
  )
})

test('an empty side is a broken checkout, not an empty plan', () => {
  assert.throws(() => planIcons([], GENERATED), /icons\/ios holds no \.png/)
  assert.throws(() => planIcons(['AppIcon-20x20@1x.png'], ['Contents.json']), /appiconset holds no \.png/)
})

// ---- App Store Connect's refusals, checked before an upload finds them ------

const ICONS = new URL('../src-tauri/icons/ios/', import.meta.url)
/** PNG colour type, byte 25 of the file: 2 = RGB, 6 = RGBA. */
const colourType = (buf: Buffer) => buf[25]

test('every iOS icon is opaque RGB - App Store Connect refuses an alpha channel', () => {
  const pngs = readdirSync(ICONS).filter((n) => n.endsWith('.png'))
  assert.ok(pngs.length >= 18)
  for (const n of pngs) {
    const buf = readFileSync(new URL(n, ICONS))
    assert.equal(buf.subarray(1, 4).toString(), 'PNG', `${n} is not a PNG`)
    assert.equal(colourType(buf), 2, `${n} has colour type ${colourType(buf)}, not RGB - run scripts/ios-icons-opaque.mjs`)
  }
})

test('the colour-type check reads an RGBA file as RGBA', () => {
  // The negative half: the byte the check reads really is the colour type.
  const rgba = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')
  assert.equal(colourType(rgba), 6)
})

const PRIVACY = readFileSync(new URL('../src-tauri/ios/PrivacyInfo.xcprivacy', import.meta.url), 'utf8')
/** The value element right after a <key> in a flat plist. */
const after = (xml: string, key: string) => xml.match(new RegExp(`<key>${key}</key>\\s*(<[^>]+/>|<(\\w+)>[\\s\\S]*?</\\2>)`))?.[1]

test('the privacy manifest declares no tracking, only the ring\'s push token, and why it reads file timestamps', () => {
  assert.equal(after(PRIVACY, 'NSPrivacyTracking'), '<false/>')
  assert.equal(after(PRIVACY, 'NSPrivacyTrackingDomains'), '<array/>')
  // The push token of the ring (SPEC 7.6), and nothing else: one entry, not linked, not tracking.
  const collected = after(PRIVACY, 'NSPrivacyCollectedDataTypes') ?? ''
  assert.equal(collected.match(/<key>NSPrivacyCollectedDataType<\/key>/g)?.length, 1)
  assert.equal(after(collected, 'NSPrivacyCollectedDataType'), '<string>NSPrivacyCollectedDataTypeDeviceID</string>')
  assert.equal(after(collected, 'NSPrivacyCollectedDataTypeLinked'), '<false/>')
  assert.equal(after(collected, 'NSPrivacyCollectedDataTypeTracking'), '<false/>')
  assert.match(collected, /<key>NSPrivacyCollectedDataTypePurposes<\/key>\s*<array>\s*<string>NSPrivacyCollectedDataTypePurposeAppFunctionality<\/string>\s*<\/array>/)
  assert.match(PRIVACY, /<string>NSPrivacyAccessedAPICategoryFileTimestamp<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>C617\.1<\/string>/)
})

test('the plist reader finds what is there and nothing that is not', () => {
  assert.equal(after('<key>A</key><true/>', 'A'), '<true/>')
  assert.equal(after('<key>A</key><true/>', 'B'), undefined)
})

test('a project bundles the privacy manifest only with a Resources build file', () => {
  const bundled = '\t\t62111DA0A63CFBF9B4C47817 /* PrivacyInfo.xcprivacy in Resources */ = {isa = PBXBuildFile; fileRef = B76E677B9D8AE36179462E41 /* PrivacyInfo.xcprivacy */; };'
  const knownOnly = '\t\tB76E677B9D8AE36179462E41 /* PrivacyInfo.xcprivacy */ = {isa = PBXFileReference; path = PrivacyInfo.xcprivacy; sourceTree = "<group>"; };'
  assert.ok(privacyInResources(bundled))
  assert.ok(!privacyInResources(knownOnly), 'a file reference alone does not ship the file')
  assert.ok(!privacyInResources(''))
})

test('project.yml is limited to the iPhone beside the target\'s own settings', () => {
  // The shape of Tauri's template (gen/apple/project.yml, tauri-cli 2.12).
  const yml = [
    'targets:', '  onchato_iOS:', '    settings:', '      base:',
    '        ENABLE_BITCODE: false', '        ARCHS: [arm64]', '      groups: [app]', '',
  ].join('\n')
  const out = iphoneOnly(yml)
  assert.match(out, /\n {8}ENABLE_BITCODE: false\n {8}TARGETED_DEVICE_FAMILY: "1"\n {8}ARCHS/)
  assert.equal(iphoneOnly(out), out, 'a second run changes nothing')
  assert.match(iphoneOnly(yml.replace('ARCHS: [arm64]', 'TARGETED_DEVICE_FAMILY: "1,2"')), /TARGETED_DEVICE_FAMILY: "1"\n/)
  assert.throws(() => iphoneOnly('targets:\n  onchato_iOS:\n'), /ENABLE_BITCODE/)
})

test('a project builds for the iPhone only when every family setting is 1', () => {
  const one = '\t\t\t\tTARGETED_DEVICE_FAMILY = 1;\n'
  const both = '\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";\n'
  assert.ok(iphoneOnlyInProject(one + one))
  assert.ok(!iphoneOnlyInProject(both), 'the XcodeGen default is iPhone and iPad')
  assert.ok(!iphoneOnlyInProject(one + both), 'one configuration left on both is not iPhone only')
  assert.ok(!iphoneOnlyInProject(''), 'no setting at all proves nothing')
})

test('the iOS plist carries the export answer App Store Connect recorded: false', () => {
  // `true` without an approved compliance code fails the upload (90592);
  // `false` is what the questionnaire produced for 0.8.19 (2026-12-09).
  const plist = readFileSync(new URL('../src-tauri/Info.ios.plist', import.meta.url), 'utf8').replace(/<!--[\s\S]*?-->/g, '')
  const keys = [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1])
  assert.ok(keys.includes('NSCameraUsageDescription'), 'the key reader sees the keys that are there')
  assert.equal(after(plist, 'ITSAppUsesNonExemptEncryption'), '<false/>')
  assert.equal(keys.filter((k) => k === 'ITSAppUsesNonExemptEncryption').length, 1)
})

// ---- the ring (SPEC 7.6) ---------------------------------------------------

// The target's entitlements block as Tauri's template writes it (gen/apple/project.yml, 2026-12-11).
const ENT_YML = '    info:\n      path: onchato_iOS/Info.plist\n    entitlements:\n      path: onchato_iOS/onchato_iOS.entitlements\n    scheme:\n      environmentVariables:\n'

test('the ring: aps-environment goes into project.yml, where XcodeGen writes the entitlements file from', () => {
  const out = pushEntitlement(ENT_YML)
  assert.ok(out.includes('    entitlements:\n      path: onchato_iOS/onchato_iOS.entitlements\n      properties:\n        aps-environment: production\n    scheme:'))
  assert.equal(pushEntitlement(out), out, 'twice changes nothing')
  assert.throws(() => pushEntitlement(ENT_YML.replace('    scheme:', '      properties:\n        x: true\n    scheme:')), /already has entitlement properties/)
  assert.throws(() => pushEntitlement('    info:\n      path: x\n'), /no `entitlements:` block/)
})

test('the ring: the entitlements XcodeGen wrote are checked for aps-environment production', () => {
  const written = '<plist version="1.0">\n<dict>\n\t<key>aps-environment</key>\n\t<string>production</string>\n</dict>\n</plist>'
  assert.equal(hasPush(written), true)
  assert.equal(hasPush('<plist version="1.0">\n<dict/>\n</plist>'), false)
  assert.equal(hasPush(written.replace('production', 'development')), false)
})

test('the ring: the linker flag that keeps Firebase\'s gzip category goes into the target, once', () => {
  const yml = '    settings:\n      base:\n        ENABLE_BITCODE: false\n        ARCHS: [arm64]\n'
  const out = keepGzip(yml)
  assert.ok(out.includes(`        OTHER_LDFLAGS: $(inherited) ${KEEP_GZIP}\n`))
  assert.equal(keepGzip(out), out)
  // With the device-family line in place too (the order patch.mjs runs them in).
  assert.ok(keepGzip(iphoneOnly(yml)).includes('TARGETED_DEVICE_FAMILY: "1"'))
  assert.throws(() => keepGzip('        OTHER_LDFLAGS: -ObjC\n        ENABLE_BITCODE: false\n'), /already sets OTHER_LDFLAGS/)
  assert.throws(() => keepGzip('        ARCHS: [arm64]\n'), /no `ENABLE_BITCODE: false`/)
})

test('the ring: a regenerated project is checked for the flag AND the strings', () => {
  const flag = `OTHER_LDFLAGS = "$(inherited) ${KEEP_GZIP}";`
  const strings = 'A1 /* Localizable.strings in Resources */ = {isa = PBXBuildFile; fileRef = B2 /* Localizable.strings */; };'
  assert.equal(ringInProject(flag + '\n' + strings), true)
  assert.equal(ringInProject(flag), false)
  assert.equal(ringInProject(strings), false)
  // A file the project merely knows about is not bundled.
  assert.equal(ringInProject(flag + '\nB2 /* Localizable.strings */ = {isa = PBXVariantGroup;'), false)
})

test('the ring: the alert strings exist in both languages and name both keys', () => {
  for (const lang of ['en', 'pl']) {
    const t = readFileSync(new URL(`../src-tauri/ios/${lang}.lproj/Localizable.strings`, import.meta.url), 'utf8')
    assert.match(t, /^"ring\.title" = "onchato";$/m)
    assert.match(t, /^"ring\.body" = "[^"]+";$/m)
  }
  // The keys the broker sends are these keys.
  const fcm = readFileSync(new URL('../../infra/ring/fcm.mjs', import.meta.url), 'utf8')
  assert.ok(fcm.includes("'title-loc-key': 'ring.title'") && fcm.includes("'loc-key': 'ring.body'"))
})
