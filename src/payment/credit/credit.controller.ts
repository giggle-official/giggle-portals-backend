import {
    Body,
    Controller,
    Param,
    Post,
    Req,
    UseGuards,
    Get,
    Query,
    BadRequestException,
    ForbiddenException,
} from "@nestjs/common"
import { CreditService } from "./credit.service"
import {
    AdminReverseStatementDto,
    AdminReverseStatementResponseDto,
    CancelWidgetSubscriptionDto,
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
    AdminSetTransferLimitDto,
    UpdateWidgetSubscriptionsDto,
    UserCreditBalanceDto,
    WidgetConsumptionQueryDto,
    WidgetConsumptionResponseDto,
} from "./credit.dto"
import { Request } from "express"
import { UserJwtExtractDto } from "src/user/user.controller"
import { OrderDetailDto } from "../order/order.dto"
import { AuthGuard } from "@nestjs/passport"
import { ApiOperation, ApiResponse, ApiBody, ApiTags, ApiExcludeEndpoint, ApiHeader } from "@nestjs/swagger"
import { IsAdminGuard } from "src/auth/is_admin.guard"
import { IsWidgetGuard } from "src/auth/is_widget.guard"
import { CheckWidgetPolicies, WidgetPoliciesGuard } from "src/guards/widget-policies.guard"
import { WIDGET_PERMISSIONS_LIST } from "src/casl/casl-ability.factory/widget-casl-ability.factory"

@Controller("/api/v1/credit")
export class CreditController {
    constructor(private readonly creditService: CreditService) {}

    @Get("/balance")
    @ApiTags("Credit")
    @ApiOperation({ summary: "Get user credit balance", tags: ["Credit"] })
    @ApiResponse({
        type: UserCreditBalanceDto,
    })
    @UseGuards(AuthGuard("jwt"))
    async getUserCredits(@Req() req: Request) {
        const user = req.user as UserJwtExtractDto
        return this.creditService.getUserCredits(user.usernameShorted)
    }

    @Post("/top-up")
    @ApiOperation({ summary: "Create a top up credit order", tags: ["Credit"] })
    @ApiResponse({
        type: OrderDetailDto,
    })
    @ApiBody({
        type: TopUpDto,
    })
    @UseGuards(AuthGuard("jwt"))
    async topUp(@Body() body: TopUpDto, @Req() req: Request) {
        return this.creditService.topUp(body, req.user as UserJwtExtractDto)
    }

    @Post("/transfer")
    @ApiTags("Credit")
    @ApiOperation({
        summary: "Transfer credit to another account",
        description:
            "Moves paid and subscription credit to another account. Free credit cannot be transferred. " +
            "The recipient must already exist. Send the same `request_id` again to retry safely.",
        tags: ["Credit"],
    })
    @ApiResponse({ type: TransferCreditResponseDto })
    @ApiBody({ type: TransferCreditDto })
    @UseGuards(AuthGuard("jwt"))
    async transferCredit(@Body() body: TransferCreditDto, @Req() req: Request) {
        return this.creditService.transferCredit(body, req.user as UserJwtExtractDto)
    }

    @Get("/transfer-limit")
    @ApiTags("Credit")
    @ApiOperation({
        summary: "Transfer caps and what is left of them today",
        tags: ["Credit"],
    })
    @ApiResponse({ type: TransferLimitDto })
    @UseGuards(AuthGuard("jwt"))
    async getTransferLimit(@Req() req: Request) {
        const user = req.user as UserJwtExtractDto
        return this.creditService.getTransferLimit(user.usernameShorted)
    }

    @Post("/admin/users/:user/transfer-limit")
    @ApiExcludeEndpoint()
    @UseGuards(IsAdminGuard)
    async adminSetTransferLimit(
        @Param("user") user: string,
        @Body() body: AdminSetTransferLimitDto,
        @Req() req: Request,
    ) {
        return this.creditService.adminSetTransferLimit(user, body, req.user as UserJwtExtractDto)
    }

    @Get("/statement")
    @ApiOperation({ summary: "Get credit statements", tags: ["Credit"] })
    @ApiResponse({
        type: GetStatementsResponseDto,
    })
    @UseGuards(AuthGuard("jwt"))
    async getStatements(@Query() query: GetStatementQueryDto, @Req() req: Request) {
        return this.creditService.getStatements(query, req.user as UserJwtExtractDto)
    }

    @Get("/statement/daily")
    @ApiOperation({
        summary: "Daily totals for a balance statement",
        description:
            "One row per calendar day over the user's whole balance ledger, for a settlement month, plus the " +
            "opening and closing balance. Amounts keep the ledger's signs, so spending is negative. `offset` " +
            "decides which calendar day a statement falls on and defaults to UTC; a Beijing settlement month " +
            "passes `+08:00`. A widget token holding `can_grant_credit_line` may read another user by `email`.",
        tags: ["Credit"],
    })
    @ApiResponse({ type: GetDailyStatementResponseDto })
    @UseGuards(AuthGuard("jwt"))
    async getDailyStatements(@Query() query: GetDailyStatementQueryDto, @Req() req: Request) {
        return this.creditService.getDailyStatements(query, req.user as UserJwtExtractDto)
    }

    @Post("/issue-free-credit")
    @ApiOperation({
        summary: "Issue free credit",
        description: "Issue free credit to a user, you must be use widget jwt to call this api",
        tags: ["Credit"],
    })
    @ApiResponse({
        type: IssueFreeCreditResponseDto,
    })
    @ApiBody({
        type: IssueFreeCreditDto,
    })
    @UseGuards(IsWidgetGuard, WidgetPoliciesGuard)
    @CheckWidgetPolicies((abilities) => abilities.can(WIDGET_PERMISSIONS_LIST.CAN_ISSUE_FREE_CREDIT))
    async issueFreeCredit(@Body() body: IssueFreeCreditDto, @Req() req: Request) {
        return this.creditService.issueFreeCredit(body, req.user as UserJwtExtractDto)
    }

    @Post("/free-credit-issues/:id/expire")
    @ApiOperation({
        summary: "Expire a free credit issue now",
        description:
            "Takes back what is left of a free credit issue your widget issued, immediately rather than at its " +
            "expire date: the remainder comes off the user's balance and the issue is dated today, so a later " +
            "refund does not put it back. You must use widget jwt to call this api",
        tags: ["Credit"],
    })
    @ApiBody({ type: ExpireFreeCreditIssueDto })
    @ApiResponse({ type: ExpireFreeCreditIssueResponseDto })
    @UseGuards(IsWidgetGuard, WidgetPoliciesGuard)
    @CheckWidgetPolicies((abilities) => abilities.can(WIDGET_PERMISSIONS_LIST.CAN_ISSUE_FREE_CREDIT))
    async expireFreeCreditIssue(
        @Param("id") id: string,
        @Body() body: ExpireFreeCreditIssueDto,
        @Req() req: Request,
    ): Promise<ExpireFreeCreditIssueResponseDto> {
        const caller = req.user as UserJwtExtractDto
        const widgetTag = caller.developer_info?.tag
        if (!widgetTag) {
            throw new ForbiddenException("You are not an authorized developer")
        }
        return this.creditService.expireFreeCreditIssue(parseIssueId(id), body, caller, { widgetTag })
    }

    @Post("/admin/free-credit-issues/:id/expire")
    @ApiTags("Credit")
    @ApiOperation({
        summary: "Expire any free credit issue now",
        description: "The widget expire endpoint without the restriction to the caller's own issues. Admin only.",
        tags: ["Credit"],
    })
    @UseGuards(IsAdminGuard)
    @ApiBody({ type: ExpireFreeCreditIssueDto })
    @ApiResponse({ type: ExpireFreeCreditIssueResponseDto })
    async adminExpireFreeCreditIssue(
        @Param("id") id: string,
        @Body() body: ExpireFreeCreditIssueDto,
        @Req() req: Request,
    ): Promise<ExpireFreeCreditIssueResponseDto> {
        return this.creditService.expireFreeCreditIssue(parseIssueId(id), body, req.user as UserJwtExtractDto)
    }

    @Post("/issue-credit")
    @ApiOperation({
        summary: "Issue credit",
        description: "Issue credit to a user, you must be use widget jwt to call this api",
        tags: ["Credit"],
    })
    @CheckWidgetPolicies((abilities) => abilities.can(WIDGET_PERMISSIONS_LIST.CAN_ISSUE_TOKEN))
    @UseGuards(IsWidgetGuard)
    @ApiResponse({
        type: UserCreditBalanceDto,
    })
    @ApiBody({
        type: PayTopUpOrderDto,
    })
    @ApiResponse({
        schema: {
            type: "object",
            properties: {
                success: {
                    type: "boolean",
                },
            },
        },
    })
    async payTopUpOrder(@Body() body: PayTopUpOrderDto, @Req() request: Request) {
        return this.creditService.payTopUpOrder(body, request.user as UserJwtExtractDto)
    }

    @Get("/credit-statictics")
    @ApiOperation({ summary: "Get credit statictics", tags: ["Credit"] })
    @UseGuards(IsWidgetGuard)
    async getCreditStatictics(@Req() req: Request) {
        const widgetTag = (req.user as UserJwtExtractDto).developer_info?.tag
        if (!widgetTag) {
            throw new BadRequestException("Widget tag is required")
        }
        return this.creditService.getCreditStatictics(widgetTag)
    }

    @Get("/widget-consumption")
    @ApiTags("Credit")
    @ApiOperation({
        summary: "Per-user credit and consumption for one widget",
        description:
            "Credit granted counts every widget, because a credit balance is global; consumption counts only " +
            "this widget's orders. Emails are masked, and internal staff accounts are excluded. Admin only.",
        tags: ["Credit"],
    })
    @UseGuards(IsAdminGuard)
    @ApiHeader({ name: "x-api-key", required: true })
    @ApiResponse({ type: WidgetConsumptionResponseDto })
    async getWidgetConsumption(@Query() query: WidgetConsumptionQueryDto): Promise<WidgetConsumptionResponseDto> {
        return this.creditService.getWidgetConsumption(query)
    }

    @Post("/admin/statements/:id/reverse")
    @ApiTags("Credit")
    @ApiOperation({
        summary: "Reverse a top-up statement",
        description:
            "Appends a top_up statement with the amount negated, linked to the original through reversal_of / " +
            "reversed_by, takes the credit off the user's balance (which may go negative), and cancels the top-up " +
            "order. Nothing is deleted. Only top_up statements, once each. Admin only.",
        tags: ["Credit"],
    })
    @UseGuards(IsAdminGuard)
    @ApiBody({ type: AdminReverseStatementDto })
    @ApiResponse({ type: AdminReverseStatementResponseDto })
    async adminReverseStatement(
        @Param("id") id: string,
        @Body() body: AdminReverseStatementDto,
        @Req() req: Request,
    ): Promise<AdminReverseStatementResponseDto> {
        const statementId = Number(id)
        if (!Number.isInteger(statementId) || statementId <= 0) {
            throw new BadRequestException("Invalid statement id")
        }
        return this.creditService.adminReverseStatement(statementId, body, req.user as UserJwtExtractDto)
    }

    @Post("/update-widget-subscriptions")
    @ApiOperation({
        summary: "Issue subscription credit",
        description: "Issue subscription credit to a user, you must be use widget jwt to call this api",
        tags: ["Credit"],
    })
    @UseGuards(IsWidgetGuard)
    @ApiResponse({
        type: UserCreditBalanceDto,
    })
    @ApiBody({
        type: UpdateWidgetSubscriptionsDto,
    })
    async updateWidgetSubscriptions(@Body() body: UpdateWidgetSubscriptionsDto, @Req() req: Request) {
        return this.creditService.updateWidgetSubscriptions(body, req.user as UserJwtExtractDto)
    }

    @Post("/cancel-widget-subscription")
    @ApiOperation({
        summary: "Cancel widget subscription",
        description:
            "Cancel a user's widget subscription. Removes the subscription and all unissued credits. Issued credits will expire naturally.",
        tags: ["Credit"],
    })
    @UseGuards(IsWidgetGuard)
    @ApiBody({
        type: CancelWidgetSubscriptionDto,
    })
    async cancelWidgetSubscription(@Body() body: CancelWidgetSubscriptionDto, @Req() req: Request) {
        return this.creditService.cancelWidgetSubscription(body.user_id, req.user as UserJwtExtractDto)
    }
}

function parseIssueId(id: string): number {
    const issueId = Number(id)
    if (!Number.isInteger(issueId) || issueId <= 0) {
        throw new BadRequestException("Invalid free credit issue id")
    }
    return issueId
}
