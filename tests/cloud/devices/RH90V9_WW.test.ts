import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import DUT from '@/cloud/devices/RH90V9_WW'
import AABBDevice from '@/cloud/devices/aabb_device'
import type { Metadata } from '@/cloud/thinq'
import { MockHAConnection, MockThinq2Device, buf, hex } from '@/tests/helpers/mocks'

const DEVICE_ID = 'test-id'

// RH90V9_WW (RC10V9AV2W) sends the same records; captures from a bridged unit.
describe('RH90V9_WW', () => {
    const meta: Metadata = { modelId: 'RH90V9_WW', modelName: 'RH90V9_WW', swVersion: '2.10.123' }
    // Reply to the cloud's F0ED request: on, no course yet.
    const EB_READY = buf('AA2130EB0019010000000000000000000000000000080000000000000073002EBB')
    // Knob: Delicate -> Sports Wear, no dry level, Eco, 0:50.
    const SPORTS_WEAR = buf(
        'AA3C30EC001901003000000A0000010200000000000800000000000000730000190100320000080000010200000000000820000000000000730093BB',
    )
    // Knob: Rack Dry -> the Downloaded Course position, Shoes/Fabric Doll on its base course Rack Dry, 3:00.
    const DOWNLOADED_SHOES = buf(
        'AA3C30EC001901030000000C00000102000000000008000000000000007300001901030000000C0000010200000000000800000000730000730096BB',
    )
    // Knob: Cotton -> Cotton+, Cupboard, Eco, 2:45.
    const COTTON_PLUS = buf(
        'AA3C30EC001901022D00000700030302000000000008000000000000007300001901022D00001900030102000000000008000000000000007300EDBB',
    )
    // Drum Care button: Rack Dry -> Tub Clean, no dry level, Time, 3:00.
    const TUB_CLEAN = buf(
        'AA3C30EC001901030000000C000001020000000008080000000000000073000019010300000013000003030000000008080000000000000073003FBB',
    )
    // Delay End: reserve 3 h and the Reservation bit.
    const DELAY_END_ON = buf(
        'AA3C30EC0019010300000013000003030000000000080000000000000073000019010300000013000003030300030001080000000000000073003EBB',
    )
    // Start: Ready -> Running, drying phase, initial time filled in (3:00).
    const START = buf(
        'AA3C30EC001901030000001300000303000000000008000000000000007300001902030003001300000303000000000008500000010000007300ECBB',
    )
    // Running -> Paused, then power off.
    const PAUSE = buf(
        'AA3C30EC0019020300030013000003030000000000085000000100000073000019030300030013000003030000000008080000000200000073009DBB',
    )
    const POWER_OFF = buf(
        'AA3C30EC0019030300030013000003030000000008080000000200000073000019000000000000000000000000000000080000000300000073000CBB',
    )

    test('decodes the knob, Delay End, a start, a pause and power off', () => {
        const ha = new MockHAConnection()
        const thinq = new MockThinq2Device(DEVICE_ID, meta)
        new DUT(ha.asConnection(), thinq, meta)
        const props = () => ha.devices[DEVICE_ID].properties

        thinq.emit('data', EB_READY)
        assert.deepEqual([props().power, props().status, props().course], ['ON', 'Standby', 'None'])

        thinq.emit('data', SPORTS_WEAR)
        assert.deepEqual(
            [props().course, props().dry_level, props().eco_hybrid, props().remaining_time],
            ['Sports Wear', 'Not selected', 'Eco', 50],
        )
        thinq.emit('data', DOWNLOADED_SHOES)
        assert.deepEqual([props().course, props().remaining_time], ['Shoes/Fabric Doll', 180])
        thinq.emit('data', COTTON_PLUS)
        assert.deepEqual(
            [props().course, props().dry_level, props().eco_hybrid, props().remaining_time],
            ['Cotton+', 'Cupboard', 'Eco', 165],
        )

        thinq.emit('data', TUB_CLEAN)
        assert.deepEqual(
            [props().course, props().dry_level, props().eco_hybrid, props().remaining_time],
            ['Tub Clean', 'Not selected', 'Turbo', 180],
        )

        thinq.emit('data', DELAY_END_ON)
        assert.deepEqual([props().delay, props().reserve_time], ['ON', 180])
        assert.equal(props().anti_crease, 'OFF')

        thinq.emit('data', START)
        assert.deepEqual(
            [props().status, props().phase, props().remaining_time, props().initial_time, props().delay],
            ['Drying', 'Drying', 180, 180, 'OFF'],
        )
        thinq.emit('data', PAUSE)
        assert.deepEqual([props().status, props().phase], ['Paused', 'Drying'])
        assert.equal(props().error, 'OFF')

        thinq.emit('data', POWER_OFF)
        assert.deepEqual([props().power, props().status, props().course], ['OFF', 'Off', 'None'])
    })

    function makeDevice() {
        const ha = new MockHAConnection()
        const thinq = new MockThinq2Device(DEVICE_ID, meta)
        const dev = new DUT(ha.asConnection(), thinq, meta)
        const props = () => ha.devices[DEVICE_ID].properties
        const sent = () => thinq.outbox.map((frame) => hex(AABBDevice.unframe(frame)!))
        return { ha, thinq, dev, props, sent }
    }

    test('cycle timing follows a start, a pause and power off', (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T10:00:00Z') })
        const { thinq, props } = makeDevice()
        const timing = () => [props().cycle_start_time, props().cycle_end_time, props().cycle_duration]

        thinq.emit('data', START)
        assert.deepEqual(timing(), ['2026-01-01T10:00:00.000Z', '2026-01-01T13:00:00.000Z', 0])
        t.mock.timers.tick(10 * 60 * 1000)
        thinq.emit('data', PAUSE)
        assert.deepEqual(timing(), ['2026-01-01T10:00:00.000Z', '2026-01-01T13:10:00.000Z', 10])
        thinq.emit('data', POWER_OFF)
        assert.deepEqual(timing(), ['None', 'None', 'None'])
    })

    test('a running delayed end reads as Delayed', (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T10:00:00Z') })
        const { thinq, props } = makeDevice()
        // Quick Dry (0:30) run from HA with a delayed end of 3 h
        thinq.emit(
            'data',
            buf(
                'AA3C30EC00190100000000000000000000000000081B000000000000006B00001902001E001E090000030203000300011B000000010000006B00C8BB',
            ),
        )
        assert.deepEqual(
            [props().status, props().cycle_start_time, props().cycle_end_time],
            ['Delayed', '2026-01-01T12:30:00.000Z', '2026-01-01T13:00:00.000Z'],
        )
    })

    test('power on is preceded by selecting the stored downloaded course', (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const { thinq, dev, sent } = makeDevice()
        thinq.emit('data', POWER_OFF)
        dev.setProperty('power', 'ON')
        assert.deepEqual(sent(), ['F02501150001B400000000000000'.padEnd(28, '0') + '0C73' + '00'.repeat(9)])
        t.mock.timers.tick(500)
        assert.equal(sent()[1], 'F02A0100')
    })

    test('start runs what the dryer reported, and nothing when no course is known', () => {
        const { thinq, dev, sent } = makeDevice()
        dev.setProperty('start', '')
        assert.deepEqual(sent(), [])
        thinq.emit('data', COTTON_PLUS)
        dev.setProperty('set_course', 'Duvet') // only for Run programme
        dev.setProperty('start', '')
        assert.deepEqual(sent(), ['F0261903010000000000000003000000'])
    })

    test('delayed end and anti crease apply to the next programme', () => {
        const { dev, props, sent } = makeDevice()
        dev.setProperty('set_course', 'Mixed Fabric')
        dev.setProperty('anti_crease', 'ON')
        dev.setProperty('set_delay_end', '3')
        dev.setProperty('set_delay_end', '2') // the dryer takes 3 to 19 hours
        assert.equal(props().set_delay_end, 3)
        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), ['F0260603030000000300000203000000'])
        assert.equal(props().set_delay_end, 0)
    })

    test('unsupported choices are ignored', () => {
        const { dev, sent } = makeDevice()
        dev.setProperty('set_course', 'Unknown')
        dev.setProperty('set_course', 'Baby Wear') // a downloaded course
        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), [])
    })

    // Captured after a remote power on: Standby, no course, Remote start set.
    const REMOTE_POWER_ON = buf('AA2130EB00190100000000000000000000000000081B000000000000006B00DBBB')

    test('after a remote power on, a chosen course can be run', () => {
        const { thinq, dev, props, sent } = makeDevice()
        const settings = () => [props().set_course, props().set_dry_level, props().set_eco_hybrid]
        thinq.emit('data', REMOTE_POWER_ON)
        assert.deepEqual([props().status, props().course, props().remote_start], ['Standby', 'None', 'ON'])
        assert.deepEqual(settings(), ['None', 'None', 'None'])
        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), [], 'nothing to run yet')

        dev.setProperty('set_course', 'Sports Wear')
        assert.deepEqual(settings(), ['Sports Wear', 'Not selected', 'Eco'])
        assert.deepEqual(sent(), [], 'choosing does not start anything')
        dev.setProperty('run_programme', '')
        // the dryer accepted exactly this command
        assert.deepEqual(sent(), ['F0260800010000000000000003000000'])
        assert.deepEqual(settings(), ['None', 'None', 'None'])
    })

    test('the choices are completed with the reported settings, or the defaults of another course', () => {
        const { thinq, dev, props, sent } = makeDevice()
        thinq.emit('data', COTTON_PLUS)
        dev.setProperty('set_dry_level', 'Iron')
        dev.setProperty('run_programme', '')
        dev.setProperty('set_course', 'Mixed Fabric')
        dev.setProperty('run_programme', '')
        dev.setProperty('set_course', 'Duvet')
        dev.setProperty('set_dry_level', 'Extra') // not offered by Duvet
        assert.equal(props().set_dry_level, 'Not selected')
        dev.setProperty('run_programme', '')
        assert.deepEqual(sent(), [
            'F0261901010000000000000003000000',
            'F0260603030000000000000003000000',
            'F0260400030000000000000003000000',
        ])
    })

    test('start resumes a paused cycle instead of beginning it anew', () => {
        const { thinq, dev, props, sent } = makeDevice()
        // Quick Dry paused with 28 of 30 minutes left, then resumed by the packet below
        thinq.emit(
            'data',
            buf(
                'AA3C30EC001903001C001E090000030200000000081B600003020000006B00001903001C001E090000030200000000081B000003020000006B0005BB',
            ),
        )
        assert.deepEqual([props().status, props().remaining_time], ['Paused', 28])
        dev.setProperty('start', '')
        assert.deepEqual(sent(), ['F0260900030000000000000001000000'])

        thinq.emit(
            'data',
            buf(
                'AA3C30EC001903001C001E090000030200000000081B000003020000006B00001902001C001E0900000302000000000019500003030000006B0063BB',
            ),
        )
        assert.deepEqual([props().status, props().remaining_time], ['Drying', 28])
        dev.setProperty('start', '')
        assert.equal(sent()[1], 'F0260900030000000000000003000000')
    })

    test('polls until dropped', (t) => {
        t.mock.timers.enable({ apis: ['setInterval'] })
        const { dev, sent } = makeDevice()
        dev.start()
        t.mock.timers.tick(5 * 60 * 1000)
        assert.equal(sent().length, 2)
        dev.drop()
        t.mock.timers.tick(5 * 60 * 1000)
        assert.equal(sent().length, 2)
    })
})
