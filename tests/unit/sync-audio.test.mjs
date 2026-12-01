import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSyncAudioInput, syncAudioBufferFrames } from '../../public/js/sync/audioInput.js'
import { createSyncCredentialStore } from '../../public/js/sync/credentials.js'

const welcome = { capabilities: { providers: [{ id: 'audio', direction: 'receive', available: true, selected: true }] } }
const sources = [{ id: 'interface', name: 'Studio interface', channelCount: 8, sampleRate: 48000 }]

test('native audio discovery pairs only on explicit connect and shares the resulting grant', async () => {
    const credentials = createSyncCredentialStore()
    const calls = []
    class Client {
        constructor(options = {}) { calls.push(['client', options.token]) }
        async pair(name) { calls.push(['pair', name]); return { token: 'grant' } }
        async connect() { return welcome }
        async listAudioSources() { return sources }
        close() { calls.push(['close']) }
    }
    const audio = createSyncAudioInput({ Client, credentialStore: credentials, appName: 'Visualize' })
    assert.deepEqual(await audio.refreshSyncAudioDevices(), [])
    assert.equal(calls.length, 0)
    const [a, b] = await Promise.all([audio.connectSyncAudio(), audio.connectSyncAudio()])
    assert.deepEqual(a, b)
    assert.equal(a[0].id, 'sync-audio:interface')
    assert.equal(a[0].channelCount, 8)
    assert.equal(credentials.current().token, 'grant')
    assert.deepEqual(calls.filter(c => c[0] === 'pair'), [['pair', 'Visualize audio']])
    await audio.refreshSyncAudioDevices()
    assert.equal(calls.filter(c => c[0] === 'pair').length, 1)
})

test('audio consent upgrade rotates video grant once and failed refresh marks sources unavailable', async () => {
    const credentials = createSyncCredentialStore()
    credentials.publish('video-grant')
    let pairs = 0
    let unavailable = false
    class Client {
        constructor({ token } = {}) { this.token = token }
        async pair() { pairs++; return { token: 'audio-grant' } }
        async connect() { if (unavailable) throw new Error('offline'); return welcome }
        async listAudioSources() {
            if (this.token === 'video-grant') throw Object.assign(new Error('consent required'), { daemonCode: 'audio_pairing_required' })
            return sources
        }
        close() {}
    }
    const audio = createSyncAudioInput({ Client, credentialStore: credentials })
    await audio.connectSyncAudio()
    assert.equal(pairs, 1)
    assert.equal(credentials.current().token, 'audio-grant')
    unavailable = true
    assert.equal((await audio.refreshSyncAudioDevices())[0].connected, false)
    assert.equal(pairs, 1)
})

test('an audio provider without the receive direction is not an audio input', async () => {
    const credentials = createSyncCredentialStore()
    credentials.publish('grant')
    const calls = []
    class Client {
        constructor({ token } = {}) { calls.push(['client', token]) }
        async connect() {
            return { capabilities: { providers: [
                { id: 'audio', direction: 'send', available: true, selected: true }
            ] } }
        }
        async listAudioSources() { calls.push(['list']); return sources }
        close() { calls.push(['close']) }
    }
    const audio = createSyncAudioInput({ Client, credentialStore: credentials })
    await assert.rejects(audio.connectSyncAudio(),
        /Update Sync to a version that supports audio input/)
    const refreshed = await audio.refreshSyncAudioDevices()
    assert.deepEqual(refreshed, [])
    assert.equal(calls.filter(c => c[0] === 'list').length, 0,
        'a send-direction audio provider must never reach listAudioSources()')
    assert.equal(audio.getSyncAudioDevices().length, 0)
})

test('abort closes a native client while opening and rejects late completion', async () => {
    const credentials = createSyncCredentialStore()
    credentials.publish('grant')
    let finish
    let closes = 0
    class Client {
        openAudioSource() { return new Promise(resolve => { finish = resolve }) }
        close() { closes++ }
    }
    const audio = createSyncAudioInput({ Client, credentialStore: credentials })
    const abort = new AbortController()
    const pending = audio.openSyncAudioSource('sync-audio:interface', () => {}, { signal: abort.signal })
    abort.abort()
    assert.equal(closes, 1)
    finish({ sampleRate: 48000, channelCount: 8 })
    await assert.rejects(pending, { name: 'AbortError' })
    assert.equal(closes, 1)
})

test('late discovery failure cannot invalidate a newer successful inventory', async () => {
    const credentials = createSyncCredentialStore()
    credentials.publish('grant')
    let rejectFirst, calls = 0
    class Client {
        async connect() { return welcome }
        listAudioSources() {
            if (++calls === 1) return new Promise((resolve, reject) => { rejectFirst = reject })
            return Promise.resolve(sources)
        }
        close() {}
    }
    const audio = createSyncAudioInput({ Client, credentialStore: credentials })
    const older = audio.refreshSyncAudioDevices()
    await Promise.resolve()
    await audio.refreshSyncAudioDevices()
    rejectFirst(new Error('old connection failed'))
    await older
    assert.equal(audio.getSyncAudioDevices()[0].connected, true)
})

test('Sync audio holds 120 ms before playback and reserves 60 ms of burst headroom', { timeout: 1000 }, () => {
    for (const rate of [8000, 44100, 48000, 384000]) {
        const { capacity, prefill, maxQueuedFrames } = syncAudioBufferFrames(rate)
        assert.ok(prefill >= Math.ceil(rate * 0.12))
        assert.ok(maxQueuedFrames >= prefill)
        assert.ok(maxQueuedFrames - prefill >= Math.min(Math.ceil(rate * 0.06), capacity - prefill))
        assert.ok(capacity <= 65536)
    }
})

test('a failed read marks the selected source disconnected and stops capture', async () => {
    const credentials = createSyncCredentialStore()
    credentials.publish('grant')
    const inventory = [
        { id: 'interface', name: 'Studio interface', channelCount: 2, sampleRate: 48000 },
        { id: 'mic', name: 'Room mic', channelCount: 1, sampleRate: 48000 }
    ]
    const reads = []
    class Client {
        static instances = []
        constructor({ token } = {}) { this.token = token; this.closes = 0; Client.instances.push(this) }
        async pair() { return { token: 'grant' } }
        async connect() { return welcome }
        async listAudioSources() { return inventory }
        async openAudioSource() { return { sampleRate: 48000, channelCount: 2 } }
        readAudioSource(id) {
            reads.push(id)
            if (reads.length === 1) {
                return Promise.resolve({
                    channelCount: 2, sampleRate: 48000, frameCount: 128,
                    firstFrame: 0n, droppedFrames: 0, planes: [{ buffer: new ArrayBuffer(64) }]
                })
            }
            return Promise.reject(new Error('selected device lost'))
        }
        close() { this.closes++ }
    }
    const originals = { context: globalThis.AudioContext, node: globalThis.AudioWorkletNode }
    const posted = []
    globalThis.AudioContext = class {
        constructor({ sampleRate }) {
            this.sampleRate = sampleRate
            this.state = 'running'
            this.destination = {}
            this.audioWorklet = { addModule: async () => {} }
        }
        createGain() { return { gain: { value: 0 }, connect(target) { return target }, disconnect() {} } }
        async resume() {}
        async close() { this.closed = true }
    }
    globalThis.AudioWorkletNode = class {
        constructor() { this.port = { postMessage: (...args) => posted.push(args) } }
        connect(target) { return target }
        disconnect() {}
    }
    try {
        const audio = createSyncAudioInput({ Client, credentialStore: credentials })
        await audio.connectSyncAudio()
        assert.deepEqual(audio.getSyncAudioDevices().map(device => device.connected), [true, true])
        const failures = []
        const handle = await audio.openSyncAudioSource('sync-audio:interface', error => failures.push(error))
        await new Promise(resolve => setImmediate(resolve))
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(reads, ['interface', 'interface'], 'capture stops at the failed read')
        assert.equal(failures.length, 1)
        assert.equal(failures[0].message, 'selected device lost')
        const devices = audio.getSyncAudioDevices()
        assert.equal(devices[0].connected, false, 'only the selected source is marked disconnected')
        assert.equal(devices[1].connected, true)
        assert.equal(Client.instances[1].closes, 1, 'the failed read closes the capture connection')
        assert.equal(handle.context.closed, true, 'the capture graph is torn down')
        assert.equal(posted.length, 1, 'only the packet read before the failure reaches the worklet')
    } finally {
        globalThis.AudioContext = originals.context
        globalThis.AudioWorkletNode = originals.node
    }
})
