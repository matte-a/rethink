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

// The courses on the knob, with the settings each comes with. The washer runs Cotton in place of any other.
// The options are record byte 16: 0x01 TurboWash, 0x10 medic rinse, 0x80 steam.
const COURSE_DEFAULTS: Record<number, { spin: number; temp: number; options: number }> = {
    0x01: { spin: 10, temp: 4, options: 0 }, // Cotton
    0x04: { spin: 10, temp: 4, options: 0 }, // Eco 40-60
    0x32: { spin: 9, temp: 4, options: 0x01 }, // TurboWash 59
    0x07: { spin: 7, temp: 4, options: 0 }, // Mix
    0x02: { spin: 10, temp: 4, options: 0 }, // Ease Care
    0x2d: { spin: 10, temp: 6, options: 0x80 }, // Allergy Care
    0x2c: { spin: 7, temp: 6, options: 0x90 }, // Baby Steam Care
    0x0e: { spin: 10, temp: 0, options: 0 }, // Rinse + Spin
    0x12: { spin: 1, temp: 6, options: 0 }, // Drum Clean
    0x05: { spin: 7, temp: 1, options: 0 }, // Duvet
    0x0c: { spin: 2, temp: 2, options: 0x01 }, // Quick 14
    0x08: { spin: 5, temp: 4, options: 0 }, // Sports Wear
    0x1b: { spin: 5, temp: 3, options: 0 }, // Wool
    0x20: { spin: 5, temp: 2, options: 0 }, // Delicate
}
const COURSE_OPTIONS = Object.keys(COURSE_DEFAULTS).map((code) => COURSES.map(Number(code))!)

const SOIL_NORMAL = 3
const RINSE_NORMAL = 1

const STATUS_PAUSED = 2
const STATUS_IDLE = [0, 1, 10] // Off, Standby, End
const LOCK_REMOTE_START = 0x02

// The verb of the F026 packet
const VERB_START = 0x03
const VERB_RESUME = 0x01

type Programme = { course: number; soil: number; spin: number; temp: number; rinse: number; options: number }

function programmePacket(verb: number, programme: Programme, delayEnd = 0): Buffer {
    const inner = Buffer.alloc(18)
    inner[0] = 0xf0
    inner[1] = 0x26
    inner[2] = programme.course
    inner[3] = programme.soil
    inner[4] = programme.spin
    inner[5] = programme.temp
    inner[6] = programme.rinse
    inner[8] = delayEnd
    inner[11] = programme.options
    inner[12] = verb
    return inner
}

type Setting = 'course' | 'temp' | 'spin'

const SETTINGS: Record<Setting, { table: Enum<string>; options: string[] }> = {
    course: { table: COURSES, options: COURSE_OPTIONS },
    temp: { table: TEMPERATURES, options: TEMPERATURE_OPTIONS },
    spin: { table: SPINS, options: SPIN_OPTIONS },
}

export default class Device extends Base {
    // F026 configures and starts in one go, so choices are held here until Run programme is pressed.
    private pending = new Map<Setting, number>()
    private reported = { course: 0, temp: 0, spin: 0, options: 0 }
    private delayEnd = 0
    // The programme of the cycle in progress, needed to resume it
    private running: Programme | undefined
    private paused = false
    private remoteStart = false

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
        this.reported = { course: buf[7], spin: buf[10], temp: buf[11], options: buf[16] }
        this.publishSettings()

        this.paused = buf[2] === STATUS_PAUSED
        this.remoteStart = (buf[17] & LOCK_REMOTE_START) !== 0
        if (STATUS_IDLE.includes(buf[2])) {
            this.running = undefined
        } else {
            // The washer zeroes each setting once its phase is over, so keep the last value it had
            const last = this.running?.course === buf[7] ? this.running : undefined
            this.running = {
                course: buf[7],
                soil: buf[9] || (last?.soil ?? 0),
                spin: buf[10] || (last?.spin ?? 0),
                temp: buf[11] || (last?.temp ?? 0),
                rinse: buf[12] || (last?.rinse ?? 0),
                options: buf[16] || (last?.options ?? 0),
            }
        }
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
            // Another course starts from its own defaults, as when turning the knob: never Wool at Cotton's 60 °C
            if (name === 'course') this.pending.clear()
            this.pending.set(name, code)
            // HA shows the choice it made: drop the cache so that one the course does not offer is corrected
            this.publishCache.delete(prop)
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
            const programme = this.programme()
            if (!programme) {
                this.log('run_programme ignored, no course chosen')
                return
            }
            this.send(programmePacket(VERB_START, programme, this.delayEnd))
            this.pending.clear() // the appliance is the authority again
            this.delayEnd = 0
            this.publishSettings()
            return
        }

        // A paused washer rejects the plain start of the base class
        if (prop === 'start' && this.paused) {
            // With Remote start off, the resume begins the wash anew. An incomplete programme would only rinse.
            if (!this.remoteStart || !this.running?.temp || !this.running.spin) {
                this.log('start ignored, the cycle can only be resumed at the washer')
                return
            }
            this.send(programmePacket(VERB_RESUME, this.running))
            return
        }

        super.setProperty(prop, mqttValue)
    }

    /**
     * What Run programme would start: the choices made in HA, completed with what the washer reports or the
     * course's defaults. The washer does not fill those in: without a temperature and a spin it only rinses.
     */
    private programme(): Programme | undefined {
        const course = this.pending.get('course') ?? this.reported.course
        const defaults = COURSE_DEFAULTS[course]
        if (!defaults) return
        // The settings read 0 once their phase is over
        const reported = course === this.reported.course && this.reported.spin ? this.reported : defaults
        return {
            course,
            soil: SOIL_NORMAL,
            spin: this.pending.get('spin') ?? reported.spin,
            // Rinse + Spin has no temperature
            temp: defaults.temp && (this.pending.get('temp') ?? (reported.temp || defaults.temp)),
            rinse: RINSE_NORMAL,
            options: reported.options,
        }
    }

    private publishSettings() {
        const programme = this.programme()
        for (const name of Object.keys(SETTINGS) as Setting[]) {
            const { table, options } = SETTINGS[name]
            const label = programme && table.map(programme[name])
            // HA rejects a state which isn't among the options
            this.publishProperty(`set_${name}`, label !== undefined && options.includes(label) ? label : undefined)
        }
        this.publishProperty('set_delay_end', this.delayEnd)
    }
}
