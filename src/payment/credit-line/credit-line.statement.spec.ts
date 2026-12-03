import { BadRequestException } from "@nestjs/common"
import { Test, TestingModule } from "@nestjs/testing"

// Same stubbing as `credit-line.service.spec.ts`: the credit service pulls in
// `order.dto`, which sits in an import cycle with `order.service`.
jest.mock("../../common/prisma.service")
jest.mock("../credit/credit.service")
jest.mock("../../casl/casl-ability.factory/widget-casl-ability.factory")
jest.mock("../../user/user.service")
jest.mock("../order/order.service")
jest.mock("../../notification/notification.service")
jest.mock("../settle/settle.service")

import { WidgetCaslAbilityFactory } from "../../casl/casl-ability.factory/widget-casl-ability.factory"
import { PrismaService } from "../../common/prisma.service"
import { CreditService } from "../credit/credit.service"
import { CreditLineService } from "./credit-line.service"

describe("CreditLineService statement reads", () => {
    let service: CreditLineService
    let prisma: any

    const asUser = { usernameShorted: "test_user_123" } as any

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [CreditLineService, PrismaService, CreditService, WidgetCaslAbilityFactory],
        }).compile()

        service = module.get<CreditLineService>(CreditLineService)
        prisma = module.get(PrismaService) as any
    })

    const givenPage = () => {
        prisma.credit_line_statements = {
            findMany: jest.fn().mockResolvedValue([]),
            count: jest.fn().mockResolvedValue(0),
        }
        return prisma.credit_line_statements
    }

    describe("getStatements", () => {
        it("filters a half-open window and keeps newest first by default", async () => {
            const page = givenPage()

            await service.getStatements(
                {
                    page: "1",
                    page_size: "10",
                    widget_tag: "test_widget",
                    from: "2026-09-30T16:00:00Z",
                    to: "2026-10-31T16:00:00Z",
                } as any,
                asUser,
            )

            const call = page.findMany.mock.calls[0][0]
            expect(call.where.created_at.gte.toISOString()).toBe("2026-09-30T16:00:00.000Z")
            expect(call.where.created_at.lt.toISOString()).toBe("2026-10-31T16:00:00.000Z")
            expect(call.where.created_at.lte).toBeUndefined()
            expect(call.orderBy).toEqual({ id: "desc" })
        })

        it("can read a month oldest first", async () => {
            const page = givenPage()

            await service.getStatements(
                { page: "1", page_size: "10", widget_tag: "test_widget", order: "asc" } as any,
                asUser,
            )

            expect(page.findMany.mock.calls[0][0].orderBy).toEqual({ id: "asc" })
        })

        it("adds no time filter when neither bound is given", async () => {
            const page = givenPage()

            await service.getStatements({ page: "1", page_size: "10", widget_tag: "test_widget" } as any, asUser)

            expect(page.findMany.mock.calls[0][0].where.created_at).toBeUndefined()
        })
    })

    describe("getDailyStatement", () => {
        it("returns one row per day with that day's debt, and the window's opening and closing", async () => {
            prisma.$queryRaw = jest
                .fn()
                .mockResolvedValueOnce([
                    { day: "2026-10-01", cnt: 2, consume: "100.500000", repay: "0", refund: "0" },
                    { day: "2026-10-03", cnt: 1, consume: "0", repay: "20", refund: "5.5" },
                ])
                .mockResolvedValueOnce([
                    { day: "2026-10-01", used_eod: "300.5" },
                    { day: "2026-10-03", used_eod: "315" },
                ])
            prisma.credit_line_statements = {
                findFirst: jest.fn().mockResolvedValueOnce({ used_after: 200 }).mockResolvedValueOnce({ used_after: 315 }),
            }

            const result = await service.getDailyStatement(
                {
                    widget_tag: "test_widget",
                    from: "2026-09-30T16:00:00Z",
                    to: "2026-10-31T16:00:00Z",
                    offset: "+08:00",
                } as any,
                asUser,
            )

            expect(result).toEqual({
                user: "test_user_123",
                widget_tag: "test_widget",
                opening_used: 200,
                closing_used: 315,
                days: [
                    { date: "2026-10-01", count: 2, consume: 100.5, repay: 0, refund: 0, used_eod: 300.5 },
                    { date: "2026-10-03", count: 1, consume: 0, repay: 20, refund: 5.5, used_eod: 315 },
                ],
            })
        })

        it("reports 0 opening and closing for a window with no entries", async () => {
            prisma.$queryRaw = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([])
            prisma.credit_line_statements = {
                findFirst: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null),
            }

            const result = await service.getDailyStatement(
                { widget_tag: "test_widget", from: "2026-09-30T16:00:00Z", to: "2026-10-31T16:00:00Z" } as any,
                asUser,
            )

            expect(result).toEqual({
                user: "test_user_123",
                widget_tag: "test_widget",
                opening_used: 0,
                closing_used: 0,
                days: [],
            })
        })

        it("keeps the opening debt as the closing one when the window has no entries", async () => {
            prisma.$queryRaw = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([])
            prisma.credit_line_statements = {
                findFirst: jest.fn().mockResolvedValueOnce({ used_after: 1250 }).mockResolvedValueOnce(null),
            }

            const result = await service.getDailyStatement(
                { widget_tag: "test_widget", from: "2026-09-30T16:00:00Z", to: "2026-10-31T16:00:00Z" } as any,
                asUser,
            )

            expect(result.opening_used).toBe(1250)
            expect(result.closing_used).toBe(1250)
        })

        it("requires a widget_tag from a user token, because a user can hold a line with each widget", async () => {
            await expect(service.getDailyStatement({} as any, asUser)).rejects.toThrow(BadRequestException)
        })
    })
})
