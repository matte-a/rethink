import { type Connection, type DeviceDiscovery } from '../homeassistant'
import { type Metadata } from '../thinq'
import { Device as Thinq2Device } from '../thinq2/device'
import { allowExtendedType } from '@/util/casting'
import { Enum } from '@/util/enum'
import Base from './F_V8_Y___W.B_2QEUK'
import { COURSES, SPINS, TEMPERATURES } from './washer_common'

// LG F4WV508S2E: F_V8_Y___W.B_2QEUK's records, plus course, temperature and spin selection from HA.

// Only the settings this washer offers.
const TEMPERATURE_OPTIONS = ['Cold', '20 °C', '30 °C', '40 °C', '60 °C', '95 °C']
const SPIN_OPTIONS = ['No spin', '400 rpm', '800 rpm', '1000 rpm', '1200 rpm', '1400 rpm']

const STATUS_PAUSED = 2
const NOT_SELECTED = 0
const SOIL_NORMAL = 3
const RINSE_NORMAL = 1

type Setting = 'course' | 'temp' | 'spin'

const SETTINGS: Record<Setting, { table: Enum<string>; options: string[] }> = {
    course: { table: COURSES, options: COURSES.options },
    temp: { table: TEMPERATURES, options: TEMPERATURE_OPTIONS },
    spin: { table: SPINS, options: SPIN_OPTIONS },
}

const isSetting = (prop: string): prop is Setting => Object.keys(SETTINGS).includes(prop)

export default class Device extends Base {
    // F026 configures and starts in one go, so choices are held here until Start is pressed.
    private pending = new Map<Setting, number>()
    private reported: Record<Setting, number> = { course: 0, temp: 0, spin: 0 }
    private paused = false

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
                    course_select: {
                        platform: 'select',
                        unique_id: '$deviceid-course-select',
                        state_topic: '$this/course_set',
                        command_topic: '$this/course/set',
                        name: 'Course select',
                        icon: 'mdi:pin-outline',
                        options: SETTINGS.course.options,
                    },
                    temp_select: {
                        platform: 'select',
                        unique_id: '$deviceid-temp-select',
                        state_topic: '$this/temp_set',
                        command_topic: '$this/temp/set',
                        name: 'Temperature select',
                        icon: 'mdi:thermometer',
                        options: SETTINGS.temp.options,
                    },
                    spin_select: {
                        platform: 'select',
                        unique_id: '$deviceid-spin-select',
                        state_topic: '$this/spin_set',
                        command_topic: '$this/spin/set',
                        name: 'Spin select',
                        icon: 'mdi:autorenew',
                        options: SETTINGS.spin.options,
                    },
                }),
            },
        })
    }

    processStatus(buf: Buffer) {
        super.processStatus(buf)
        this.paused = buf[2] === STATUS_PAUSED
        this.reported = { course: buf[7], spin: buf[10], temp: buf[11] }
        this.publishSettings()
    }

    setProperty(prop: string, mqttValue: string) {
        if (isSetting(prop)) {
            const { table, options } = SETTINGS[prop]
            const code = options.includes(mqttValue) ? table.unmap(mqttValue) : undefined
            if (code === undefined) {
                this.log('ignoring unsupported value', prop, mqttValue)
                return
            }
            this.pending.set(prop, code)
            this.publishSettings()
            return
        }

        // With nothing chosen, or to resume a paused wash, the plain start of the base class is right:
        // it keeps whatever is set on the panel.
        if (prop === 'start' && this.pending.size > 0 && !this.paused) {
            this.send(this.programmeCommand())
            this.pending.clear() // the appliance is the authority again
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
            this.publishProperty(`${name}_set`, label !== undefined && options.includes(label) ? label : undefined)
        }
    }

    private programmeCommand(): Buffer {
        const inner = Buffer.alloc(18)
        inner[0] = 0xf0
        inner[1] = 0x26
        inner[2] = this.setting('course') || COURSES.unmap('Cotton')!
        inner[3] = SOIL_NORMAL
        inner[4] = this.setting('spin')
        inner[5] = this.setting('temp')
        inner[6] = RINSE_NORMAL
        inner[12] = 0x03 // start
        return inner
    }
}
