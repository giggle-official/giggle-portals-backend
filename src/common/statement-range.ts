import { BadRequestException } from "@nestjs/common"

/** A half-open window over `created_at`: `[from, to)`. Both ends are optional. */
export interface StatementRange {
    from?: Date
    to?: Date
}

const LEGACY_DAY = /^\d{4}-\d{2}-\d{2}$/
const OFFSET = /^([+-])(\d{2}):(\d{2})$/

/**
 * Reads one query parameter as the start of a window.
 *
 * Two shapes are accepted. An RFC3339 timestamp is taken as written, including
 * its offset. A bare `YYYY-MM-DD` is kept for callers that have not moved yet
 * and means midnight UTC of that day.
 */
function parseFrom(value: string, name: string): Date {
    const parsed = new Date(LEGACY_DAY.test(value) ? `${value}T00:00:00.000Z` : value)
    if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException(`${name} must be an RFC3339 timestamp or YYYY-MM-DD`)
    }
    return parsed
}

/**
 * Reads one query parameter as the end of a window, exclusive.
 *
 * An RFC3339 timestamp is used as is. A bare `YYYY-MM-DD` means the moment after
 * the end of that day, which is what the old inclusive `end_time` filter did.
 */
function parseTo(value: string, name: string): Date {
    if (LEGACY_DAY.test(value)) {
        const start = new Date(`${value}T00:00:00.000Z`)
        if (Number.isNaN(start.getTime())) {
            throw new BadRequestException(`${name} must be an RFC3339 timestamp or YYYY-MM-DD`)
        }
        return new Date(start.getTime() + 24 * 60 * 60 * 1000)
    }
    const parsed = new Date(value)
    if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException(`${name} must be an RFC3339 timestamp or YYYY-MM-DD`)
    }
    return parsed
}

/**
 * Turns the two bounds into a `[from, to)` window. Rejects a window that runs
 * backwards rather than silently returning nothing.
 */
export function parseStatementRange(from?: string, to?: string): StatementRange {
    const range: StatementRange = {}
    if (from) {
        range.from = parseFrom(from, "from")
    }
    if (to) {
        range.to = parseTo(to, "to")
    }
    if (range.from && range.to && range.from >= range.to) {
        throw new BadRequestException("from must be earlier than to")
    }
    return range
}

/**
 * Minutes east of UTC for a `+HH:MM` / `-HH:MM` string, used to decide which
 * calendar day a statement belongs to. Defaults to UTC.
 */
export function parseOffsetMinutes(offset?: string): number {
    if (!offset) {
        return 0
    }
    const match = OFFSET.exec(offset)
    if (!match) {
        throw new BadRequestException("offset must look like +08:00 or -05:30")
    }
    const hours = Number(match[2])
    const minutes = Number(match[3])
    if (hours > 14 || minutes > 59) {
        throw new BadRequestException("offset must be within ±14 hours")
    }
    const total = hours * 60 + minutes
    return match[1] === "-" ? -total : total
}
