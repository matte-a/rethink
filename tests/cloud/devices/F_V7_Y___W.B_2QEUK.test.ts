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

function makeDevice() {
    const ha = new MockHAConnection()
    const thinq = new MockThinq2Device(DEVICE_ID, META)
    const dev = new DUT(ha.asConnection(), thinq, META)
    const props = () => ha.devices[DEVICE_ID].properties
    const sent = () => thinq.outbox.map((frame) => hex(AABBDevice.unframe(frame)!))
    return { ha, thinq, dev, props, sent }
}

describe(MODEL_ID, () => {
    test('decodes both frame types, and the selects follow the appliance', () => {
        for (const frame of [COTTON_60, single(1)]) {
            const { thinq, props } = makeDevice()
            thinq.emit('data', frame)
            assert.deepEqual([props().course, props().temp, props().spin], ['Cotton', '60 °C', '1000 rpm'])
            assert.deepEqual([props().set_course, props().set_temp, props().set_spin], ['Cotton', '60 °C', '1000 rpm'])
        }
    })

    test('the choices are held until Run programme, then released', () => {
        const { dev, props, sent } = makeDevice()
        dev.setProperty('set_course', 'Mix')
        dev.setProperty('set_temp', '40 °C')
        dev.setProperty('set_spin', '1200 rpm')
        assert.deepEqual([props().set_course, props().set_temp, props().set_spin], ['Mix', '40 °C', '1200 rpm'])
        assert.deepEqual(sent(), [], 'choosing does not start anything')

        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), ['F02607030904010000000000030000000000'])
        assert.equal(props().set_course, 'None')
    })

    test('an unchosen setting comes from the appliance while the course is the same', () => {
        const { thinq, dev, sent } = makeDevice()
        thinq.emit('data', COTTON_60)
        dev.setProperty('set_temp', '30 °C')
        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), ['F02601030703010000000000030000000000'])
    })

    test('a newly chosen course does not inherit the temperature and spin of the previous one', () => {
        const { thinq, dev, props, sent } = makeDevice()
        thinq.emit('data', COTTON_60)
        dev.setProperty('set_course', 'Wool')
        assert.deepEqual([props().set_temp, props().set_spin], ['None', 'None'])

        // Sent without them, the washer skips the wash and goes straight to rinsing
        dev.setProperty('run_programme', '')
        dev.setProperty('set_temp', '30 °C')
        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), [])
        assert.equal(props().set_course, 'Wool', 'the choices are kept')

        dev.setProperty('set_spin', '800 rpm')
        dev.setProperty('run_programme', '')
        assert.equal(sent().length, 1)
    })

    test('delayed end applies to the next programme only', () => {
        const { dev, props, sent } = makeDevice()
        dev.setProperty('set_course', 'Mix')
        dev.setProperty('set_temp', '40 °C')
        dev.setProperty('set_spin', '1200 rpm')
        dev.setProperty('set_delay_end', '3')
        dev.setProperty('set_delay_end', '2') // 3 to 19 hours
        assert.equal(props().set_delay_end, 3)
        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), ['F02607030904010003000000030000000000'])
        assert.equal(props().set_delay_end, 0)
    })

    test('start leaves the choices alone and runs what the panel says', () => {
        const { dev, sent } = makeDevice()
        dev.setProperty('set_temp', '30 °C')
        dev.setProperty('start', '')
        assert.deepEqual(sent(), ['F024050100'])
    })

    test('unsupported values are ignored', () => {
        const { dev, props } = makeDevice()
        dev.setProperty('set_spin', '1600 rpm')
        assert.equal(props().set_spin, undefined)
    })
})
