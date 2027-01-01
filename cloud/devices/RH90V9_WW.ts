import { type Connection, type DeviceDiscovery } from '../homeassistant'
import { type Metadata } from '../thinq'
import { Device as Thinq2Device } from '../thinq2/device'
import { allowExtendedType } from '@/util/casting'
import { Enum } from '@/util/enum'
import { ECO_HYBRID, STATES } from './dryer_common'
import RC90U2_WW, { COURSES as RC90U2_COURSES, DRY_LEVELS } from './RC90U2_WW'

// LG RC10V9AV2W (ThinQ Model ID RH90V9_WW): heat pump dryer sending RC90U2_WW's records byte for byte,
// with two courses the RC9DN9029 does not have. Kept apart so that RC90U2_WW does not offer them.
// Adds remote control and cycle timing on top of RC90U2_WW.

const COURSES = new Enum<string>([
    ...RC90U2_COURSES.entries,
    ['Cotton+', 0x19],
    ['Tub Clean', 0x13], // the Drum Care button
])

// Record offsets used here on top of RC90U2_WW's
const STATE_OFFSET = 0
const REMAIN_HOUR_OFFSET = 1
const REMAIN_MIN_OFFSET = 2
const INITIAL_HOUR_OFFSET = 3
const INITIAL_MIN_OFFSET = 4
const COURSE_OFFSET = 5
const DRY_LEVEL_OFFSET = 7
const ECO_HYBRID_OFFSET = 8
// Counts down while a delayed end is running
const DELAY_HOUR_OFFSET = 10
const DELAY_MIN_OFFSET = 11
const OPTION1_OFFSET = 14
const OPTION2_OFFSET = 15
// The downloaded course stored on the dryer, reported even when it is off or on another course
const STORED_COURSE_OFFSET = 23

const OPT1_ANTI_CREASE = 0x02
const OPT2_REMOTE_START = 0x01

const STATE_OFF = 0
const STATE_RUNNING = 2
const STATE_PAUSED = 3
const STATE_END = 4

// The dryer reports nothing on connect, and may stay quiet for long, so ask for its state periodically.
const POLL_PACKET = Buffer.from('F0ED1121010000001804131400005a', 'hex')
const POLL_INTERVAL_MS = 5 * 60 * 1000

const CMD_POWER_ON = Buffer.from('F02A0100', 'hex')
const CMD_POWER_OFF = Buffer.from('F024010100', 'hex')
const CMD_PAUSE = Buffer.from('F024040100', 'hex')
const WAKE_DELAY_MS = 500

// The verb of the F026 packet. Starting a paused dryer begins the cycle anew, and it rejects the washers'
// F024050100, so a resume needs its own.
const VERB_START = 0x03
const VERB_RESUME = 0x01

// Defaults of the downloaded courses (modelJson SmartCourse): base course, dry level, Eco Hybrid, minutes
const DOWNLOADED_DEFAULTS: Record<number, [number, number, number, number]> = {
    0x65: [0x02, 0, 3, 130], // Baby Wear
    0x66: [0x08, 0, 1, 60], // Gym Clothes
    0x67: [0x04, 0, 3, 165], // Blanket
    0x68: [0x00, 0, 3, 30], // Blanket Refresh
    0x69: [0x0e, 0, 3, 30], // Rainy Season
    0x6a: [0x0e, 0, 3, 40], // Single Garments
    0x6b: [0x00, 0, 3, 39], // Deodorization
    0x6c: [0x0e, 0, 3, 50], // Small Load
    0x6d: [0x0a, 0, 1, 50], // Lingerie
    0x6e: [0x19, 1, 1, 110], // Easy Iron
    0x6f: [0x19, 4, 3, 160], // Super Dry
    0x70: [0x19, 3, 1, 150], // Economic Dry
    0x71: [0x04, 0, 3, 165], // Big Size Item
    0x72: [0x19, 3, 3, 130], // Minimize Wrinkles
    0x73: [0x0c, 0, 1, 180], // Shoes/Fabric Doll
    0x74: [0x19, 4, 3, 160], // Full Size Load
}

// What each course accepts (modelJson); the first entry is the default. Only these can be started.
const COURSE_SETTINGS: Record<number, { dryLevels: number[]; ecoHybrids: number[] }> = {
    0x02: { dryLevels: [0], ecoHybrids: [3] }, // Cotton Soft
    0x04: { dryLevels: [0], ecoHybrids: [3] }, // Duvet
    0x05: { dryLevels: [3, 1], ecoHybrids: [3, 1] }, // Easy Care
    0x06: { dryLevels: [3, 1, 4], ecoHybrids: [3, 1] }, // Mixed Fabric
    0x07: { dryLevels: [3, 1, 4], ecoHybrids: [3] }, // Cotton
    0x08: { dryLevels: [0], ecoHybrids: [1] }, // Sports Wear
    0x09: { dryLevels: [0], ecoHybrids: [3] }, // Quick Dry
    0x0a: { dryLevels: [0], ecoHybrids: [1] }, // Delicate
    0x0b: { dryLevels: [0], ecoHybrids: [1] }, // Wool
    0x0c: { dryLevels: [0], ecoHybrids: [1] }, // Rack Dry
    0x0d: { dryLevels: [0], ecoHybrids: [0] }, // Cool Air
    0x0e: { dryLevels: [0], ecoHybrids: [1, 3] }, // Warm Air
    0x10: { dryLevels: [0], ecoHybrids: [3] }, // Allergy Care
    0x13: { dryLevels: [0], ecoHybrids: [3] }, // Tub Clean
    0x19: { dryLevels: [3, 1, 4], ecoHybrids: [1, 3] }, // Cotton+
}

type Setting = 'course' | 'dry_level' | 'eco_hybrid'

const SETTINGS: Record<Setting, { table: Enum<string>; options: string[] }> = {
    // Downloaded courses are left out: starting one from here has not been confirmed.
    course: { table: COURSES, options: Object.keys(COURSE_SETTINGS).map((code) => COURSES.map(Number(code))!) },
    dry_level: { table: DRY_LEVELS, options: DRY_LEVELS.options },
    eco_hybrid: { table: ECO_HYBRID, options: ECO_HYBRID.options },
}
const SETTING_NAMES = Object.keys(SETTINGS) as Setting[]

const MINUTE_MS = 60000

const minutes = (rec: Buffer, hourOffset: number, minOffset: number) => rec[hourOffset] * 60 + rec[minOffset]
const delayMinutes = (rec: Buffer) =>
    rec[STATE_OFFSET] === STATE_RUNNING ? minutes(rec, DELAY_HOUR_OFFSET, DELAY_MIN_OFFSET) : 0

type Programme = { course: number; dryLevel: number; ecoHybrid: number }

// Settings the course does not offer fall back to its defaults, as when turning the knob.
function withCourseDefaults(course: number, dryLevel?: number, ecoHybrid?: number): Programme | undefined {
    const settings = COURSE_SETTINGS[course]
    if (!settings) return
    return {
        course,
        dryLevel: settings.dryLevels.find((code) => code === dryLevel) ?? settings.dryLevels[0],
        ecoHybrid: settings.ecoHybrids.find((code) => code === ecoHybrid) ?? settings.ecoHybrids[0],
    }
}

function programmePacket(
    verb: number,
    { course, dryLevel, ecoHybrid }: Programme,
    antiCrease: boolean,
    reserveHours = 0,
): Buffer {
    const command = Buffer.alloc(16)
    command[0] = 0xf0
    command[1] = 0x26
    command[2] = course
    command[3] = dryLevel
    command[4] = ecoHybrid
    command[8] = reserveHours
    command[11] = antiCrease ? OPT1_ANTI_CREASE : 0
    command[12] = verb
    return command
}

export default class Device extends RC90U2_WW {
    private storedCourse = 0
    private cycleStart: number | undefined
    private pollTimer: ReturnType<typeof setInterval> | undefined
    private wakeTimer: ReturnType<typeof setTimeout> | undefined
    // The last settings the dryer reported, used for whatever a start command leaves out
    private last = { course: 0, dryLevel: 0, ecoHybrid: 0, antiCrease: false }
    // The programme of a paused cycle
    private paused: Programme | undefined
    // Choices made in HA, held until Run programme is pressed
    private pending = new Map<Setting, number>()
    private delayEnd = 0

    constructor(HA: Connection, thinq: Thinq2Device, meta: Metadata) {
        super(HA, thinq, meta)
    }

    protected courses() {
        return COURSES
    }

    // Called from the base constructor, before the fields above are initialized: constants only.
    setConfig(config: DeviceDiscovery) {
        super.setConfig({
            ...config,
            components: {
                ...config.components,
                ...allowExtendedType({
                    power: {
                        platform: 'switch',
                        unique_id: '$deviceid-power',
                        state_topic: '$this/power',
                        command_topic: '$this/power/set',
                        name: 'Power',
                        icon: 'mdi:tumble-dryer',
                    },
                    // Starts the course the dryer last reported, or resumes a paused cycle
                    start: {
                        platform: 'button',
                        unique_id: '$deviceid-start',
                        command_topic: '$this/start/set',
                        payload_press: '',
                        name: 'Start',
                        icon: 'mdi:play-circle-outline',
                    },
                    // After a remote power on the dryer has no course selected, so there is nothing for Start to run:
                    // these choose one, and Run programme starts it.
                    set_course: {
                        platform: 'select',
                        unique_id: '$deviceid-set_course',
                        state_topic: '$this/set_course',
                        command_topic: '$this/set_course/set',
                        name: 'Set course',
                        icon: 'mdi:pin-outline',
                        options: SETTINGS.course.options,
                    },
                    set_dry_level: {
                        platform: 'select',
                        unique_id: '$deviceid-set_dry_level',
                        state_topic: '$this/set_dry_level',
                        command_topic: '$this/set_dry_level/set',
                        name: 'Set dry level',
                        icon: 'mdi:water-percent',
                        options: SETTINGS.dry_level.options,
                    },
                    set_eco_hybrid: {
                        platform: 'select',
                        unique_id: '$deviceid-set_eco_hybrid',
                        state_topic: '$this/set_eco_hybrid',
                        command_topic: '$this/set_eco_hybrid/set',
                        name: 'Set Eco Hybrid',
                        icon: 'mdi:leaf',
                        options: SETTINGS.eco_hybrid.options,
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
                        // 0 is off; modelJson allows 3..19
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
                    pause: {
                        platform: 'button',
                        unique_id: '$deviceid-pause',
                        command_topic: '$this/pause/set',
                        payload_press: '',
                        name: 'Pause',
                        icon: 'mdi:pause-circle-outline',
                    },
                    remote_start: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-remote_start',
                        state_topic: '$this/remote_start',
                        name: 'Remote start',
                        icon: 'mdi:play-circle-outline',
                    },
                    // Applied by the next start
                    anti_crease: {
                        platform: 'switch',
                        unique_id: '$deviceid-anti_crease',
                        state_topic: '$this/anti_crease',
                        command_topic: '$this/anti_crease/set',
                        name: 'Anti crease',
                        icon: 'mdi:iron-outline',
                    },
                    run_completed: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-run_completed',
                        state_topic: '$this/run_completed',
                        name: 'Run completed',
                        icon: 'mdi:check-circle-outline',
                    },
                    cycle_start_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-cycle_start_time',
                        state_topic: '$this/cycle_start_time',
                        name: 'Cycle start time',
                        device_class: 'timestamp',
                        icon: 'mdi:clock-start',
                    },
                    cycle_end_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-cycle_end_time',
                        state_topic: '$this/cycle_end_time',
                        name: 'Cycle end time',
                        device_class: 'timestamp',
                        icon: 'mdi:clock-end',
                    },
                    cycle_duration: {
                        platform: 'sensor',
                        unique_id: '$deviceid-cycle_duration',
                        state_topic: '$this/cycle_duration',
                        name: 'Cycle duration',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                        icon: 'mdi:timer-outline',
                    },
                }),
            },
        })
    }

    private poll() {
        this.send(POLL_PACKET)
    }

    start() {
        this.poll()
        this.pollTimer = setInterval(() => this.poll(), POLL_INTERVAL_MS)
    }

    drop() {
        clearInterval(this.pollTimer)
        clearTimeout(this.wakeTimer)
        super.drop()
    }

    // The dryer reports Running throughout a delayed end, while the drum is still waiting.
    protected statusLabel(rec: Buffer) {
        return delayMinutes(rec) ? STATES.map(100) : super.statusLabel(rec)
    }

    protected processRecord(rec: Buffer) {
        super.processRecord(rec)

        if (rec[STORED_COURSE_OFFSET]) this.storedCourse = rec[STORED_COURSE_OFFSET]
        this.paused =
            rec[STATE_OFFSET] === STATE_PAUSED
                ? {
                      course: rec[COURSE_OFFSET],
                      dryLevel: rec[DRY_LEVEL_OFFSET],
                      ecoHybrid: rec[ECO_HYBRID_OFFSET],
                  }
                : undefined
        if (rec[COURSE_OFFSET] > 1) {
            this.last = {
                course: rec[COURSE_OFFSET],
                dryLevel: rec[DRY_LEVEL_OFFSET],
                ecoHybrid: rec[ECO_HYBRID_OFFSET],
                antiCrease: (rec[OPTION1_OFFSET] & OPT1_ANTI_CREASE) !== 0,
            }
        }

        this.publishProperty('remote_start', rec[OPTION2_OFFSET] & OPT2_REMOTE_START ? 'ON' : 'OFF')
        this.publishProperty('run_completed', rec[STATE_OFFSET] === STATE_END ? 'ON' : 'OFF')
        this.publishTiming(rec)
        this.publishSettings()
    }

    /** What Run programme would start: the choices made in HA, completed with what the dryer last reported. */
    private programme() {
        const course = this.pending.get('course') ?? this.last.course
        // Another course starts from its own defaults, as when turning the knob
        const reported = course === this.last.course ? this.last : undefined
        return withCourseDefaults(
            course,
            this.pending.get('dry_level') ?? reported?.dryLevel,
            this.pending.get('eco_hybrid') ?? reported?.ecoHybrid,
        )
    }

    private publishSettings() {
        const programme = this.programme()
        this.publishProperty('set_course', programme && COURSES.map(programme.course))
        this.publishProperty('set_dry_level', programme && DRY_LEVELS.map(programme.dryLevel))
        this.publishProperty('set_eco_hybrid', programme && ECO_HYBRID.map(programme.ecoHybrid))
        this.publishProperty('set_delay_end', this.delayEnd)
    }

    private publishTiming(rec: Buffer) {
        const state = rec[STATE_OFFSET]
        const remaining = minutes(rec, REMAIN_HOUR_OFFSET, REMAIN_MIN_OFFSET)
        const initial = minutes(rec, INITIAL_HOUR_OFFSET, INITIAL_MIN_OFFSET)
        const delay = delayMinutes(rec)
        // The dryer counts whole minutes; rounding keeps the projected times from flipping between two.
        const now = Math.round(Date.now() / MINUTE_MS) * MINUTE_MS

        let start: number | undefined
        let end: number | undefined
        let duration: number | undefined
        if (delay) {
            end = now + delay * MINUTE_MS
            start = end - initial * MINUTE_MS
            duration = 0
        } else {
            if (state === STATE_OFF || state === STATE_END) this.cycleStart = undefined
            // derived from the elapsed time, so that it survives a restart of rethink mid-cycle
            else if (state === STATE_RUNNING) this.cycleStart ??= now - Math.max(0, initial - remaining) * MINUTE_MS

            if (this.cycleStart !== undefined) {
                start = this.cycleStart
                end = now + remaining * MINUTE_MS
                duration = Math.round((now - start) / MINUTE_MS)
            }
        }

        const timestamp = (time?: number) => (time === undefined ? undefined : new Date(time).toISOString())
        this.publishProperty('cycle_start_time', timestamp(start))
        this.publishProperty('cycle_end_time', timestamp(end))
        this.publishProperty('cycle_duration', duration)
    }

    setProperty(prop: string, mqttValue: string) {
        const setting = SETTING_NAMES.find((name) => prop === `set_${name}`)
        if (setting) {
            const { table, options } = SETTINGS[setting]
            const code = options.includes(mqttValue) ? table.unmap(mqttValue) : undefined
            if (code === undefined) {
                this.log('ignoring unsupported value', prop, mqttValue)
                return
            }
            this.pending.set(setting, code)
            // HA shows the choice it made: drop the cache so that one the course does not offer is corrected
            this.publishCache.delete(prop)
            this.publishSettings()
        } else if (prop === 'set_delay_end') {
            const hours = Number(mqttValue)
            if (hours === 0 || (Number.isInteger(hours) && hours >= 3 && hours <= 19)) this.delayEnd = hours
            this.publishCache.delete(prop) // as above
            this.publishSettings()
        } else if (prop === 'run_programme') {
            const programme = this.programme()
            if (!programme) {
                this.log('run_programme ignored, no course chosen')
                return
            }
            this.send(programmePacket(VERB_START, programme, this.last.antiCrease, this.delayEnd))
            this.pending.clear() // the appliance is the authority again
            this.delayEnd = 0
            this.publishSettings()
        } else if (prop === 'power') {
            if (mqttValue === 'ON') this.powerOn()
            else if (mqttValue === 'OFF') this.send(CMD_POWER_OFF)
        } else if (prop === 'pause') {
            this.send(CMD_PAUSE)
        } else if (prop === 'anti_crease') {
            this.last.antiCrease = mqttValue === 'ON'
            this.publishProperty('anti_crease', mqttValue)
        } else if (prop === 'start') {
            const { course, dryLevel, ecoHybrid, antiCrease } = this.last
            if (this.paused) {
                this.send(programmePacket(VERB_RESUME, this.paused, antiCrease))
                return
            }
            const programme = withCourseDefaults(course, dryLevel, ecoHybrid)
            if (programme) this.send(programmePacket(VERB_START, programme, antiCrease))
            else this.log('start ignored, no course that can be started', course)
        }
    }

    // After a few idle minutes the dryer ignores a remote power on. Selecting the downloaded course counts
    // as user interaction and lifts that.
    private powerOn() {
        const defaults = DOWNLOADED_DEFAULTS[this.storedCourse]
        if (!defaults) {
            this.send(CMD_POWER_ON)
            return
        }

        const [baseCourse, dryLevel, ecoHybrid, time] = defaults
        const select = Buffer.alloc(25)
        select[0] = 0xf0
        select[1] = 0x25
        select[2] = ecoHybrid
        select[3] = 0x15
        select[5] = ecoHybrid
        select[6] = time
        select[14] = baseCourse
        select[15] = this.storedCourse
        select[19] = dryLevel
        this.send(select)
        clearTimeout(this.wakeTimer)
        this.wakeTimer = setTimeout(() => this.send(CMD_POWER_ON), WAKE_DELAY_MS)
    }
}
