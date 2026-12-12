/// <reference types="node" />
/**
 * Two-shift school seeder — operator helper.
 *
 * Creates the bells and class periods of a school that runs a morning shift and
 * a day shift, the way the PABSON pilot does:
 *
 *   Morning shift  06:00–11:00   (early years, Playgroup–UKG)
 *   Day shift      11:00–17:00   (Class 1–10)
 *
 * Both are *graded* bells with their own start and end, so the server checks
 * each against its own hours (`assertWithinSchoolHours`, `#1638 B3`) and not
 * against the school's configured day. A school-wide default bell is created
 * only when the school has none, covering the same 06:00–17:00 so a grade with
 * no shift still resolves.
 *
 * SAFETY
 * ======
 * - Dry run by default: prints what it would create and writes nothing.
 *   `APPLY=1` performs the writes.
 * - Idempotent: a bell whose name already exists is skipped, and so is a class
 *   period whose (periodSet, name) already exists. Re-running converges.
 * - Refuses a school id that is not a UUID, and refuses to run without a token.
 * - Never touches attendance, students, sections or the calendar.
 *
 * RUN
 * ===
 *   export API_BASE_URL=https://<api-host>/api      # the gateway, /api included
 *   export JWT=<a tenant admin's access token>
 *   export SCHOOL_ID=<the test school's uuid>
 *   export EFFECTIVE_DATE=2026-04-28                # the year's first day
 *   npx tsx scripts/pilot-greenlight/seed-two-shift-school.ts          # dry run
 *   APPLY=1 npx tsx scripts/pilot-greenlight/seed-two-shift-school.ts  # writes
 *
 * Assumption to confirm with the school: which grades sit in which shift. The
 * plan's assumption (morning = early years, day = the rest) is the default;
 * override with MORNING_GRADES and DAY_GRADES (comma-separated).
 */

const API = process.env.API_BASE_URL?.replace(/\/$/, '')
const JWT = process.env.JWT
const SCHOOL_ID = process.env.SCHOOL_ID
const EFFECTIVE_DATE = process.env.EFFECTIVE_DATE ?? new Date().toISOString().slice(0, 10)
const APPLY = process.env.APPLY === '1'

const MORNING_GRADES = (process.env.MORNING_GRADES ?? 'PG,NUR,LKG,UKG').split(',').map((g) => g.trim()).filter(Boolean)
const DAY_GRADES = (process.env.DAY_GRADES ?? '1,2,3,4,5,6,7,8,9,10').split(',').map((g) => g.trim()).filter(Boolean)

interface Block {
  name: string
  startTime: string
  endTime: string
  periodType?: 'instructional' | 'lunch' | 'recess' | 'assembly' | 'study_hall'
}

interface Shift {
  name: string
  grades: string[]
  startTime: string
  endTime: string
  blocks: Block[]
}

const minutes = (t: string) => {
  const [h, m] = t.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}
const clock = (n: number) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`

/** `count` teaching blocks of `length` minutes from `start`, with `breakAfter` a break of `breakLength`. */
function plan(start: string, count: number, length: number, breakAfter = 0, breakLength = 0, breakName = 'Break'): Block[] {
  const out: Block[] = []
  let at = minutes(start)
  for (let i = 1; i <= count; i++) {
    out.push({ name: `Period ${i}`, startTime: clock(at), endTime: clock(at + length), periodType: 'instructional' })
    at += length
    if (breakAfter === i && breakLength > 0) {
      out.push({ name: breakName, startTime: clock(at), endTime: clock(at + breakLength), periodType: 'recess' })
      at += breakLength
    }
  }
  return out
}

const SHIFTS: Shift[] = [
  // 06:00–11:00 = 300 min: 7 × 40 + one 20 min break = 300.
  { name: 'Morning shift', grades: MORNING_GRADES, startTime: '06:00', endTime: '11:00', blocks: plan('06:00', 7, 40, 3, 20, 'Break') },
  // 11:00–17:00 = 360 min: 8 × 40 + one 40 min lunch = 360.
  { name: 'Day shift', grades: DAY_GRADES, startTime: '11:00', endTime: '17:00', blocks: plan('11:00', 8, 40, 4, 40, 'Lunch') },
]

function fail(message: string): never {
  console.error(`✗ ${message}`)
  process.exit(1)
}

if (!API) fail('API_BASE_URL is required (the gateway, e.g. https://…/api)')
if (!JWT) fail('JWT is required (a tenant admin access token)')
if (!SCHOOL_ID) fail('SCHOOL_ID is required')
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(SCHOOL_ID)) fail(`SCHOOL_ID ${SCHOOL_ID} is not a UUID`)

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${JWT}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  if (!res.ok) fail(`${method} ${path} → ${res.status} ${text.slice(0, 400)}`)
  return (text ? JSON.parse(text) : undefined) as T
}

interface PeriodRow { periodId: string; classPeriodName: string; periodSet?: string }
interface BellRow { bellScheduleId: string; bellScheduleName: string; gradeLevels?: string[]; isDefault?: boolean }

async function main() {
  console.log(`School ${SCHOOL_ID} · effective ${EFFECTIVE_DATE} · ${APPLY ? 'APPLY' : 'dry run'}\n`)

  // A school-wide bell is checked against the school's own hours, so they must
  // cover 06:00–17:00 first. This is the same write the School hours card makes.
  const config = await call<{ startTime?: string; endTime?: string }>('GET', `/schools/${SCHOOL_ID}/configuration`)
  const needsHours = (config.startTime ?? '08:00') > SHIFTS[0]!.startTime || (config.endTime ?? '15:30') < SHIFTS[SHIFTS.length - 1]!.endTime
  if (needsHours) {
    const hours = { startTime: SHIFTS[0]!.startTime, endTime: SHIFTS[SHIFTS.length - 1]!.endTime }
    if (APPLY) {
      await call('PATCH', `/schools/${SCHOOL_ID}/configuration`, hours)
      console.log(`school hours widened to ${hours.startTime}–${hours.endTime}\n`)
    } else {
      console.log(`school hours would be widened to ${hours.startTime}–${hours.endTime} (now ${config.startTime ?? '08:00'}–${config.endTime ?? '15:30'})\n`)
    }
  }

  const bells = await call<{ items: BellRow[] }>('GET', `/schools/${SCHOOL_ID}/bell-schedules?limit=200`)
  const periods = await call<{ items: PeriodRow[] }>('GET', `/schools/${SCHOOL_ID}/class-periods?limit=200`)
  const bellNames = new Set((bells.items ?? []).map((b) => b.bellScheduleName))
  const periodKeys = new Set((periods.items ?? []).map((p) => `${p.periodSet ?? ''}|${p.classPeriodName}`))

  const created: string[] = []
  const skipped: string[] = []

  for (const shift of SHIFTS) {
    if (bellNames.has(shift.name)) {
      skipped.push(`bell "${shift.name}" (exists)`)
      continue
    }
    if (shift.grades.length === 0) {
      skipped.push(`bell "${shift.name}" (no grades)`)
      continue
    }

    // 1. the shift's own class periods, grouped under its periodSet
    const ids: (string | null)[] = []
    for (const [i, block] of shift.blocks.entries()) {
      const key = `${shift.name}|${block.name}`
      if (periodKeys.has(key)) {
        const existing = (periods.items ?? []).find((p) => p.periodSet === shift.name && p.classPeriodName === block.name)
        ids.push(existing?.periodId ?? null)
        skipped.push(`period ${key} (exists)`)
        continue
      }
      if (!APPLY) {
        ids.push(null)
        created.push(`period ${shift.name} · ${block.name} ${block.startTime}–${block.endTime}`)
        continue
      }
      const row = await call<PeriodRow>('POST', `/schools/${SCHOOL_ID}/class-periods`, {
        classPeriodName: block.name,
        startTime: block.startTime,
        endTime: block.endTime,
        sortOrder: i,
        periodType: block.periodType ?? 'instructional',
        periodSet: shift.name,
        isAcademic: (block.periodType ?? 'instructional') === 'instructional',
      })
      ids.push(row.periodId)
      created.push(`period ${shift.name} · ${block.name}`)
    }

    // 2. the shift bell, naming those periods by id
    const body = {
      bellScheduleName: shift.name,
      dayType: 'regular',
      startTime: shift.startTime,
      endTime: shift.endTime,
      gradeLevels: shift.grades,
      effectiveDate: EFFECTIVE_DATE,
      isDefault: false,
      isActive: true,
      classPeriods: shift.blocks.map((block, i) => ({
        classPeriodName: block.name,
        periodNumber: i + 1,
        periodType: block.periodType ?? 'instructional',
        startTime: block.startTime,
        endTime: block.endTime,
        durationMinutes: minutes(block.endTime) - minutes(block.startTime),
        isAcademic: (block.periodType ?? 'instructional') === 'instructional',
        ...(ids[i] ? { classPeriodId: ids[i] } : {}),
      })),
    }
    if (APPLY) {
      await call('POST', `/schools/${SCHOOL_ID}/bell-schedules`, body)
      created.push(`bell "${shift.name}" ${shift.startTime}–${shift.endTime} for ${shift.grades.length} grades`)
    } else {
      created.push(`bell "${shift.name}" ${shift.startTime}–${shift.endTime} for ${shift.grades.join(', ')} (${shift.blocks.length} blocks)`)
    }
  }

  // 3. a school-wide default only when there is none (a bell with grades cannot be the default)
  const hasDefault = (bells.items ?? []).some((b) => b.isDefault)
  if (hasDefault) {
    skipped.push('school-wide default (exists)')
  } else {
    const start = SHIFTS[0]!.startTime
    const end = SHIFTS[SHIFTS.length - 1]!.endTime
    // 06:00–17:00 = 660 min: 12 × 50 + a 60 min lunch = 660.
    const blocks = plan(start, 12, 50, 6, 60, 'Lunch')
    const body = {
      bellScheduleName: 'School day',
      dayType: 'regular',
      startTime: start,
      endTime: end,
      effectiveDate: EFFECTIVE_DATE,
      isDefault: true,
      isActive: true,
      classPeriods: blocks.map((b, i) => ({
        classPeriodName: b.name,
        periodNumber: i + 1,
        periodType: b.periodType ?? 'instructional',
        startTime: b.startTime,
        endTime: b.endTime,
        durationMinutes: minutes(b.endTime) - minutes(b.startTime),
        isAcademic: (b.periodType ?? 'instructional') === 'instructional',
      })),
    }
    if (APPLY) {
      await call('POST', `/schools/${SCHOOL_ID}/bell-schedules`, body)
      created.push(`bell "School day" ${start}–${end} (school-wide default)`)
    } else {
      created.push(`bell "School day" ${start}–${end} (school-wide default)`)
    }
  }

  console.log(`Created${APPLY ? '' : ' (would create)'}:`)
  for (const line of created) console.log(`  + ${line}`)
  if (skipped.length) {
    console.log('Skipped:')
    for (const line of skipped) console.log(`  · ${line}`)
  }
  console.log(`\n${APPLY ? 'Done.' : 'Dry run: nothing was written. Re-run with APPLY=1.'}`)
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)))
