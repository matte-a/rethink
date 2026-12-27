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

    function makeDevice() {
        const ha = new MockHAConnection()
        const thinq = new MockThinq2Device(DEVICE_ID, meta)
        const dev = new DUT(ha.asConnection(), thinq, meta)
        const props = () => ha.devices[DEVICE_ID].properties
        const sent = () => thinq.outbox.map((frame) => AABBDevice.unframe(frame)!)
        return { ha, thinq, dev, props, sent }
    }

    test('decodes the knob, Delay End, a start, a pause and power off', () => {
        const { thinq, props } = makeDevice()

        thinq.emit('data', EB_READY)
        assert.deepEqual([props().power, props().run_state, props().cycle], ['ON', 'Initial', 'None'])

        thinq.emit('data', SPORTS_WEAR)
        assert.deepEqual(
            [props().cycle, props().dry_level, props().eco_hybrid, props().remaining_time],
            ['Sports Wear', 'None', 'Energy', 50],
        )
        thinq.emit('data', COTTON_PLUS)
        assert.deepEqual(
            [props().cycle, props().dry_level, props().eco_hybrid, props().remaining_time],
            ['Eco (Cotton+)', 'Cupboard Dry', 'Energy', 165],
        )
        thinq.emit('data', TUB_CLEAN)
        assert.deepEqual([props().cycle, props().eco_hybrid, props().remaining_time], ['Drum Care', 'Time', 180])

        // the always-on option bit 0x08 must not leak into any entity
        for (const name of ['anti_crease', 'child_lock', 'damp_dry_beep', 'hand_iron'])
            assert.equal(props()[name], 'OFF', name)

        thinq.emit('data', DELAY_END_ON)
        assert.equal(props().run_state, 'Initial') // armed, not started

        thinq.emit('data', START)
        assert.deepEqual(
            [props().run_state, props().process_state, props().remaining_time, props().initial_time],
            ['Running', 'Dry', 180, 180],
        )
        thinq.emit('data', PAUSE)
        assert.deepEqual([props().run_state, props().error], ['Paused', 'OFF'])

        thinq.emit('data', POWER_OFF)
        assert.deepEqual([props().power, props().run_state, props().cycle], ['OFF', 'Off', 'None'])
    })

    test('reports the downloaded cycle only while it is in use', () => {
        const { thinq, props } = makeDevice()
        thinq.emit('data', SPORTS_WEAR)
        assert.equal(props().downloaded_cycle_id, '')
        thinq.emit('data', DOWNLOADED_SHOES)
        assert.equal(props().downloaded_cycle_id, '0x73 (Shoes / Fabric Doll)')
        thinq.emit('data', COTTON_PLUS)
        assert.equal(props().downloaded_cycle_id, '')
    })

    test('power on is preceded by a wake using the stored downloaded cycle', (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const { thinq, dev, sent } = makeDevice()
        thinq.emit('data', POWER_OFF)
        dev.setProperty('power', 'ON')
        assert.equal(sent().length, 1)
        assert.deepEqual([sent()[0][1], sent()[0][15]], [0x25, 0x73])
        t.mock.timers.tick(500)
        assert.equal(hex(sent()[1]), 'F02A0100')
    })

    test('start takes a JSON payload, falling back to the reported settings', () => {
        const { thinq, dev, sent } = makeDevice()
        thinq.emit('data', COTTON_PLUS)
        dev.setProperty('start', '')
        dev.setProperty('start', '{"cycle":"Mixed Fabric","eco_hybrid":"Time","reservation":"3h","anti_crease":true}')
        dev.setProperty('start', '{"anti_crease":"false"}')
        assert.deepEqual(sent().map(hex), [
            'F0261903010000000000000003000000',
            'F0260603030000000300000203000000',
            'F0261903010000000000000003000000',
        ])
    })

    test('polls on start and stops when dropped', (t) => {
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
