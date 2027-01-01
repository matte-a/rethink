import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import DUT from '@/cloud/devices/F_V7_Y___W.B_2QEUK'
import AABBDevice from '@/cloud/devices/aabb_device'
import type { Metadata } from '@/cloud/thinq'
import { MockHAConnection, MockThinq2Device, buf, hex } from '@/tests/helpers/mocks'

const DEVICE_ID = 'test-id'
const MODEL_ID = 'F_V7_Y___W.B_2QEUK'
const META: Metadata = { modelId: MODEL_ID, modelName: MODEL_ID, swVersion: '0.0.0' }

// Captured while turning the knob, one frame per course.
const KNOB = {
    Cotton: buf(
        'AA5420EC002501002D002D200003050201000000000000000100001F006400000300000000000000000000002501033B033B0100030A0401000000000001000300001F00640000040000000000000000000029BB',
    ),
    'Eco 40-60': buf(
        'AA5420EC002501033B033B0100030A0401000000000001000300001F006400000400000000000000000000002501032203220400030A0401000000000000000300001F0064000002000000000000000000000DBB',
    ),
    'TurboWash 59': buf(
        'AA5420EC002501032203220400030A0401000000000000000300001F006400000200000000000000000000002501003B003B320003090401000000010000000200001F0064000001000000000000000000002BBB',
    ),
    Mix: buf(
        'AA5420EC002501003B003B320003090401000000010000000200001F00640000010000000000000000000000250101150115070003070401000000000001000200001F00640000030000000000000000000034BB',
    ),
    'Ease Care': buf(
        'AA5420EC00250101150115070003070401000000000001000200001F006400000300000000000000000000002501023B023B0200030A0401000000000001000300001F0064000003000000000000000000006CBB',
    ),
    'Allergy Care': buf(
        'AA5420EC002501023B023B0200030A0401000000000001000300001F006400000300000000000000000000002501023002302D00030A0601000000800000000400001F0064000005000000000000000000004ABB',
    ),
    'Baby Steam Care': buf(
        'AA5420EC002501023002302D00030A0601000000800000000400001F006400000500000000000000000000002501023B023B2C0003070601000000900000000400001F00640000040000000000000000C000CCBB',
    ),
    'Rinse + Spin': buf(
        'AA5420EC002501023B023B2C0003070601000000900000000400001F006400000400000000000000000000002501001300130E00030A0001000000000000000100641F00640000010000000000000000000006BB',
    ),
    'Drum Clean': buf(
        'AA5420EC002501001300130E00030A0001000000000000000100641F006400000100000000000000000000002501010C010C120003010601000000000000000300001F00640000020000000000000000000015BB',
    ),
    Duvet: buf(
        'AA5420EC002501010C010C120003010601000000000000000300001F00640000020000000000000000000000250101210121050003070101000000000000000100001F006400000300000000000000000000A4BB',
    ),
    'Quick 14': buf(
        'AA5420EC00250101210121050003070101000000000000000100001F006400000300000000000000000000002501000E000E0C0003020201000000010000000000001F006400000100000000000000000000B2BB',
    ),
    'Sports Wear': buf(
        'AA5420EC002501000E000E0C0003020201000000010000000000001F00640000010000000000000000000000250100340034080003050401000000000000000200001F0064000002000000000000000000005ABB',
    ),
    Wool: buf(
        'AA5420EC00250100340034080003050401000000000000000200001F006400000200000000000000000000002501002400241B0003050301000000000000000100001F00640000030000000000000000000005BB',
    ),
    Delicate: buf(
        'AA5420EC002501002400241B0003050301000000000000000100001F006400000300000000000000000000002501002D002D200003050201000000000000000100001F0064000003000000000000000000000DBB',
    ),
}

// A programme run from HA with a delayed end of 6 h: the washer weighs the laundry first, then waits.
const DELAYED = buf(
    'AA5420EC00250401310131010003020101000600004021000101001F00640000000000000000000000000000250300380038010003020101000600004021000104001F0064000000000000000000000000004FBB',
)

function makeDevice() {
    const ha = new MockHAConnection()
    const thinq = new MockThinq2Device(DEVICE_ID, META)
    const dev = new DUT(ha.asConnection(), thinq, META)
    const props = () => ha.devices[DEVICE_ID].properties
    const sent = () => thinq.outbox.map((frame) => hex(AABBDevice.unframe(frame)!))
    return { ha, thinq, dev, props, sent }
}

describe(MODEL_ID, () => {
    test('a course chosen in HA comes with the same settings as on the knob', () => {
        for (const [course, frame] of Object.entries(KNOB)) {
            const settings = (dev: ReturnType<typeof makeDevice>) => {
                dev.dev.setProperty('run_programme', '')
                return dev.sent()
            }
            const panel = makeDevice()
            panel.thinq.emit('data', frame)
            const { set_course, set_temp, set_spin } = panel.props()
            assert.equal(set_course, course)

            const chosen = makeDevice()
            chosen.dev.setProperty('set_course', course)
            assert.deepEqual([chosen.props().set_temp, chosen.props().set_spin], [set_temp, set_spin])
            assert.deepEqual(settings(chosen), settings(panel))
        }
    })

    test('the choices are held until Run programme, then released', () => {
        const { dev, props, sent } = makeDevice()
        dev.setProperty('set_course', 'Mix')
        dev.setProperty('set_spin', '1200 rpm')
        assert.deepEqual([props().set_course, props().set_temp, props().set_spin], ['Mix', '40 °C', '1200 rpm'])
        assert.deepEqual(sent(), [], 'choosing does not start anything')

        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), ['F02607030904010000000000030000000000'])
        assert.equal(props().set_course, 'None')
        dev.setProperty('run_programme', '')
        assert.equal(sent().length, 1, 'nothing left to run')
    })

    test('an unchosen setting comes from the appliance while the course is the same', () => {
        const { thinq, dev, props, sent } = makeDevice()
        thinq.emit('data', KNOB['Allergy Care'])
        dev.setProperty('set_spin', '800 rpm')
        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), ['F0262D030506010000000080030000000000']) // 0x80: with steam

        dev.setProperty('set_temp', '95 °C')
        dev.setProperty('set_course', 'Wool')
        assert.deepEqual([props().set_temp, props().set_spin], ['30 °C', '800 rpm'])
    })

    test('delayed end applies to the next programme only', () => {
        const { dev, props, sent } = makeDevice()
        dev.setProperty('set_course', 'Mix')
        dev.setProperty('set_spin', '1200 rpm')
        dev.setProperty('set_delay_end', '3')
        dev.setProperty('set_delay_end', '2') // 3 to 19 hours
        assert.equal(props().set_delay_end, 3)
        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), ['F02607030904010003000000030000000000'])
        assert.equal(props().set_delay_end, 0)
    })

    test('a running delayed end reads as Delayed', () => {
        const { thinq, props } = makeDevice()
        thinq.emit('data', DELAYED)
        assert.deepEqual([props().status, props().reserve_time, props().remaining_time], ['Delayed', 6, 56])
    })

    test('start leaves the choices alone and runs what the panel says', () => {
        const { dev, sent } = makeDevice()
        dev.setProperty('set_temp', '30 °C')
        dev.setProperty('start', '')
        assert.deepEqual(sent(), ['F024050100'])
    })

    // Cotton, 60 °C, 1400 rpm, paused from HA with Remote start on, then resumed by the packet below.
    const PAUSED = buf(
        'AA5420EC0025060338033B0100030A0601000000004201000104001E0064000004000004000000000000000025020338033B0100030A0601000000004201000406001E00640000040000040000000000000074BB',
    )
    const RESUMED = buf(
        'AA5420EC0025020338033B0100030A0601000000004201000406001E0064000004000004000000000000000025060339033B0100030A0601000000004201000101001E0064000004000000000000000000004EBB',
    )
    // The same programme paused at the panel, Remote start off.
    const PAUSED_LOCALLY = buf(
        'AA5420EC002506013301360100030A0601000000004021000104001E006400000000000400000000000000002502013301360100030A0601000000000001000306001E00640000040000040000000000000089BB',
    )

    test('start resumes a paused wash', () => {
        const { thinq, dev, props, sent } = makeDevice()
        thinq.emit('data', PAUSED)
        assert.deepEqual([props().status, props().remote_start, props().remaining_time], ['Paused', 'ON', 236])
        dev.setProperty('start', '')
        assert.deepEqual(sent(), ['F02601030A06010000000000010000000000'])
        thinq.emit('data', RESUMED)
        assert.deepEqual([props().status, props().remaining_time], ['Washing', 237])
    })

    test('start does not resume with Remote start off, as that begins the wash anew', () => {
        const { thinq, dev, props, sent } = makeDevice()
        thinq.emit('data', PAUSED_LOCALLY)
        assert.deepEqual([props().status, props().remote_start], ['Paused', 'OFF'])
        dev.setProperty('start', '')
        assert.deepEqual(sent(), [])
    })

    test('a resume keeps the settings the washer has already zeroed', () => {
        // Synthetic: PAUSED once the temperature is no longer reported
        const record = Buffer.from(AABBDevice.unframe(PAUSED)!.subarray(2 + 39))
        record[11] = 0
        const later = AABBDevice.frame(Buffer.concat([Buffer.from([0x20, 0xeb]), record]))

        const { thinq, dev, sent } = makeDevice()
        thinq.emit('data', RESUMED)
        thinq.emit('data', later)
        dev.setProperty('start', '')
        assert.deepEqual(sent(), ['F02601030A06010000000000010000000000'])

        const restarted = makeDevice() // rethink restarted meanwhile: the temperature is unknown
        restarted.thinq.emit('data', later)
        restarted.dev.setProperty('start', '')
        assert.deepEqual(restarted.sent(), [])
    })

    test('unsupported values are ignored', () => {
        const { thinq, dev, props } = makeDevice()
        thinq.emit('data', KNOB.Cotton)
        dev.setProperty('set_spin', '1600 rpm')
        dev.setProperty('set_course', 'Saving Time') // not on the knob: the washer ran Cotton instead
        assert.deepEqual([props().set_course, props().set_spin], ['Cotton', '1400 rpm'])
    })
})
