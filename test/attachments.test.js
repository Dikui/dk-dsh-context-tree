import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The plain-script module loader cannot import a testable ESM. Load the exact
// shipped attachment factory through its markers, as the mask tests do.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const factory = source.match(/\/\* dc:attach:start \*\/([\s\S]+?)\/\* dc:attach:end \*\//)?.[1]
assert.ok(factory, 'the shipped draft attachment restorer must be available')
const { createDraftImageRestorer, prepareDraftImages, restoreDraftAttachments } = new Function(
  factory + '\nreturn { createDraftImageRestorer, prepareDraftImages, restoreDraftAttachments }',
)()

const image = {
  attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'image.png',
}
const bytes = new Uint8Array([1, 2, 3])
const staged = { data: bytes, name: 'image.png', type: 'image/png' }

function readFixture(overrides = {}) {
  const reads = []
  const session = {
    sessionId: 's',
    readAttachment: async ref => { reads.push(ref); return { ok: true, value: { data: bytes } } },
    ...overrides,
  }
  return { reads, session, options: { session, images: [image], makeFile: (data, name, type) => ({ data, name, type }) } }
}

function stageFixture(overrides = {}) {
  const calls = { drafts: [], added: [], released: [] }
  const session = {
    sessionId: 's', getSnapshot: () => ({ subagent: null }),
    readAttachment: async () => ({ ok: true, value: { data: bytes } }), ...overrides.session,
  }
  const conversation = {
    createDrafts(sessionId, files, uploadImages) {
      calls.drafts.push({ sessionId, files, uploadImages })
      return files.map((file, index) => ({ id: `d${index + 1}` }))
    },
    releaseDraftAttachments(drafts) { calls.released.push(drafts) },
    ...overrides.conversation,
  }
  return {
    calls, session, conversation,
    options: {
      sessionId: 's', session, conversation, files: [staged],
      addAttachments(ids) { calls.added.push(ids); return true },
      ...overrides.options,
    },
  }
}

test('durable image bytes become ordered browser files before confirmation', async () => {
  const { reads, options } = readFixture()
  const files = await prepareDraftImages(options)
  assert.deepEqual(reads, [image])
  assert.deepEqual(files, [staged])
})

test('multiple images are read into files in message order', async () => {
  const second = { ...image, attachmentId: 'sha256:def', name: 'second.png' }
  const { reads, options } = readFixture()
  const files = await prepareDraftImages({ ...options, images: [image, second] })
  assert.deepEqual(reads.map(ref => ref.attachmentId), ['sha256:abc', 'sha256:def'])
  assert.deepEqual(files.map(file => file.name), ['image.png', 'second.png'])
})

test('the browser File constructor is the production fallback', async () => {
  const { options } = readFixture()
  const files = await prepareDraftImages({ ...options, makeFile: undefined })
  assert.equal(files.length, 1)
  assert.ok(files[0] instanceof File)
  assert.equal(files[0].type, 'image/png')
})

test('a durable read failure creates no files', async () => {
  const { options } = readFixture({ readAttachment: async () => ({ ok: false, error: { code: 'FS_NOT_FOUND' } }) })
  await assert.rejects(prepareDraftImages(options), /read/)
})

test('a malformed reference is rejected before any image is read', async () => {
  const { reads, options } = readFixture()
  await assert.rejects(prepareDraftImages({ ...options, images: [{ attachmentId: 'sha256:abc', mediaType: 'text/plain' }] }), /image/)
  assert.deepEqual(reads, [])
})

test('no images reads nothing and creates nothing', async () => {
  const { reads, options } = readFixture()
  assert.deepEqual(await prepareDraftImages({ ...options, images: [] }), [])
  assert.deepEqual(reads, [])
})

test('pre-read files are staged as ordered browser draft attachments', () => {
  const { calls, options } = stageFixture()
  assert.equal(restoreDraftAttachments(options), 1)
  assert.deepEqual(calls.drafts, [{ sessionId: 's', files: [staged], uploadImages: true }])
  assert.deepEqual(calls.added, [['d1']])
  assert.deepEqual(calls.released, [])
})

test('a subagent continuation stages image bytes without an upload', () => {
  const { calls, options } = stageFixture({ session: { getSnapshot: () => ({ subagent: { id: 'agent' } }) } })
  restoreDraftAttachments(options)
  assert.equal(calls.drafts[0].uploadImages, false)
})

test('a refused composer add releases every created draft instead of leaking previews', () => {
  const { calls, options } = stageFixture()
  options.addAttachments = ids => { calls.added.push(ids); return false }
  assert.throws(() => restoreDraftAttachments(options), /add/)
  assert.deepEqual(calls.added, [['d1']])
  assert.deepEqual(calls.released.map(drafts => drafts.map(draft => draft.id)), [['d1']])
})

test('a session switch before staging publishes nothing', () => {
  const { calls, options } = stageFixture({ options: { canRestore: () => false } })
  assert.equal(restoreDraftAttachments(options), 0)
  assert.deepEqual([calls.drafts, calls.added, calls.released], [[], [], []])
})

test('a session switch after registration releases the created drafts', () => {
  let checks = 0
  const { calls, options } = stageFixture({ options: { canRestore: () => ++checks === 1 } })
  assert.equal(restoreDraftAttachments(options), 0)
  assert.deepEqual(calls.released.map(drafts => drafts.map(draft => draft.id)), [['d1']])
  assert.deepEqual(calls.added, [])
})

test('a registration that does not match the files is rejected and released', () => {
  const { calls, options } = stageFixture({ conversation: { createDrafts: () => [{ id: 'd1' }, { id: 'd2' }] } })
  assert.throws(() => restoreDraftAttachments(options), /draft/)
  assert.deepEqual(calls.released.map(drafts => drafts.map(draft => draft.id)), [['d1', 'd2']])
  assert.deepEqual(calls.added, [])
})

test('no files is a no-op rather than a composer failure', () => {
  const { calls, options } = stageFixture({ options: { files: [] } })
  assert.equal(restoreDraftAttachments(options), 0)
  assert.deepEqual([calls.drafts, calls.added], [[], []])
})

test('a missing conversation service cannot silently drop restored images', () => {
  const { options } = stageFixture({ conversation: { createDrafts: undefined } })
  assert.throws(() => restoreDraftAttachments(options), /draft/)
})

test('the shipped adapter resolves the session, conversation service, and composer action', async () => {
  const { calls, session, conversation } = stageFixture()
  calls.get = []
  calls.bind = []
  const ctx = {
    get(name) { calls.get.push(name); return conversation },
    sessions: { binding(id) { calls.bind.push(id); return { session } } },
  }
  const restorer = createDraftImageRestorer({
    ctx, sessionId: 's', inputActions: { addAttachments: ids => { calls.added.push(ids); return true } },
    makeFile: (data, name, type) => ({ data, name, type }),
  })
  const files = await restorer.prepare([image])
  assert.deepEqual(files, [staged])
  assert.equal(restorer.restore(files), 1)
  assert.deepEqual(calls.get, ['conversation'])
  assert.deepEqual(calls.bind, ['s', 's'])
  assert.deepEqual(calls.added, [['d1']])
})

test('the adapter refuses to claim success without the conversation service', async () => {
  const { session } = stageFixture()
  const restorer = createDraftImageRestorer({
    ctx: { get: () => undefined, sessions: { binding: () => ({ session }) } },
    sessionId: 's', inputActions: { addAttachments: () => true },
  })
  assert.throws(() => restorer.restore([staged]), /draft/)
})
