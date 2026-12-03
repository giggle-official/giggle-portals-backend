import { closeApp, CreditService, get, OrderService } from "./helpers/app"
import { cleanupFixtures, closeDb, db } from "./helpers/db"
import { APP, EMAIL, seedWorld, USER, WIDGET } from "./helpers/fixtures"
import { describeItest } from "./helpers/itest"

describeItest("free-credit-only orders", () => {
    let credit: CreditService
    let orders: OrderService
    let subscriptionId: number

    const user = { usernameShorted: USER, email: EMAIL, app_id: APP } as never
    const widget = { developer_info: { tag: WIDGET } } as never
    const orderRow = (order_id: string) => db().orders.findUniqueOrThrow({ where: { order_id } })
    const balance = async () => (await credit.getUserCredits(USER)).total_credit_balance_precise
    const issueFree = async (amount: number) =>
        (await credit.issueFreeCredit({ email: EMAIL, amount }, widget)).issue_id

    beforeAll(async () => {
        await db().app_bind_widgets.deleteMany({ where: { app_id: APP } })
        await cleanupFixtures()
        await db().apps.upsert({ where: { app_id: APP }, create: { app_id: APP }, update: {} })
        await seedWorld({ balance: 300 })
        await db().app_bind_widgets.create({ data: { app_id: APP, widget_tag: WIDGET } })
        // Of the initial balance, 100 is subscription credit and 200 is paid credit.
        const subscription = await db().widget_subscription_credit_issues.create({
            data: {
                user_id: USER,
                widget_tag: WIDGET,
                subscription_id: WIDGET,
                current_balance: 100,
                current_balance_precise: 100,
                is_issue: true,
            },
        })
        subscriptionId = subscription.id
        credit = await get(CreditService)
        orders = await get(OrderService)
    })

    afterAll(async () => {
        await db().app_bind_widgets.deleteMany({ where: { app_id: APP } })
        await cleanupFixtures()
        await db().apps.deleteMany({ where: { app_id: APP } })
        await closeApp()
        await closeDb()
    })

    it("defaults to allowing paid credit and refuses incompatible options", async () => {
        const { order_id } = await orders.createOrder({ amount: 1, allow_free_credit: false }, user)
        expect(await orderRow(order_id)).toMatchObject({ allow_paid_credit: true, allow_free_credit: false })
        await expect(
            orders.createOrder({ amount: 1, allow_paid_credit: false, allow_free_credit: false }, user),
        ).rejects.toThrow("cannot both be false")
        await expect(
            orders.createOrder(
                { amount: 1, allow_paid_credit: false, allowed_payment_methods: ["wallet"] as never },
                user,
            ),
        ).rejects.toThrow("requires credit to be an allowed payment method")
    })

    it("refuses payment when live free credit is insufficient and keeps the order pending", async () => {
        const expired = await issueFree(50)
        await db().free_credit_issues.update({ where: { id: expired }, data: { expire_date: new Date("2000-01-01") } })
        await issueFree(5)
        const before = await balance()
        const { order_id } = await orders.createOrder({ amount: 10, allow_paid_credit: false }, user)

        await expect(orders.payCreditOrder({ order_id }, user)).rejects.toThrow("Insufficient free credit balance")
        expect(await orderRow(order_id)).toMatchObject({ current_status: "pending" })
        expect(await db().credit_statements.count({ where: { order_id } })).toBe(0)
        expect(await balance()).toBe(before)
    })

    it("spends only free credit, honoring priority issues and debiting a concurrent payment once", async () => {
        const priority = await issueFree(10.25)
        await issueFree(60)
        const before = await balance()
        const { order_id, supported_payment_method } = await orders.createOrder(
            { amount: 30.25, allow_paid_credit: false, priority_free_credit_issue_ids: [priority] },
            user,
        )
        expect(supported_payment_method).toEqual(["credit"])
        expect(await orderRow(order_id)).toMatchObject({ allow_paid_credit: false, allow_free_credit: true })
        await expect(orders.payCreditLineOrder({ order_id }, user)).rejects.toThrow("not supported")

        const results = await Promise.allSettled([
            orders.payCreditOrder({ order_id }, user),
            orders.payCreditOrder({ order_id }, user),
        ])
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)

        const statements = await db().credit_statements.findMany({ where: { order_id }, orderBy: { id: "asc" } })
        expect(statements[0].free_credit_issue_id).toBe(priority)
        expect(statements.every((statement) => statement.is_free_credit)).toBe(true)
        expect(statements.reduce((sum, statement) => sum + Number(statement.amount_precise), 0)).toBe(-30.25)
        expect(Number((await orderRow(order_id)).free_credit_paid_precise)).toBe(30.25)
        expect(await balance()).toBe(before - 30.25)
        const subscription = await db().widget_subscription_credit_issues.findUniqueOrThrow({
            where: { id: subscriptionId },
        })
        expect(Number(subscription.current_balance_precise)).toBe(100)
    })
})
