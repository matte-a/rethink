import { type Connection, type DeviceDiscovery } from '../homeassistant'
import { type Metadata } from '../thinq'
import { Device as Thinq2Device } from '../thinq2/device'
import { allowExtendedType } from '@/util/casting'
import { Enum } from '@/util/enum'
import Base from './F_V8_Y___W.B_2QEUK'
import { COURSES, SPINS, TEMPERATURES } from './washer_common'

// LG F4WV508S2E: F_V8_Y___W.B_2QEUK's records, plus course, temperature, spin and delayed end selection from HA.

// Only the settings this washer offers.
const TEMPERATURE_OPTIONS = ['Cold', '20 °C', '30 °C', '40 °C', '60 °C', '95 °C']
const SPIN_OPTIONS = ['No spin', '400 rpm', '800 rpm', '1000 rpm', '1200 rpm', '1400 rpm']

const NOT_SELECTED = 0
const SOIL_NORMAL = 3
const RINSE_NORMAL = 1

type Setting = 'course' | 'temp' | 'spin'

const SETTINGS: Record<Setting, { table: Enum<string>; options: string[] }> = {
    course: { table: COURSES, options: COURSES.options },
    temp: { table: TEMPERATURES, options: TEMPERATURE_OPTIONS },
    spin: { table: SPINS, options: SPIN_OPTIONS },
}

export default class Device extends Base {
    // F026 configures and starts in one go, so choices are held here until Run programme is pressed.
    private pending = new Map<Setting, number>()
    private reported: Record<Setting, number> = { course: 0, temp: 0, spin: 0 }
    private delayEnd = 0

    constructor(HA: Connection, thinq: Thinq2Device, meta: Metadata) {
        super(HA, thinq, meta)
    }

    // Called from the base constructor, before the fields above are initialized: constants only.
    setConfig(config: DeviceDiscovery) {
        super.setConfig({
            ...config,
            components: {
                ...config.components,
                ...allowExtendedType({
                    set_course: {
                        platform: 'select',
                        unique_id: '$deviceid-set_course',
                        state_topic: '$this/set_course',
                        command_topic: '$this/set_course/set',
                        name: 'Set course',
                        icon: 'mdi:pin-outline',
                        options: SETTINGS.course.options,
                    },
                    set_temp: {
                        platform: 'select',
                        unique_id: '$deviceid-set_temp',
                        state_topic: '$this/set_temp',
                        command_topic: '$this/set_temp/set',
                        name: 'Set temperature',
                        icon: 'mdi:thermometer',
                        options: SETTINGS.temp.options,
                    },
                    set_spin: {
                        platform: 'select',
                        unique_id: '$deviceid-set_spin',
                        state_topic: '$this/set_spin',
                        command_topic: '$this/set_spin/set',
                        name: 'Set spin',
                        icon: 'mdi:autorenew',
                        options: SETTINGS.spin.options,
                    },
                    set_delay_end: {
                        platform: 'number',
                        unique_id: '$deviceid-set_delay_end',
                        state_topic: '$this/set_delay_end',
                        command_topic: '$this/set_delay_end/set',
                        name: 'Set delayed end',
                        mode: 'box', // a slider does not show its value everywhere
                        icon: 'mdi:timer-sand',
                        unit_of_measurement: 'h',
                        // 0 is off; 3..19 as on Y_V8_Y___W.B32QEUK
                        min: 0,
                        max: 19,
                        step: 1,
                    },
                    run_programme: {
                        platform: 'button',
                        unique_id: '$deviceid-run_programme',
                        command_topic: '$this/run_programme/set',
                        payload_press: '',
                        name: 'Run programme',
                        icon: 'mdi:play-circle',
                    },
                }),
            },
        })
    }

    processStatus(buf: Buffer) {
        super.processStatus(buf)
        this.reported = { course: buf[7], spin: buf[10], temp: buf[11] }
        this.publishSettings()
    }

    setProperty(prop: string, mqttValue: string) {
        const name = (Object.keys(SETTINGS) as Setting[]).find((name) => prop === `set_${name}`)
        if (name) {
            const { table, options } = SETTINGS[name]
            const code = options.includes(mqttValue) ? table.unmap(mqttValue) : undefined
            if (code === undefined) {
                this.log('ignoring unsupported value', prop, mqttValue)
                return
            }
            this.pending.set(name, code)
            this.publishSettings()
            return
        }

        if (prop === 'set_delay_end') {
            const hours = Number(mqttValue)
            if (hours === 0 || (Number.isInteger(hours) && hours >= 3 && hours <= 19)) this.delayEnd = hours
            // HA shows the number it was given: drop the cache so that an unsupported one is corrected
            this.publishCache.delete(prop)
            this.publishSettings()
            return
        }

        if (prop === 'run_programme') {
            // The washer does not fill in the course's defaults: without a temperature and a spin it only rinses
            const missing = (Object.keys(SETTINGS) as Setting[]).filter((name) => this.setting(name) === NOT_SELECTED)
            if (missing.length) {
                this.log('run_programme ignored, not selected:', ...missing)
                return
            }
            this.send(this.programmeCommand())
            this.pending.clear() // the appliance is the authority again
            this.delayEnd = 0
            this.publishSettings()
            return
        }

        super.setProperty(prop, mqttValue)
    }

    /** The chosen code, otherwise what the appliance reports, as long as that belongs to the same course. */
    private setting(name: Setting): number {
        const chosen = this.pending.get(name)
        if (chosen !== undefined) return chosen

        // Never carry e.g. Cotton's 60 °C over to a newly chosen Wool.
        const course = this.pending.get('course') ?? this.reported.course
        return course === this.reported.course ? this.reported[name] : NOT_SELECTED
    }

    private publishSettings() {
        for (const name of Object.keys(SETTINGS) as Setting[]) {
            const { table, options } = SETTINGS[name]
            const label = table.map(this.setting(name))
            // HA rejects a state which isn't among the options
            this.publishProperty(`set_${name}`, label !== undefined && options.includes(label) ? label : undefined)
        }
        this.publishProperty('set_delay_end', this.delayEnd)
    }

    private programmeCommand(): Buffer {
        const inner = Buffer.alloc(18)
        inner[0] = 0xf0
        inner[1] = 0x26
        inner[2] = this.setting('course')
        inner[3] = SOIL_NORMAL
        inner[4] = this.setting('spin')
        inner[5] = this.setting('temp')
        inner[6] = RINSE_NORMAL
        inner[8] = this.delayEnd
        inner[12] = 0x03 // start
        return inner
    }
}
