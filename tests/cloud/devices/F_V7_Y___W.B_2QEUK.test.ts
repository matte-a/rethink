import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import DUT from '@/cloud/devices/F_V7_Y___W.B_2QEUK'
import AABBDevice from '@/cloud/devices/aabb_device'
import type { Metadata } from '@/cloud/thinq'
import { MockHAConnection, MockThinq2Device, buf, hex } from '@/tests/helpers/mocks'

const DEVICE_ID = 'test-id'
const MODEL_ID = 'F_V7_Y___W.B_2QEUK'
const META: Metadata = { modelId: MODEL_ID, modelName: MODEL_ID, swVersion: '0.0.0' }

// Captured from the sibling F_V8_Y___W.B_2QEUK: Cotton, 60 °C, 1000 rpm, TurboWash.
const COTTON_60 = buf(
    'aa5420ec002501041104110100030b06010000008000010003000001006400000400000000000000000000002501031d031d010003070601000000010001000300000100640000040000000000000000000016bb',
)

// Synthetic: the current record of COTTON_60 with a different status byte, as a single-record 0xEB frame.
function single(status: number) {
    const record = Buffer.from(AABBDevice.unframe(COTTON_60)!.subarray(2 + 39))
    record[2] = status
    return AABBDevice.frame(Buffer.concat([Buffer.from([0x20, 0xeb]), record]))
}

const PLAIN_START = 'F024050100'

function makeDevice() {
    const ha = new MockHAConnection()
    const thinq = new MockThinq2Device(DEVICE_ID, META)
    const dev = new DUT(ha.asConnection(), thinq, META)
    const props = () => ha.devices[DEVICE_ID].properties
    const sent = () => thinq.outbox.map((frame) => hex(AABBDevice.unframe(frame)!))
    return { ha, thinq, dev, props, sent }
}

describe(MODEL_ID, () => {
    test('keeps the F_V8 entities and adds the selects', () => {
        const { ha } = makeDevice()
        const components = ha.devices[DEVICE_ID].config!.components
        for (const name of ['child_lock', 'turbowash', 'soil', 'course_select', 'temp_select', 'spin_select'])
            assert.ok(components[name], name)
    })

    test('decodes both frame types, and the selects follow the appliance', () => {
        for (const frame of [COTTON_60, single(1)]) {
            const { thinq, props } = makeDevice()
            thinq.emit('data', frame)
            assert.deepEqual([props().course, props().temp, props().spin], ['Cotton', '60 °C', '1000 rpm'])
            assert.deepEqual([props().course_set, props().temp_set, props().spin_set], ['Cotton', '60 °C', '1000 rpm'])
        }
    })

    test('start sends the chosen programme once', () => {
        const { dev, props, sent } = makeDevice()
        dev.setProperty('course', 'Mix')
        dev.setProperty('temp', '40 °C')
        dev.setProperty('spin', '1200 rpm')
        assert.deepEqual([props().course_set, props().temp_set, props().spin_set], ['Mix', '40 °C', '1200 rpm'])
        assert.deepEqual(sent(), [], 'choosing does not start anything')

        dev.setProperty('start', '')
        dev.setProperty('start', '')
        assert.deepEqual(sent(), ['F02607030904010000000000030000000000', PLAIN_START])
    })

    test('an unchosen setting comes from the appliance while the course is the same', () => {
        const { thinq, dev, sent } = makeDevice()
        thinq.emit('data', COTTON_60)
        dev.setProperty('temp', '30 °C')
        dev.setProperty('start', '')
        assert.deepEqual(sent(), ['F02601030703010000000000030000000000'])
    })

    test('a newly chosen course does not inherit the temperature and spin of the previous one', () => {
        const { thinq, dev, props, sent } = makeDevice()
        thinq.emit('data', COTTON_60)
        dev.setProperty('course', 'Wool')
        assert.deepEqual([props().temp_set, props().spin_set], ['None', 'None'])
        dev.setProperty('start', '')
        assert.deepEqual(sent(), ['F0261B030000010000000000030000000000'])
    })

    test('start without a choice, or while paused, is the plain start', () => {
        const { thinq, dev, sent } = makeDevice()
        dev.setProperty('start', '')
        thinq.emit('data', single(2))
        dev.setProperty('temp', '30 °C')
        dev.setProperty('start', '')
        assert.deepEqual(sent(), [PLAIN_START, PLAIN_START])
    })

    test('unsupported values are ignored', () => {
        const { dev, sent } = makeDevice()
        dev.setProperty('temp', '10')
        dev.setProperty('spin', '1600 rpm')
        dev.setProperty('start', '')
        assert.deepEqual(sent(), [PLAIN_START])
    })
})
