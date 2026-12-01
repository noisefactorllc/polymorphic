import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SyncAudioChannels } from '../../public/js/sync/audioChannels.js'

function stubEnvironment() {
    const originals = { node: globalThis.AudioWorkletNode }
    const node = () => ({ connect() {}, disconnect() {} })
    globalThis.AudioWorkletNode = class {
        constructor() { this.port = { postMessage() {} } }
        connect() {}
        disconnect() {}
    }
    const context = {
        destination: {},
        createChannelSplitter(count) {
            return { count, connect() {}, disconnect() {} }
        },
        createAnalyser() { return { fftSize: 256, smoothingTimeConstant: 0.8, connect() {}, disconnect() {} } }
    }
    return { restore() { globalThis.AudioWorkletNode = originals.node }, context, node }
}

function recordingState() {
    return {
        selectors: [], analysers: [], selecteds: [], raws: [], meanRaws: 0,
        registered: null, device: null, disconnected: 0, defaultsCleared: 0, rawUnavailable: 0,
        registerDevice(device) { this.device = device },
        registerDefaultChannels(count) { this.registered = count },
        setDeviceInventory() {},
        disconnectDevice() { this.disconnected++ },
        disconnectDefaultInput() { this.defaultsCleared++ },
        setRawUnavailable() { this.rawUnavailable++ },
        setRaw(value) { this.meanRaws++; this.raws.push(value) },
        getDeviceChannelState(selector) {
            this.selectors.push({ ...selector })
            const selected = {
                low: 0.5, mid: 0.5, high: 0.5, vol: 0.5,
                updateFromAnalyser: analyser => this.analysers.push(analyser),
                setRaw: value => this.raws.push(value)
            }
            this.selecteds.push(selected)
            return selected
        }
    }
}

test('SyncAudioChannels offers a selector for every channel of 1, 2, 8, and 32', () => {
    for (const channelCount of [1, 2, 8, 32]) {
        const env = stubEnvironment()
        const device = { id: 'sync-audio:dev', name: 'Interface · Sync', channelCount }
        const channels = new SyncAudioChannels(
            { context: env.context, source: env.node(), channelCount }, device)
        const state = recordingState()
        channels.update([state], 1, [device])
        assert.deepEqual(
            { id: state.device.id, name: state.device.name, channelCount: state.device.channelCount },
            { id: device.id, name: device.name, channelCount })
        assert.equal(state.registered, channelCount)
        const expected = []
        for (let channel = 1; channel <= channelCount; channel++) {
            expected.push({ id: 'sync-audio:dev', channel }, { channel })
        }
        assert.deepEqual(state.selectors, expected)
        assert.equal(state.analysers.length, channelCount * 2)
        channels.stop()
        env.restore()
    }
})

test('SyncAudioChannels scales banded energies by sensitivity and clamps at one', () => {
    const env = stubEnvironment()
    const channels = new SyncAudioChannels(
        { context: env.context, source: env.node(), channelCount: 2 },
        { id: 'sync-audio:dev', name: 'Interface · Sync', channelCount: 2 })
    const boosted = recordingState()
    channels.update([boosted], 2)
    for (const selected of boosted.selecteds) {
        assert.deepEqual(
            [selected.low, selected.mid, selected.high, selected.vol], [1, 1, 1, 1])
    }
    const softened = recordingState()
    channels.update([softened], 0.5)
    for (const selected of softened.selecteds) {
        assert.deepEqual(
            [selected.low, selected.mid, selected.high, selected.vol], [0.25, 0.25, 0.25, 0.25])
    }
    channels.stop()
    env.restore()
})

test('SyncAudioChannels routes per-channel raw means and a shared mean to states', () => {
    const env = stubEnvironment()
    const channels = new SyncAudioChannels(
        { context: env.context, source: env.node(), channelCount: 4 },
        { id: 'sync-audio:dev', name: 'Interface · Sync', channelCount: 4 })
    channels.tap.port.onmessage({ data: [0.1, 0.3, 0.5, 0.7] })
    const state = recordingState()
    channels.update([state], 1)
    assert.equal(state.meanRaws, 1)
    assert.equal(state.raws[0], 0.4)
    assert.deepEqual(state.raws.slice(1), [0.1, 0.1, 0.3, 0.3, 0.5, 0.5, 0.7, 0.7])
    channels.stop()
    env.restore()
})

test('SyncAudioChannels clears a removed state and stops clean', () => {
    const env = stubEnvironment()
    const channels = new SyncAudioChannels(
        { context: env.context, source: env.node(), channelCount: 8 },
        { id: 'sync-audio:dev', name: 'Interface · Sync', channelCount: 8 })
    const first = recordingState()
    const second = recordingState()
    channels.update([first], 1)
    channels.update([second], 1)
    assert.equal(first.disconnected, 1)
    assert.equal(first.defaultsCleared, 1)
    assert.equal(first.rawUnavailable, 1)
    channels.stop()
    assert.equal(second.disconnected, 1)
    assert.equal(second.rawUnavailable, 1)
    env.restore()
})
