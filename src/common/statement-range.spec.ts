import { BadRequestException } from "@nestjs/common"
import { parseOffsetMinutes, parseStatementRange } from "./statement-range"

describe("parseStatementRange", () => {
    it("takes an RFC3339 bound exactly as written", () => {
        const range = parseStatementRange("2026-09-30T16:00:00Z", "2026-10-31T16:00:00Z")

        expect(range.from?.toISOString()).toBe("2026-09-30T16:00:00.000Z")
        expect(range.to?.toISOString()).toBe("2026-10-31T16:00:00.000Z")
    })

    it("keeps the old YYYY-MM-DD shape meaning a whole UTC day, end included", () => {
        const range = parseStatementRange("2026-03-01", "2026-03-31")

        expect(range.from?.toISOString()).toBe("2026-03-01T00:00:00.000Z")
        // Exclusive end, so the whole of 03-31 is still inside the window.
        expect(range.to?.toISOString()).toBe("2026-04-01T00:00:00.000Z")
    })

    it("leaves an omitted bound open", () => {
        expect(parseStatementRange(undefined, undefined)).toEqual({})
        expect(parseStatementRange("2026-01-01", undefined).to).toBeUndefined()
        expect(parseStatementRange(undefined, "2026-01-01").from).toBeUndefined()
    })

    it("refuses a window that runs backwards", () => {
        expect(() => parseStatementRange("2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z")).toThrow(BadRequestException)
        expect(() => parseStatementRange("2026-02-02T00:00:00Z", "2026-02-01T00:00:00Z")).toThrow(BadRequestException)
    })

    it("refuses a value that is neither shape", () => {
        expect(() => parseStatementRange("last tuesday", undefined)).toThrow(BadRequestException)
        expect(() => parseStatementRange(undefined, "2026-13-45")).toThrow(BadRequestException)
    })
})

describe("parseOffsetMinutes", () => {
    it("defaults to UTC", () => {
        expect(parseOffsetMinutes(undefined)).toBe(0)
        expect(parseOffsetMinutes("")).toBe(0)
    })

    it("reads east and west offsets", () => {
        expect(parseOffsetMinutes("+08:00")).toBe(480)
        expect(parseOffsetMinutes("-05:30")).toBe(-330)
        expect(parseOffsetMinutes("+00:00")).toBe(0)
        expect(parseOffsetMinutes("+14:00")).toBe(840)
    })

    it("refuses malformed or impossible offsets", () => {
        expect(() => parseOffsetMinutes("+8")).toThrow(BadRequestException)
        expect(() => parseOffsetMinutes("0800")).toThrow(BadRequestException)
        expect(() => parseOffsetMinutes("+15:00")).toThrow(BadRequestException)
        expect(() => parseOffsetMinutes("+08:60")).toThrow(BadRequestException)
    })
})
