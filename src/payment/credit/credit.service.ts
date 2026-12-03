import {
    BadRequestException,
    ForbiddenException,
    forwardRef,
    Inject,
    Injectable,
    Logger,
    NotFoundException,
} from "@nestjs/common"
import { PrismaService } from "src/common/prisma.service"
import { CreateUserDto, UserJwtExtractDto } from "src/user/user.controller"
import {
    AdminReverseStatementDto,
    AdminReverseStatementResponseDto,
    AdminSetTransferLimitDto,
    DailyCreditStatementRowDto,
    ExpireFreeCreditIssueDto,
    ExpireFreeCreditIssueResponseDto,
    GetDailyStatementQueryDto,
    GetDailyStatementResponseDto,
    GetStatementQueryDto,
    GetStatementsResponseDto,
    IssueFreeCreditDto,
    IssueFreeCreditResponseDto,
    PayTopUpOrderDto,
    TopUpDto,
    TransferCreditDto,
    TransferCreditResponseDto,
    TransferLimitDto,
    UpdateWidgetSubscriptionsDto,
    UserCreditBalanceDto,
    WidgetConsumptionQueryDto,
    WidgetConsumptionResponseDto,
    WidgetConsumptionSort,
    WidgetConsumptionUserDto,
    WIDGET_CONSUMPTION_MAX_LIMIT,
} from "./credit.dto"
import { maskEmail } from "src/common/mask"
import { internalEmailDomains } from "src/common/internal-email"
import { OrderDetailDto, OrderStatus, PaymentMethod } from "src/payment/order/order.dto"
import { OrderService } from "src/payment/order/order.service"
import { UserService } from "src/user/user.service"
import { credit_statement_type, free_credit_issue_type, orders, Prisma } from "@prisma/client"
import { parseOffsetMinutes, parseStatementRange } from "src/common/statement-range"
import {
    WIDGET_PERMISSIONS_LIST,
    WidgetCaslAbilityFactory,
} from "src/casl/casl-ability.factory/widget-casl-ability.factory"
import { Cron, CronExpression } from "@nestjs/schedule"
import * as crypto from "crypto"
import { v4 as uuidv4 } from "uuid"
import { NotificationService } from "src/notification/notification.service"
import { PaymentNotifyService } from "src/notification/payment-notify.service"
import { SettleService } from "src/payment/settle/settle.service"
import { legacyInt, Numeric, roundCredits, toNumber } from "src/payment/money"

/**
 * Raw-query row shapes for the consolidated credit statistics report.
 * MariaDB hands SUM()/COUNT() back as string, number or bigint depending on the
 * column type, so every numeric field is normalised through `toNumber`.
 */
/** Caps applied to a transfer when the account carries no override of its own. */
export const DEFAULT_TRANSFER_MAX_AMOUNT = 100_000
export const DEFAULT_TRANSFER_MAX_DAILY_COUNT = 20

/** Days a free credit issue lasts by default, and the furthest out a caller may set its last day. */
const FREE_CREDIT_EXPIRE_DAYS = 730
const DAY_MS = 24 * 60 * 60 * 1000

/** Calendar dates a caller states are Beijing dates. */
const FREE_CREDIT_DATE_TIME_ZONE = "Asia/Shanghai"

/** `YYYY-MM-DD` of `date` in `timeZone`. `en-CA` formats dates that way. */
function calendarDate(date: Date, timeZone: string): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
        date,
    )
}

/** A transfer takes two account locks; give it room on a loaded instance. */
const TRANSFER_TX_TIMEOUT_MS = 15_000
const TRANSFER_TX_MAX_WAIT_MS = 10_000

/** Midnight of `now` in the server's own timezone, which is how the daily cap is counted. */
function startOfDay(now: Date = new Date()): Date {
    const start = new Date(now)
    start.setHours(0, 0, 0, 0)
    return start
}

type SqlNumeric = Numeric

interface FreeIssueStatRow {
    issue_type: free_credit_issue_type | null
    daily_amount: SqlNumeric
    monthly_amount: SqlNumeric
    total_amount: SqlNumeric
}

interface CreditAmountStatRow {
    daily_top_up: SqlNumeric
    monthly_top_up: SqlNumeric
    total_top_up: SqlNumeric
    daily_free_consume: SqlNumeric
    monthly_free_consume: SqlNumeric
    total_free_consume: SqlNumeric
    daily_paid_consume: SqlNumeric
    monthly_paid_consume: SqlNumeric
    total_paid_consume: SqlNumeric
}

interface CreditLineStatRow {
    daily_repay: SqlNumeric
    monthly_repay: SqlNumeric
    total_repay: SqlNumeric
    daily_consume: SqlNumeric
    monthly_consume: SqlNumeric
    total_consume: SqlNumeric
}

interface CreditLineOutstandingRow {
    outstanding: SqlNumeric
}

interface ConsumeUserCountRow {
    daily_free_users: SqlNumeric
    monthly_free_users: SqlNumeric
    total_free_users: SqlNumeric
    daily_paid_users: SqlNumeric
    monthly_paid_users: SqlNumeric
    total_paid_users: SqlNumeric
}

interface FirstTimeConsumeRow {
    daily_first_time: SqlNumeric
    monthly_first_time: SqlNumeric
    total_first_time: SqlNumeric
}

interface PerUserConsumeRow {
    user: string | null
    total_free_amount: SqlNumeric
    total_paid_amount: SqlNumeric
    daily_free_amount: SqlNumeric
    daily_paid_amount: SqlNumeric
    total_free_rows: SqlNumeric
    total_paid_rows: SqlNumeric
    daily_free_rows: SqlNumeric
    daily_paid_rows: SqlNumeric
}

interface WidgetAssetStatRow {
    daily_video_seconds: SqlNumeric
    monthly_video_seconds: SqlNumeric
    total_video_seconds: SqlNumeric
    daily_image_count: SqlNumeric
    monthly_image_count: SqlNumeric
    total_image_count: SqlNumeric
}

interface PerUserAssetStatRow {
    user: string | null
    total_video_seconds: SqlNumeric
    total_image_count: SqlNumeric
    daily_video_seconds: SqlNumeric
    daily_image_count: SqlNumeric
}

export interface CreditTop10User {
    user: string
    user_email: string
    _sum: { amount: number }
    free_amount: number
    paid_amount: number
    total_amount: number
    video_duration: number
    image_count: number
}

/**
 * The `widget_tag` under which the all-widgets rollup is stored.
 *
 * An empty string, which is safe only because the snapshot never stores one
 * otherwise: an order can carry `widget_tag = ''` as well as NULL — production has
 * both — and every source below rejects each of them. Treating the two alike is
 * the honest reading anyway. This is a per-widget report, and an order belonging
 * to no widget has no place in it under either spelling.
 *
 * A made-up name would be worse, not better: anything printable is a tag somebody
 * could register, and a rollup row colliding with a real widget would silently
 * double that widget's numbers.
 */
const ALL_WIDGETS = ""

@Injectable()
export class CreditService {
    private readonly logger = new Logger(CreditService.name)

    constructor(
        private prisma: PrismaService,

        @Inject(forwardRef(() => UserService))
        private readonly userService: UserService,

        @Inject(forwardRef(() => OrderService))
        private readonly orderService: OrderService,

        private readonly notificationService: NotificationService,

        private readonly paymentNotify: PaymentNotifyService,

        @Inject(forwardRef(() => SettleService))
        private readonly settleService: SettleService,

        private readonly widgetCaslAbilityFactory: WidgetCaslAbilityFactory,
    ) {}

    async getUserCredits(userId: string, tx?: Prisma.TransactionClient): Promise<UserCreditBalanceDto> {
        const prisma = tx || this.prisma

        const user = await prisma.users.findFirst({
            where: {
                username_in_be: userId,
            },
        })

        if (!user) {
            return {
                total_credit_balance: 0,
                free_credit_balance: 0,
                total_credit_balance_precise: 0,
                free_credit_balance_precise: 0,
            }
        }

        //calculate free credit
        const freeCredit = await prisma.free_credit_issues.findMany({
            where: {
                user: userId,
                balance_precise: {
                    gt: 0,
                },
            },
        })

        const totalPrecise = toNumber(user.current_credit_balance_precise)
        const freePrecise = freeCredit.reduce((acc, curr) => acc + toNumber(curr.balance_precise), 0)

        return {
            // `floor(sum)`, never `sum(floor)`: flooring each issue row before adding
            // them would lose up to one credit per row, which is the drift this whole
            // change exists to remove.
            total_credit_balance: Math.floor(totalPrecise),
            free_credit_balance: Math.floor(freePrecise),
            total_credit_balance_precise: totalPrecise,
            free_credit_balance_precise: freePrecise,
        }
    }

    /**
     * How much of `current_credit_balance` can actually be spent right now.
     *
     * The two differ because free credit expires: between the moment an issue row
     * expires and the moment `expireFreeCredit` sweeps it, its balance is still
     * inside `current_credit_balance` while no bucket will spend it. Spending
     * against the raw total therefore takes the same credit twice — once from the
     * balance, and again when the sweep deducts the untouched issue row — and
     * leaves the balance negative.
     *
     * Subscription credit does not expire, so it never contributes a gap.
     *
     * Every figure here is exact, not floored. It is not a response — it sizes the
     * spend and backs the `spendable < amount` guard, and a floored guard would
     * refuse a 0.6 credit charge against a 0.6 credit balance.
     */
    async getSpendableBalance(
        userId: string,
        tx?: Prisma.TransactionClient,
    ): Promise<{ total: number; free: number; spendable: number; freeSpendable: number }> {
        const prisma = tx || this.prisma
        const { total_credit_balance_precise, free_credit_balance_precise } = await this.getUserCredits(userId, tx)

        const freeSpendable = toNumber(
            (
                await prisma.free_credit_issues.aggregate({
                    _sum: { balance_precise: true },
                    where: { user: userId, balance_precise: { gt: 0 }, expire_date: { gte: new Date() } },
                })
            )._sum.balance_precise,
        )

        return {
            total: total_credit_balance_precise,
            free: free_credit_balance_precise,
            freeSpendable,
            // Snapped to the grid: `1.2 - 0.9` is `0.29999999999999993`, and a spend of
            // exactly 0.3 must not be refused for it.
            spendable: roundCredits(total_credit_balance_precise - (free_credit_balance_precise - freeSpendable)),
        }
    }

    /**
     * The part of the balance that may be used to repay a credit line: everything
     * except free credit, i.e. subscription + paid.
     *
     * Free credit is a gift and must not be spent servicing a debt. Subscription
     * credit may, because it is paid credit in our terms — the settlement report
     * already counts subscription consumption in the paid bucket.
     *
     * The free subtrahend is the on-the-books sum with no expiry filter, matching
     * `getUserCredits`: credit that has expired but has not been swept yet is
     * still inside `current_credit_balance`, so filtering it out here would
     * overstate what the user can actually repay with.
     *
     * Exact, not floored, for the same reason as `getSpendableBalance`: callers
     * clamp a repayment against this. Callers that put it in a response floor it
     * there.
     */
    async getRepayableBalance(userId: string, tx?: Prisma.TransactionClient): Promise<number> {
        const { total_credit_balance_precise, free_credit_balance_precise } = await this.getUserCredits(userId, tx)
        return roundCredits(Math.max(0, total_credit_balance_precise - free_credit_balance_precise))
    }

    /**
     * Lifetime credit bought, as an exact figure. `recharged_credits` in the user
     * profile is its floor.
     */
    async getUserRechargedCredits(userId: string, tx?: Prisma.TransactionClient): Promise<number> {
        const prisma = tx || this.prisma

        const user = await prisma.credit_statements.aggregate({
            _sum: {
                amount_precise: true,
            },
            where: {
                user: userId,
                type: {
                    in: [credit_statement_type.top_up, credit_statement_type.issue_subscription_credit],
                },
            },
        })

        return toNumber(user._sum?.amount_precise)
    }

    async topUp(body: TopUpDto, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        const user = await this.userService.getProfile(userInfo)
        if (!user) {
            throw new BadRequestException("User not found")
        }

        return await this.orderService.createOrder(
            {
                amount: body.amount,
                description: `Top up ${body.amount} credits`,
                callback_url: body.callback_url,
                release_rewards_after_paid: false,
                allowed_payment_methods: [PaymentMethod.CREDIT2C, PaymentMethod.WALLET],
            },
            userInfo,
            {
                related_to_reward_pool: false,
                is_credit_top_up: true,
            },
        )
    }

    async issueCredit(order: orders): Promise<void> {
        if (!order.is_credit_top_up) {
            this.logger.error(`Top-up credit order not found: ${order.order_id}`)
            return
        }

        if (order.current_status !== OrderStatus.COMPLETED) {
            // we no need do anything if the order is not completed
            this.logger.error(
                `Top-up credit order(${order.order_id}) not completed, currents status: ${order.current_status}`,
            )
            return
        }

        //check if credit is already issued
        const credit = await this.prisma.credit_statements.findFirst({
            where: {
                order_id: order.order_id,
            },
        })

        if (credit) {
            this.logger.error(`Top-up credit order(${order.order_id}) already issued`)
            return
        }

        //issue credit
        const balanceAfter = await this.prisma.$transaction(async (tx) => {
            const amount = toNumber(order.amount_precise)
            const userBalanceUpdated = await this.adjustUserBalance(tx, order.owner, amount)
            await tx.credit_statements.create({
                data: {
                    order_id: order.order_id,
                    amount: legacyInt(amount),
                    amount_precise: amount,
                    balance: userBalanceUpdated.current_credit_balance,
                    balance_precise: userBalanceUpdated.current_credit_balance_precise,
                    user: order.owner,
                    type: credit_statement_type.top_up,
                },
            })
            return toNumber(userBalanceUpdated.current_credit_balance_precise)
        })

        // Ops wants eyes on any unusually large top-up the moment it lands.
        // Fire-and-forget: the credit is already committed, and the notifier
        // never throws.
        const credits = toNumber(order.amount_precise)
        if (this.paymentNotify.isLargeTopUp(credits)) {
            const owner = await this.prisma.users.findUnique({
                where: { username_in_be: order.owner },
                select: { email: true },
            })
            void this.paymentNotify.notifyLargeTopUp({
                order_id: order.order_id,
                email: owner?.email ?? null,
                user: order.owner,
                credits,
                balance_after: balanceAfter,
                widget_tag: order.widget_tag,
                paid_method: order.paid_method,
            })
        }

        //process rewards
        this.processRewards(order)
    }

    async processRewards(order: orders): Promise<void> {
        //if first order issue free credit to invited user
        const userFirstOrder = await this.prisma.orders.findFirst({
            where: {
                owner: order.owner,
                is_credit_top_up: true,
                current_status: { in: [OrderStatus.COMPLETED, OrderStatus.REWARDS_RELEASED] },
            },
            orderBy: {
                id: "asc",
            },
        })
        if (userFirstOrder.order_id !== order.order_id) {
            this.logger.warn(
                `[PROCESS TOPUP CREDIT REWARDS] order ${order.order_id} is not the first order of user ${order.owner}, skip process rewards`,
            )
            return
        }

        const userInfo = await this.prisma.users.findUnique({
            where: {
                username_in_be: order.owner,
            },
        })
        if (!userInfo || !userInfo.invited_by) {
            this.logger.error(
                `[PROCESS TOPUP CREDIT REWARDS] user ${order.owner} not found or not invited by anyone, skip process rewards`,
            )
            return
        }

        const invitedUser = await this.prisma.users.findUnique({
            where: {
                username_in_be: userInfo.invited_by,
            },
        })
        if (!invitedUser) {
            this.logger.error(
                `[PROCESS TOPUP CREDIT REWARDS] invited user ${userInfo.invited_by} not found, skip process rewards`,
            )
            return
        }

        await this.issueFreeCredit(
            { email: invitedUser.email, amount: 500, issue_type: free_credit_issue_type.invite_rewards },
            {
                user_id: order.owner,
                usernameShorted: order.owner,
                app_id: order.app_id,
                developer_info: { tag: order.widget_tag, usernameShorted: "" },
            },
            {
                invited_user_id: order.owner,
            },
        )
    }

    async getStatements(query: GetStatementQueryDto, userInfo: UserJwtExtractDto): Promise<GetStatementsResponseDto> {
        const where: Prisma.credit_statementsWhereInput = {
            user: await this.resolveStatementUser(query.email, userInfo),
        }

        if (query.type) {
            // `query.type` accepts a single enum value or a comma-separated
            // list (e.g. "top_up,consume"). Parse, drop unknown tokens, and
            // map to a single equality or an `in` filter as appropriate.
            const validTypes = Object.values(credit_statement_type) as string[]
            const tokens = query.type
                .split(",")
                .map((t) => t.trim())
                .filter((t) => t.length > 0 && validTypes.includes(t))
            const uniqueTypes = Array.from(new Set(tokens)) as credit_statement_type[]
            if (uniqueTypes.length === 1) {
                where.type = uniqueTypes[0]
            } else if (uniqueTypes.length > 1) {
                where.type = { in: uniqueTypes }
            }
        }

        if (query.widget_tag) {
            where.OR = [
                { order: { widget_tag: query.widget_tag } },
                { subscription_credit_issue: { widget_tag: query.widget_tag } },
            ]
        }

        // `end_time` used to be inclusive to the last millisecond of its day.
        // `parseStatementRange` keeps that behaviour for the `YYYY-MM-DD` shape
        // and makes the RFC3339 shape a plain half-open bound, so two adjacent
        // settlement months meet without repeating the boundary row.
        const range = parseStatementRange(query.start_time, query.end_time)
        if (range.from || range.to) {
            where.created_at = {
                ...(range.from && { gte: range.from }),
                ...(range.to && { lt: range.to }),
            }
        }

        const statements = await this.prisma.credit_statements.findMany({
            where,
            skip: Math.max(0, parseInt(query.page.toString()) - 1) * Math.max(0, parseInt(query.page_size.toString())),
            take: Math.max(0, parseInt(query.page_size.toString()) || 10),
            include: {
                order: true,
                free_credit_issue: {
                    include: {
                        invited_user_info: {
                            select: {
                                username_in_be: true,
                                email: true,
                                avatar: true,
                            },
                        },
                    },
                },
            },
            orderBy: {
                id: "desc",
            },
        })

        const total = await this.prisma.credit_statements.count({
            where,
        })

        // Transfer rows store the counterparty as a user id, which is stable but
        // means nothing to a reader. Resolve the page's ids to emails in one query
        // rather than joining every statement to `users` for the sake of the few
        // rows that are transfers.
        const peerIds = Array.from(
            new Set(statements.map((statement) => statement.transfer_peer).filter((peer): peer is string => !!peer)),
        )
        const peerEmails = new Map(
            peerIds.length === 0
                ? []
                : (
                      await this.prisma.users.findMany({
                          where: { username_in_be: { in: peerIds } },
                          select: { username_in_be: true, email: true },
                      })
                  ).map((peer) => [peer.username_in_be, peer.email]),
        )

        return {
            statements: statements.map((statement) => ({
                id: statement.id,
                order_id: statement.order_id,
                widget_tag: statement.order?.widget_tag,
                ip_id: statement.order?.ip_id,
                order_item: statement.order?.item ?? null,
                type: statement.type,
                is_free_credit: statement.is_free_credit,
                free_credit_invited_user_info: {
                    invited_user_id: statement.free_credit_issue?.invited_user_info?.username_in_be || "",
                    username: statement.free_credit_issue?.invited_user_info?.email || "",
                    avatar: statement.free_credit_issue?.invited_user_info?.avatar || "",
                },
                free_credit_issue_id: statement.free_credit_issue_id,
                is_subscription_credit: statement.is_subscription_credit,
                subscription_credit_issue_id: statement.subscription_credit_issue_id,
                amount: Math.floor(toNumber(statement.amount_precise)),
                balance: Math.floor(toNumber(statement.balance_precise)),
                amount_precise: toNumber(statement.amount_precise),
                balance_precise: toNumber(statement.balance_precise),
                reversal_of: statement.reversal_of ?? null,
                reversed_by: statement.reversed_by ?? null,
                transfer_peer: statement.transfer_peer ?? null,
                transfer_peer_email: statement.transfer_peer ? (peerEmails.get(statement.transfer_peer) ?? null) : null,
                created_at: statement.created_at,
                updated_at: statement.updated_at,
                // Expose the free-credit issuer's note so refund / bonus
                // statements can carry a human-readable reason to the user.
                description: statement.free_credit_issue?.description ?? null,
            })),
            count: total,
        }
    }

    /**
     * One row per calendar day over the user's whole balance ledger.
     *
     * The settlement needs to know whether a month's spending came out of the
     * balance or off a credit line, and `balance_precise` on each statement is
     * the balance after it — so a day's last row is the day-end balance. The
     * signs stay as the ledger stores them (spending negative), because the two
     * ledgers are reconciled against each other and re-deriving a sign on one
     * side only invites a mismatch.
     */
    async getDailyStatements(
        query: GetDailyStatementQueryDto,
        userInfo: UserJwtExtractDto,
    ): Promise<GetDailyStatementResponseDto> {
        const user = await this.resolveStatementUser(query.email, userInfo)
        const range = parseStatementRange(query.start_time, query.end_time)
        const offsetMinutes = parseOffsetMinutes(query.offset)

        if (!user) {
            return { user: "", opening_balance: 0, closing_balance: 0, days: [] }
        }

        // Validated as an integer by `parseOffsetMinutes`; MariaDB will not take
        // a bound parameter inside INTERVAL.
        const offsetSql = Prisma.raw(String(offsetMinutes))
        const bounds = [
            range.from ? Prisma.sql`AND created_at >= ${range.from}` : null,
            range.to ? Prisma.sql`AND created_at < ${range.to}` : null,
        ].filter((bound): bound is Prisma.Sql => bound !== null)
        const boundsSql = bounds.length > 0 ? Prisma.join(bounds, " ") : Prisma.empty

        const [totals, endOfDay, opening, closing] = await Promise.all([
            this.prisma.$queryRaw<
                Array<{ day: string; cnt: bigint | number; top_up: unknown; consume: unknown; refund: unknown }>
            >`
                SELECT DATE_FORMAT(DATE_ADD(created_at, INTERVAL ${offsetSql} MINUTE), '%Y-%m-%d') AS day,
                       COUNT(*) AS cnt,
                       COALESCE(SUM(CASE WHEN type IN ('top_up', 'transfer_in') THEN amount_precise ELSE 0 END), 0) AS top_up,
                       COALESCE(SUM(CASE WHEN type = 'consume' THEN amount_precise ELSE 0 END), 0) AS consume,
                       COALESCE(SUM(CASE WHEN type = 'refund' THEN amount_precise ELSE 0 END), 0) AS refund
                FROM credit_statements
                WHERE user = ${user} AND created_at IS NOT NULL ${boundsSql}
                GROUP BY day
                ORDER BY day ASC
            `,
            this.prisma.$queryRaw<Array<{ day: string; balance_eod: unknown }>>`
                SELECT day, balance_eod FROM (
                    SELECT DATE_FORMAT(DATE_ADD(created_at, INTERVAL ${offsetSql} MINUTE), '%Y-%m-%d') AS day,
                           balance_precise AS balance_eod,
                           ROW_NUMBER() OVER (
                               PARTITION BY DATE_FORMAT(DATE_ADD(created_at, INTERVAL ${offsetSql} MINUTE), '%Y-%m-%d')
                               ORDER BY id DESC
                           ) AS rn
                    FROM credit_statements
                    WHERE user = ${user} AND created_at IS NOT NULL ${boundsSql}
                ) per_day
                WHERE rn = 1
            `,
            range.from
                ? this.prisma.credit_statements.findFirst({
                      where: { user, created_at: { lt: range.from } },
                      orderBy: { id: "desc" },
                      select: { balance_precise: true },
                  })
                : null,
            this.prisma.credit_statements.findFirst({
                where: {
                    user,
                    ...(range.from || range.to
                        ? {
                              created_at: {
                                  ...(range.from && { gte: range.from }),
                                  ...(range.to && { lt: range.to }),
                              },
                          }
                        : {}),
                },
                orderBy: { id: "desc" },
                select: { balance_precise: true },
            }),
        ])

        const balanceByDay = new Map(endOfDay.map((row) => [row.day, toNumber(row.balance_eod as never)]))
        const days: DailyCreditStatementRowDto[] = totals.map((row) => ({
            date: row.day,
            count: Number(row.cnt),
            top_up: toNumber(row.top_up as never),
            consume: toNumber(row.consume as never),
            refund: toNumber(row.refund as never),
            balance_eod: balanceByDay.get(row.day) ?? 0,
        }))

        return {
            user,
            opening_balance: opening ? toNumber(opening.balance_precise) : 0,
            // A window with no entries leaves the balance where it opened.
            closing_balance: closing ? toNumber(closing.balance_precise) : opening ? toNumber(opening.balance_precise) : 0,
            days,
        }
    }

    /**
     * Whose statement a read is for.
     *
     * A user token only ever reads its own ledger. A widget token may read
     * another user's, but only if it holds `can_grant_credit_line` — the same
     * bit that lets it lend against that user — and it must name the user by
     * email. An unknown email matches nothing instead of 404, so a typo reads
     * as an empty month rather than an error that has to be told apart from a
     * missing account.
     */
    private async resolveStatementUser(email: string | undefined, userInfo: UserJwtExtractDto): Promise<string> {
        const widgetTag = userInfo.developer_info?.tag
        if (!widgetTag) {
            return userInfo.usernameShorted
        }

        const abilities = await this.widgetCaslAbilityFactory.createForWidget(widgetTag)
        if (!abilities.can(WIDGET_PERMISSIONS_LIST.CAN_GRANT_CREDIT_LINE)) {
            throw new ForbiddenException("This widget is not allowed to read another user's balance statement")
        }
        if (!email) {
            throw new BadRequestException("email is required when reading a statement with a widget token")
        }

        const target = await this.prisma.users.findUnique({ where: { email } })
        return target?.username_in_be ?? ""
    }

    async consumeCredit(
        amount: number,
        order_id: string,
        userInfo: UserJwtExtractDto,
        tx: Prisma.TransactionClient,
        allow_free_credit: boolean = true,
        priority_free_credit_issue_ids: number[] = [],
        allow_paid_credit: boolean = true,
    ): Promise<{ free_credit_consumed: number; total_credit_consumed: number }> {
        if (!allow_paid_credit && !allow_free_credit) {
            throw new BadRequestException("allow_paid_credit and allow_free_credit cannot both be false")
        }
        // Order creation refuses the pair already. Checked again here so an order
        // that carries both is refused rather than paid with its ids ignored.
        if (!allow_free_credit && priority_free_credit_issue_ids.length > 0) {
            throw new BadRequestException(
                "priority_free_credit_issue_ids cannot be used on an order that does not allow free credit",
            )
        }

        // Lock user row to prevent concurrent credit consumption race condition
        await tx.$queryRaw`SELECT id FROM users WHERE username_in_be = ${userInfo.usernameShorted} FOR UPDATE`

        // Sized against what the buckets will actually spend, not against the raw
        // balance: expired-but-unswept free credit still sits in
        // current_credit_balance and no bucket will touch it.
        const { total, free, spendable, freeSpendable } = await this.getSpendableBalance(userInfo.usernameShorted, tx)

        if (!allow_free_credit && total - free < amount) {
            throw new BadRequestException(
                "This consumption is not allowed to use free credit and the total credit balance is not enough",
            )
        }

        if (!allow_paid_credit && freeSpendable < amount) {
            throw new BadRequestException("Insufficient free credit balance")
        }

        if (allow_free_credit && spendable < amount) {
            throw new BadRequestException("Insufficient credit balance")
        }

        const { free_credit_consumed } = await this.spendBalanceBuckets(tx, userInfo.usernameShorted, amount, {
            allowFreeCredit: allow_free_credit,
            allowPaidCredit: allow_paid_credit,
            statementType: credit_statement_type.consume,
            orderId: order_id,
            priorityFreeCreditIssueIds: priority_free_credit_issue_ids,
        })

        return {
            free_credit_consumed,
            total_credit_consumed: amount,
        }
    }

    /**
     * Spends `amount` of real credit to pay off a credit line, the credit-account
     * leg of a repayment.
     *
     * Free credit is skipped: a gift must not be spent servicing a debt.
     * Subscription credit is not, because it is paid credit in our terms.
     *
     * It walks the same buckets as consumption rather than just decrementing the
     * total, because subscription credit is held per issue row — decrementing only
     * `current_credit_balance` would leave the two out of step and progressively
     * distort the derived paid balance.
     *
     * The caller owns the transaction, holds the user row lock, and has already
     * clamped `amount` to what is both owed and affordable.
     */
    async spendForCreditLineRepayment(tx: Prisma.TransactionClient, user: string, amount: number): Promise<void> {
        await this.spendBalanceBuckets(tx, user, amount, {
            allowFreeCredit: false,
            statementType: credit_statement_type.repay_credit_line,
            orderId: null,
        })
    }

    /**
     * Moves the user's balance by `delta` and returns the row as it now stands.
     *
     * The precise column takes the atomic increment; the legacy integer column is
     * then set to the floor of the value that increment produced. It is never
     * incremented itself: ten decrements of 0.5 would take it down by 10 or by 0
     * depending on how each 0.5 rounds, while the precise column correctly loses
     * 5. Two statements, but the caller holds the row inside a transaction, so
     * nothing observes the pair mid-update.
     */
    private async adjustUserBalance(tx: Prisma.TransactionClient, user: string, delta: number) {
        const moved = await tx.users.update({
            where: { username_in_be: user },
            data: { current_credit_balance_precise: { increment: delta } },
        })
        return tx.users.update({
            where: { username_in_be: user },
            data: { current_credit_balance: legacyInt(moved.current_credit_balance_precise) },
        })
    }

    /** Same two-step mirror as `adjustUserBalance`, for a free credit issue row. */
    private async adjustFreeCreditBalance(tx: Prisma.TransactionClient, id: number, delta: number) {
        const moved = await tx.free_credit_issues.update({
            where: { id },
            data: { balance_precise: { increment: delta } },
        })
        return tx.free_credit_issues.update({
            where: { id },
            data: { balance: legacyInt(moved.balance_precise) },
        })
    }

    /** Same two-step mirror as `adjustUserBalance`, for a subscription credit issue row. */
    private async adjustSubscriptionBalance(tx: Prisma.TransactionClient, id: number, delta: number) {
        const moved = await tx.widget_subscription_credit_issues.update({
            where: { id },
            data: { current_balance_precise: { increment: delta } },
        })
        return tx.widget_subscription_credit_issues.update({
            where: { id },
            data: { current_balance: legacyInt(moved.current_balance_precise) },
        })
    }

    /**
     * Spends `amount` out of the user's real balance, walking the buckets in the
     * order subscription -> paid -> free.
     *
     * The supplier settlement report splits consumption into free
     * (is_free_credit = 1) and paid (is_free_credit = 0); free credit is the only
     * bucket that shrinks the paid figure, so it burns last. Subscription and paid
     * land in the same bucket, so their relative order does not move the settlement
     * number, and subscription goes first because it is the one that may expire.
     *
     * Callers are responsible for locking the user row and for checking that the
     * balance covers `amount` before calling.
     */
    private async spendBalanceBuckets(
        tx: Prisma.TransactionClient,
        user: string,
        amount: number,
        options: {
            allowFreeCredit: boolean
            allowPaidCredit?: boolean
            statementType: credit_statement_type
            orderId: string | null
            /** Set on a transfer: the account on the other side of it. */
            transferPeer?: string | null
            /**
             * Free credit issues to spend before every bucket, in this order. Ids
             * that are spent, expired or not the user's are skipped, so the walk
             * falls through to the usual order for whatever they do not cover.
             */
            priorityFreeCreditIssueIds?: number[]
        },
    ): Promise<{ free_credit_consumed: number }> {
        const {
            allowFreeCredit,
            allowPaidCredit = true,
            statementType,
            orderId,
            transferPeer = null,
            priorityFreeCreditIssueIds = [],
        } = options

        let needCreditConsumed = amount
        let freeCreditConsumed = 0

        const now = new Date()

        const spendFreeCreditIssue = async (freeCredit: { id: number; balance_precise: Numeric }) => {
            const consumeAmount = Math.min(toNumber(freeCredit.balance_precise), needCreditConsumed)
            freeCreditConsumed = roundCredits(freeCreditConsumed + consumeAmount)
            needCreditConsumed = roundCredits(needCreditConsumed - consumeAmount)

            const userBalanceUpdated = await this.adjustUserBalance(tx, user, -consumeAmount)
            await this.adjustFreeCreditBalance(tx, freeCredit.id, -consumeAmount)

            //create statement
            await tx.credit_statements.create({
                data: {
                    user: user,
                    type: statementType,
                    amount: legacyInt(consumeAmount * -1),
                    amount_precise: consumeAmount * -1,
                    balance: userBalanceUpdated.current_credit_balance,
                    balance_precise: userBalanceUpdated.current_credit_balance_precise,
                    is_free_credit: true,
                    order_id: orderId,
                    transfer_peer: transferPeer,
                    free_credit_issue_id: freeCredit.id,
                },
            })
        }

        // Ahead of subscription and paid credit: the order names this credit
        // because it was given for what the order buys. Spending it leaves the
        // paid balance unchanged, since the total and the free
        // balance fall by the same amount. An issue left with a balance means the
        // order is covered; one spent to zero drops out of the free walk below.
        if (allowFreeCredit && priorityFreeCreditIssueIds.length > 0) {
            const priorityCredits = await tx.free_credit_issues.findMany({
                where: {
                    id: { in: priorityFreeCreditIssueIds },
                    user: user,
                    balance_precise: { gt: 0 },
                    expire_date: { gte: now },
                },
            })
            const byId = new Map(priorityCredits.map((credit) => [credit.id, credit]))
            for (const id of priorityFreeCreditIssueIds) {
                if (needCreditConsumed <= 0) {
                    break
                }
                const freeCredit = byId.get(id)
                if (freeCredit) {
                    await spendFreeCreditIssue(freeCredit)
                }
            }
        }

        if (allowPaidCredit && needCreditConsumed > 0) {
            const { total_credit_balance_precise, free_credit_balance_precise } = await this.getUserCredits(user, tx)

            // The paid balance is not stored anywhere; it is whatever is left of
            // current_credit_balance once the free and subscription buckets are taken out.
            // The free subtrahend deliberately ignores expire_date: free credit that has
            // expired but has not been swept yet is still counted in
            // current_credit_balance, so filtering it here would overstate the paid
            // balance and let the paid bucket consume more than the user actually paid
            // for. Subscription credit does not expire, so the question does not arise
            // for it.
            const subscriptionOnBooks = toNumber(
                (
                    await tx.widget_subscription_credit_issues.aggregate({
                        _sum: { current_balance_precise: true },
                        where: {
                            user_id: user,
                            current_balance_precise: { gt: 0 },
                            is_issue: true,
                        },
                    })
                )._sum.current_balance_precise,
            )

            const paidCreditBalance = roundCredits(
                Math.max(0, total_credit_balance_precise - free_credit_balance_precise - subscriptionOnBooks),
            )

            // No expire_date filter: subscription credit does not expire. `expire_date`
            // is still recorded, and still orders the walk oldest-first, but it no
            // longer decides what may be spent.
            const widgetSubscriptionCredits = await tx.widget_subscription_credit_issues.findMany({
                where: {
                    user_id: user,
                    current_balance_precise: { gt: 0 },
                    is_issue: true,
                },
                orderBy: {
                    expire_date: "asc",
                },
            })

            for (const subscriptionCredit of widgetSubscriptionCredits) {
                if (needCreditConsumed <= 0) {
                    break
                }
                const consumeAmount = Math.min(toNumber(subscriptionCredit.current_balance_precise), needCreditConsumed)
                needCreditConsumed = roundCredits(needCreditConsumed - consumeAmount)

                const userBalanceUpdated = await this.adjustUserBalance(tx, user, -consumeAmount)
                await this.adjustSubscriptionBalance(tx, subscriptionCredit.id, -consumeAmount)

                //create statement
                await tx.credit_statements.create({
                    data: {
                        user: user,
                        type: statementType,
                        amount: legacyInt(consumeAmount * -1),
                        amount_precise: consumeAmount * -1,
                        balance: userBalanceUpdated.current_credit_balance,
                        balance_precise: userBalanceUpdated.current_credit_balance_precise,
                        is_subscription_credit: true,
                        subscription_credit_issue_id: subscriptionCredit.id,
                        order_id: orderId,
                        transfer_peer: transferPeer,
                    },
                })
            }

            //consume paid credit before free credit
            if (needCreditConsumed > 0 && paidCreditBalance > 0) {
                const consumeAmount = Math.min(paidCreditBalance, needCreditConsumed)
                needCreditConsumed = roundCredits(needCreditConsumed - consumeAmount)

                const userBalanceUpdated = await this.adjustUserBalance(tx, user, -consumeAmount)

                await tx.credit_statements.create({
                    data: {
                        user: user,
                        type: statementType,
                        amount: legacyInt(consumeAmount * -1),
                        amount_precise: consumeAmount * -1,
                        balance: userBalanceUpdated.current_credit_balance,
                        balance_precise: userBalanceUpdated.current_credit_balance_precise,
                        order_id: orderId,
                        transfer_peer: transferPeer,
                    },
                })
            }
        }

        if (needCreditConsumed > 0 && allowFreeCredit) {
            const freeCredits = await tx.free_credit_issues.findMany({
                where: {
                    user: user,
                    balance_precise: { gt: 0 },
                    expire_date: { gte: now },
                },
                orderBy: {
                    expire_date: "asc",
                },
            })

            //start consume free credit
            for (const freeCredit of freeCredits) {
                if (needCreditConsumed <= 0) {
                    break
                }
                await spendFreeCreditIssue(freeCredit)
            }
        }

        // Getting here means the buckets did not cover the amount even though the
        // caller checked the balance first, so the balance contains credit that no
        // bucket owns. Until now this branch took the shortfall off
        // current_credit_balance untagged, which is how expired-but-unswept credit
        // got spent twice: once here against the raw balance, and again when the
        // sweep deducted the full issue row it had left untouched, leaving the user
        // with a negative balance.
        //
        // Refusing is the safe answer. Callers must size the spend with
        // `getSpendableBalance`, which excludes exactly the credit the buckets will
        // not spend, so reaching this is a bug rather than an expected state.
        if (needCreditConsumed > 0) {
            this.logger.error(
                `Credit buckets came up ${needCreditConsumed} short for ${user}; ` +
                    `current_credit_balance disagrees with the issue rows behind it`,
            )
            throw new BadRequestException("Insufficient credit balance")
        }

        return { free_credit_consumed: freeCreditConsumed }
    }

    async updateWidgetSubscriptions(
        body: UpdateWidgetSubscriptionsDto,
        developerInfo: UserJwtExtractDto,
    ): Promise<{ success: boolean }> {
        const { user_id, subscription_detail, subscription_credits, paid_amount } = body
        const user = await this.prisma.users.findUnique({
            where: { username_in_be: user_id },
        })
        if (!user) {
            throw new BadRequestException("User not found")
        }

        let type = "create"
        let subscriptionId = uuidv4() as string

        const isExists = await this.prisma.widget_subscriptions.findFirst({
            where: {
                user_id: user_id,
                widget_tag: developerInfo.developer_info.tag,
            },
        })

        if (isExists) {
            type = "update"
            subscriptionId = isExists.subscription_id
        }

        await this.prisma.$transaction(async (tx) => {
            if (type === "update") {
                await tx.widget_subscriptions.update({
                    where: { id: isExists.id },
                    data: {
                        product_name: subscription_detail.product_name,

                        period_start: subscription_detail.period_start,
                        period_end: subscription_detail.period_end,
                        cancel_at_period_end: subscription_detail.cancel_at_period_end,
                        subscription_metadata: subscription_detail.subscription_metadata,
                    },
                })
            } else {
                const createdSubscription = await tx.widget_subscriptions.create({
                    data: {
                        product_name: subscription_detail.product_name,
                        user_id: user_id,
                        widget_tag: developerInfo.developer_info.tag,
                        subscription_id: subscriptionId,

                        period_start: subscription_detail.period_start,
                        period_end: subscription_detail.period_end,
                        cancel_at_period_end: subscription_detail.cancel_at_period_end,
                        subscription_metadata: subscription_detail.subscription_metadata,
                    },
                })
                subscriptionId = createdSubscription.subscription_id
            }
            if (subscription_credits.length > 0) {
                const createData = subscription_credits.map((subscription_credit) => {
                    if (subscription_credit.issue_date > subscription_credit.expire_date) {
                        throw new BadRequestException("Issue date cannot be greater than expire date")
                    }
                    return {
                        user_id: user_id,
                        is_issue: false,
                        widget_tag: developerInfo.developer_info.tag,
                        subscription_id: subscriptionId,
                        issue_credits: legacyInt(subscription_credit.amount),
                        issue_credits_precise: subscription_credit.amount,
                        current_balance: legacyInt(subscription_credit.amount),
                        current_balance_precise: subscription_credit.amount,
                        issue_date: subscription_credit.issue_date,
                        expire_date: subscription_credit.expire_date,
                    }
                })
                await tx.widget_subscription_credit_issues.createMany({
                    data: createData,
                })
            }
        })

        // Issue credits immediately for this subscription (if issue_date <= now)
        await this.issueWidgetSubscriptionCredit(subscriptionId)

        // If paid_amount is provided, create an order and settle it
        if (paid_amount && paid_amount > 0) {
            await this.createSubscriptionOrderAndSettle(user, paid_amount, subscriptionId, developerInfo)
        }

        return { success: true }
    }

    /**
     * Create a subscription order and settle it
     */
    private async createSubscriptionOrderAndSettle(
        user: { username_in_be: string; email: string },
        paidAmount: number,
        subscriptionId: string,
        developerInfo: UserJwtExtractDto,
    ): Promise<void> {
        const orderId = uuidv4()
        const widgetTag = developerInfo.developer_info.tag

        // Get app info for the widget through app_bind_widgets
        const appBindWidget = await this.prisma.app_bind_widgets.findFirst({
            where: {
                widget_tag: widgetTag,
                enabled: true,
            },
        })
        if (!appBindWidget) {
            this.logger.error(`[createSubscriptionOrderAndSettle] App bind widget not found for widget: ${widgetTag}`)
            return
        }

        const appBindIp = await this.prisma.app_bind_ips.findFirst({
            where: { app_id: appBindWidget.app_id },
        })
        if (!appBindIp) {
            this.logger.error(
                `[createSubscriptionOrderAndSettle] App bind ip not found for app: ${appBindWidget.app_id}`,
            )
            return
        }

        // Create the order directly in the database
        const order = await this.prisma.orders.create({
            data: {
                order_id: orderId,
                owner: user.username_in_be,
                ip_id: appBindIp.ip_id,
                widget_tag: widgetTag,
                app_id: appBindWidget.app_id,
                amount: legacyInt(paidAmount),
                amount_precise: paidAmount,
                item: `Subscription: ${subscriptionId}`,
                description: `Subscription payment for ${subscriptionId}`,
                current_status: OrderStatus.REWARDS_RELEASED,
                paid_method: PaymentMethod.STRIPE, //only stripe payment is supported for subscription order
                paid_time: new Date(),
                supported_payment_method: [PaymentMethod.STRIPE], //only stripe payment is supported for subscription order
                release_rewards_after_paid: false,
                is_credit_top_up: true,
                sales_agent: await this.orderService.getSalesAgent(user.username_in_be),
            },
        })

        this.logger.log(
            `[createSubscriptionOrderAndSettle] Created subscription order ${orderId} for user ${user.username_in_be}, amount: ${paidAmount}`,
        )

        // Post order to settle system
        try {
            await this.settleService.postSubscriptionOrderToSettle(order.order_id)
        } catch (error) {
            this.logger.error(`[createSubscriptionOrderAndSettle] Failed to settle order ${orderId}: ${error.message}`)
        }

        //process rewards
        this.processRewards(order)
    }

    /**
     * Cancel a user's widget subscription
     * - Deletes the subscription record
     * - Removes all unissued credits (is_issue: false)
     * - Leaves issued credits as-is (they'll expire naturally)
     */
    async cancelWidgetSubscription(user_id: string, developerInfo: UserJwtExtractDto): Promise<{ success: boolean }> {
        const widgetTag = developerInfo.developer_info.tag

        const subscription = await this.prisma.widget_subscriptions.findFirst({
            where: {
                user_id: user_id,
                widget_tag: widgetTag,
            },
        })

        if (!subscription) {
            throw new BadRequestException("Subscription not found")
        }

        await this.prisma.$transaction(async (tx) => {
            // Delete all unissued credits for this subscription
            await tx.widget_subscription_credit_issues.deleteMany({
                where: {
                    subscription_id: subscription.subscription_id,
                    is_issue: false,
                },
            })

            // Delete the subscription record
            await tx.widget_subscriptions.delete({
                where: { id: subscription.id },
            })
        })

        this.logger.log(
            `[cancelWidgetSubscription] Cancelled subscription ${subscription.subscription_id} for user ${user_id}`,
        )

        return { success: true }
    }

    /**
     * Issue subscription credits
     * @param subscriptionId - Optional: only issue credits for this subscription
     */
    async issueWidgetSubscriptionCredit(subscriptionId?: string): Promise<void> {
        const now = new Date()
        const where: any = {
            issue_date: { lte: now },
            current_balance_precise: { gt: 0 },
            is_issue: false,
        }
        if (subscriptionId) {
            where.subscription_id = subscriptionId
        }

        const creditsToIssue = await this.prisma.widget_subscription_credit_issues.findMany({ where })

        if (creditsToIssue.length === 0) {
            this.logger.log(`[issueWidgetSubscriptionCredit] No subscription credit to issue`)
            return
        }

        for (const issueCredit of creditsToIssue) {
            try {
                await this.prisma.$transaction(async (tx) => {
                    const amount = toNumber(issueCredit.current_balance_precise)
                    const userBalanceUpdated = await this.adjustUserBalance(tx, issueCredit.user_id, amount)
                    await tx.credit_statements.create({
                        data: {
                            user: issueCredit.user_id,
                            type: credit_statement_type.issue_subscription_credit,
                            amount: legacyInt(amount),
                            amount_precise: amount,
                            balance: userBalanceUpdated.current_credit_balance,
                            balance_precise: userBalanceUpdated.current_credit_balance_precise,
                            subscription_credit_issue_id: issueCredit.id,
                            is_subscription_credit: true,
                            order_id: issueCredit.subscription_id,
                        },
                    })
                    await tx.widget_subscription_credit_issues.update({
                        where: { id: issueCredit.id },
                        data: { is_issue: true },
                    })
                })
                this.logger.log(`[issueWidgetSubscriptionCredit] Issued credit ${issueCredit.id}`)
            } catch (error) {
                this.logger.error(
                    `[issueWidgetSubscriptionCredit] Failed to issue credit ${issueCredit.id}: ${error.message}`,
                )
            }
        }
    }

    /**
     * Cron job: issue subscription credits that have come due.
     *
     * There is no expiry step: subscription credit does not expire.
     */
    @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
    async processWidgetSubscriptionCredits(): Promise<void> {
        if (process.env.TASK_SLOT != "1") {
            return
        }
        this.logger.log(`[processWidgetSubscriptionCredits] Starting...`)

        await this.issueWidgetSubscriptionCredit()

        this.logger.log(`[processWidgetSubscriptionCredits] Completed`)
    }

    async refundCredit(amount: number, order_id: string, user: string, tx: Prisma.TransactionClient): Promise<void> {
        // Same lock as consumption and expiry. Without it a refund could read a
        // free credit issue as unexpired, and then put credit back onto it after
        // `expireFreeCreditIssue` had taken that issue's balance off the account.
        await tx.$queryRaw`SELECT id FROM users WHERE username_in_be = ${user} FOR UPDATE`

        //find statement, newest first so the refund unwinds consumption in reverse order
        const statements = await tx.credit_statements.findMany({
            where: {
                order_id: order_id,
                type: credit_statement_type.consume,
            },
            orderBy: {
                id: "desc",
            },
        })

        let needRefundAmount = amount
        let refundedAmount = 0

        //we need refund free credit first
        for (const statement of statements) {
            const _refundAmount = Math.min(toNumber(statement.amount_precise) * -1, needRefundAmount)

            if (statement.is_free_credit) {
                //if free credit is expired, we need not refund this statement
                const freeCredit = await tx.free_credit_issues.findUnique({
                    where: { id: statement.free_credit_issue_id },
                })
                if (freeCredit && freeCredit.expire_date && freeCredit.expire_date < new Date()) {
                    this.logger.warn(`Free credit is expired, we cannot refund this statement: ${statement.id}`)
                    continue
                }
                await this.adjustFreeCreditBalance(tx, statement.free_credit_issue_id, _refundAmount)
            }

            //refund subscription credit
            if (statement.is_subscription_credit) {
                // No expiry check, unlike free credit above: subscription credit does
                // not expire, so there is no state in which it cannot be refunded.
                await this.adjustSubscriptionBalance(tx, statement.subscription_credit_issue_id, _refundAmount)
            }

            needRefundAmount = roundCredits(needRefundAmount - _refundAmount)
            refundedAmount = roundCredits(refundedAmount + _refundAmount)

            const userBalanceUpdated = await this.adjustUserBalance(tx, user, _refundAmount)

            //create statement
            await tx.credit_statements.create({
                data: {
                    user: user,
                    type: credit_statement_type.refund,
                    amount: legacyInt(_refundAmount),
                    amount_precise: _refundAmount,
                    balance: userBalanceUpdated.current_credit_balance,
                    balance_precise: userBalanceUpdated.current_credit_balance_precise,
                    order_id: order_id,
                    is_free_credit: statement.is_free_credit,
                    free_credit_issue_id: statement.free_credit_issue_id,
                    is_subscription_credit: statement.is_subscription_credit,
                    subscription_credit_issue_id: statement.subscription_credit_issue_id,
                },
            })

            if (needRefundAmount === 0) {
                break
            }
            if (needRefundAmount < 0) {
                //error and this should not happen
                throw new BadRequestException("balance calculated error")
            }
        }
    }

    /**
     * Reverses one top-up: the ledger's way of saying it never should have
     * happened. Admin only.
     *
     * For a replayed payment callback or a gateway bug, not for corrections.
     * Nothing is deleted or rewritten: a second `top_up` row is appended with the
     * amount negated, the same `order_id`, and `reversal_of` pointing at the row it
     * cancels, which points back through `reversed_by`. Every sum over top-ups nets
     * to zero on its own; counts and lists filter on the two columns. The balance
     * loses the amount and may go negative when the credit was already spent — that
     * consumption was real and stays on the books as the debt it is. The top-up
     * order is cancelled so no income figure counts it.
     *
     * Only `top_up` rows: every other type also moved a free or subscription
     * bucket, or an order's paid status, and a reversal would not unwind those.
     */
    /**
     * Moves credit from one account to another, the way a bank transfer moves
     * money: it either lands whole or not at all.
     *
     * Only paid and subscription credit moves. Free credit is a gift, and the rule
     * that keeps it from servicing a credit line debt keeps it from being given
     * away too, so the transferable amount is exactly `getRepayableBalance`.
     *
     * The sender's side walks the balance buckets rather than just decrementing
     * the total, for the same reason a credit line repayment does: subscription
     * credit is held per issue row, and taking it off the total alone would leave
     * the issue rows holding credit the balance no longer has, which the buckets
     * would then happily spend a second time.
     *
     * The recipient's side is plain paid credit with no issue row of its own. They
     * never subscribed to anything, and paid credit is the residual left when the
     * free and subscription buckets are taken out of the balance, so it needs no
     * voucher.
     */
    async transferCredit(body: TransferCreditDto, userInfo: UserJwtExtractDto): Promise<TransferCreditResponseDto> {
        const amount = roundCredits(body.amount)

        const sender = await this.prisma.users.findUnique({ where: { username_in_be: userInfo.usernameShorted } })
        if (!sender) throw new BadRequestException("User not found")

        // The recipient must already exist. `payTopUpOrder` creates an account for
        // an unknown email, but doing that here would mean a typo silently funds a
        // ghost account that nobody can sign into and the credit cannot be got back.
        const recipient = await this.prisma.users.findUnique({ where: { email: body.to_email } })
        if (!recipient) throw new BadRequestException("Recipient account not found")
        if (recipient.username_in_be === sender.username_in_be) {
            throw new BadRequestException("Cannot transfer credit to yourself")
        }

        const limits = this.effectiveTransferLimits(sender)
        if (amount > limits.maxAmount) {
            throw new BadRequestException(`A single transfer may not exceed ${limits.maxAmount} credits`)
        }

        // Answer the ordinary retry without taking any locks. The authoritative
        // check is inside the transaction; this one only keeps a client that
        // retries on a timeout from queueing behind the account lock.
        const replayed = await this.prisma.credit_transfers.findFirst({
            where: { from_user: sender.username_in_be, request_id: body.request_id },
        })
        if (replayed) return this.describeTransfer(replayed, body.to_email, true)

        const transferId = uuidv4() as string
        const now = new Date()

        const { transfer, duplicate } = await this.prisma.$transaction(
            async (tx) => {
                // Both accounts, locked in a fixed order. Two people transferring to
                // each other at the same moment would otherwise each hold the row the
                // other one needs.
                const ordered = [sender.username_in_be, recipient.username_in_be].sort()
                for (const account of ordered) {
                    await tx.$queryRaw`SELECT id FROM users WHERE username_in_be = ${account} FOR UPDATE`
                }

                const underLock = await tx.credit_transfers.findFirst({
                    where: { from_user: sender.username_in_be, request_id: body.request_id },
                })
                if (underLock) return { transfer: underLock, duplicate: true }

                const sentToday = await tx.credit_transfers.count({
                    where: { from_user: sender.username_in_be, created_at: { gte: startOfDay(now) } },
                })
                if (sentToday >= limits.maxDailyCount) {
                    throw new BadRequestException(
                        `Daily transfer limit reached: ${limits.maxDailyCount} transfers per day`,
                    )
                }

                const transferable = await this.getRepayableBalance(sender.username_in_be, tx)
                if (transferable < amount) {
                    throw new BadRequestException(
                        "Insufficient transferable credit. Free credit cannot be transferred.",
                    )
                }

                await this.spendBalanceBuckets(tx, sender.username_in_be, amount, {
                    allowFreeCredit: false,
                    statementType: credit_statement_type.transfer_out,
                    orderId: transferId,
                    transferPeer: recipient.username_in_be,
                })

                const recipientBalance = await this.adjustUserBalance(tx, recipient.username_in_be, amount)
                await tx.credit_statements.create({
                    data: {
                        user: recipient.username_in_be,
                        type: credit_statement_type.transfer_in,
                        amount: legacyInt(amount),
                        amount_precise: amount,
                        balance: recipientBalance.current_credit_balance,
                        balance_precise: recipientBalance.current_credit_balance_precise,
                        order_id: transferId,
                        transfer_peer: sender.username_in_be,
                    },
                })

                const created = await tx.credit_transfers.create({
                    data: {
                        transfer_id: transferId,
                        from_user: sender.username_in_be,
                        to_user: recipient.username_in_be,
                        amount: legacyInt(amount),
                        amount_precise: amount,
                        request_id: body.request_id,
                        memo: body.memo ?? null,
                    },
                })
                return { transfer: created, duplicate: false }
            },
            // The default 5s is not enough head room on an instance where an
            // unrelated report can stall ordinary statements for seconds.
            { timeout: TRANSFER_TX_TIMEOUT_MS, maxWait: TRANSFER_TX_MAX_WAIT_MS },
        )

        if (!duplicate) {
            this.logger.log(
                `Credit transfer ${transferId}: ${amount} from ${sender.username_in_be} to ${recipient.username_in_be}`,
            )
            if (this.paymentNotify.isLargeTransfer(amount)) {
                await this.paymentNotify.notifyLargeTransfer({
                    transfer_id: transferId,
                    from_email: sender.email,
                    from_user: sender.username_in_be,
                    to_email: recipient.email,
                    to_user: recipient.username_in_be,
                    credits: amount,
                })
            }
        }

        return this.describeTransfer(transfer, body.to_email, duplicate)
    }

    /**
     * What this account may transfer right now, and what it has already sent
     * today. The form needs all four figures to be drawable before the user types
     * anything.
     */
    async getTransferLimit(userId: string): Promise<TransferLimitDto> {
        const user = await this.prisma.users.findUnique({ where: { username_in_be: userId } })
        if (!user) throw new BadRequestException("User not found")

        const [usedToday, transferable] = await Promise.all([
            this.prisma.credit_transfers.count({
                where: { from_user: userId, created_at: { gte: startOfDay() } },
            }),
            this.getRepayableBalance(userId),
        ])
        const limits = this.effectiveTransferLimits(user)

        return {
            max_amount: limits.maxAmount,
            max_daily_count: limits.maxDailyCount,
            used_today: usedToday,
            transferable_precise: transferable,
            transferable: Math.floor(transferable),
        }
    }

    /**
     * Raises or lowers one account's transfer caps. `null` clears an override and
     * puts the account back on the global default.
     */
    async adminSetTransferLimit(
        userId: string,
        body: AdminSetTransferLimitDto,
        admin: UserJwtExtractDto,
    ): Promise<TransferLimitDto> {
        if (body.max_amount === undefined && body.max_daily_count === undefined) {
            throw new BadRequestException("Nothing to change")
        }
        const user = await this.prisma.users.findUnique({ where: { username_in_be: userId } })
        if (!user) throw new NotFoundException("User not found")

        await this.prisma.users.update({
            where: { username_in_be: userId },
            data: {
                ...(body.max_amount !== undefined && { transfer_max_amount: body.max_amount }),
                ...(body.max_daily_count !== undefined && { transfer_max_daily_count: body.max_daily_count }),
            },
        })
        await this.prisma.admin_logs.create({
            data: {
                action: "set_transfer_limit",
                user: admin.usernameShorted,
                data: {
                    target_user: userId,
                    max_amount: body.max_amount ?? null,
                    max_daily_count: body.max_daily_count ?? null,
                },
            },
        })
        this.logger.warn(`Admin ${admin.usernameShorted} changed the transfer limits of ${userId}`)

        return this.getTransferLimit(userId)
    }

    /**
     * The caps in force for one account: its own overrides where set, the global
     * defaults everywhere else.
     */
    private effectiveTransferLimits(user: {
        transfer_max_amount: Prisma.Decimal | null
        transfer_max_daily_count: number | null
    }): { maxAmount: number; maxDailyCount: number } {
        const fromEnv = (raw: string | undefined, fallback: number) => {
            const parsed = raw === undefined || raw === "" ? NaN : Number(raw)
            return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
        }
        return {
            maxAmount:
                user.transfer_max_amount === null
                    ? fromEnv(process.env.CREDIT_TRANSFER_MAX_AMOUNT, DEFAULT_TRANSFER_MAX_AMOUNT)
                    : toNumber(user.transfer_max_amount),
            maxDailyCount:
                user.transfer_max_daily_count ??
                fromEnv(process.env.CREDIT_TRANSFER_MAX_DAILY_COUNT, DEFAULT_TRANSFER_MAX_DAILY_COUNT),
        }
    }

    /**
     * The sender's balance is read fresh rather than recorded on the transfer, so
     * on a replay it is the balance now rather than the balance the original
     * transfer left behind.
     */
    private async describeTransfer(
        transfer: { transfer_id: string; amount_precise: Prisma.Decimal; from_user: string; created_at: Date | null },
        toEmail: string,
        duplicate: boolean,
    ): Promise<TransferCreditResponseDto> {
        const { total_credit_balance, total_credit_balance_precise } = await this.getUserCredits(transfer.from_user)
        const amount = toNumber(transfer.amount_precise)
        return {
            transfer_id: transfer.transfer_id,
            to_email: toEmail,
            amount_precise: amount,
            amount: legacyInt(amount),
            balance_after_precise: total_credit_balance_precise,
            balance_after: total_credit_balance,
            duplicate,
            created_at: transfer.created_at ?? new Date(),
        }
    }

    async adminReverseStatement(
        id: number,
        body: AdminReverseStatementDto,
        admin: UserJwtExtractDto,
    ): Promise<AdminReverseStatementResponseDto> {
        const reason = body.reason?.trim()
        if (!reason) {
            throw new BadRequestException("A reason is required")
        }
        const requested = roundCredits(body.amount)
        const found = await this.prisma.credit_statements.findUnique({ where: { id } })
        if (!found) {
            throw new NotFoundException("Statement not found")
        }
        if (found.type !== credit_statement_type.top_up) {
            throw new BadRequestException("Only top_up statements can be reversed")
        }

        return this.prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM users WHERE username_in_be = ${found.user} FOR UPDATE`
            // Re-read under the lock: two admins reversing the same row must not
            // take the amount off the balance twice.
            const statement = await tx.credit_statements.findUniqueOrThrow({ where: { id } })
            if (statement.reversed_by !== null) {
                throw new BadRequestException(`Statement already reversed by ${statement.reversed_by}`)
            }
            if (statement.reversal_of !== null) {
                throw new BadRequestException("A reversal cannot itself be reversed")
            }

            const statementAmount = toNumber(statement.amount_precise)
            // What earlier reversals already took off this statement. Derived rather
            // than stored: the reversal rows are the record, and a counter column
            // beside them is one more thing that can disagree with them. Read inside
            // the lock, or two admins each clawing back half could between them take
            // back more than was ever issued.
            const alreadyReversed = roundCredits(
                -toNumber(
                    (
                        await tx.credit_statements.aggregate({
                            _sum: { amount_precise: true },
                            where: { reversal_of: statement.id },
                        })
                    )._sum.amount_precise,
                ),
            )
            const reversible = roundCredits(statementAmount - alreadyReversed)
            if (requested > reversible) {
                throw new BadRequestException(
                    `Cannot reverse ${requested}: only ${reversible} of statement ${statement.id} is left unreversed`,
                )
            }
            const reversedTotal = roundCredits(alreadyReversed + requested)
            const fullyReversed = reversedTotal === statementAmount

            const before = await tx.users.findUniqueOrThrow({
                where: { username_in_be: statement.user },
                select: { current_credit_balance_precise: true },
            })

            const after = await this.adjustUserBalance(tx, statement.user, -requested)

            const reversal = await tx.credit_statements.create({
                data: {
                    user: statement.user,
                    type: credit_statement_type.top_up,
                    amount: legacyInt(-requested),
                    amount_precise: -requested,
                    balance: after.current_credit_balance,
                    balance_precise: after.current_credit_balance_precise,
                    order_id: statement.order_id,
                    reversal_of: statement.id,
                },
            })
            // `reversed_by` means "this top-up no longer stands", so it is written
            // only once nothing of it is left. A partly clawed-back top-up is still a
            // real top-up and must keep counting as one.
            if (fullyReversed) {
                await tx.credit_statements.update({ where: { id: statement.id }, data: { reversed_by: reversal.id } })
            }

            // Same reasoning for the order: it is cancelled only when the whole
            // top-up goes, never when part of it is clawed back.
            const order =
                fullyReversed && statement.order_id
                    ? await tx.orders.findUnique({ where: { order_id: statement.order_id } })
                    : null
            const orderCancelled = Boolean(order?.is_credit_top_up)
            if (orderCancelled) {
                await tx.orders.update({
                    where: { order_id: order.order_id },
                    data: { current_status: OrderStatus.CANCELLED, cancelled_time: new Date() },
                })
            }

            const balanceBefore = toNumber(before.current_credit_balance_precise)
            const balanceAfter = toNumber(after.current_credit_balance_precise)
            await tx.admin_logs.create({
                data: {
                    action: "reverse_credit_statement",
                    user: admin.usernameShorted,
                    // Through JSON so Decimal columns land as strings, not objects.
                    data: JSON.parse(
                        JSON.stringify({
                            reason,
                            statement_id: statement.id,
                            reversal_id: reversal.id,
                            order_id: statement.order_id,
                            order_cancelled: orderCancelled,
                            amount: requested,
                            statement_amount: statementAmount,
                            reversed_total: reversedTotal,
                            fully_reversed: fullyReversed,
                            balance_before: balanceBefore,
                            balance_after: balanceAfter,
                        }),
                    ),
                },
            })
            this.logger.warn(
                `Admin ${admin.usernameShorted} reversed ${requested} of ${statementAmount} on top_up statement ${id} ` +
                    `(${reversedTotal} reversed in total) for ${statement.user} as ${reversal.id}: ${reason}`,
            )

            return {
                statement_id: statement.id,
                reversal_id: reversal.id,
                user: statement.user,
                amount: requested,
                statement_amount: statementAmount,
                reversed_total: reversedTotal,
                fully_reversed: fullyReversed,
                balance_before: balanceBefore,
                balance_after: balanceAfter,
                order_id: statement.order_id ?? null,
                order_cancelled: orderCancelled,
            }
        })
    }

    async issueFreeCredit(
        body: IssueFreeCreditDto,
        userInfo: UserJwtExtractDto,
        options: { invited_user_id?: string } = {},
    ): Promise<IssueFreeCreditResponseDto> {
        const issuedFreeCredit = await this.prisma.users.findUnique({
            where: {
                email: body.email,
            },
        })
        if (!issuedFreeCredit) {
            throw new BadRequestException("User not found")
        }

        const expireDate = body.expire_date
            ? this.freeCreditExpireDateFor(body.expire_date)
            : new Date(Date.now() + FREE_CREDIT_EXPIRE_DAYS * DAY_MS)

        const issueId = await this.prisma.$transaction(async (tx) => {
            const userBalanceUpdated = await this.adjustUserBalance(tx, issuedFreeCredit.username_in_be, body.amount)

            const issueRecord = await tx.free_credit_issues.create({
                data: {
                    user: issuedFreeCredit.username_in_be,
                    amount: legacyInt(body.amount),
                    amount_precise: body.amount,
                    description: body?.description,
                    expire_date: expireDate,
                    widget_tag: userInfo?.developer_info?.tag,
                    app_id: userInfo?.app_id,
                    balance: legacyInt(body.amount),
                    balance_precise: body.amount,
                    invited_user_id: options.invited_user_id || "",
                    issue_type: body.issue_type || free_credit_issue_type.widget_direct_issue,
                },
            })

            await tx.credit_statements.create({
                data: {
                    user: issuedFreeCredit.username_in_be,
                    amount: legacyInt(body.amount),
                    amount_precise: body.amount,
                    balance: userBalanceUpdated.current_credit_balance,
                    balance_precise: userBalanceUpdated.current_credit_balance_precise,
                    is_free_credit: true,
                    order_id: uuidv4() as string,
                    type: credit_statement_type.issue_free_credit,
                    free_credit_issue_id: issueRecord.id,
                },
            })

            return issueRecord.id
        })

        return { ...(await this.getUserCredits(issuedFreeCredit.username_in_be)), issue_id: issueId }
    }

    /**
     * The `expire_date` to store for a free credit issue whose last usable day is
     * `lastDay` (`YYYY-MM-DD`, Beijing).
     *
     * The day after it, at midnight UTC. Spending checks `expire_date >= now` and
     * the production column is a DATE, compared as midnight UTC; storing the last
     * day itself would end the credit at 08:00 Beijing time on that day, not at
     * the end of it.
     */
    private freeCreditExpireDateFor(lastDay: string): Date {
        const parsed = new Date(`${lastDay}T00:00:00Z`)
        // Date rolls 2026-02-30 over into March rather than refusing it.
        if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== lastDay) {
            throw new BadRequestException("expire_date is not a valid date")
        }
        const now = new Date()
        const today = calendarDate(now, FREE_CREDIT_DATE_TIME_ZONE)
        const latest = calendarDate(
            new Date(now.getTime() + FREE_CREDIT_EXPIRE_DAYS * DAY_MS),
            FREE_CREDIT_DATE_TIME_ZONE,
        )
        if (lastDay <= today) {
            throw new BadRequestException("expire_date must be after today")
        }
        if (lastDay > latest) {
            throw new BadRequestException(`expire_date must be within ${FREE_CREDIT_EXPIRE_DAYS} days`)
        }
        return new Date(parsed.getTime() + DAY_MS)
    }

    async payTopUpOrder(body: PayTopUpOrderDto, developer: UserJwtExtractDto): Promise<{ success: boolean }> {
        const widgetTag = developer.developer_info.tag
        const widget = await this.prisma.widgets.findUnique({
            where: { tag: widgetTag },
        })
        if (!widget) throw new BadRequestException("Widget not found")
        const permissions: any = widget.request_permissions
        if (!permissions?.can_issue_token) {
            throw new BadRequestException("Widget does not have permission to issue token")
        }

        // This is the one place a caller gets to choose what `paid_method` an order
        // is stamped with, so it is also the one door through which "credit-line"
        // could be applied to an order that never went through the credit line.
        // Such an order would silently drop out of IP income and buyback, and a
        // credit line top-up is meaningless anyway: it would turn debt straight
        // into spendable balance.
        if (body.payment_method === PaymentMethod.CREDIT_LINE) {
            throw new BadRequestException("Top up orders cannot be paid with a credit line")
        }

        const userEmail = body.email
        let userProfile: UserJwtExtractDto = await this.userService.getUserInfoByEmail(userEmail)
        //we need create user if user not exists
        if (!userProfile) {
            const userNameShorted = this.userService.generateShortName()
            const username = userEmail.split("@")[0]
            const newUserInfo: CreateUserDto = {
                user_id: userNameShorted,
                username: username,
                password: crypto.randomBytes(9).toString("hex"), //a random string as password, user need reset this password later
                email: userEmail,
                usernameShorted: userNameShorted,
                app_id: "",
                from_source_link: "",
                from_device_id: "",
                can_create_ip: false,
                invited_by: "",
            }
            userProfile = await this.userService.createUser(newUserInfo)
        }

        const order = await this.orderService.createOrder(
            {
                order_id: body.order_id,
                amount: body.amount,
                description: `Top up ${body.amount} credits`,
                callback_url: body.callback_url,
                release_rewards_after_paid: false,
                user_jwt: body.user_jwt,
                allowed_payment_methods: [PaymentMethod.CUSTOMIZED],
                metadata: body.metadata || {},
            },
            developer,
            {
                related_to_reward_pool: false,
                is_credit_top_up: true,
            },
        )

        const paidOrder = await this.prisma.orders.update({
            where: { order_id: order.order_id },
            data: {
                current_status: OrderStatus.COMPLETED,
                paid_method: body.payment_method || PaymentMethod.CUSTOMIZED,
                paid_time: new Date(),
            },
        })

        await this.issueCredit(paidOrder)

        //settle order
        await this.settleService.postSubscriptionOrderToSettle(order.order_id)

        return { success: true }
    }

    /**
     * Rebuilds the widget consumption snapshot.
     *
     * `credit_statements` is a complete ledger: every grant, every spend, every
     * expiry and every credit-line repayment writes a signed row, and nothing
     * moves a balance without one — verified on production, where summing the
     * ledger per user matches `current_credit_balance_precise` for all of them.
     * So one pass over that table yields the grant breakdown *and* the balance,
     * and expiry needs no special handling: it is already a negative row.
     *
     * Only two things are not in it. Consumption has to be attributed to a widget,
     * and a statement carries no `widget_tag` — hence the join to `orders`. And a
     * credit line is a separate account whose limit was never in the balance, read
     * straight from `user_credit_lines`.
     *
     * The scoping asymmetry is the design:
     *
     * - **granted** and **remaining** are per user, across every widget. A credit
     *   balance is global — a user tops up once and spends it wherever they like —
     *   so scoping the grant to one widget would report someone who spent here on
     *   credit bought elsewhere as having consumed more than they were ever given.
     * - **consumed** is per widget, which is the question being asked.
     *
     * A credit line counts on both sides: its limit is part of `granted`, what has
     * been drawn on it is part of `consumed`, and `remaining` is what is left of it
     * plus the credit balance — the money the user can still spend, not the balance
     * alone. With a line in play `remaining` therefore does not equal the account
     * balance, which is the point of it.
     *
     * Nothing is clamped. Consumption at one widget cannot exceed the ledger's own
     * total of grants, because both sides are that same ledger.
     *
     * Rebuilt whole rather than merged: a widget losing a user has to remove the
     * row. All statements share a transaction, so a reader never sees the empty
     * middle.
     */
    @Cron(CronExpression.EVERY_10_MINUTES)
    async refreshWidgetConsumption(): Promise<void> {
        if (process.env.TASK_SLOT != "1") return

        const startedAt = Date.now()

        // One pass over the ledger, per user, global. `SUM(amount_precise)` over
        // every row is the balance; the CASE arms pick the grant types out of the
        // same scan.
        const ledger = Prisma.sql`
            SELECT user,
                   SUM(CASE WHEN type = 'top_up' THEN amount_precise ELSE 0 END) AS paid,
                   SUM(CASE WHEN type = 'issue_free_credit' THEN amount_precise ELSE 0 END) AS free,
                   SUM(CASE WHEN type = 'issue_subscription_credit' THEN amount_precise ELSE 0 END) AS subscription,
                   SUM(amount_precise) AS balance
              FROM credit_statements
             WHERE user IS NOT NULL
             GROUP BY user`

        const granted = Prisma.sql`
            COALESCE(led.paid, 0) + COALESCE(led.free, 0)
              + COALESCE(led.subscription, 0) + COALESCE(cl.credit_limit, 0)`

        await this.prisma.$transaction([
            this.prisma.$executeRaw`DELETE FROM widget_consumption_snapshots`,
            this.prisma.$executeRaw`
                INSERT INTO widget_consumption_snapshots
                    (widget_tag, user, granted_paid, granted_free, granted_subscription,
                     granted_credit_line, credit_line_used, balance, granted, consumed, remaining,
                     generated_at)
                SELECT
                    wu.widget_tag,
                    wu.user,
                    COALESCE(led.paid, 0),
                    COALESCE(led.free, 0),
                    COALESCE(led.subscription, 0),
                    COALESCE(cl.credit_limit, 0),
                    COALESCE(cl.used, 0),
                    COALESCE(led.balance, 0),
                    ${granted},
                    ABS(COALESCE(sp.total, 0)) + COALESCE(cl.used, 0),
                    COALESCE(cl.credit_limit, 0) - COALESCE(cl.used, 0) + COALESCE(led.balance, 0),
                    NOW()
                FROM (
                    SELECT o.widget_tag AS widget_tag, cs.user AS user
                      FROM credit_statements cs JOIN orders o ON o.order_id = cs.order_id
                     WHERE o.widget_tag IS NOT NULL AND o.widget_tag <> '' AND cs.user IS NOT NULL
                    UNION
                    SELECT widget_tag, user FROM free_credit_issues
                     WHERE widget_tag IS NOT NULL AND widget_tag <> '' AND user IS NOT NULL
                    UNION
                    SELECT widget_tag, user_id FROM widget_subscription_credit_issues
                     WHERE is_issue = 1 AND widget_tag IS NOT NULL AND widget_tag <> ''
                       AND user_id IS NOT NULL
                    UNION
                    SELECT widget_tag, user FROM user_credit_lines WHERE widget_tag <> ''
                ) wu
                LEFT JOIN (${ledger}) led ON led.user = wu.user
                LEFT JOIN (SELECT o.widget_tag AS widget_tag, cs.user AS user,
                                  SUM(cs.amount_precise) AS total
                             FROM credit_statements cs JOIN orders o ON o.order_id = cs.order_id
                            WHERE cs.type IN ('consume', 'refund')
                              AND o.widget_tag IS NOT NULL AND o.widget_tag <> ''
                            GROUP BY o.widget_tag, cs.user) sp
                       ON sp.widget_tag = wu.widget_tag AND sp.user = wu.user
                LEFT JOIN user_credit_lines cl
                       ON cl.widget_tag = wu.widget_tag AND cl.user = wu.user`,

            // The all-widgets rollup, derived from the rows just written so the two
            // can never disagree. Per-user figures repeat identically on every row
            // and are taken with MAX; only spending and the credit lines are per
            // widget and have to be summed.
            this.prisma.$executeRaw`
                INSERT INTO widget_consumption_snapshots
                    (widget_tag, user, granted_paid, granted_free, granted_subscription,
                     granted_credit_line, credit_line_used, balance, granted, consumed, remaining,
                     generated_at)
                SELECT
                    ${ALL_WIDGETS},
                    user,
                    MAX(granted_paid),
                    MAX(granted_free),
                    MAX(granted_subscription),
                    SUM(granted_credit_line),
                    SUM(credit_line_used),
                    MAX(balance),
                    MAX(granted_paid) + MAX(granted_free) + MAX(granted_subscription)
                      + SUM(granted_credit_line),
                    SUM(consumed),
                    SUM(granted_credit_line) - SUM(credit_line_used) + MAX(balance),
                    NOW()
                FROM widget_consumption_snapshots
                WHERE widget_tag <> ${ALL_WIDGETS}
                GROUP BY user`,
        ])

        this.logger.log(`refreshWidgetConsumption finished in ${Date.now() - startedAt}ms`)
    }

    /**
     * Reads the snapshot. Up to ten minutes stale, which `generated_at` reports.
     *
     * Ranking and truncation are the database's, against `idx_widget_*`. Staff
     * accounts are excluded through a join on `users` rather than from the snapshot
     * itself, so a change to INTERNAL_EMAIL_DOMAINS takes effect at once.
     */
    async getWidgetConsumption(query: WidgetConsumptionQueryDto): Promise<WidgetConsumptionResponseDto> {
        const sort = query.sort ?? WidgetConsumptionSort.CONSUMED_DESC

        const limit = query.limit === undefined ? 100 : Number(query.limit)
        if (!Number.isInteger(limit) || limit < 1 || limit > WIDGET_CONSUMPTION_MAX_LIMIT) {
            throw new BadRequestException(`limit must be an integer between 1 and ${WIDGET_CONSUMPTION_MAX_LIMIT}`)
        }

        const orderBy: Record<WidgetConsumptionSort, Prisma.widget_consumption_snapshotsOrderByWithRelationInput> = {
            [WidgetConsumptionSort.CONSUMED_DESC]: { consumed: "desc" },
            [WidgetConsumptionSort.CONSUMED_ASC]: { consumed: "asc" },
            [WidgetConsumptionSort.GRANTED_DESC]: { granted: "desc" },
            [WidgetConsumptionSort.GRANTED_ASC]: { granted: "asc" },
            [WidgetConsumptionSort.REMAINING_DESC]: { remaining: "desc" },
        }

        // `@x.com` catches the domain itself, `.x.com` its subdomains — anchored on
        // the dot so that `notcobra37.com` is somebody else's domain.
        const staff = internalEmailDomains().flatMap((domain) => [
            { user_info: { email: { endsWith: `@${domain}` } } },
            { user_info: { email: { endsWith: `.${domain}` } } },
        ])

        const rows = await this.prisma.widget_consumption_snapshots.findMany({
            where: { widget_tag: query.widget_tag ?? ALL_WIDGETS, ...(staff.length > 0 && { NOT: staff }) },
            orderBy: orderBy[sort],
            take: limit,
            include: { user_info: { select: { email: true } } },
        })

        return {
            widget_tag: query.widget_tag ?? null,
            count: rows.length,
            generated_at: rows[0]?.generated_at ?? null,
            users: rows.map((row) => ({
                email: maskEmail(row.user_info?.email),
                granted: toNumber(row.granted),
                granted_paid: toNumber(row.granted_paid),
                granted_free: toNumber(row.granted_free),
                granted_subscription: toNumber(row.granted_subscription),
                granted_credit_line: toNumber(row.granted_credit_line),
                credit_line_used: toNumber(row.credit_line_used),
                balance: toNumber(row.balance),
                consumed: toNumber(row.consumed),
                remaining: toNumber(row.remaining),
            })),
        }
    }

    async getCreditStatictics(widgetTag: string) {
        const now = new Date()
        const dailyStart = new Date(now)
        dailyStart.setDate(dailyStart.getDate() - 1)
        const monthlyStart = new Date(now.getFullYear(), now.getMonth(), 1)

        // Each block below folds the daily / monthly / total variants of one metric into a
        // single pass. `credit_statements` and `assets` are large enough that re-scanning
        // them once per period was what made this report slow.
        //
        // Every money figure sums the precise column and is returned exact, NOT floored.
        //
        // Flooring a total is not the same safety property as flooring a balance. A
        // balance backs a guard, where rounding against the user is the safe direction.
        // A total is the settlement basis, where any rounding is a systematic bias — and
        // consumption is stored negative, so flooring would inflate reported revenue by
        // up to one credit per figure. The credit-line totals in this same response have
        // been exact decimals since #31; matching them keeps one report from carrying two
        // rounding rules.
        //
        // Consequence worth knowing: summing the `amount` field of the statement list no
        // longer reproduces these totals, because that field is floored per row. That gap
        // is `SUM(FLOOR(x)) != FLOOR(SUM(x))` itself, and `amount_precise` is the field
        // that closes it.
        const [
            freeIssueRows,
            amountRows,
            consumeUserRows,
            firstTimeRows,
            perUserConsumeRows,
            widgetAssetRows,
            creditLineRows,
            creditLineOutstandingRows,
        ] = await Promise.all([
            this.prisma.$queryRaw<FreeIssueStatRow[]>`
                    SELECT issue_type,
                        COALESCE(SUM(CASE WHEN created_at >= ${dailyStart} AND created_at < ${now} THEN amount_precise END), 0) AS daily_amount,
                        COALESCE(SUM(CASE WHEN created_at >= ${monthlyStart} AND created_at < ${now} THEN amount_precise END), 0) AS monthly_amount,
                        COALESCE(SUM(amount_precise), 0) AS total_amount
                    FROM free_credit_issues
                    WHERE widget_tag = ${widgetTag}
                    GROUP BY issue_type
                `,
            this.prisma.$queryRaw<CreditAmountStatRow[]>`
                    SELECT
                        COALESCE(SUM(CASE WHEN cs.type = 'top_up' AND cs.created_at >= ${dailyStart} AND cs.created_at < ${now} THEN cs.amount_precise END), 0) AS daily_top_up,
                        COALESCE(SUM(CASE WHEN cs.type = 'top_up' AND cs.created_at >= ${monthlyStart} AND cs.created_at < ${now} THEN cs.amount_precise END), 0) AS monthly_top_up,
                        COALESCE(SUM(CASE WHEN cs.type = 'top_up' THEN cs.amount_precise END), 0) AS total_top_up,
                        COALESCE(SUM(CASE WHEN cs.type IN ('consume', 'refund') AND cs.is_free_credit = 1 AND cs.created_at >= ${dailyStart} AND cs.created_at < ${now} THEN cs.amount_precise END), 0) AS daily_free_consume,
                        COALESCE(SUM(CASE WHEN cs.type IN ('consume', 'refund') AND cs.is_free_credit = 1 AND cs.created_at >= ${monthlyStart} AND cs.created_at < ${now} THEN cs.amount_precise END), 0) AS monthly_free_consume,
                        COALESCE(SUM(CASE WHEN cs.type IN ('consume', 'refund') AND cs.is_free_credit = 1 THEN cs.amount_precise END), 0) AS total_free_consume,
                        COALESCE(SUM(CASE WHEN cs.type IN ('consume', 'refund') AND cs.is_free_credit = 0 AND cs.created_at >= ${dailyStart} AND cs.created_at < ${now} THEN cs.amount_precise END), 0) AS daily_paid_consume,
                        COALESCE(SUM(CASE WHEN cs.type IN ('consume', 'refund') AND cs.is_free_credit = 0 AND cs.created_at >= ${monthlyStart} AND cs.created_at < ${now} THEN cs.amount_precise END), 0) AS monthly_paid_consume,
                        COALESCE(SUM(CASE WHEN cs.type IN ('consume', 'refund') AND cs.is_free_credit = 0 THEN cs.amount_precise END), 0) AS total_paid_consume
                    FROM credit_statements cs
                    INNER JOIN orders o ON cs.order_id = o.order_id
                    WHERE o.widget_tag = ${widgetTag}
                `,
            this.prisma.$queryRaw<ConsumeUserCountRow[]>`
                    SELECT
                        COUNT(DISTINCT CASE WHEN cs.is_free_credit = 1 AND cs.created_at >= ${dailyStart} AND cs.created_at < ${now} THEN cs.user END) AS daily_free_users,
                        COUNT(DISTINCT CASE WHEN cs.is_free_credit = 1 AND cs.created_at >= ${monthlyStart} AND cs.created_at < ${now} THEN cs.user END) AS monthly_free_users,
                        COUNT(DISTINCT CASE WHEN cs.is_free_credit = 1 THEN cs.user END) AS total_free_users,
                        COUNT(DISTINCT CASE WHEN cs.is_free_credit = 0 AND cs.created_at >= ${dailyStart} AND cs.created_at < ${now} THEN cs.user END) AS daily_paid_users,
                        COUNT(DISTINCT CASE WHEN cs.is_free_credit = 0 AND cs.created_at >= ${monthlyStart} AND cs.created_at < ${now} THEN cs.user END) AS monthly_paid_users,
                        COUNT(DISTINCT CASE WHEN cs.is_free_credit = 0 THEN cs.user END) AS total_paid_users
                    FROM credit_statements cs
                    INNER JOIN orders o ON cs.order_id = o.order_id
                    WHERE cs.type IN ('consume') AND o.widget_tag = ${widgetTag}
                `,
            this.prisma.$queryRaw<FirstTimeConsumeRow[]>`
                    SELECT
                        SUM(CASE WHEN first_at >= ${dailyStart} AND first_at < ${now} THEN 1 ELSE 0 END) AS daily_first_time,
                        SUM(CASE WHEN first_at >= ${monthlyStart} AND first_at < ${now} THEN 1 ELSE 0 END) AS monthly_first_time,
                        COUNT(*) AS total_first_time
                    FROM (
                        SELECT cs.user, MIN(cs.created_at) AS first_at
                        FROM credit_statements cs
                        INNER JOIN orders o ON cs.order_id = o.order_id
                        WHERE cs.type IN ('consume') AND o.widget_tag = ${widgetTag}
                        GROUP BY cs.user
                    ) sub
                `,
            // One pass over every consuming user; the four Top-10 rankings are derived
            // from this in memory rather than by four separate grouped scans.
            this.prisma.$queryRaw<PerUserConsumeRow[]>`
                    SELECT cs.user,
                        COALESCE(SUM(CASE WHEN cs.is_free_credit = 1 THEN cs.amount_precise END), 0) AS total_free_amount,
                        COALESCE(SUM(CASE WHEN cs.is_free_credit = 0 THEN cs.amount_precise END), 0) AS total_paid_amount,
                        COALESCE(SUM(CASE WHEN cs.is_free_credit = 1 AND cs.created_at >= ${dailyStart} AND cs.created_at < ${now} THEN cs.amount_precise END), 0) AS daily_free_amount,
                        COALESCE(SUM(CASE WHEN cs.is_free_credit = 0 AND cs.created_at >= ${dailyStart} AND cs.created_at < ${now} THEN cs.amount_precise END), 0) AS daily_paid_amount,
                        SUM(CASE WHEN cs.is_free_credit = 1 THEN 1 ELSE 0 END) AS total_free_rows,
                        SUM(CASE WHEN cs.is_free_credit = 0 THEN 1 ELSE 0 END) AS total_paid_rows,
                        SUM(CASE WHEN cs.is_free_credit = 1 AND cs.created_at >= ${dailyStart} AND cs.created_at < ${now} THEN 1 ELSE 0 END) AS daily_free_rows,
                        SUM(CASE WHEN cs.is_free_credit = 0 AND cs.created_at >= ${dailyStart} AND cs.created_at < ${now} THEN 1 ELSE 0 END) AS daily_paid_rows
                    FROM credit_statements cs
                    INNER JOIN orders o ON cs.order_id = o.order_id
                    WHERE cs.type IN ('consume', 'refund') AND o.widget_tag = ${widgetTag}
                    GROUP BY cs.user
                `,
            this.prisma.$queryRaw<WidgetAssetStatRow[]>`
                    SELECT
                        COALESCE(SUM(CASE WHEN type = 'video' AND created_at >= ${dailyStart} AND created_at < ${now} THEN CAST(JSON_EXTRACT(asset_info, '$.videoInfo.duration') AS DECIMAL(10,2)) END), 0) AS daily_video_seconds,
                        COALESCE(SUM(CASE WHEN type = 'video' AND created_at >= ${monthlyStart} AND created_at < ${now} THEN CAST(JSON_EXTRACT(asset_info, '$.videoInfo.duration') AS DECIMAL(10,2)) END), 0) AS monthly_video_seconds,
                        COALESCE(SUM(CASE WHEN type = 'video' THEN CAST(JSON_EXTRACT(asset_info, '$.videoInfo.duration') AS DECIMAL(10,2)) END), 0) AS total_video_seconds,
                        COALESCE(SUM(CASE WHEN type = 'image' AND created_at >= ${dailyStart} AND created_at < ${now} THEN 1 END), 0) AS daily_image_count,
                        COALESCE(SUM(CASE WHEN type = 'image' AND created_at >= ${monthlyStart} AND created_at < ${now} THEN 1 END), 0) AS monthly_image_count,
                        COALESCE(SUM(CASE WHEN type = 'image' THEN 1 END), 0) AS total_image_count
                    FROM assets
                    WHERE widget_tag = ${widgetTag} AND name LIKE 'task\\_%' AND type IN ('video', 'image')
                `,
            // The credit line is a separate account, so none of the queries above can
            // see it: credit line spending never reaches `credit_statements`. That is
            // exactly what the report wants for spending — money borrowed is not
            // revenue — but repayments are cash actually arriving, and they belong in
            // the paid bucket on the day they land. Kept as its own query rather than
            // folded into the block above, whose `INNER JOIN orders` a repayment has
            // nothing to join to.
            this.prisma.$queryRaw<CreditLineStatRow[]>`
                    SELECT
                        COALESCE(SUM(CASE WHEN type = 'repay' AND created_at >= ${dailyStart} AND created_at < ${now} THEN amount END), 0) AS daily_repay,
                        COALESCE(SUM(CASE WHEN type = 'repay' AND created_at >= ${monthlyStart} AND created_at < ${now} THEN amount END), 0) AS monthly_repay,
                        COALESCE(SUM(CASE WHEN type = 'repay' THEN amount END), 0) AS total_repay,
                        COALESCE(SUM(CASE WHEN type IN ('consume', 'refund') AND created_at >= ${dailyStart} AND created_at < ${now} THEN amount END), 0) AS daily_consume,
                        COALESCE(SUM(CASE WHEN type IN ('consume', 'refund') AND created_at >= ${monthlyStart} AND created_at < ${now} THEN amount END), 0) AS monthly_consume,
                        COALESCE(SUM(CASE WHEN type IN ('consume', 'refund') THEN amount END), 0) AS total_consume
                    FROM credit_line_statements
                    WHERE widget_tag = ${widgetTag}
                `,
            // Point in time, not a period: what this widget is owed right now. Rows
            // with a negative `used` are overpayments, and netting them off would
            // understate the exposure, so only debts are summed.
            this.prisma.$queryRaw<CreditLineOutstandingRow[]>`
                    SELECT COALESCE(SUM(used), 0) AS outstanding
                    FROM user_credit_lines
                    WHERE widget_tag = ${widgetTag} AND used > 0
                `,
        ])

        const amounts = amountRows[0]
        const consumeUsers = consumeUserRows[0]
        const firstTime = firstTimeRows[0]
        const widgetAssets = widgetAssetRows[0]
        const creditLine = creditLineRows[0]
        const creditLineOutstanding = toNumber(creditLineOutstandingRows[0]?.outstanding)

        // Both ledgers store spending as a negative number — `credit_statements.amount`
        // for a consume, `credit_line_statements.amount` for a repay — so revenue
        // recognition is a plain addition with no sign to flip.
        //
        // The repayment's other leg does land in `credit_statements`, as a
        // `repay_credit_line` row, but that type is outside the `IN ('consume',
        // 'refund')` filter the paid bucket uses, so it is counted here once and only
        // once. Adding `repay_credit_line` to that filter would count it twice.
        const paidConsume = {
            daily: toNumber(amounts?.daily_paid_consume) + toNumber(creditLine?.daily_repay),
            monthly: toNumber(amounts?.monthly_paid_consume) + toNumber(creditLine?.monthly_repay),
            total: toNumber(amounts?.total_paid_consume) + toNumber(creditLine?.total_repay),
        }

        const freeIssueByPeriod = (period: "daily_amount" | "monthly_amount" | "total_amount") =>
            freeIssueRows.map((row) => ({ issue_type: row.issue_type, _sum: { amount: toNumber(row[period]) } }))

        // Consume amounts are negative, so ascending order puts the heaviest consumers first —
        // this reproduces the previous `orderBy: { _sum: { amount: "asc" } }, take: 10`.
        const rankTop10 = (
            amountKey: keyof PerUserConsumeRow,
            rowCountKey: keyof PerUserConsumeRow,
        ): PerUserConsumeRow[] =>
            perUserConsumeRows
                .filter((row) => row.user && toNumber(row[rowCountKey]) > 0)
                .sort((a, b) => toNumber(a[amountKey]) - toNumber(b[amountKey]))
                .slice(0, 10)

        const freeTop10 = rankTop10("total_free_amount", "total_free_rows")
        const paidTop10 = rankTop10("total_paid_amount", "total_paid_rows")
        const dailyFreeTop10 = rankTop10("daily_free_amount", "daily_free_rows")
        const dailyPaidTop10 = rankTop10("daily_paid_amount", "daily_paid_rows")

        const rankedUserIds = [
            ...new Set(
                [...freeTop10, ...paidTop10, ...dailyFreeTop10, ...dailyPaidTop10].map((row) => row.user as string),
            ),
        ]

        const [userEmails, perUserAssetRows] = await Promise.all([
            rankedUserIds.length > 0
                ? this.prisma.users.findMany({
                      where: { username_in_be: { in: rankedUserIds } },
                      select: { username_in_be: true, email: true },
                  })
                : Promise.resolve([]),
            rankedUserIds.length > 0
                ? this.prisma.$queryRaw<PerUserAssetStatRow[]>`
                    SELECT user,
                        COALESCE(SUM(CASE WHEN type = 'video' THEN CAST(JSON_EXTRACT(asset_info, '$.videoInfo.duration') AS DECIMAL(10,2)) END), 0) AS total_video_seconds,
                        COALESCE(SUM(CASE WHEN type = 'image' THEN 1 END), 0) AS total_image_count,
                        COALESCE(SUM(CASE WHEN type = 'video' AND created_at >= ${dailyStart} AND created_at < ${now} THEN CAST(JSON_EXTRACT(asset_info, '$.videoInfo.duration') AS DECIMAL(10,2)) END), 0) AS daily_video_seconds,
                        COALESCE(SUM(CASE WHEN type = 'image' AND created_at >= ${dailyStart} AND created_at < ${now} THEN 1 END), 0) AS daily_image_count
                    FROM assets
                    WHERE widget_tag = ${widgetTag} AND name LIKE 'task\\_%' AND type IN ('video', 'image')
                    AND user IN (${Prisma.join(rankedUserIds)})
                    GROUP BY user
                `
                : Promise.resolve([]),
        ])

        const emailByUser = new Map(userEmails.map((row) => [row.username_in_be, row.email]))
        const assetsByUser = new Map(perUserAssetRows.map((row) => [row.user, row]))

        const buildTop10 = (
            rows: PerUserConsumeRow[],
            period: "total" | "daily",
            rankedBy: keyof PerUserConsumeRow,
        ): CreditTop10User[] =>
            rows.map((row) => {
                const assets = assetsByUser.get(row.user)
                const freeAmount = toNumber(period === "daily" ? row.daily_free_amount : row.total_free_amount)
                const paidAmount = toNumber(period === "daily" ? row.daily_paid_amount : row.total_paid_amount)
                return {
                    user: row.user as string,
                    user_email: emailByUser.get(row.user as string) || "unknown",
                    _sum: { amount: toNumber(row[rankedBy]) },
                    free_amount: freeAmount,
                    paid_amount: paidAmount,
                    total_amount: freeAmount + paidAmount,
                    video_duration: toNumber(
                        period === "daily" ? assets?.daily_video_seconds : assets?.total_video_seconds,
                    ),
                    image_count: toNumber(period === "daily" ? assets?.daily_image_count : assets?.total_image_count),
                }
            })

        return {
            dailyFreeIssue: freeIssueByPeriod("daily_amount"),
            monthlyFreeIssue: freeIssueByPeriod("monthly_amount"),
            totalFreeIssue: freeIssueByPeriod("total_amount"),
            dailyTopUp: { _sum: { amount: toNumber(amounts?.daily_top_up) } },
            monthlyTopUp: { _sum: { amount: toNumber(amounts?.monthly_top_up) } },
            totalTopUp: { _sum: { amount: toNumber(amounts?.total_top_up) } },
            dailyFreeCreditConsume: { _sum: { amount: toNumber(amounts?.daily_free_consume) } },
            monthlyFreeCreditConsume: { _sum: { amount: toNumber(amounts?.monthly_free_consume) } },
            totalFreeCreditConsume: { _sum: { amount: toNumber(amounts?.total_free_consume) } },
            dailyNoFreeCreditConsume: { _sum: { amount: paidConsume.daily } },
            monthlyNoFreeCreditConsume: { _sum: { amount: paidConsume.monthly } },
            totalNoFreeCreditConsume: { _sum: { amount: paidConsume.total } },
            dailyCreditLineRepay: { _sum: { amount: toNumber(creditLine?.daily_repay) } },
            monthlyCreditLineRepay: { _sum: { amount: toNumber(creditLine?.monthly_repay) } },
            totalCreditLineRepay: { _sum: { amount: toNumber(creditLine?.total_repay) } },
            dailyCreditLineConsume: { _sum: { amount: toNumber(creditLine?.daily_consume) } },
            monthlyCreditLineConsume: { _sum: { amount: toNumber(creditLine?.monthly_consume) } },
            totalCreditLineConsume: { _sum: { amount: toNumber(creditLine?.total_consume) } },
            creditLineOutstanding,
            freeCreditConsumeTop10Users: buildTop10(freeTop10, "total", "total_free_amount"),
            noFreeCreditConsumeTop10Users: buildTop10(paidTop10, "total", "total_paid_amount"),
            dailyFreeCreditConsumeTop10Users: buildTop10(dailyFreeTop10, "daily", "daily_free_amount"),
            dailyNoFreeCreditConsumeTop10Users: buildTop10(dailyPaidTop10, "daily", "daily_paid_amount"),
            dailyFreeCreditConsumeUserCount: toNumber(consumeUsers?.daily_free_users),
            monthlyFreeCreditConsumeUserCount: toNumber(consumeUsers?.monthly_free_users),
            totalFreeCreditConsumeUserCount: toNumber(consumeUsers?.total_free_users),
            dailyNoFreeCreditConsumeUserCount: toNumber(consumeUsers?.daily_paid_users),
            monthlyNoFreeCreditConsumeUserCount: toNumber(consumeUsers?.monthly_paid_users),
            totalNoFreeCreditConsumeUserCount: toNumber(consumeUsers?.total_paid_users),
            dailyFirstTimeConsumeUserCount: toNumber(firstTime?.daily_first_time),
            monthlyFirstTimeConsumeUserCount: toNumber(firstTime?.monthly_first_time),
            totalFirstTimeConsumeUserCount: toNumber(firstTime?.total_first_time),
            dailyVideoDuration: toNumber(widgetAssets?.daily_video_seconds),
            monthlyVideoDuration: toNumber(widgetAssets?.monthly_video_seconds),
            totalVideoDuration: toNumber(widgetAssets?.total_video_seconds),
            dailyImageCount: toNumber(widgetAssets?.daily_image_count),
            monthlyImageCount: toNumber(widgetAssets?.monthly_image_count),
            totalImageCount: toNumber(widgetAssets?.total_image_count),
        }
    }

    //@Cron(CronExpression.EVERY_HOUR)
    @Cron(CronExpression.EVERY_DAY_AT_1AM)
    async generateCreditStatictics() {
        this.logger.log("start generateCreditStatictics")
        if (process.env.TASK_SLOT != "1") return
        if (process.env.ENV !== "product") {
            this.logger.log("Skipping credit statistics email generation in non-production environment")
            return
        }

        const widgetTagsEnv = process.env.CREDIT_REPORT_WIDGETS
        const sendEmailListEnv = process.env.CREDIT_REPORT_SENDTO

        if (!widgetTagsEnv || widgetTagsEnv.trim() === "") {
            this.logger.log("No widget tags to generate credit statistics")
            return
        }

        if (!sendEmailListEnv || sendEmailListEnv.trim() === "") {
            this.logger.log("No email list to send credit statistics")
            return
        }

        const widgetTags = widgetTagsEnv
            .split(",")
            .map((tag) => tag.trim())
            .filter((tag) => tag.length > 0)
        const sendEmailList = sendEmailListEnv
            .split(",")
            .map((email) => email.trim())
            .filter((email) => email.length > 0)

        if (widgetTags.length === 0) {
            this.logger.log("No widget tags to generate credit statistics")
            return
        }

        if (sendEmailList.length === 0) {
            this.logger.log("No email list to send credit statistics")
            return
        }

        for (const widgetTag of widgetTags) {
            try {
                const result = await this.getCreditStatictics(widgetTag)
                const templateContext = this.formatCreditStatsForTemplate(widgetTag, result)

                // Send emails to all recipients
                const emailPromises = sendEmailList.map(async (email) => {
                    try {
                        await this.notificationService.sendNotification(
                            `💳 Daily Credit Statistics Report - ${widgetTag} - ${templateContext.reportDate}`,
                            email,
                            "credit_report",
                            templateContext,
                            "mail.giggle.pro",
                            "Giggle.Pro <app-noreply@giggle.pro>",
                        )
                        this.logger.log(`Credit report for ${widgetTag} sent successfully to ${email}`)
                    } catch (error) {
                        this.logger.error(`Failed to send credit report for ${widgetTag} to ${email}:`, error)
                    }
                })

                await Promise.allSettled(emailPromises)
                this.logger.log(
                    `Credit statistics email for ${widgetTag} process completed. Sent to ${sendEmailList.length} recipients.`,
                )
            } catch (error) {
                this.logger.error(`Failed to generate/send credit statistics for ${widgetTag}:`, error)
            }
        }
    }

    /**
     * Formats credit statistics data for email template
     */
    private formatCreditStatsForTemplate(widgetTag: string, data: any) {
        const currentDate = new Date()

        // Consolidate issue types into 3 categories: Direct Issue, Invite Rewards, Others
        const consolidatedIssues = {
            direct_issue: { daily: 0, monthly: 0, total: 0 },
            invite_rewards: { daily: 0, monthly: 0, total: 0 },
            others: { daily: 0, monthly: 0, total: 0 },
        }

        // Helper function to categorize issue type
        const categorizeIssueType = (type: string): "direct_issue" | "invite_rewards" | "others" => {
            if (type === "widget_direct_issue") return "direct_issue"
            if (type === "invite_rewards") return "invite_rewards"
            return "others"
        }

        // Process daily free issues
        for (const item of data.dailyFreeIssue || []) {
            const category = categorizeIssueType(item.issue_type || "unknown")
            consolidatedIssues[category].daily += Number(item._sum?.amount || 0)
        }

        // Process monthly free issues
        for (const item of data.monthlyFreeIssue || []) {
            const category = categorizeIssueType(item.issue_type || "unknown")
            consolidatedIssues[category].monthly += Number(item._sum?.amount || 0)
        }

        // Process total free issues
        for (const item of data.totalFreeIssue || []) {
            const category = categorizeIssueType(item.issue_type || "unknown")
            consolidatedIssues[category].total += Number(item._sum?.amount || 0)
        }

        // Convert to array for template (only include categories with data)
        const freeIssueData = [
            {
                issue_type: "直接发放",
                daily_amount: consolidatedIssues.direct_issue.daily,
                monthly_amount: consolidatedIssues.direct_issue.monthly,
                total_amount: consolidatedIssues.direct_issue.total,
            },
            {
                issue_type: "邀请奖励",
                daily_amount: consolidatedIssues.invite_rewards.daily,
                monthly_amount: consolidatedIssues.invite_rewards.monthly,
                total_amount: consolidatedIssues.invite_rewards.total,
            },
            {
                issue_type: "其他",
                daily_amount: consolidatedIssues.others.daily,
                monthly_amount: consolidatedIssues.others.monthly,
                total_amount: consolidatedIssues.others.total,
            },
        ].filter((item) => item.daily_amount > 0 || item.monthly_amount > 0 || item.total_amount > 0)

        // Format top 10 users data (with consumption breakdown, video duration, image count)
        // Consume amounts are stored as negative, multiply by -1 to display as positive
        const formatTop10Users = (users: any[]) =>
            users.map((user: any, index: number) => ({
                rank: index + 1,
                user_email: user.user_email || "unknown",
                total_amount: Number(user.total_amount ?? 0) * -1,
                free_amount: Number(user.free_amount ?? 0) * -1,
                paid_amount: Number(user.paid_amount ?? 0) * -1,
                video_duration_minutes: Math.round((Number(user.video_duration ?? 0) / 60) * 10) / 10,
                image_count: Number(user.image_count ?? 0),
            }))

        // Stored negative, displayed positive, same as every other consumption figure
        // in this report.
        const asPositive = (value: any) => Number(value?._sum?.amount || 0) * -1

        const creditLineOutstanding = Number(data.creditLineOutstanding || 0)
        const totalCreditLineConsume = asPositive(data.totalCreditLineConsume)
        const totalCreditLineRepay = asPositive(data.totalCreditLineRepay)
        // A widget that has never granted a credit line gets the report it got before
        // this section existed, rather than a block of zeroes.
        const hasCreditLine = creditLineOutstanding !== 0 || totalCreditLineConsume !== 0 || totalCreditLineRepay !== 0

        const freeCreditTop10Users = formatTop10Users(data.freeCreditConsumeTop10Users || [])
        const noFreeCreditTop10Users = formatTop10Users(data.noFreeCreditConsumeTop10Users || [])
        const dailyFreeCreditTop10Users = formatTop10Users(data.dailyFreeCreditConsumeTop10Users || [])
        const dailyNoFreeCreditTop10Users = formatTop10Users(data.dailyNoFreeCreditConsumeTop10Users || [])

        return {
            widgetTag,
            reportDate: currentDate.toLocaleDateString("en-US", {
                year: "numeric",
                month: "long",
                day: "numeric",
                timeZone: "UTC",
            }),
            period: `${currentDate.getFullYear()}-${String(currentDate.getMonth() + 1).padStart(2, "0")}`,

            // Top-up data
            dailyTopUp: Number(data.dailyTopUp?._sum?.amount || 0),
            monthlyTopUp: Number(data.monthlyTopUp?._sum?.amount || 0),
            totalTopUp: Number(data.totalTopUp?._sum?.amount || 0),

            // Free credit consumption (negative = consumed, positive = refunded more than consumed)
            dailyFreeCreditConsume: Number(data.dailyFreeCreditConsume?._sum?.amount || 0) * -1,
            monthlyFreeCreditConsume: Number(data.monthlyFreeCreditConsume?._sum?.amount || 0) * -1,
            totalFreeCreditConsume: Number(data.totalFreeCreditConsume?._sum?.amount || 0) * -1,

            // Paid credit consumption (negative = consumed, positive = refunded more than consumed)
            dailyNoFreeCreditConsume: Number(data.dailyNoFreeCreditConsume?._sum?.amount || 0) * -1,
            monthlyNoFreeCreditConsume: Number(data.monthlyNoFreeCreditConsume?._sum?.amount || 0) * -1,
            totalNoFreeCreditConsume: Number(data.totalNoFreeCreditConsume?._sum?.amount || 0) * -1,

            // Credit line. The repay figures are already inside the paid consumption
            // numbers above; they are broken out here so the reader can see how much of
            // the paid bucket arrived as repayment rather than as spending.
            hasCreditLine,
            creditLineOutstanding,
            dailyCreditLineConsume: asPositive(data.dailyCreditLineConsume),
            monthlyCreditLineConsume: asPositive(data.monthlyCreditLineConsume),
            totalCreditLineConsume,
            dailyCreditLineRepay: asPositive(data.dailyCreditLineRepay),
            monthlyCreditLineRepay: asPositive(data.monthlyCreditLineRepay),
            totalCreditLineRepay,

            // Free issue data by type
            freeIssueData,

            // Top 10 users (all-time)
            freeCreditTop10Users: freeCreditTop10Users.length > 0 ? freeCreditTop10Users : null,
            noFreeCreditTop10Users: noFreeCreditTop10Users.length > 0 ? noFreeCreditTop10Users : null,

            // Top 10 users (daily)
            dailyFreeCreditTop10Users: dailyFreeCreditTop10Users.length > 0 ? dailyFreeCreditTop10Users : null,
            dailyNoFreeCreditTop10Users: dailyNoFreeCreditTop10Users.length > 0 ? dailyNoFreeCreditTop10Users : null,

            // 免费积分消耗人数
            dailyFreeCreditConsumeUserCount: data.dailyFreeCreditConsumeUserCount,
            monthlyFreeCreditConsumeUserCount: data.monthlyFreeCreditConsumeUserCount,
            totalFreeCreditConsumeUserCount: data.totalFreeCreditConsumeUserCount,

            // 付费积分消耗人数
            dailyNoFreeCreditConsumeUserCount: data.dailyNoFreeCreditConsumeUserCount,
            monthlyNoFreeCreditConsumeUserCount: data.monthlyNoFreeCreditConsumeUserCount,
            totalNoFreeCreditConsumeUserCount: data.totalNoFreeCreditConsumeUserCount,

            // 首次消耗人数
            dailyFirstTimeConsumeUserCount: data.dailyFirstTimeConsumeUserCount,
            monthlyFirstTimeConsumeUserCount: data.monthlyFirstTimeConsumeUserCount,
            totalFirstTimeConsumeUserCount: data.totalFirstTimeConsumeUserCount,

            // 生成视频分钟数 (convert seconds to minutes, round to 1 decimal)
            dailyVideoDurationMinutes: Math.round((data.dailyVideoDuration / 60) * 10) / 10,
            monthlyVideoDurationMinutes: Math.round((data.monthlyVideoDuration / 60) * 10) / 10,
            totalVideoDurationMinutes: Math.round((data.totalVideoDuration / 60) * 10) / 10,

            // 生成图片数
            dailyImageCount: data.dailyImageCount,
            monthlyImageCount: data.monthlyImageCount,
            totalImageCount: data.totalImageCount,
        }
    }

    //expire free credit everyday
    @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
    //@Cron(CronExpression.EVERY_MINUTE) //test
    /**
     * Takes back what is left of one free credit issue now, rather than at its
     * expire date. The same deduction the midnight sweep makes, and the issue is
     * dated today so a later refund of an order that spent it does not put the
     * credit back.
     *
     * Only the whole remainder. A widget may only take back what it issued; an
     * admin may take back any issue.
     */
    async expireFreeCreditIssue(
        id: number,
        body: ExpireFreeCreditIssueDto,
        caller: UserJwtExtractDto,
        options: { widgetTag?: string } = {},
    ): Promise<ExpireFreeCreditIssueResponseDto> {
        const reason = body.reason?.trim()
        if (!reason) {
            throw new BadRequestException("A reason is required")
        }
        const found = await this.prisma.free_credit_issues.findUnique({ where: { id } })
        if (!found) {
            throw new NotFoundException("Free credit issue not found")
        }
        if (options.widgetTag !== undefined && found.widget_tag !== options.widgetTag) {
            throw new ForbiddenException("This free credit was not issued by your widget")
        }

        return this.prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM users WHERE username_in_be = ${found.user} FOR UPDATE`
            // Re-read under the lock: an order paid, a refund or the midnight sweep
            // may have moved the balance since the read above.
            const issue = await tx.free_credit_issues.findUniqueOrThrow({ where: { id } })
            const amount = toNumber(issue.balance_precise)
            if (amount <= 0) {
                throw new BadRequestException("Nothing is left on this free credit issue")
            }

            // A second back: a DATETIME(0) column rounds fractional seconds, so
            // `now` could be stored up to half a second ahead, and a refund in that
            // window would still see the issue as live and put the credit back.
            const statement = await this.expireFreeCreditIssueRow(tx, issue, new Date(Date.now() - 1000))

            await tx.admin_logs.create({
                data: {
                    action: "expire_free_credit_issue",
                    user: caller.usernameShorted,
                    data: {
                        reason,
                        issue_id: issue.id,
                        user: issue.user,
                        widget_tag: options.widgetTag ?? null,
                        amount,
                        statement_id: statement.id,
                    },
                },
            })

            return { issue_id: issue.id, expired_amount: amount, statement_id: statement.id }
        })
    }

    /**
     * Deducts what is left on `issue` from its user's balance and zeroes it, with
     * an `expire_free_credit` statement. Callers hold the user lock and pass the
     * row as re-read under it. `expireAt` also moves the issue's expire date, for
     * an issue taken back before its time.
     */
    private async expireFreeCreditIssueRow(
        tx: Prisma.TransactionClient,
        issue: { id: number; user: string | null; balance_precise: Numeric },
        expireAt?: Date,
    ) {
        const amount = toNumber(issue.balance_precise)
        const userBalanceUpdated = await this.adjustUserBalance(tx, issue.user, -amount)

        const statement = await tx.credit_statements.create({
            data: {
                user: issue.user,
                amount: legacyInt(amount * -1),
                amount_precise: amount * -1,
                balance: userBalanceUpdated.current_credit_balance,
                balance_precise: userBalanceUpdated.current_credit_balance_precise,
                is_free_credit: true,
                type: credit_statement_type.expire_free_credit,
                free_credit_issue_id: issue.id,
            },
        })

        await tx.free_credit_issues.update({
            where: { id: issue.id },
            data: { balance: 0, balance_precise: 0, ...(expireAt ? { expire_date: expireAt } : {}) },
        })

        return statement
    }

    async expireFreeCredit() {
        if (process.env.TASK_SLOT != "1") {
            return
        }
        this.logger.log("start expireFreeCredit")
        const freeCredits = await this.prisma.free_credit_issues.findMany({
            where: {
                expire_date: { lt: new Date() },
                balance_precise: { gt: 0 },
            },
        })
        if (freeCredits.length === 0) {
            this.logger.log("No free credits to expire")
            return
        }
        this.logger.log(`Found ${freeCredits.length} free credits to expire`)
        for (const freeCredit of freeCredits) {
            try {
                await this.prisma.$transaction(async (tx) => {
                    await tx.$queryRaw`SELECT id FROM users WHERE username_in_be = ${freeCredit.user} FOR UPDATE`
                    // Re-read under the lock: the row may have been taken back by
                    // `expireFreeCreditIssue` since the scan, and deducting the
                    // balance the scan saw would take it off the account twice.
                    const current = await tx.free_credit_issues.findUniqueOrThrow({ where: { id: freeCredit.id } })
                    if (toNumber(current.balance_precise) <= 0) {
                        return
                    }
                    await this.expireFreeCreditIssueRow(tx, current)
                })
            } catch (error) {
                this.logger.error(`Error expire free credit: ${error}`)
                continue
            }
        }
        this.logger.log(`Expired ${freeCredits.length} free credits`)
    }
}
