import {
    BadRequestException,
    Injectable,
    RawBodyRequest,
    Logger,
    NotFoundException,
    InternalServerErrorException,
    ForbiddenException,
    Inject,
    forwardRef,
} from "@nestjs/common"
import {
    BindRewardPoolDto,
    EstimatedRewardsDto,
    IpHolderRevenueReallocationDto,
    OrderCallbackDto,
    OrderCostsAllocationDto,
    OrderCostType,
    OrderDetailDto,
    OrderListDto,
    OrderListQueryDto,
    OrderRefundedDetailDto,
    OrderRewardsDto,
    OrderStatus,
    PaymentMethod,
    PayWithCreditRequestDto,
    PayWithStripeRequestDto,
    PayWithStripeResponseDto,
    PayWithWalletRequestDto,
    PreviewOrderDto,
    RefundOrderDto,
    ReleaseRewardsDto,
    ResendCallbackRequestDto,
    UnbindRewardPoolDto,
    UpdateRewardsDto,
} from "./order.dto"
import { PrismaService } from "src/common/prisma.service"
import { legacyInt, roundCredits, toNumber } from "src/payment/money"
import { CreateOrderDto } from "./order.dto"
import { v4 as uuidv4 } from "uuid"
import { orders, Prisma, user_rewards, users } from "@prisma/client"
import { UserInfoDTO, UserJwtExtractDto } from "src/user/user.controller"
import { UserService } from "src/user/user.service"
import { Cron } from "@nestjs/schedule"
import { CronExpression } from "@nestjs/schedule"
import { GiggleService } from "src/web3/giggle/giggle.service"
import { ConfirmStatus } from "src/web3/giggle/giggle.dto"
import Stripe from "stripe"
import { InjectStripe } from "nestjs-stripe"
import { Request } from "express"
import { HttpService } from "@nestjs/axios"
import { lastValueFrom } from "rxjs"
import { LinkService } from "src/open-app/link/link.service"
import { RewardsPoolService } from "../rewards-pool/rewards-pool.service"
import {
    DeveloperSpecifiedRewardSnapshotDto,
    LimitOffer,
    PoolResponseDto,
    RewardAllocateRatio,
    RewardAllocateRoles,
    RewardAllocateType,
    RewardSnapshotDto,
} from "../rewards-pool/rewards-pool.dto"
import { Decimal } from "@prisma/client/runtime/library"
import { JwtService } from "@nestjs/jwt"
import { CreditService } from "../credit/credit.service"
import { CreditLineService } from "../credit-line/credit-line.service"
import { Credit2cService } from "../credit-2c/credit-2c.service"

interface CreateOrderOptions {
    related_to_reward_pool?: boolean
    is_credit_top_up?: boolean
}

@Injectable()
export class OrderService {
    public readonly logger = new Logger(OrderService.name)
    public static readonly stripeChannelName = process.env.STRIPE_PAYMENT_CHANNEL || "ipos"

    public static readonly defaultPaymentMethod = [
        //PaymentMethod.STRIPE,
        PaymentMethod.WALLET,
        //PaymentMethod.WECHAT,
        PaymentMethod.CREDIT,
        PaymentMethod.CREDIT2C,
        PaymentMethod.CUSTOMIZED,
        // An order that names no payment method inherits this whole list, so
        // every such order becomes credit line payable. That is deliberate and
        // bounded: paying still requires a limit granted by this widget to this
        // user, and `payCreditLineOrder` refuses reward-bearing, buyback and
        // top-up orders outright. Leaving it out instead would mean a widget
        // that asks for `credit-line` gets it silently dropped here and an
        // "unsupported" error at payment time.
        PaymentMethod.CREDIT_LINE,
    ]

    constructor(
        private readonly prisma: PrismaService,

        @Inject(forwardRef(() => UserService))
        private readonly userService: UserService,

        @Inject(forwardRef(() => GiggleService))
        private readonly giggleService: GiggleService,
        private readonly httpService: HttpService,

        @Inject(forwardRef(() => LinkService))
        private readonly linkService: LinkService,

        @Inject(forwardRef(() => RewardsPoolService))
        private readonly rewardsPoolService: RewardsPoolService,

        private readonly jwtService: JwtService,
        @InjectStripe() private readonly stripe: Stripe,

        @Inject(forwardRef(() => CreditService))
        private readonly creditService: CreditService,

        @Inject(forwardRef(() => Credit2cService))
        private readonly credit2cService: Credit2cService,

        @Inject(forwardRef(() => CreditLineService))
        private readonly creditLineService: CreditLineService,
    ) {}

    async createOrder(
        order: CreateOrderDto,
        requester: UserJwtExtractDto,
        options: CreateOrderOptions = {
            related_to_reward_pool: true,
            is_credit_top_up: false,
        },
    ): Promise<OrderDetailDto> {
        const allowPaidCredit = order.allow_paid_credit ?? true
        if (!allowPaidCredit && order.allow_free_credit === false) {
            throw new BadRequestException("allow_paid_credit and allow_free_credit cannot both be false")
        }
        let userProfile: UserInfoDTO = null
        let appId = ""
        let widgetTag = ""
        let relatedRewardId = null
        let rewardsModelSnapshot = null
        let orderId = uuidv4()

        const isDeveloperRequester = requester.developer_info ? true : false

        if (order.order_id) {
            const existingOrder = await this.prisma.orders.findUnique({
                where: {
                    order_id: order.order_id,
                },
            })
            if (existingOrder) {
                throw new BadRequestException("Order already exists")
            }
            orderId = order.order_id
        }

        if (isDeveloperRequester) {
            if (!order.user_jwt) {
                throw new BadRequestException("user_jwt is required when requester is developer")
            }

            const user = await this.jwtService.verifyAsync(order.user_jwt, {
                secret: process.env.SESSION_SECRET,
            })
            if (!user) {
                throw new BadRequestException("Invalid user jwt")
            }

            userProfile = await this.userService.getProfile(user)
            //check if widget tag not valid
            appId = userProfile.widget_info?.app_id
            widgetTag = userProfile.widget_info?.widget_tag

            //in product environment, we need check if widget tag is valid
            if (widgetTag !== requester.developer_info.tag && process.env.ENV === "product") {
                throw new BadRequestException("Widget tag is not valid in user jwt")
            }
        } else {
            if (order.buyback_after_paid) {
                throw new BadRequestException("buyback_after_paid is not allowed for non-developer requester")
            }

            if (order.rewards_model) {
                throw new BadRequestException("rewards_model is not allowed for non-developer requester")
            }

            userProfile = await this.userService.getProfile(requester)
            appId = userProfile.widget_info?.app_id
            widgetTag = userProfile.widget_info?.widget_tag
        }

        //check app id
        if (!appId) {
            throw new BadRequestException("App id is required")
        }

        const app = await this.prisma.apps.findUnique({
            where: { app_id: appId },
        })
        if (!app) {
            throw new BadRequestException("App not found")
        }

        const appBindIp = await this.prisma.app_bind_ips.findFirst({
            where: {
                app_id: appId,
            },
        })

        if (!appBindIp) {
            throw new BadRequestException("App bind ip not found")
        }

        if (options.related_to_reward_pool) {
            //if relate reward pool is true, we need relate the reward pool to the order
            if (order.reward_token) {
                const pool = await this.rewardsPoolService.getPools({
                    token: order.reward_token,
                    page: "1",
                    page_size: "1",
                })
                if (!pool || pool.pools.length === 0) {
                    throw new BadRequestException("Rewards token not found")
                }

                const tokenIp = await this.prisma.ip_library.findFirst({
                    where: {
                        token_mint: order.reward_token,
                    },
                })

                if (!tokenIp) {
                    throw new BadRequestException("Can not find ip info for this rewards token")
                }

                const IpRelations = await this.prisma.ip_library_child.findFirst({
                    where: {
                        ip_id: tokenIp.id,
                    },
                })

                if (tokenIp.id !== appBindIp.ip_id && IpRelations?.parent_ip !== appBindIp.ip_id) {
                    throw new ForbiddenException("This ip is not allowed to be use in current app")
                }

                relatedRewardId = pool.pools[0].id

                //process rewards_model
                if (isDeveloperRequester && order.rewards_model) {
                    rewardsModelSnapshot = await this.processDeveloperSpecifiedRewardSnapshot(
                        widgetTag,
                        order.rewards_model,
                        pool.pools[0],
                    )
                } else {
                    rewardsModelSnapshot = await this.rewardsPoolService.getRewardSnapshot(pool.pools[0].token)
                }
            } else {
                const rewardPool = await this.rewardsPoolService.getPools({
                    app_id: appId,
                    page: "1",
                    page_size: "1",
                })
                if (rewardPool && rewardPool.pools.length > 0) {
                    relatedRewardId = rewardPool?.pools?.[0]?.id
                    if (isDeveloperRequester && order.rewards_model) {
                        rewardsModelSnapshot = await this.processDeveloperSpecifiedRewardSnapshot(
                            widgetTag,
                            order.rewards_model,
                            rewardPool?.pools?.[0],
                        )
                    } else {
                        rewardsModelSnapshot = await this.rewardsPoolService.getRewardSnapshot(
                            rewardPool?.pools?.[0]?.token,
                        )
                    }
                }
            }
        }

        //process costs allocation
        const costsAllocation = order.costs_allocation || []
        let costSum = new Decimal(0)
        for (const cost of costsAllocation) {
            if (!isDeveloperRequester) {
                throw new ForbiddenException("You have no permission to provide costs allocation")
            }
            if (!widgetTag) {
                throw new BadRequestException("Widget tag is required when costs allocation is provided.")
            }
            costSum = costSum.plus(new Decimal(cost.amount))
        }

        const orderAmount = new Decimal(order.amount)
        if (costSum.gt(orderAmount.minus(orderAmount.mul(new Decimal(10)).div(100)))) {
            //ensure platform has enough usdc revenue
            throw new BadRequestException(
                "The total cost of the order is greater than or equal to the 90% of the amount of the order, please check the costs allocation",
            )
        }

        //process ip-holder revenue re-allocation
        const ipHolderRevenueReallocation = order.ip_holder_revenue_reallocation || []
        if (ipHolderRevenueReallocation.length > 0 && !isDeveloperRequester) {
            throw new ForbiddenException("You have no permission to provide ip holder revenue re-allocation")
        }

        let ipHolderRevenueReallocationPercent = new Decimal(0)
        for (const reallocation of ipHolderRevenueReallocation) {
            ipHolderRevenueReallocationPercent = ipHolderRevenueReallocationPercent.plus(
                new Decimal(reallocation.percent),
            )
        }

        if (ipHolderRevenueReallocationPercent.gt(100)) {
            throw new BadRequestException(
                "The total percent of the ip holder revenue re-allocation is greater than 100%",
            )
        }

        const sourceLink = await this.linkService.getLinkByDeviceId(userProfile.device_id)

        //check if order amount is valid
        let paymentMethod = OrderService.defaultPaymentMethod

        if (order.allowed_payment_methods && order.allowed_payment_methods.length > 0) {
            paymentMethod = order.allowed_payment_methods.filter((method) =>
                OrderService.defaultPaymentMethod.includes(method),
            )
            if (paymentMethod.length === 0) {
                throw new BadRequestException("Unsupported payment method")
            }
        }

        if (!allowPaidCredit) {
            if (!paymentMethod.includes(PaymentMethod.CREDIT)) {
                throw new BadRequestException("allow_paid_credit: false requires credit to be an allowed payment method")
            }
            paymentMethod = [PaymentMethod.CREDIT]
        }

        //allow stripe payment if widget tag is in ALLOW_STRIPE_PAYMENT_WIDGETS and order is top up credit
        const allowStripePaymentWidgets = process.env.ALLOW_STRIPE_PAYMENT_WIDGETS?.split(",") || []
        if (allowPaidCredit && allowStripePaymentWidgets.includes(widgetTag) && options.is_credit_top_up) {
            paymentMethod.push(PaymentMethod.STRIPE)
        }

        //filter duplicate payment methods
        paymentMethod = paymentMethod.filter((method, index, self) => self.indexOf(method) === index)

        //if (order.amount < 100) {
        //    paymentMethod = paymentMethod.filter((method) => method !== PaymentMethod.STRIPE)
        //}

        const priorityFreeCreditIssueIds = await this.validatePriorityFreeCreditIssueIds(
            order,
            userProfile.usernameShorted,
        )

        const record = await this.prisma.orders.create({
            data: {
                order_id: orderId,
                owner: userProfile.usernameShorted,
                ip_id: appBindIp.ip_id,
                widget_tag: widgetTag,
                app_id: appId,
                amount: legacyInt(order.amount),
                amount_precise: order.amount,
                item: order.item || widgetTag,
                description: order.description,
                metadata: order?.metadata || {},
                buyback_after_paid: order?.buyback_after_paid,
                related_reward_id: relatedRewardId,
                rewards_model_snapshot: rewardsModelSnapshot as any,
                costs_allocation: costsAllocation as any,
                ip_holder_revenue_reallocation: ipHolderRevenueReallocation as any,
                release_rewards_after_paid: order?.release_rewards_after_paid,
                current_status: OrderStatus.PENDING,
                supported_payment_method: paymentMethod,
                redirect_url: order.redirect_url,
                callback_url: order.callback_url,
                expire_time: new Date(Date.now() + 1000 * 60 * 15), //order will cancel after 15 minutes
                from_source_link: sourceLink,
                is_credit_top_up: options.is_credit_top_up,
                sales_agent: await this.getSalesAgent(userProfile.usernameShorted),
                allow_free_credit: allowPaidCredit ? order.allow_free_credit : true,
                allow_paid_credit: allowPaidCredit,
                ...(priorityFreeCreditIssueIds.length > 0
                    ? { priority_free_credit_issue_ids: priorityFreeCreditIssueIds }
                    : {}),
            },
        })
        return await this.mapOrderDetail(record)
    }

    /**
     * The order's `priority_free_credit_issue_ids`, de-duplicated with the first
     * occurrence kept, or empty when none were sent.
     *
     * Refused when the order does not allow free credit at all, and when any id
     * is not a free credit issue of `owner`. Whether an issue is spent or expired
     * is not checked here: that can change before the order is paid, so payment
     * skips such issues instead.
     */
    private async validatePriorityFreeCreditIssueIds(order: CreateOrderDto, owner: string): Promise<number[]> {
        const ids = [...new Set(order.priority_free_credit_issue_ids ?? [])]
        if (ids.length === 0) {
            return []
        }
        if (order.allow_free_credit === false) {
            throw new BadRequestException(
                "priority_free_credit_issue_ids cannot be used together with allow_free_credit: false",
            )
        }
        const owned = await this.prisma.free_credit_issues.count({
            where: { id: { in: ids }, user: owner },
        })
        if (owned !== ids.length) {
            throw new BadRequestException("priority_free_credit_issue_ids contains an issue that is not this user's")
        }
        return ids
    }

    async updateRewards(dto: UpdateRewardsDto): Promise<OrderDetailDto> {
        const order = await this.prisma.orders.findUnique({
            where: {
                order_id: dto.order_id,
            },
        })
        if (!order) {
            throw new BadRequestException("Order not found")
        }
        if (order.current_status === OrderStatus.REWARDS_RELEASED) {
            throw new BadRequestException("Order rewards already released")
        }

        if (order.current_status === OrderStatus.REFUNDED) {
            throw new BadRequestException("Order is refunded")
        }

        if (order.current_status === OrderStatus.CANCELLED) {
            throw new BadRequestException("Order is cancelled")
        }

        if (!order.widget_tag) {
            throw new BadRequestException("Widget tag is required to update rewards")
        }

        //if relate reward pool is true, we need relate the reward pool to the order
        let relatedRewardId = order.related_reward_id
        let rewardsModelSnapshot = order.rewards_model_snapshot as unknown as RewardSnapshotDto

        if (dto.reward_token) {
            const pool = await this.rewardsPoolService.getPools({
                token: dto.reward_token,
                page: "1",
                page_size: "1",
            })
            if (!pool || pool.pools.length === 0) {
                throw new BadRequestException("Rewards token not found")
            }

            const tokenIp = await this.prisma.ip_library.findFirst({
                where: {
                    token_mint: dto.reward_token,
                },
            })

            if (!tokenIp) {
                throw new BadRequestException("Can not find ip info for this rewards token")
            }

            const IpRelations = await this.prisma.ip_library_child.findFirst({
                where: {
                    ip_id: tokenIp.id,
                },
            })

            if (tokenIp.id !== order.ip_id && IpRelations?.parent_ip !== order.ip_id) {
                throw new ForbiddenException("This ip is not allowed to be use in current app")
            }

            relatedRewardId = pool.pools[0].id

            rewardsModelSnapshot = await this.processDeveloperSpecifiedRewardSnapshot(
                order.widget_tag,
                dto.rewards_model,
                pool.pools[0],
            )
        } else {
            const rewardPool = await this.rewardsPoolService.getPools({
                app_id: order.app_id,
                page: "1",
                page_size: "1",
            })
            if (rewardPool && rewardPool.pools.length > 0 && dto.rewards_model) {
                relatedRewardId = rewardPool?.pools?.[0]?.id
                rewardsModelSnapshot = await this.processDeveloperSpecifiedRewardSnapshot(
                    order.widget_tag,
                    dto.rewards_model,
                    rewardPool?.pools?.[0],
                )
            }
        }

        //process costs allocation
        let costsAllocation = order.costs_allocation as unknown as OrderCostsAllocationDto[]
        if (dto.costs_allocation) {
            costsAllocation = dto.costs_allocation
            let costSum = new Decimal(0)
            for (const cost of costsAllocation) {
                costSum = costSum.plus(new Decimal(cost.amount))
            }

            const orderAmount = new Decimal(order.amount)
            if (costSum.gt(orderAmount.minus(orderAmount.mul(new Decimal(10)).div(100)))) {
                //ensure platform has enough usdc revenue
                throw new BadRequestException(
                    "The total cost of the order is greater than or equal to the 90% of the amount of the order, please check the costs allocation",
                )
            }
        }

        //process ip-holder revenue re-allocation
        let ipHolderRevenueReallocation =
            order.ip_holder_revenue_reallocation as unknown as IpHolderRevenueReallocationDto[]
        if (dto.ip_holder_revenue_reallocation) {
            ipHolderRevenueReallocation = dto.ip_holder_revenue_reallocation
            let ipHolderRevenueReallocationPercent = new Decimal(0)
            for (const reallocation of ipHolderRevenueReallocation) {
                ipHolderRevenueReallocationPercent = ipHolderRevenueReallocationPercent.plus(
                    new Decimal(reallocation.percent),
                )
            }

            if (ipHolderRevenueReallocationPercent.gt(100)) {
                throw new BadRequestException(
                    "The total percent of the ip holder revenue re-allocation is greater than 100%",
                )
            }
        }

        //update
        const updatedOrder = await this.prisma.orders.update({
            where: {
                order_id: dto.order_id,
            },
            data: {
                related_reward_id: relatedRewardId,
                rewards_model_snapshot: rewardsModelSnapshot as any,
                costs_allocation: costsAllocation as any,
                ip_holder_revenue_reallocation: ipHolderRevenueReallocation as any,
            },
        })

        return await this.mapOrderDetail(updatedOrder)
    }

    async processDeveloperSpecifiedRewardSnapshot(
        widgetTag: string,
        rewardsModel: DeveloperSpecifiedRewardSnapshotDto,
        pool: PoolResponseDto,
    ): Promise<RewardSnapshotDto> {
        //validate rewards model
        let limitOffer: LimitOffer = null
        //validate revenue ratio
        let sumRatio = 0
        if (rewardsModel.revenue_ratio.length > 0) {
            for (const ratio of rewardsModel.revenue_ratio) {
                sumRatio += ratio.ratio
                if (ratio.allocate_type !== RewardAllocateType.USDC) {
                    throw new BadRequestException("Currently we only support USDC revenue ratio")
                }
            }
        }

        //if widget allow 100% allocation
        let allowedAllocationRatio = 90
        if (widgetTag) {
            const widget = await this.prisma.widgets.findUnique({
                where: {
                    tag: widgetTag,
                },
            })
            if (widget && (widget.request_permissions as any)?.can_get_platform_revenue) {
                allowedAllocationRatio = 100
            }
        }

        if (sumRatio > allowedAllocationRatio || sumRatio < 90) {
            throw new BadRequestException("Sum of revenue ratio must be between 90 and " + allowedAllocationRatio)
        }

        if (rewardsModel.released_token_ratio !== 100) {
            limitOffer = {
                external_ratio: rewardsModel.released_token_ratio,
                start_date: new Date(),
                end_date: new Date("9999-12-31"), // never end
            }
        }
        return {
            token: pool.token,
            ticker: pool.ticker,
            unit_price: pool.unit_price,
            revenue_ratio: rewardsModel.revenue_ratio,
            updated_at: new Date(),
            created_at: new Date(),
            snapshot_date: new Date(),
            limit_offer: limitOffer,
        }
    }

    async createOrderAndPayWithWallet(dto: CreateOrderDto, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        const order = await this.createOrder(dto, userInfo)
        //if requester is developer, we need extract user info from user_jwt
        if (userInfo.developer_info) {
            const user = await this.jwtService.verifyAsync(dto.user_jwt, {
                secret: process.env.SESSION_SECRET,
            })
            userInfo = await this.userService.getProfile(user as UserJwtExtractDto)
        }
        return await this.payWithWallet(order, userInfo)
    }

    async previewOrder(order: CreateOrderDto, requester: UserJwtExtractDto): Promise<PreviewOrderDto> {
        const tempOrder = await this.createOrder(order, requester)
        const orderId = tempOrder.order_id
        delete tempOrder.order_id
        delete tempOrder.order_url
        delete tempOrder.current_status
        //remove order
        await this._deleteOrder(orderId)
        return tempOrder
    }

    async createAndPayCreditOrder(dto: CreateOrderDto, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        const order = await this.createOrder(dto, userInfo)
        //need extract user info if requester is developer
        if (userInfo.developer_info) {
            const user = await this.jwtService.verifyAsync(dto.user_jwt, {
                secret: process.env.SESSION_SECRET,
            })
            userInfo = await this.userService.getProfile(user as UserJwtExtractDto)
        }
        return this.payCreditOrder(order, userInfo)
    }

    async payCreditOrder(order: PayWithCreditRequestDto, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        const userProfile = await this.userService.getProfile(userInfo)
        const orderId = order.order_id
        const {
            allow,
            message,
            order: orderRecord,
        } = await this.allowPayOrder(orderId, userProfile, PaymentMethod.CREDIT)
        if (!allow) {
            throw new BadRequestException(message)
        }

        await this.prisma.$transaction(async (tx) => {
            // Exact: the order is worth its precise amount, and the integer column is
            // its floor, so charging the integer would let the fraction go unpaid.
            const needCredits = toNumber(orderRecord.amount_precise)
            const { free_credit_consumed } = await this.creditService.consumeCredit(
                needCredits,
                orderRecord.order_id,
                userInfo,
                tx,
                orderRecord.allow_free_credit,
                priorityFreeCreditIssueIdsOf(orderRecord),
                orderRecord.allow_paid_credit,
            )
            // Roll back the debit if another request already paid or cancelled the order.
            const { count } = await tx.orders.updateMany({
                where: { id: orderRecord.id, current_status: OrderStatus.PENDING },
                data: {
                    current_status: OrderStatus.COMPLETED,
                    credit_paid_amount: legacyInt(needCredits),
                    credit_paid_amount_precise: needCredits,
                    paid_method: PaymentMethod.CREDIT,
                    paid_time: new Date(),
                    free_credit_paid: legacyInt(free_credit_consumed),
                    free_credit_paid_precise: free_credit_consumed,
                },
            })
            if (count === 0) {
                throw new BadRequestException("Order is not pending")
            }
        })

        await this.updateBindRewards(orderRecord) // we need update bind rewards price after paid

        if (orderRecord.release_rewards_after_paid) {
            await this.releaseRewards(orderRecord)
        }

        await this.processCallback(orderRecord.order_id, orderRecord.callback_url)
        const newOrder = await this.prisma.orders.findUnique({
            where: {
                order_id: orderRecord.order_id,
            },
        })
        return await this.mapOrderDetail(newOrder)
    }

    async createAndPayCreditLineOrder(dto: CreateOrderDto, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        const order = await this.createOrder(dto, userInfo)
        //need extract user info if requester is developer
        if (userInfo.developer_info) {
            const user = await this.jwtService.verifyAsync(dto.user_jwt, {
                secret: process.env.SESSION_SECRET,
            })
            userInfo = await this.userService.getProfile(user as UserJwtExtractDto)
        }
        return this.payCreditLineOrder(order, userInfo)
    }

    /**
     * Pays an order by borrowing against the credit line the order's widget
     * granted the order's owner.
     *
     * The account is located from the order (`owner` + `widget_tag`), never from
     * whoever is calling. Whether the request arrives with the user's own JWT, a
     * widget session token, or a widget paying on the user's behalf, the debt
     * lands on the same account — the caller's identity only decides whether they
     * may pay this order at all, which `allowPayOrder` already owns. An order
     * with no widget matches no credit line, so platform-side orders cannot be
     * borrowed against without needing a special case.
     *
     * Nothing here touches `users.current_credit_balance` or writes to
     * `credit_statements`: no real credit moved, and a "consume" row on the
     * credit statement would tell the user their balance had been spent.
     */
    async payCreditLineOrder(order: PayWithCreditRequestDto, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        const userProfile = await this.userService.getProfile(userInfo)
        const orderId = order.order_id
        const {
            allow,
            message,
            order: orderRecord,
        } = await this.allowPayOrder(orderId, userProfile, PaymentMethod.CREDIT_LINE)
        if (!allow) {
            throw new BadRequestException(message)
        }

        if (!orderRecord.widget_tag) {
            throw new BadRequestException("Order has no widget tag and can not be paid with a credit line")
        }

        // Refused at payment time rather than at order creation, because the
        // payment method is only chosen here: a widget can legitimately create a
        // reward-bearing order that also lists `credit-line` among its methods.
        this.assertOrderMayUseCreditLine(orderRecord)

        // Revoking the permission stops further borrowing at once, including on
        // limits granted while the widget still had it. Outside the transaction
        // below on purpose: the ability lookup reads the widget row through its
        // own client, so moving the call inside would not make it transactional.
        await this.creditLineService.assertWidgetMayLend(orderRecord.widget_tag)

        await this.prisma.$transaction(async (tx) => {
            // Two concurrent payments of the same pending order would each pass
            // the checks above and each charge the line. The order row is the
            // thing being spent twice, so it is the thing to lock, and locking it
            // before the credit line row keeps the order matching the refund path.
            await tx.$queryRaw`SELECT id FROM orders WHERE order_id = ${orderRecord.order_id} FOR UPDATE`
            const locked = await tx.orders.findUnique({ where: { order_id: orderRecord.order_id } })
            if (!locked || locked.current_status !== OrderStatus.PENDING) {
                throw new BadRequestException("Order is not pending")
            }

            // Rejects a missing, frozen or exhausted line. Deliberately all or
            // nothing: an order short of available credit fails rather than
            // falling back to part credit line and part balance.
            // Exact: the integer column is a floor, and a 0.25 credit order would charge nothing.
            await this.creditLineService.charge(
                tx,
                locked.owner,
                locked.widget_tag,
                toNumber(locked.amount_precise),
                locked.order_id,
            )

            await tx.orders.update({
                where: { id: locked.id },
                data: {
                    current_status: OrderStatus.COMPLETED,
                    // Both the guard above and the column must say `credit-line`.
                    // Everything that keeps borrowed orders out of revenue —
                    // reward release, the buyback cron, `view_ip_incomes` — reads
                    // this column, so a mismatch here silently undoes all of it.
                    paid_method: PaymentMethod.CREDIT_LINE,
                    paid_time: new Date(),
                    // `credit_paid_amount` and `free_credit_paid` stay at zero on
                    // purpose: no real credit was spent on this order.
                },
            })
        })

        // The only downstream step a credit line order gets. No `updateBindRewards`,
        // no `releaseRewards`: the money has not arrived, so nothing may be paid
        // out. The widget still needs to hear that the order is payable-complete
        // so it can deliver.
        await this.processCallback(orderRecord.order_id, orderRecord.callback_url)
        const newOrder = await this.prisma.orders.findUnique({
            where: {
                order_id: orderRecord.order_id,
            },
        })
        return await this.mapOrderDetail(newOrder)
    }

    /**
     * Order shapes that may not be borrowed against.
     *
     * The first three are the same rule from three angles: a credit line order
     * has no downstream, so an order that promises one must not be payable this
     * way. Letting it through would show the user a reward estimate at checkout
     * and then never pay it.
     *
     * A top-up is refused because borrowing to top up turns debt straight into
     * spendable balance, which the user would then be asked to repay the debt
     * with — a loop that moves nothing.
     */
    private assertOrderMayUseCreditLine(order: orders): void {
        if (order.related_reward_id) {
            throw new BadRequestException("Orders bound to a reward pool can not be paid with a credit line")
        }
        if (order.rewards_model_snapshot) {
            throw new BadRequestException("Orders that carry rewards can not be paid with a credit line")
        }
        if (order.buyback_after_paid) {
            throw new BadRequestException("Orders with buyback can not be paid with a credit line")
        }
        if (order.is_credit_top_up) {
            throw new BadRequestException("Credit top up orders can not be paid with a credit line")
        }
    }

    async refundOrder(dto: RefundOrderDto): Promise<OrderDetailDto> {
        const orderId = dto.order_id
        const orderRecord = await this.prisma.orders.findUnique({
            where: {
                order_id: orderId,
                //owner: userInfo.usernameShorted,
            },
        })

        if (!orderRecord) {
            throw new BadRequestException("Order not found")
        }

        if (orderRecord.is_credit_top_up) {
            throw new BadRequestException("Credit top up order can not be refunded")
        }

        if (
            orderRecord.current_status !== OrderStatus.COMPLETED &&
            orderRecord.current_status !== OrderStatus.PARTIAL_REFUNDED
        ) {
            throw new BadRequestException("This order can not be refunded")
        }

        const dateBefore10days = new Date(Date.now() - 1000 * 60 * 60 * 24 * 10)
        if (orderRecord.paid_time < dateBefore10days) {
            throw new BadRequestException("Order is no longer refundable after paid 10 days")
        }

        // Exact, not floored: this is a guard and the size of a full refund. Flooring
        // the headroom would refuse the last fraction of a legitimate refund, and
        // flooring the full-refund amount would leave that fraction stranded on the
        // order forever.
        const canRefundedAmount = roundCredits(
            toNumber(orderRecord.amount_precise) - toNumber(orderRecord.refunded_amount_precise),
        )
        let refundAmount = dto.refund_amount ? dto.refund_amount : canRefundedAmount
        if (refundAmount > canRefundedAmount) {
            throw new BadRequestException("Refund amount is greater than can refunded amount")
        }

        switch (orderRecord.paid_method) {
            case PaymentMethod.CREDIT:
                return await this._refundCreditOrder(orderRecord.order_id, refundAmount)
            case PaymentMethod.CREDIT_LINE:
                return await this._refundCreditLineOrder(orderRecord.order_id, refundAmount)
            case PaymentMethod.WALLET:
                return await this._refundWalletOrder(orderRecord)
            //todo: support more payment methods
            default:
                throw new BadRequestException("Currently we only support refund with credit")
        }
    }

    private async _refundWalletOrder(order: orders): Promise<OrderDetailDto> {
        const walletPaidDetail = order.wallet_paid_detail as any
        const paidSn = walletPaidDetail?.paid_detail?.sn
        if (!paidSn) {
            throw new BadRequestException("Order is not paid with wallet or paid callback is not found")
        }
        const walletPaidCallback = await this.giggleService.paymentCallback({
            sn: paidSn,
            status: ConfirmStatus.REFUNDED,
        })
        const orderRefunded = await this.prisma.$transaction(async (tx) => {
            return await tx.orders.update({
                where: { order_id: order.order_id },
                data: {
                    current_status: OrderStatus.REFUNDED,
                    // Sourced from the precise column, not from `order.amount`: the
                    // integer column is a floor, so seeding the precise refund from it
                    // would strand the fraction on the order.
                    refunded_amount: legacyInt(order.amount_precise),
                    refunded_amount_precise: toNumber(order.amount_precise),
                    refund_time: new Date(),
                    refund_status: "success",
                    refund_detail: [
                        {
                            amount: Math.floor(toNumber(order.amount_precise)),
                            order_amount_after_refund: Math.floor(toNumber(order.amount_precise)),
                            refunded_time: new Date(),
                        },
                    ],
                    wallet_paid_detail: {
                        ...(order.wallet_paid_detail as any),
                        callback_detail: walletPaidCallback as any,
                    },
                },
            })
        })
        return await this.mapOrderDetail(orderRefunded)
    }

    private async _refundCreditOrder(orderId: string, refundAmount: number): Promise<OrderDetailDto> {
        const orderRefunded = await this.prisma.$transaction(async (tx) => {
            // Lock order row to prevent concurrent refund race condition
            await tx.$queryRaw`SELECT id FROM orders WHERE order_id = ${orderId} FOR UPDATE`

            const order = await tx.orders.findUnique({
                where: {
                    order_id: orderId,
                },
            })
            if (!order) {
                throw new BadRequestException("Order not found")
            }

            await this.creditService.refundCredit(refundAmount, order.order_id, order.owner, tx)
            let refundedDetail = ((order.refund_detail as unknown as OrderRefundedDetailDto[]) ||
                []) as OrderRefundedDetailDto[]

            refundedDetail.push({
                amount: refundAmount,
                order_amount_after_refund: Math.floor(
                    toNumber(order.amount_precise) - toNumber(order.refunded_amount_precise) - refundAmount,
                ),
                refunded_time: new Date(),
            })

            const moved = await tx.orders.update({
                where: { order_id: order.order_id },
                data: {
                    refunded_amount_precise: {
                        increment: refundAmount,
                    },
                    current_status: OrderStatus.PARTIAL_REFUNDED,
                    refund_time: new Date(),
                    refund_status: "success",
                    refund_detail: refundedDetail as any,
                },
            })
            // The integer column mirrors the floor of the precise total just produced;
            // incrementing it by a fraction would drift by one per refund.
            let updated = await tx.orders.update({
                where: { order_id: order.order_id },
                data: { refunded_amount: legacyInt(moved.refunded_amount_precise) },
            })
            const refundedSoFar = new Decimal(updated.refunded_amount_precise)
            if (refundedSoFar.gt(order.amount_precise)) {
                throw new BadRequestException("Refund amount is greater than order amount")
            } else if (refundedSoFar.eq(order.amount_precise)) {
                updated = await tx.orders.update({
                    where: { order_id: order.order_id },
                    data: {
                        current_status: OrderStatus.REFUNDED,
                    },
                })
            }
            return updated
        })
        return await this.mapOrderDetail(orderRefunded)
    }

    /**
     * Refunds a credit line order back onto the credit line it was paid from.
     *
     * Mirrors `_refundCreditOrder` — same locking, same progression through
     * PARTIAL_REFUNDED to REFUNDED, same support for repeated partial refunds —
     * and differs only in where the money goes. The real balance is untouched,
     * because the user never spent real credit on this order, so nothing is
     * written to `credit_statements` either.
     *
     * The debt is allowed to go negative. Refunding after the debt was already
     * repaid leaves an overpayment on the line, which is the credit-card
     * behaviour and keeps the cash-basis revenue recognition self-balancing:
     * the money really was received, and the overpayment gets spent again without
     * producing a second repayment to recognise.
     */
    private async _refundCreditLineOrder(orderId: string, refundAmount: number): Promise<OrderDetailDto> {
        const orderRefunded = await this.prisma.$transaction(async (tx) => {
            // Lock order row to prevent concurrent refund race condition
            await tx.$queryRaw`SELECT id FROM orders WHERE order_id = ${orderId} FOR UPDATE`

            const order = await tx.orders.findUnique({
                where: {
                    order_id: orderId,
                },
            })
            if (!order) {
                throw new BadRequestException("Order not found")
            }
            if (!order.widget_tag) {
                throw new BadRequestException("Credit line order has no widget tag")
            }

            await this.creditLineService.refund(tx, order.owner, order.widget_tag, refundAmount, order.order_id)

            let refundedDetail = ((order.refund_detail as unknown as OrderRefundedDetailDto[]) ||
                []) as OrderRefundedDetailDto[]

            refundedDetail.push({
                amount: refundAmount,
                order_amount_after_refund: Math.floor(
                    toNumber(order.amount_precise) - toNumber(order.refunded_amount_precise) - refundAmount,
                ),
                refunded_time: new Date(),
            })

            const moved = await tx.orders.update({
                where: { order_id: order.order_id },
                data: {
                    refunded_amount_precise: {
                        increment: refundAmount,
                    },
                    current_status: OrderStatus.PARTIAL_REFUNDED,
                    refund_time: new Date(),
                    refund_status: "success",
                    refund_detail: refundedDetail as any,
                },
            })
            // The integer column mirrors the floor of the precise total just produced;
            // incrementing it by a fraction would drift by one per refund.
            let updated = await tx.orders.update({
                where: { order_id: order.order_id },
                data: { refunded_amount: legacyInt(moved.refunded_amount_precise) },
            })
            const refundedSoFar = new Decimal(updated.refunded_amount_precise)
            if (refundedSoFar.gt(order.amount_precise)) {
                throw new BadRequestException("Refund amount is greater than order amount")
            } else if (refundedSoFar.eq(order.amount_precise)) {
                updated = await tx.orders.update({
                    where: { order_id: order.order_id },
                    data: {
                        current_status: OrderStatus.REFUNDED,
                    },
                })
            }
            return updated
        })
        return await this.mapOrderDetail(orderRefunded)
    }

    /**
     * Runs one step of order mapping and logs it when it is slow.
     *
     * Order detail and order list both map every order they return, and each
     * mapping reaches outside the order row: the reward pool, the source link
     * and its app. A stall in any of them looks identical from the client —
     * the request simply never answers — so the log names the step and how
     * long it took. Only slow steps are logged; the fast path stays silent.
     */
    private async timeStep<T>(label: string, orderId: string, run: () => Promise<T>): Promise<T> {
        const startedAt = Date.now()
        try {
            return await run()
        } finally {
            const elapsed = Date.now() - startedAt
            if (elapsed >= 1000) {
                this.logger.warn(`order ${orderId}: ${label} took ${elapsed}ms`)
            }
        }
    }

    async mapOrderDetail(data: orders): Promise<OrderDetailDto> {
        const orderUrl = `${process.env.FRONTEND_URL}/order?orderId=${data.order_id}`
        const snapshot = data.rewards_model_snapshot as unknown as RewardSnapshotDto
        let current_reward_pool_detail = null
        if (snapshot?.token) {
            const rewardPool = await this.timeStep("reward pool lookup", data.order_id, () =>
                this.rewardsPoolService.getPools({
                    token: snapshot.token,
                    page: "1",
                    page_size: "1",
                }),
            )
            current_reward_pool_detail = rewardPool?.pools?.length > 0 ? rewardPool?.pools[0] : null
        }
        const order = {
            ip_id: data.ip_id,
            order_id: data.order_id,
            owner: data.owner,
            widget_tag: data.widget_tag,
            app_id: data.app_id,
            is_credit_top_up: data.is_credit_top_up,
            amount: Math.floor(toNumber(data.amount_precise)),
            amount_precise: toNumber(data.amount_precise),
            item: data.item,
            description: data.description,
            current_status: data.current_status as OrderStatus,
            metadata: data.metadata,
            free_credit_paid: Math.floor(toNumber(data.free_credit_paid_precise)),
            free_credit_paid_precise: toNumber(data.free_credit_paid_precise),
            created_at: data.created_at,
            updated_at: data.updated_at,
            paid_method: data.paid_method,
            related_reward_id: data.related_reward_id,
            supported_payment_method: data.supported_payment_method as string[],
            redirect_url: data.redirect_url,
            paid_time: data.paid_time,
            expire_time: data.expire_time,
            cancelled_time: data.cancelled_time,
            cancelled_detail: data.cancelled_detail,
            rewards_model_snapshot: data.rewards_model_snapshot as unknown as RewardSnapshotDto,
            costs_allocation: data.costs_allocation as unknown as OrderCostsAllocationDto[],
            release_rewards_after_paid: data.release_rewards_after_paid,
            order_url: orderUrl,
            from_source_link: data.from_source_link,
            source_link_summary: await this.timeStep("source link summary", data.order_id, () =>
                this.linkService.getLinkSummary(data.from_source_link),
            ),
            current_reward_pool_detail: current_reward_pool_detail,
            // Null is preserved rather than floored to 0: an order never paid with
            // credit has always reported `null` here, and turning that into `0` would
            // be a contract change hiding inside a rounding change.
            credit_paid_amount:
                data.credit_paid_amount === null ? null : Math.floor(toNumber(data.credit_paid_amount_precise)),
            credit_paid_amount_precise: toNumber(data.credit_paid_amount_precise),
            refunded_amount: Math.floor(toNumber(data.refunded_amount_precise)),
            refunded_amount_precise: toNumber(data.refunded_amount_precise),
            refund_time: data.refund_time,
            refund_status: data.refund_status,
            refund_error: data.refund_error,
            refund_detail: data.refund_detail as any as OrderRefundedDetailDto[],
            estimated_rewards: {
                base_rewards: 0,
                bonus_rewards: 0,
                total_rewards: 0,
                rewards_after_credit_deduct: 0,
                limit_offer: null,
            },
            ip_holder_revenue_reallocation:
                data.ip_holder_revenue_reallocation as unknown as IpHolderRevenueReallocationDto[],
            buyback_after_paid: data.buyback_after_paid,
        }

        return {
            ...order,
            estimated_rewards: await this.timeStep("estimated rewards", data.order_id, () =>
                this.mapEstimatedRewards(order),
            ),
        }
    }

    async getSalesAgent(orderCreator: string): Promise<string> {
        const salesAgent = await this.prisma.users.findUnique({
            where: {
                username_in_be: orderCreator,
            },
            select: {
                invited_by: true,
            },
        })
        return salesAgent?.invited_by || ""
    }

    async mapEstimatedRewards(order: OrderDetailDto): Promise<EstimatedRewardsDto> {
        let rewards: EstimatedRewardsDto = {
            base_rewards: 0,
            bonus_rewards: 0,
            total_rewards: 0,
            rewards_after_credit_deduct: 0,
            limit_offer: order?.rewards_model_snapshot?.limit_offer,
        }

        if (!order?.rewards_model_snapshot) return rewards

        const currentPrice = await this.prisma.reward_pools.findFirst({
            where: {
                token: order.rewards_model_snapshot.token,
            },
            select: {
                unit_price: true,
            },
        })

        if (!currentPrice) {
            this.logger.error(`Rewards pool not found for token: ${order.rewards_model_snapshot.token}`)
            return rewards
        }

        // Base rewards calculation
        //let orderAmount = new Decimal(order.amount).mul(90).div(10000)
        //// minus costs allocation
        //for (const cost of order.costs_allocation) {
        //    orderAmount = orderAmount.minus(new Decimal(cost.amount).div(100))
        //}
        //const baseRewards = Math.round(orderAmount.div(unitPrice).toNumber())

        const unitPrice = new Decimal(currentPrice?.unit_price || 0)
        let credit_deduct_rewards = 0
        if (order.supported_payment_method.includes(PaymentMethod.CREDIT)) {
            const userCreditInfo = await this.creditService.getUserCredits(order.owner)
            if (userCreditInfo.free_credit_balance > 0) {
                credit_deduct_rewards = Math.round(
                    new Decimal(userCreditInfo.free_credit_balance).div(100).div(unitPrice).toNumber(),
                )
            }
        }

        const baseRewards = Math.round(new Decimal(order.amount).div(100).div(unitPrice).toNumber())

        if (rewards.limit_offer) {
            // Apply external ratio if limit offer is active
            const ration = Number(rewards.limit_offer?.external_ratio) / 100
            rewards = {
                base_rewards: baseRewards,
                bonus_rewards: Math.round(baseRewards * ration - baseRewards),
                total_rewards: Math.round(baseRewards * ration),
                limit_offer: rewards.limit_offer,
                rewards_after_credit_deduct: Math.round((baseRewards - credit_deduct_rewards) * ration),
            }
        } else {
            rewards = {
                base_rewards: baseRewards,
                bonus_rewards: 0,
                total_rewards: baseRewards,
                limit_offer: null,
                rewards_after_credit_deduct: credit_deduct_rewards,
            }
        }

        if (order.current_reward_pool_detail && !order.buyback_after_paid) {
            const currentPoolBalance = parseInt(order.current_reward_pool_detail.current_balance)
            if (currentPoolBalance < rewards.total_rewards) {
                rewards.base_rewards = currentPoolBalance
                rewards.bonus_rewards = 0
                rewards.total_rewards = currentPoolBalance
                rewards.limit_offer = null
            }
        }
        return rewards
    }

    async getOrderDetail(orderId: string, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        if (!orderId) {
            throw new BadRequestException("Order id is required")
        }

        let where = { order_id: orderId }

        if (userInfo.developer_info) {
            where["widget_tag"] = userInfo.developer_info.tag
        } else {
            where["owner"] = userInfo.usernameShorted
        }

        //todo: permission check
        const record = await this.prisma.orders.findUnique({
            where,
        })
        if (!record) {
            throw new NotFoundException("Order not found")
        }
        return await this.mapOrderDetail(record)
    }

    async getOrderList(query: OrderListQueryDto, userInfo: UserJwtExtractDto): Promise<OrderListDto> {
        const userProfile = await this.userService.getProfile(userInfo)
        let where = {}
        if (userInfo.developer_info) {
            //if user is developer, it will return all orders of specific widget tag
            where = { widget_tag: userInfo.developer_info.tag }
        } else {
            where = { owner: userProfile.usernameShorted }
            if (userProfile.widget_info?.app_id) {
                where["app_id"] = userProfile.widget_info.app_id
            }

            if (userProfile.widget_info?.widget_tag) {
                where["widget_tag"] = userProfile.widget_info.widget_tag
            }

            if (query.status) {
                where["current_status"] = query.status
            } else {
                where["current_status"] = { not: OrderStatus.CANCELLED }
            }
        }

        const orders = await this.prisma.orders.findMany({
            where,
            skip: Math.max(0, parseInt(query.page) - 1) * parseInt(query.page_size),
            take: parseInt(query.page_size),
            orderBy: {
                created_at: "desc",
            },
        })

        const total = await this.prisma.orders.count({
            where,
        })
        return {
            orders: await Promise.all(orders.map(async (order) => await this.mapOrderDetail(order))),
            total,
        }
    }

    async payWithWallet(order: PayWithWalletRequestDto, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        const userProfile = await this.userService.getProfile(userInfo)
        const orderId = order.order_id
        const {
            allow,
            message,
            order: orderRecord,
        } = await this.allowPayOrder(orderId, userProfile, PaymentMethod.WALLET)
        if (!allow) {
            throw new BadRequestException(message)
        }

        const userBalance = await this.giggleService.getUsdcBalance(userProfile)
        if (userBalance.balance * 100 < orderRecord.amount) {
            throw new BadRequestException("Insufficient balance")
        }

        const walletPaidDetail = await this.giggleService.payment({
            amount: orderRecord.amount / 100,
            user: userProfile.usernameShorted,
        })

        //const walletPaidCallback = await this.giggleService.paymentCallback({
        //    sn: walletPaidDetail.sn,
        //    status: ConfirmStatus.CONFIRMED,
        //})

        const updatedOrder = await this.prisma.orders.update({
            where: { id: orderRecord.id },
            data: {
                current_status: OrderStatus.COMPLETED,
                paid_method: PaymentMethod.WALLET,
                paid_time: new Date(),
                wallet_paid_detail: {
                    paid_detail: walletPaidDetail as any,
                    //callback_detail: walletPaidCallback as any,
                },
            },
        })

        await this.updateBindRewards(updatedOrder) // we need update bind rewards price after paid

        if (updatedOrder.release_rewards_after_paid) {
            await this.releaseRewards(updatedOrder)
        }

        await this.processCallback(updatedOrder.order_id, updatedOrder.callback_url)
        return await this.mapOrderDetail(updatedOrder)
    }

    async payWithCredit2c(order: PayWithWalletRequestDto, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        const userProfile = await this.userService.getProfile(userInfo)
        const orderId = order.order_id
        const {
            allow,
            message,
            order: orderRecord,
        } = await this.allowPayOrder(orderId, userProfile, PaymentMethod.CREDIT2C)
        if (!allow) {
            throw new BadRequestException(message)
        }

        if (orderRecord.current_status !== OrderStatus.PENDING) {
            this.logger.error(
                `[PAY ORDER WITH CREDIT2C] Order ${orderId} is not pending, current status: ${orderRecord.current_status}`,
            )
            throw new BadRequestException("Order is not pending")
        }

        await this.credit2cService.payWithCredit2c(userInfo, orderRecord)

        const updatedOrder = await this.prisma.orders.update({
            where: { id: orderRecord.id },
            data: {
                current_status: OrderStatus.COMPLETED,
                paid_method: PaymentMethod.CREDIT2C,
                paid_time: new Date(),
            },
        })

        await this.updateBindRewards(updatedOrder) // we need update bind rewards price after paid

        if (updatedOrder.release_rewards_after_paid) {
            await this.releaseRewards(updatedOrder)
        }

        await this.processCallback(updatedOrder.order_id, updatedOrder.callback_url)
        return await this.mapOrderDetail(updatedOrder)
    }

    async _getOrCreateStripeCustomer(email: string): Promise<string> {
        const customer = await this.prisma.users.findFirst({
            where: {
                email: email,
            },
            select: {
                stripe_customer_id: true,
            },
        })
        let needCreateNew = customer.stripe_customer_id ? false : true
        let stripeCustomerId = customer.stripe_customer_id
        if (customer.stripe_customer_id) {
            try {
                const c = await this.stripe.customers.retrieve(customer.stripe_customer_id)
            } catch (error) {
                needCreateNew = true
            }
        }

        if (needCreateNew) {
            const customerCreated = await this.stripe.customers.create({
                email: email,
            })
            await this.prisma.users.update({
                where: {
                    email: email,
                },
                data: { stripe_customer_id: customerCreated.id },
            })
            stripeCustomerId = customerCreated.id
        }

        return stripeCustomerId
    }

    async payOrderWithStripe(
        order: PayWithStripeRequestDto,
        userInfo: UserJwtExtractDto,
    ): Promise<PayWithStripeResponseDto> {
        const userProfile = await this.userService.getProfile(userInfo)
        const orderId = order.order_id
        const {
            allow,
            message,
            order: orderRecord,
        } = await this.allowPayOrder(orderId, userProfile, PaymentMethod.STRIPE)
        if (!allow) {
            throw new BadRequestException(message)
        }

        const stripeCustomerId = await this._getOrCreateStripeCustomer(userProfile.email)

        const returnUrl = `${process.env.FRONTEND_URL}/order?orderId=${orderRecord.order_id}&session_id={CHECKOUT_SESSION_ID}`
        const successUrl = returnUrl

        const metadata = {
            id: orderId,
            username: userInfo.usernameShorted,
            order_id: orderRecord.order_id,
            channel: OrderService.stripeChannelName,
        }

        const stripeSessionParams: Stripe.Checkout.SessionCreateParams = {
            client_reference_id: orderId,
            customer: stripeCustomerId,
            line_items: [
                {
                    price_data: {
                        currency: "usd",
                        product_data: {
                            name: "Pay for order",
                            description: `Pay for order ${orderRecord.order_id}`,
                        },
                        unit_amount: orderRecord.amount,
                    },
                    quantity: 1,
                },
            ],
            mode: "payment",
            ui_mode: "embedded",
            invoice_creation: {
                enabled: true,
                invoice_data: {
                    metadata: metadata,
                },
            },
            metadata: metadata,
            //cancel_url: cancelUrl,
            //success_url: successUrl,
            return_url: returnUrl,
            expires_at: Math.floor(orderRecord.expire_time.getTime() / 1000 + 30 * 60),
        }

        const stripeSession = await this.stripe.checkout.sessions.create(stripeSessionParams)
        return {
            clientSecret: stripeSession.client_secret,
        }
    }

    //stripe session status
    async getStripeSessionStatus(sessionId: string) {
        const session = await this.stripe.checkout.sessions.retrieve(sessionId)
        const orderId = session.client_reference_id
        const order = await this.prisma.orders.findUnique({
            where: { order_id: orderId },
        })
        if (order && order.current_status === OrderStatus.PENDING && session.status === "complete") {
            await this.prisma.orders.update({
                where: { id: order.id },
                data: {
                    current_status: OrderStatus.COMPLETED,
                    paid_method: PaymentMethod.STRIPE,
                    paid_time: new Date(),
                },
            })
        }
        return {
            status: session.status,
        }
    }

    async getRewardsDetail(orderId: string, statementId: string): Promise<OrderRewardsDto[]> {
        let where = {}
        if (orderId) {
            const order = await this.prisma.orders.findUnique({
                where: { order_id: orderId },
            })
            if (!order) {
                throw new NotFoundException("Order not found")
            }
            where["order_id"] = orderId
        }

        const statementIdInt = parseInt(statementId)
        if (statementIdInt) {
            const statement = await this.prisma.reward_pool_statement.findUnique({
                where: { id: statementIdInt },
            })
            if (!statement) {
                throw new NotFoundException("Statement not found")
            }
            where["statement_id"] = statementIdInt
        }

        return this.mapRewardsDetail(
            await this.prisma.user_rewards.findMany({
                where: where,
                include: {
                    user_info: true,
                },
            }),
        )
    }

    mapRewardsDetail(rewards: (user_rewards & { user_info: users })[]): OrderRewardsDto[] {
        return rewards.map((reward) => ({
            id: reward.id,
            order_id: reward.order_id,
            statement_id: reward.statement_id,
            is_cost: reward.is_cost,
            cost_type: reward.cost_type as OrderCostType,
            cost_amount: reward.cost_amount?.toString() || "0",
            rewards_type: reward.rewards_type,
            user_info: {
                username: reward?.user_info?.username,
                avatar: reward?.user_info?.avatar,
                email: reward?.user_info?.email,
            },
            wallet_address: reward.wallet_address,
            rewards: reward.rewards.toString(),
            token: reward.token,
            lock_days: reward.lock_days,
            ticker: reward.ticker,
            role: reward.role as RewardAllocateRoles,
            expected_role: reward.expected_role as RewardAllocateRoles,
            note: reward.note,
            remark: reward.remark,
            created_at: reward.created_at,
            updated_at: reward.updated_at,
            start_allocate: reward.start_allocate,
            end_allocate: reward.end_allocate,
            released_per_day: reward.released_per_day.toString(),
            released_rewards: reward.released_rewards.toString(),
            locked_rewards: reward.locked_rewards.toString(),
            withdraw_rewards: reward.withdraw_rewards.toString(),
        }))
    }

    //stripe webhook
    async recordStripeEvent(req: RawBodyRequest<Request>) {
        try {
            const sig = req.headers["stripe-signature"]
            if (!sig) {
                throw new BadRequestException("Invalid stripe signature")
            }
            const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET
            const event = this.stripe.webhooks.constructEvent(req.rawBody, sig, endpointSecret)
            return await this.prisma.stripe_webhook_log.create({
                data: {
                    type: event.type,
                    raw_data: JSON.parse(JSON.stringify(event)),
                    status: "pending",
                },
            })
        } catch (error) {
            this.logger.error("Error in recordStripeEvent:", error)
            throw new InternalServerErrorException("Failed to record stripe event")
        }
    }

    @Cron(CronExpression.EVERY_SECOND)
    //check if the order is expired
    async cancelExpiredOrders() {
        if (process.env.TASK_SLOT != "1") {
            return
        }

        const orders = await this.prisma.orders.findMany({
            where: {
                expire_time: { lt: new Date() },
                current_status: OrderStatus.PENDING,
            },
        })
        if (orders.length === 0) {
            return
        }
        this.logger.log(`Found ${orders.length} expired orders`)
        for (const order of orders) {
            await this.prisma.orders.update({
                where: { id: order.id },
                data: {
                    current_status: OrderStatus.CANCELLED,
                    cancelled_time: new Date(),
                    cancelled_detail: {
                        reason: "Order expired",
                    },
                },
            })
            await this.processCallback(order.order_id, order.callback_url)
        }
        this.logger.log(`Cancelled ${orders.length} expired orders`)
    }

    async allowPayOrder(
        orderId: string,
        profile: UserJwtExtractDto,
        method: PaymentMethod,
    ): Promise<{ allow: boolean; message: string; order: orders }> {
        const order = await this.prisma.orders.findUnique({
            where: { order_id: orderId, owner: profile.usernameShorted },
        })
        if (!order) {
            return { allow: false, message: "Order not found", order: null }
        }
        if (order.owner !== profile.usernameShorted) {
            return { allow: false, message: "You are not the owner of this order", order: null }
        }
        if (order.current_status !== OrderStatus.PENDING) {
            return { allow: false, message: "Order is not pending", order: null }
        }
        if (!(order.supported_payment_method as string[]).includes(method)) {
            return { allow: false, message: `This order is not supported to pay with ${method}`, order: null }
        }
        return { allow: true, message: "You can pay this order", order: order }
    }

    async stripeInvoicePaid(localRecordId: number) {
        const localRecord = await this.prisma.stripe_webhook_log.findUnique({
            where: { id: localRecordId },
        })
        const invoice = (localRecord.raw_data as any).data.object as Stripe.Invoice
        //check channel
        const metadata = invoice.metadata as any

        if (metadata.channel !== OrderService.stripeChannelName) {
            this.logger.warn(`Invoice ${invoice.id} is not from ${OrderService.stripeChannelName}`)
            return
        }

        const orderId = invoice.metadata.order_id
        const order = await this.prisma.orders.findUnique({
            where: { order_id: orderId },
        })
        if (!order) {
            this.logger.error(`Order not found for invoice ${invoice.id}`)
            return
        }
        await this.prisma.orders.update({
            where: { id: order.id },
            data: {
                current_status: OrderStatus.COMPLETED,
                paid_method: PaymentMethod.STRIPE,
                paid_time: new Date(),
                stripe_invoice_id: invoice.id,
                stripe_invoice_detail: invoice as any,
            },
        })

        //update bind rewards price
        await this.updateBindRewards(order)

        if (order.release_rewards_after_paid) {
            await this.releaseRewards(order)
        }
        await this.processCallback(order.order_id, order.callback_url)
    }

    async updateBindRewards(order: orders) {
        const orderRecord = await this.prisma.orders.findUnique({
            where: { order_id: order.order_id },
        })
        if (!orderRecord || !orderRecord.rewards_model_snapshot) {
            return
        }
        const snapshot = orderRecord.rewards_model_snapshot as unknown as RewardSnapshotDto
        const token = snapshot?.token
        if (!token) {
            return
        }
        const tokenInfo = await this.giggleService.getIpTokenList({
            mint: token,
            page: "1",
            page_size: "1",
            site: "3body",
        })

        if (!tokenInfo || !tokenInfo.data || !tokenInfo.data.length) {
            return
        }

        const resData = tokenInfo.data
        const unitPrice = resData?.[0]?.price
        if (new Decimal(unitPrice).eq(snapshot.unit_price)) {
            return
        }
        await this.prisma.orders.update({
            where: { id: order.id },
            data: {
                rewards_model_snapshot: {
                    ...snapshot,
                    unit_price: unitPrice.toString(),
                } as any,
            },
        })
    }

    async stripeSessionCompleted(localRecordId: number) {
        const localRecord = await this.prisma.stripe_webhook_log.findUnique({
            where: { id: localRecordId },
        })
        const session = (localRecord.raw_data as any).data.object as Stripe.Checkout.Session
        const orderId = session.client_reference_id
        const order = await this.prisma.orders.findUnique({
            where: { order_id: orderId },
        })
        if (!order) {
            this.logger.error(`Order not found for session ${session.id}`)
            return
        }
        await this.prisma.orders.update({
            where: { id: order.id },
            data: {
                current_status: OrderStatus.COMPLETED,
                paid_method: PaymentMethod.STRIPE,
                paid_time: new Date(),
            },
        })
        //await this.processCallback(order.order_id)
    }

    async processCallback(orderId: string, callbackUrl: string): Promise<OrderCallbackDto> {
        const order = await this.prisma.orders.findUnique({
            where: { order_id: orderId },
        })
        if (!order) {
            return
        }

        //issue credit if order is credit top up
        if (order.is_credit_top_up) {
            await this.creditService.issueCredit(order)
        }

        if (!callbackUrl) {
            return
        }

        const orderDetail: OrderCallbackDto = {
            ...(await this.mapOrderDetail(order)),
            jwt_verify: "",
        }

        //if order is from widget, we need add a jwt verify field to the order detail
        if (order.widget_tag) {
            const widgetInfo = await this.prisma.widgets.findUnique({
                where: { tag: order.widget_tag },
            })
            if (widgetInfo) {
                const signInfo = {
                    iss: widgetInfo.access_key,
                    exp: Math.floor(Date.now() / 1000) + 60 * 5, //5 minutes
                    nbf: Math.floor(Date.now() / 1000) - 5, // 5 seconds before now
                }
                orderDetail.jwt_verify = await this.jwtService.signAsync(signInfo, {
                    secret: widgetInfo.secret_key,
                })
            }
        }

        try {
            const request = await lastValueFrom(this.httpService.post(callbackUrl, orderDetail))
            await this.prisma.order_callback_record.create({
                data: {
                    order_id: orderId,
                    callback_url: callbackUrl,
                    request: orderDetail as any,
                    response: request.data,
                },
            })
        } catch (error) {
            await this.prisma.order_callback_record.create({
                data: {
                    order_id: orderId,
                    callback_url: callbackUrl,
                    request: orderDetail as any,
                    response: error,
                },
            })
        }

        return orderDetail
    }

    async resendCallback(order: ResendCallbackRequestDto, userInfo: UserJwtExtractDto): Promise<OrderCallbackDto> {
        const { order_id, new_callback_url } = order
        const orderRecord = await this.prisma.orders.findUnique({
            where: { order_id: order_id },
        })

        if (!orderRecord) {
            throw new NotFoundException("Order not found")
        }

        if (!new_callback_url && !orderRecord.callback_url) {
            throw new BadRequestException("Order has no callback url")
        }

        let callbackUrl = new_callback_url || orderRecord.callback_url

        //check permission
        let allow = false
        if (orderRecord.owner === userInfo.usernameShorted || userInfo.is_admin) {
            allow = true
        }

        if (userInfo.developer_info && userInfo.developer_info.tag === orderRecord.widget_tag) {
            allow = true
        }

        if (!allow) {
            throw new ForbiddenException("You are not allowed to resend callback")
        }

        return await this.processCallback(orderRecord.order_id, callbackUrl)
    }

    async bindRewardPoolByUser(order: BindRewardPoolDto, userInfo: UserJwtExtractDto): Promise<OrderDetailDto> {
        const { order_id } = order
        let orderRecord = null
        if (userInfo.developer_info) {
            orderRecord = await this.prisma.orders.findUnique({
                where: { widget_tag: userInfo.developer_info.tag, order_id: order_id },
            })
        } else {
            orderRecord = await this.prisma.orders.findUnique({
                where: { order_id: order_id, owner: userInfo.usernameShorted },
            })
        }
        if (!orderRecord) {
            throw new NotFoundException("Order not found")
        }
        return await this.bindRewardPool(order)
    }

    async bindRewardPool(order: BindRewardPoolDto): Promise<OrderDetailDto> {
        const { order_id } = order
        const orderRecord = await this.prisma.orders.findUnique({
            where: { order_id: order_id },
        })
        if (!orderRecord || !orderRecord.app_id) {
            throw new NotFoundException("Order not found")
        }
        if (![OrderStatus.COMPLETED, OrderStatus.PENDING].includes(orderRecord.current_status as OrderStatus)) {
            throw new BadRequestException("Order is not completed or pending")
        }

        if (orderRecord.related_reward_id) {
            throw new BadRequestException("Order already has a reward pool, unbind it first")
        }

        const rewardPool = await this.rewardsPoolService.getPools({
            app_id: orderRecord.app_id,
            page: "1",
            page_size: "1",
        })
        if (!rewardPool.pools.length) {
            throw new BadRequestException("No reward pool found")
        }
        const rewardPoolId = rewardPool.pools[0].id
        const snapshot = await this.rewardsPoolService.getRewardSnapshot(rewardPool.pools[0].token)

        return await this.mapOrderDetail(
            await this.prisma.orders.update({
                where: { id: orderRecord.id },
                data: {
                    related_reward_id: rewardPoolId,
                    rewards_model_snapshot: snapshot as any,
                },
            }),
        )
    }

    async unbindRewardPool(order: UnbindRewardPoolDto): Promise<OrderDetailDto> {
        const { order_id } = order
        const orderRecord = await this.prisma.orders.findUnique({
            where: { order_id: order_id },
        })
        if (!orderRecord) {
            throw new NotFoundException("Order not found")
        }
        if (orderRecord.current_status === OrderStatus.REWARDS_RELEASED) {
            throw new BadRequestException("Order rewards is already released")
        }
        return await this.mapOrderDetail(
            await this.prisma.orders.update({
                where: { id: orderRecord.id },
                data: {
                    related_reward_id: null,
                    rewards_model_snapshot: null,
                },
            }),
        )
    }

    async releaseRewardsByDeveloper(order: ReleaseRewardsDto): Promise<OrderRewardsDto[]> {
        const orderRecord = await this.prisma.orders.findFirst({
            where: { order_id: order.order_id },
        })
        if (!orderRecord) {
            throw new NotFoundException("Order not found")
        }
        return await this.releaseRewardsRequest(orderRecord)
    }

    async releaseRewardsRequest(order: ReleaseRewardsDto): Promise<OrderRewardsDto[]> {
        const { order_id } = order
        const orderRecord = await this.prisma.orders.findUnique({
            where: { order_id: order_id },
        })
        if (!orderRecord) {
            this.logger.error(`Order ${order_id} not found`)
            throw new NotFoundException("Order not found")
        }
        // `releaseRewards` refuses these too; repeated here so the widget-facing
        // endpoint answers with a reason instead of an empty array.
        if (orderRecord.paid_method === PaymentMethod.CREDIT_LINE) {
            this.logger.warn(`Order ${order_id} was paid with a credit line, no rewards are released`)
            throw new BadRequestException("Order was paid with a credit line and has no rewards")
        }
        if (
            orderRecord.current_status !== OrderStatus.COMPLETED &&
            orderRecord.current_status !== OrderStatus.PARTIAL_REFUNDED
        ) {
            this.logger.error(`Order ${order_id} is not completed or partial refunded`)
            throw new BadRequestException("Order is not completed or partial refunded")
        }
        if (!orderRecord.related_reward_id || !orderRecord.rewards_model_snapshot) {
            this.logger.warn(`Order ${order_id} has no reward pool`)
            throw new BadRequestException("Order has no reward pool")
        }

        if (orderRecord.buyback_after_paid && orderRecord.buyback_result === null) {
            this.logger.error(`Order ${order_id} need to wait for buyback to complete`)
            throw new BadRequestException("Order need to wait for buyback to complete")
        }

        const modelSnapshot = orderRecord.rewards_model_snapshot as unknown as RewardSnapshotDto

        const rewardPool = await this.prisma.reward_pools.findFirst({
            where: {
                token: modelSnapshot.token,
            },
        })
        if (!rewardPool) {
            this.logger.error(`Reward pool not found for order ${order_id}`)
            throw new BadRequestException("Reward pool not found")
        }

        return await this.releaseRewards(order, await this.giggleService.getTokenPrice(modelSnapshot.token))
    }

    async releaseRewards(order: ReleaseRewardsDto, unitPrice: Decimal = null): Promise<OrderRewardsDto[]> {
        const { order_id } = order
        const orderRecord = await this.prisma.orders.findUnique({
            where: { order_id: order_id },
        })
        if (!orderRecord) {
            this.logger.error(`Order ${order_id} not found`)
            return []
        }

        // A credit line order is borrowed, not paid: COMPLETED is the end of it and
        // nothing downstream may fire. The check lives here rather than at the call
        // sites because there are nine of them, one of which is a widget-callable
        // endpoint — skipping the call on the credit line payment path would leave
        // the reward release one request away.
        if (orderRecord.paid_method === PaymentMethod.CREDIT_LINE) {
            this.logger.warn(`Order ${order_id} was paid with a credit line, no rewards are released`)
            return []
        }

        //return if buyback not complete
        if (orderRecord.buyback_after_paid && orderRecord.buyback_result === null) {
            this.logger.warn(`Order ${order_id} need to wait for buyback to complete`)
            return []
        }

        if (
            orderRecord.current_status !== OrderStatus.COMPLETED &&
            orderRecord.current_status !== OrderStatus.PARTIAL_REFUNDED
        ) {
            this.logger.error(`Order ${order_id} is not completed or partial refunded`)
            return []
        }

        if (!orderRecord.related_reward_id || !orderRecord.rewards_model_snapshot) {
            this.logger.error(`Order ${order_id} has no reward pool`)
            return []
        }

        const modelSnapshot = orderRecord.rewards_model_snapshot as unknown as RewardSnapshotDto

        const rewardPool = await this.prisma.reward_pools.findFirst({
            where: {
                token: modelSnapshot.token,
            },
        })
        if (!rewardPool) {
            this.logger.error(`Reward pool not found for order ${order_id}`)
            return []
        }

        let rewards: Prisma.user_rewardsCreateManyInput[] = []
        const currentDate = new Date(Date.now())
        const releaseEndTime = new Date(currentDate.getTime() + 180 * 24 * 60 * 60 * 1000) //180 days

        if (!unitPrice) {
            try {
                unitPrice = await this.giggleService.getTokenPrice(modelSnapshot.token)
            } catch {
                this.logger.error(`get token price failed for order ${order_id}, token: ${modelSnapshot.token}`)
                return []
            }
        }

        let freeCreditAmount = new Decimal(orderRecord.free_credit_paid || 0)

        let refundedAmount = Decimal.max(
            new Decimal(0),
            new Decimal(orderRecord.refunded_amount || 0).minus(freeCreditAmount),
        )

        let orderAmount = Decimal.max(
            new Decimal(0),
            new Decimal(orderRecord.amount).minus(freeCreditAmount).minus(refundedAmount).div(100),
        )

        let allocatedUSDCAmount = new Decimal(0)
        let allocatedTokenAmount = new Decimal(0)
        let totalCostsAllocation = new Decimal(0)

        //check platform profit

        let platformProfit = 0
        let platformNote = ""
        if (modelSnapshot.revenue_ratio.length > 0) {
            for (const ratio of modelSnapshot.revenue_ratio) {
                platformProfit += ratio.ratio
                if (ratio.allocate_type !== RewardAllocateType.USDC) {
                    throw new BadRequestException("Currently we only support USDC revenue ratio")
                }
            }
            platformProfit = 100 - platformProfit
        }

        if (platformProfit < 0 || platformProfit > 100) throw new BadRequestException("Platform profit is not valid")
        if (platformProfit !== 10) platformNote = `Platform profit: ${platformProfit}%`

        let platformRewards = new Decimal(0)
        if (platformProfit > 0) {
            //add platform cost
            platformRewards = orderAmount.mul(new Decimal(platformProfit)).div(100)
            rewards.push({
                order_id: orderRecord.order_id,
                user: "",
                role: RewardAllocateRoles.PLATFORM,
                expected_role: RewardAllocateRoles.PLATFORM,
                token: process.env.GIGGLE_LEGAL_USDC,
                ticker: "usdc",
                lock_days: 0,
                wallet_address: process.env.PLATFORM_WALLET,
                rewards: platformRewards,
                start_allocate: currentDate,
                end_allocate: currentDate, //usdc is released immediately
                released_per_day: platformRewards,
                released_rewards: platformRewards,
                locked_rewards: 0,
                allocate_snapshot: modelSnapshot as any,
                withdraw_rewards: 0,
                note: platformNote,
                is_cost: true,
                cost_type: OrderCostType.PLATFORM,
                cost_amount: platformRewards,
                remark: "",
            })

            allocatedUSDCAmount = allocatedUSDCAmount.plus(platformRewards)
            orderAmount = orderAmount.minus(platformRewards)
        }

        //process costs allocation
        const costsAllocation = orderRecord.costs_allocation as unknown as OrderCostsAllocationDto[]
        if (costsAllocation.length > 0) {
            const widgetRecord = await this.prisma.widgets.findUnique({
                where: {
                    tag: orderRecord.widget_tag,
                },
            })
            const widgetDeveloper = await this.prisma.users.findUnique({
                where: {
                    username_in_be: widgetRecord.author,
                },
            })

            for (const cost of costsAllocation) {
                const costType = cost.type as OrderCostType
                let walletAddress = widgetDeveloper?.wallet_address || ""
                if (costType === OrderCostType.PLATFORM) {
                    walletAddress = process.env.PLATFORM_WALLET
                }

                if (cost?.email) {
                    const user = await this.prisma.users.findUnique({
                        where: {
                            email: cost.email,
                        },
                    })
                    if (!user) {
                        this.logger.error(`User ${cost.email} not found for order ${orderRecord.order_id}`)
                        continue
                    }
                    walletAddress = user.wallet_address
                }

                const costAmount = new Decimal(cost.amount).div(100)
                rewards.push({
                    order_id: orderRecord.order_id,
                    user: "",
                    token: process.env.GIGGLE_LEGAL_USDC,
                    ticker: "usdc",
                    lock_days: 0,
                    wallet_address: walletAddress,
                    rewards: costAmount,
                    start_allocate: currentDate,
                    end_allocate: currentDate, //usdc is released immediately
                    released_per_day: costAmount,
                    released_rewards: costAmount,
                    locked_rewards: 0,
                    withdraw_rewards: 0,
                    is_cost: true,
                    cost_type: cost.type as OrderCostType,
                    cost_amount: costAmount,
                    note: "",
                    remark: "",
                })
                allocatedUSDCAmount = allocatedUSDCAmount.plus(costAmount)
                orderAmount = orderAmount.minus(costAmount)
                totalCostsAllocation = totalCostsAllocation.plus(costAmount)
            }
        }

        //allocate order creator's rewards and minus the costs allocation
        let creatorNote = ""
        //let orderCreatorRewards = orderAmount.div(unitPrice)
        const orderAmountInUSD = Decimal.max(
            new Decimal(0),
            new Decimal(orderRecord.amount).minus(freeCreditAmount).minus(refundedAmount).div(100),
        )
        let orderCreatorRewards = unitPrice.gt(0) ? orderAmountInUSD.div(unitPrice) : new Decimal(0)
        //external rewards
        if (
            modelSnapshot?.limit_offer?.external_ratio !== undefined &&
            modelSnapshot?.limit_offer?.external_ratio !== null
        ) {
            // orderCreatorRewards = orderAmount
            orderCreatorRewards = unitPrice.gt(0)
                ? orderAmountInUSD.mul(new Decimal(modelSnapshot.limit_offer.external_ratio)).div(unitPrice).div(100)
                : new Decimal(0)
            creatorNote = `External ratio: ${modelSnapshot.limit_offer.external_ratio}%`
        }

        let currentRewardPoolBalance = new Decimal(rewardPool.current_balance)

        if (orderCreatorRewards.gt(currentRewardPoolBalance)) {
            orderCreatorRewards = Decimal.min(orderCreatorRewards, currentRewardPoolBalance)
            creatorNote = "Reward pool balance is not enough, only allocate part of the rewards"
        }

        if (totalCostsAllocation.gt(0)) {
            creatorNote = `Costs allocation: ${totalCostsAllocation.toString()}`
        }
        currentRewardPoolBalance = Decimal.max(currentRewardPoolBalance.minus(orderCreatorRewards), new Decimal(0))

        if (orderCreatorRewards.gt(0)) {
            rewards.push({
                order_id: orderRecord.order_id,
                user: orderRecord.owner,
                role: "order_creator",
                token: modelSnapshot.token,
                ticker: modelSnapshot.ticker,
                lock_days: 180,
                wallet_address: "",
                rewards: orderCreatorRewards,
                start_allocate: currentDate,
                end_allocate: releaseEndTime,
                released_per_day: orderCreatorRewards.div(180), //token rewards is released in 180 days
                released_rewards: 0,
                locked_rewards: orderCreatorRewards,
                allocate_snapshot: modelSnapshot as any,
                withdraw_rewards: 0,
                note: creatorNote,
                remark: "",
            })
        }

        this.logger.debug(`ORDER ${orderRecord.order_id}, order creator rewards: ${orderCreatorRewards.toString()}`)
        this.logger.debug(`ORDER ${orderRecord.order_id}, allocated token amount: ${allocatedTokenAmount.toString()}`)
        allocatedTokenAmount = allocatedTokenAmount.plus(orderCreatorRewards)

        for (const reward of modelSnapshot.revenue_ratio) {
            //platform rewards is already allocated
            //if (reward.role === RewardAllocateRoles.PLATFORM) {
            //    continue
            //}
            const rewardUSDAmount = this._calculateUSDCRewards(reward, orderAmount.plus(platformRewards))
            const rewardType = reward.allocate_type as unknown as RewardAllocateType

            const { user, address, expectedAllocateRole, actualAllocateRole, note, remark } = await this.getUser(
                orderRecord,
                reward,
                rewardPool.owner,
                rewardPool.buyback_address,
            )
            if (rewardType === RewardAllocateType.USDC) {
                const currentDate = new Date()
                //process ip holder revenue re-allocation
                let usdcRewards = rewardUSDAmount
                if (actualAllocateRole === RewardAllocateRoles.IPHOLDER) {
                    const ipHolderRevenueReallocation =
                        orderRecord.ip_holder_revenue_reallocation as unknown as IpHolderRevenueReallocationDto[]
                    for (const reAllocation of ipHolderRevenueReallocation) {
                        if (reAllocation.percent > 100 || reAllocation.percent < 1) {
                            this.logger.error(
                                `Ip holder revenue re-allocation percent is not valid for order ${orderRecord.order_id}`,
                            )
                            continue
                        }
                        const reAllocatedAmount = rewardUSDAmount.mul(new Decimal(reAllocation.percent)).div(100)
                        const user = await this.prisma.users.findUnique({
                            where: {
                                email: reAllocation.email,
                            },
                        })
                        if (!user) continue
                        rewards.push({
                            order_id: orderRecord.order_id,
                            user: user.username_in_be,
                            role: reAllocation.allocate_role,
                            expected_role: reAllocation.allocate_role,
                            token: process.env.GIGGLE_LEGAL_USDC,
                            ticker: "usdc",
                            lock_days: 0,
                            wallet_address: user.wallet_address,
                            rewards: reAllocatedAmount,
                            start_allocate: currentDate,
                            end_allocate: currentDate, //usdc is released immediately
                            released_per_day: reAllocatedAmount,
                            released_rewards: reAllocatedAmount,
                            locked_rewards: 0,
                            allocate_snapshot: modelSnapshot as any,
                            withdraw_rewards: 0,
                            note: `Allocated to ${user.username_in_be} ${reAllocation.percent}% of the ip holder revenue`,
                            remark: remark,
                        })
                        usdcRewards = usdcRewards.minus(reAllocatedAmount)
                    }
                    usdcRewards = Decimal.max(usdcRewards, new Decimal(0))
                }
                //if order buyback_after_paid is true, we no need allocate usdc to buyback account
                if (orderRecord.buyback_after_paid && actualAllocateRole === RewardAllocateRoles.BUYBACK) {
                    this.logger.warn(
                        `Order ${orderRecord.order_id} is already buyback, no need allocate usdc to buyback account`,
                    )
                    usdcRewards = new Decimal(0)
                }
                if (usdcRewards.gt(0)) {
                    rewards.push({
                        order_id: orderRecord.order_id,
                        user: user,
                        role: actualAllocateRole,
                        expected_role: expectedAllocateRole,
                        token: process.env.GIGGLE_LEGAL_USDC,
                        ticker: "usdc",
                        lock_days: 0,
                        wallet_address: address,
                        rewards: usdcRewards,
                        start_allocate: currentDate,
                        end_allocate: currentDate, //usdc is released immediately
                        released_per_day: usdcRewards,
                        released_rewards: usdcRewards,
                        locked_rewards: 0,
                        allocate_snapshot: modelSnapshot as any,
                        withdraw_rewards: 0,
                        note: note,
                        remark: remark,
                    })
                }
            } else {
                let buybackNote = note
                //we only allocate token to user not buyback
                if (actualAllocateRole !== RewardAllocateRoles.BUYBACK) {
                    //check balance
                    let rewardTokenAmount = rewardUSDAmount.div(unitPrice)
                    let tokenNote = note
                    //check balance
                    if (rewardTokenAmount.gt(currentRewardPoolBalance)) {
                        rewardTokenAmount = currentRewardPoolBalance
                        tokenNote = tokenNote + "Reward pool balance is not enough, only allocate part of the rewards"
                    }

                    currentRewardPoolBalance = Decimal.max(
                        currentRewardPoolBalance.minus(rewardTokenAmount),
                        new Decimal(0),
                    )

                    rewards.push({
                        order_id: orderRecord.order_id,
                        user: user,
                        role: actualAllocateRole,
                        expected_role: expectedAllocateRole,
                        token: modelSnapshot.token,
                        ticker: modelSnapshot.ticker,
                        lock_days: 180,
                        wallet_address: address,
                        rewards: rewardTokenAmount,
                        start_allocate: currentDate,
                        end_allocate: releaseEndTime,
                        released_per_day: rewardTokenAmount.div(180), //token rewards is released in 180 days
                        released_rewards: 0,
                        locked_rewards: rewardTokenAmount,
                        allocate_snapshot: modelSnapshot as any,
                        withdraw_rewards: 0,
                        note: tokenNote,
                        remark: remark,
                    })
                    buybackNote = `We need to allocate ${rewardTokenAmount} ${modelSnapshot.ticker} to the ${expectedAllocateRole} in order to give the ${actualAllocateRole} the corresponding token rewards.`
                    this.logger.debug(`ORDER ${orderRecord.order_id}, buyback note: ${buybackNote}`)
                    this.logger.debug(
                        `ORDER ${orderRecord.order_id}, reward token amount: ${rewardTokenAmount.toString()}`,
                    )
                    allocatedTokenAmount = allocatedTokenAmount.plus(rewardTokenAmount)
                }

                //whatever the role is, we need to allocate usdc to buyback account
                rewards.push({
                    order_id: orderRecord.order_id,
                    user: "",
                    role: RewardAllocateRoles.BUYBACK,
                    expected_role: expectedAllocateRole,
                    token: process.env.GIGGLE_LEGAL_USDC,
                    ticker: "usdc",
                    lock_days: 0,
                    wallet_address: rewardPool.buyback_address,
                    rewards: rewardUSDAmount,
                    start_allocate: currentDate,
                    end_allocate: currentDate,
                    released_per_day: rewardUSDAmount,
                    released_rewards: rewardUSDAmount,
                    locked_rewards: 0,
                    allocate_snapshot: modelSnapshot as any,
                    withdraw_rewards: 0,
                    note: buybackNote,
                    remark: remark,
                })
            }
            allocatedUSDCAmount = allocatedUSDCAmount.plus(rewardUSDAmount)
        }

        //ensure allocated usd amount is not greater than the order original amount, if greater, we need to minus the platform rewards
        const orderOriginalAmount = new Decimal(orderRecord.amount).minus(freeCreditAmount).div(100)
        if (allocatedUSDCAmount.gt(orderOriginalAmount)) {
            //minus platform rewards
            let newPlatformRewards = platformRewards.minus(allocatedUSDCAmount.minus(orderOriginalAmount))
            if (newPlatformRewards.lt(0)) {
                throw new BadRequestException(
                    `Platform rewards is not enough for order ${orderRecord.order_id}, please check the all you allocated usd amount`,
                )
            }
            //replace platform rewards
            const rewardIndex = rewards.findIndex((reward) => reward.role === RewardAllocateRoles.PLATFORM)
            if (rewardIndex !== -1) {
                rewards[rewardIndex].rewards = newPlatformRewards
                rewards[rewardIndex].released_rewards = newPlatformRewards
                rewards[rewardIndex].released_per_day = newPlatformRewards
            }
        }

        // check pool balance
        if (rewardPool.current_balance.lt(allocatedTokenAmount)) {
            throw new BadRequestException("Reward pool balance is not enough")
        }

        //if order is paid by wallet, we need confirm it first
        if (orderRecord.paid_method === PaymentMethod.WALLET) {
            const paidSn = (orderRecord.wallet_paid_detail as any)?.paid_detail?.sn
            if (paidSn) {
                const walletPaidCallback = await this.giggleService.paymentCallback({
                    sn: paidSn,
                    status: ConfirmStatus.CONFIRMED,
                })
                await this.prisma.orders.update({
                    where: { order_id: orderRecord.order_id },
                    data: {
                        wallet_paid_detail: {
                            ...(orderRecord.wallet_paid_detail as any),
                            callback_detail: walletPaidCallback as any,
                        },
                    },
                })
            }
        }

        //create rewards for the order
        await this.prisma.$transaction(async (tx) => {
            await tx.orders.update({
                where: { id: orderRecord.id },
                data: {
                    current_status: OrderStatus.REWARDS_RELEASED,
                },
            })
            const newPoolInfo = await tx.reward_pools.update({
                data: {
                    current_balance: {
                        decrement: allocatedTokenAmount,
                    },
                    rewarded_amount: {
                        increment: allocatedTokenAmount,
                    },
                },
                where: {
                    id: rewardPool.id,
                },
            })
            const statement = await tx.reward_pool_statement.create({
                data: {
                    token: modelSnapshot.token,
                    widget_tag: orderRecord.widget_tag,
                    amount: allocatedTokenAmount.mul(new Decimal(-1)),
                    usd_revenue: orderOriginalAmount,
                    unit_price: modelSnapshot.unit_price,
                    request_id: uuidv4(),
                    related_order_id: orderRecord.order_id,
                    type: "released",
                    current_balance: newPoolInfo.current_balance,
                },
            })
            await tx.user_rewards.createMany({
                data: rewards.map((reward) => ({
                    ...reward,
                    statement_id: statement.id,
                })),
            })
        })

        //todo: settle rewards
        return this.mapRewardsDetail(
            await this.prisma.user_rewards.findMany({
                where: {
                    order_id: orderRecord.order_id,
                },
                include: {
                    user_info: true,
                },
            }),
        )
    }

    _calculateUSDCRewards(reward: RewardAllocateRatio, amount: Decimal): Decimal {
        return amount.mul(new Decimal(reward.ratio)).div(100)
    }

    async getUser(
        orderRecord: orders,
        allocateRatio: RewardAllocateRatio,
        ipHolder: string,
        buybackAddress: string,
    ): Promise<{
        user: string
        address: string
        actualAllocateRole: RewardAllocateRoles
        expectedAllocateRole: RewardAllocateRoles
        note: string
        remark: string
    }> {
        switch (allocateRatio.role) {
            case RewardAllocateRoles.BUYBACK:
                return {
                    user: "",
                    address: buybackAddress,
                    expectedAllocateRole: RewardAllocateRoles.BUYBACK,
                    actualAllocateRole: RewardAllocateRoles.BUYBACK,
                    note: "",
                    remark: allocateRatio?.remark || "",
                }
            case RewardAllocateRoles.IPHOLDER:
                const user = await this.prisma.users.findUnique({
                    where: {
                        username_in_be: ipHolder,
                    },
                })
                return {
                    user: ipHolder,
                    address: user?.wallet_address || "",
                    expectedAllocateRole: RewardAllocateRoles.IPHOLDER,
                    actualAllocateRole: RewardAllocateRoles.IPHOLDER,
                    note: "",
                    remark: allocateRatio?.remark || "",
                }
            case RewardAllocateRoles.PLATFORM:
                return {
                    user: "",
                    address: process.env.PLATFORM_WALLET || "",
                    expectedAllocateRole: RewardAllocateRoles.PLATFORM,
                    actualAllocateRole: RewardAllocateRoles.PLATFORM,
                    note: "",
                    remark: allocateRatio?.remark || "",
                }
            /*
            case RewardAllocateRoles.INVITER:
                if (!orderRecord.from_source_link) {
                    return {
                        user: "",
                        address: buybackAddress,
                        expectedAllocateRole: RewardAllocateRoles.INVITER,
                        actualAllocateRole: RewardAllocateRoles.BUYBACK,
                        note: "Inviter not found, reward to buyback wallet",
                    }
                }

                //new user and first order
                const link = await this.prisma.app_links.findFirst({
                    where: {
                        unique_str: orderRecord.from_source_link,
                    },
                })

                if (!link) {
                    return {
                        user: "",
                        address: buybackAddress,
                        expectedAllocateRole: RewardAllocateRoles.INVITER,
                        actualAllocateRole: RewardAllocateRoles.BUYBACK,
                        note: "Inviter not found, reward to buyback wallet",
                    }
                }

                if (link && link.creator === orderRecord.owner) {
                    return {
                        user: "",
                        address: "",
                        expectedAllocateRole: RewardAllocateRoles.INVITER,
                        actualAllocateRole: RewardAllocateRoles.INVITER,
                        note: "Can not invite yourself",
                    }
                }

                const user = await this.prisma.users.findFirst({
                    where: {
                        username_in_be: orderRecord.owner,
                    },
                })

                //check if user is invited by link.
                if (!user.from_source_link) {
                    return {
                        user: "",
                        address: buybackAddress,
                        expectedAllocateRole: RewardAllocateRoles.INVITER,
                        actualAllocateRole: RewardAllocateRoles.BUYBACK,
                        note: "Inviter not found, reward to buyback wallet",
                    }
                }

                let isFirstOrder = false
                const orders = await this.prisma.orders.findMany({
                    where: {
                        owner: user.username_in_be,
                        current_status: {
                            in: [OrderStatus.COMPLETED, OrderStatus.REWARDS_RELEASED],
                        },
                    },
                    orderBy: {
                        id: "asc",
                    },
                    take: 1,
                })

                if (orders && orders.length > 0 && orders[0].id === orderRecord.id) {
                    isFirstOrder = true
                }

                const inviteUsersLink = await this.prisma.app_links.findFirst({
                    where: {
                        unique_str: user.from_source_link,
                    },
                })

                if (inviteUsersLink && isFirstOrder && inviteUsersLink.creator === link.creator) {
                    return {
                        user: link.creator,
                        address: "",
                        expectedAllocateRole: RewardAllocateRoles.INVITER,
                        actualAllocateRole: RewardAllocateRoles.INVITER,
                        note: "",
                    }
                } else {
                    return {
                        user: "",
                        address: buybackAddress,
                        expectedAllocateRole: RewardAllocateRoles.INVITER,
                        actualAllocateRole: RewardAllocateRoles.BUYBACK,
                        note: "Inviter not found, reward to buyback wallet",
                    }
                }

            case RewardAllocateRoles.DEVELOPER:
                if (!orderRecord.widget_tag) {
                    return {
                        user: "",
                        address: buybackAddress,
                        expectedAllocateRole: RewardAllocateRoles.DEVELOPER,
                        actualAllocateRole: RewardAllocateRoles.BUYBACK,
                        note: "Widget tag not found, reward to buyback wallet",
                    }
                }
                const widget = await this.prisma.widgets.findFirst({
                    where: {
                        tag: orderRecord.widget_tag,
                    },
                })
                if (!widget) {
                    return {
                        user: "",
                        address: buybackAddress,
                        expectedAllocateRole: RewardAllocateRoles.DEVELOPER,
                        actualAllocateRole: RewardAllocateRoles.BUYBACK,
                        note: "Widget not found, reward to buyback wallet",
                    }
                }
                return {
                    user: widget.author,
                    address: "",
                    expectedAllocateRole: RewardAllocateRoles.DEVELOPER,
                    actualAllocateRole: RewardAllocateRoles.DEVELOPER,
                    note: "",
                }
            */
            case RewardAllocateRoles.CUSTOMIZED:
                return {
                    user: "",
                    address: allocateRatio.address,
                    expectedAllocateRole: RewardAllocateRoles.CUSTOMIZED,
                    actualAllocateRole: RewardAllocateRoles.CUSTOMIZED,
                    note: "",
                    remark: allocateRatio?.remark || "",
                }
            default:
                return {
                    user: "",
                    address: buybackAddress,
                    expectedAllocateRole: RewardAllocateRoles.BUYBACK,
                    actualAllocateRole: RewardAllocateRoles.BUYBACK,
                    note: "unknown role, reward to buyback wallet",
                    remark: allocateRatio?.remark || "",
                }
        }
    }

    //@Cron(CronExpression.EVERY_MINUTE)
    async bindAllOrdersToRewardPool() {
        const orders = await this.prisma.orders.findMany({
            where: {
                current_status: OrderStatus.COMPLETED,
                related_reward_id: null,
            },
        })
        for (const order of orders) {
            try {
                await this.bindRewardPool({ order_id: order.order_id })
            } catch (error) {
                this.logger.error(`Error binding order ${order.order_id} to reward pool: ${error}`)
                continue
            }
        }
    }

    //@Cron(CronExpression.EVERY_MINUTE)
    async releaseAllOrders() {
        const orders = await this.prisma.orders.findMany({
            where: {
                current_status: OrderStatus.COMPLETED,
                related_reward_id: { not: null },
            },
        })
        for (const order of orders) {
            try {
                await this.releaseRewards({ order_id: order.order_id })
            } catch (error) {
                this.logger.error(`Error releasing rewards for order ${order.order_id}: ${error}`)
                continue
            }
        }
    }

    private async _deleteOrder(orderId: string): Promise<void> {
        const order = await this.prisma.orders.findUnique({
            where: { order_id: orderId },
        })

        if (!order) {
            this.logger.warn(`Order ${orderId} not found`)
            return
        }

        if (![OrderStatus.PENDING, OrderStatus.CANCELLED].includes(order.current_status as OrderStatus)) {
            this.logger.warn(`Order ${orderId} is not pending or cancelled, can not delete`)
            return
        }

        await this.prisma.orders.delete({
            where: { order_id: orderId },
        })
    }

    @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
    async settleUserRewards() {
        if (process.env.TASK_SLOT != "1") {
            return
        }

        try {
            this.logger.log("Settling user rewards")
            const result = await this.prisma.$queryRaw`
update user_rewards r join (select id,
                                   truncate(least(datediff(current_date, start_allocate) *
                                                  truncate((rewards / greatest(1, datediff(end_allocate, start_allocate))),6),
                                                  rewards), 6) as r_amount
                            from user_rewards) u
    on r.id = u.id
set r.released_rewards=u.r_amount,
    r.locked_rewards=r.rewards - u.r_amount
where r.ticker != 'usdc'
  and r.end_allocate > r.start_allocate
  and r.end_allocate >= current_date;
            `
            this.logger.log(`Settled result: ${result}`)
        } catch (error) {
            this.logger.error(`Error settling user rewards: ${error}`)
        }
    }

    //update user_rewards_withdraw
    async updateUserRewardsWithdraw() {}
}

/** The ids stored on an order by `validatePriorityFreeCreditIssueIds`, in order. */
function priorityFreeCreditIssueIdsOf(order: orders): number[] {
    const ids = order.priority_free_credit_issue_ids
    return Array.isArray(ids) ? ids.filter((id): id is number => Number.isInteger(id)) : []
}
