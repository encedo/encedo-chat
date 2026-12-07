import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SaveShort, beginSave, HOST_CHUNK, type SaveEnv, type HostFile } from '../lib/saveas.ts'

/**
 * The contract that matters is which errors mean what: a closed dialog is a
 * "no" and nothing is written, anything else the picker throws is not the
 * person's decision and the classic download takes over.
 */
const blob = new Blob(['hello'])
const err = (name: string) => Object.assign(new Error(name), { name })

function env(picker?: SaveEnv['picker']) {
  const downloads: Array<{ blob: Blob; name: string }> = []
  const e: SaveEnv = { picker, download: (b, n) => downloads.push({ blob: b, name: n }) }
  return { e, downloads }
}

test('with a picker, the bytes go through the handle in order and the anchor is not used', async () => {
  const trace: string[] = []
  const { e, downloads } = env(async ({ suggestedName }) => {
    trace.push('pick:' + suggestedName)
    return { createWritable: async () => ({ write: async () => { trace.push('write') }, close: async () => { trace.push('close') } }) }
  })
  const sink = await beginSave('raport.pdf', e)
  assert.equal(sink?.kind, 'picker')
  await sink!.write(blob)
  assert.deepEqual(trace, ['pick:raport.pdf', 'write', 'close'])
  assert.equal(downloads.length, 0)
})

test('closing the dialog is an answer: null, and nothing is written anywhere', async () => {
  const { e, downloads } = env(async () => { throw err('AbortError') })
  assert.equal(await beginSave('x.bin', e), null)
  assert.equal(downloads.length, 0)
})

test('any other refusal by the picker falls back to the classic download', async () => {
  for (const name of ['NotAllowedError', 'SecurityError', 'TypeError']) {
    const { e, downloads } = env(async () => { throw err(name) })
    const sink = await beginSave('x.bin', e)
    assert.equal(sink?.kind, 'download', name)
    await sink!.write(blob)
    assert.deepEqual(downloads, [{ blob, name: 'x.bin' }])
  }
})

test('no picker at all is the classic download, under the given name', async () => {
  const { e, downloads } = env()
  const sink = await beginSave('onchato-a.ecprofile', e)
  assert.equal(sink?.kind, 'download')
  await sink!.write(blob)
  assert.equal(downloads[0].name, 'onchato-a.ecprofile')
})

test('a write that fails in the picker path is reported, not papered over with a second copy', async () => {
  const { e, downloads } = env(async () => ({
    createWritable: async () => ({ write: async () => {}, close: async () => { throw new Error('disk full') } }),
  }))
  const sink = await beginSave('x.bin', e)
  await assert.rejects(() => sink!.write(blob), /disk full/)
  assert.equal(downloads.length, 0)
})

test('discard removes what the picker created, and is harmless everywhere else', async () => {
  let removed = 0
  const { e } = env(async () => ({ createWritable: async () => ({ write: async () => {}, close: async () => {} }), remove: async () => { removed++ } }))
  const sink = await beginSave('x.bin', e)
  await sink!.discard()
  assert.equal(removed, 1)
  const plain = await beginSave('x.bin', env().e)
  await plain!.discard()   // nothing to do, nothing thrown
  const noRemove = await beginSave('x.bin', env(async () => ({ createWritable: async () => ({ write: async () => {}, close: async () => {} }) })).e)
  await noRemove!.discard()
})

/** A host file that records what reaches it; `failAt` makes the n-th write throw; `onDisk` is what close() reports. */
function hostFile(failAt = -1, onDisk?: (written: number) => number | null) {
  const got: { chunks: Uint8Array[]; closed: number; aborted: number } = { chunks: [], closed: 0, aborted: 0 }
  const f: HostFile = {
    write: async (c) => { if (got.chunks.length === failAt) throw new Error('bridge down'); got.chunks.push(c) },
    close: async () => { got.closed++; return onDisk ? onDisk(got.chunks.reduce((n, c) => n + c.length, 0)) : undefined },
    abort: async () => { got.aborted++ },
  }
  return { f, got }
}

test('the phone host: the file crosses in order, in bounded chunks, then is closed; picker and anchor untouched', async () => {
  const size = HOST_CHUNK * 2 + 123
  const bytes = new Uint8Array(size).map((_, i) => i % 251)
  const { f, got } = hostFile()
  let picked = 0
  const { e, downloads } = env(async () => { picked++; throw err('AbortError') })
  const names: string[] = []
  e.host = async (n) => { names.push(n); return f }
  const sink = await beginSave('zdjecie.jpg', e)
  assert.equal(sink?.kind, 'host')
  await sink!.write(new Blob([bytes]))
  assert.deepEqual(names, ['zdjecie.jpg'])
  assert.deepEqual(got.chunks.map((c) => c.length), [HOST_CHUNK, HOST_CHUNK, 123])
  assert.deepEqual(Buffer.concat(got.chunks), Buffer.from(bytes), 'the bytes arrive whole and in order')
  assert.equal(got.closed, 1); assert.equal(got.aborted, 0)
  assert.equal(picked, 0); assert.equal(downloads.length, 0)
})

test('the phone host: a closed save screen is a "no", and a failure is a failure, not the anchor', async () => {
  const { e, downloads } = env()
  e.host = async () => null
  assert.equal(await beginSave('x.bin', e), null)
  e.host = async () => { throw new Error('no such command') }
  await assert.rejects(beginSave('x.bin', e), /no such command/)
  assert.equal(downloads.length, 0, 'the anchor does nothing on that WebView, so it is not a fallback')
})

test('the phone host: a write that breaks mid-file abandons it; discard abandons too', async () => {
  const { e } = env()
  const one = hostFile(1)
  e.host = async () => one.f
  const sink = await beginSave('x.bin', e)
  await assert.rejects(sink!.write(new Blob([new Uint8Array(HOST_CHUNK + 1)])), /bridge down/)
  assert.equal(one.got.aborted, 1); assert.equal(one.got.closed, 0)
  const two = hostFile()
  e.host = async () => two.f
  await (await beginSave('x.bin', e))!.discard()
  assert.equal(two.got.aborted, 1)
})

test('the phone host: a file the host measures short is a failure, not "saved"', async () => {
  // 0.8.16 on a phone: a profile export left 0 bytes while the app said saved,
  // and its owner uninstalled the only copy on the strength of it.
  const { e } = env()
  const empty = hostFile(-1, () => 0)
  e.host = async () => empty.f
  await assert.rejects((await beginSave('p.ocmig', e))!.write(new Blob([new Uint8Array(1218)])),
    (err: any) => err instanceof SaveShort && err.onDisk === 0 && err.sent === 1218)
  const whole = hostFile(-1, (n) => n)
  e.host = async () => whole.f
  await (await beginSave('p.ocmig', e))!.write(new Blob([new Uint8Array(1218)]))   // the right size: no complaint
  const unknown = hostFile(-1, () => null)
  e.host = async () => unknown.f
  await (await beginSave('p.ocmig', e))!.write(new Blob([new Uint8Array(1218)]))   // cannot measure: nothing claimed
})
