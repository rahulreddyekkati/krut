/**
 * End-to-end check of the payroll lock & prior-period adjustments against a SCRATCH SQLite
 * database. Drives the real Pay Reports summary route and the paid (lock/unlock) route
 * through the spec's example plus the edge cases around a cycle boundary.
 *
 * Refuses to run against anything but an empty local file database. From apps/web:
 *
 *   DB=/abs/path/test.db
 *   TURSO_DATABASE_URL="" ORIGINAL_DATABASE_URL="" DATABASE_URL="file:$DB" \
 *     ../../node_modules/.bin/prisma db push --schema ../../prisma/schema.prisma --skip-generate
 *   TURSO_DATABASE_URL="" ORIGINAL_DATABASE_URL="" DATABASE_URL="file:$DB" \
 *     npx tsx --tsconfig tsconfig.json scripts/payroll-lock-e2e.ts
 */
if (process.env.TURSO_DATABASE_URL || process.env.ORIGINAL_DATABASE_URL || !process.env.DATABASE_URL?.startsWith("file:")) {
    console.error("Refusing to run: needs TURSO_DATABASE_URL=\"\" ORIGINAL_DATABASE_URL=\"\" and DATABASE_URL=file:/…");
    process.exit(2);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || "payroll-e2e-secret";

// A controllable clock: `new Date()` and `Date.now()` return `fakeNow`.
const RealDate = Date;
let fakeNow = RealDate.parse("2026-10-01T19:17:00.000Z");
class FakeDate extends RealDate {
    constructor(...args: any[]) {
        if (args.length === 0) super(fakeNow);
        else super(...(args as [any]));
    }
    static now() { return fakeNow; }
}
(globalThis as any).Date = FakeDate;
const setNow = (iso: string) => { fakeNow = RealDate.parse(iso); };

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
    const ok = typeof expected === "number" && typeof actual === "number"
        ? Math.abs(actual - expected) < 0.005
        : actual === expected;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n        expected ${expected}\n        actual   ${actual}`}`);
};

async function main() {
    const { NextRequest } = await import("next/server");
    const { default: prisma } = await import("@/lib/prisma");
    const { encrypt } = await import("@/lib/session");
    const report = await import("@/app/api/admin/reports/payroll/route");
    const paid = await import("@/app/api/admin/reports/payroll/paid/route");
    const { payrollNoticeForRate, payrollNoticeForShift, getCycleLockInfo } = await import("@/lib/payrollLock");

    if ((await prisma.user.count()) !== 0) {
        console.error("Refusing to run: the database is not empty. Use a fresh scratch file.");
        process.exit(2);
    }

    const admin = await prisma.user.create({ data: { email: "admin@test", password: "x", name: "Admin", role: "ADMIN", status: "ACTIVE" } });
    const market = await prisma.market.create({ data: { name: "Chicago", timezone: "America/Chicago" } });
    const store = await prisma.store.create({
        data: { name: "Store", address: "1 Main St", latitude: 41, longitude: -87, radius: 100, timezone: "America/Chicago", marketId: market.id },
    });
    const hector = await prisma.user.create({
        data: { email: "hector@test", password: "x", name: "Hector Gonzalez", role: "WORKER", status: "ACTIVE", marketId: market.id, hourlyWage: 30 },
    });
    await prisma.payRateHistory.create({ data: { workerId: hector.id, hourlyWage: 30, effectiveFrom: new RealDate("2026-09-01T00:00:00.000Z") } });

    const H = 3600_000;
    const shift = async (day: string, startUtc: string, hours: number, recap: null | { status: string; reimbursement?: number; submittedAt?: string; approvedAt?: string }, createdAt?: string) => {
        const clockIn = new RealDate(startUtc);
        // One job per shift: (worker, job, date) is unique, and two shifts share Oct 15.
        const job = await prisma.job.create({
            data: { title: `Demo ${day} ${startUtc}`, startTimeStr: "10:00", endTimeStr: "18:00", storeId: store.id, marketId: market.id, creatorId: admin.id },
        });
        const a = await prisma.jobAssignment.create({
            data: {
                jobId: job.id, workerId: hector.id, date: new RealDate(`${day}T00:00:00.000Z`),
                clockIn, clockOut: new RealDate(clockIn.getTime() + hours * H), workedHours: hours,
                status: recap?.status === "APPROVED" ? "COMPLETED" : "RECAP_PENDING",
                ...(createdAt ? { createdAt: new RealDate(createdAt) } : {}),
            },
        });
        if (recap) {
            await prisma.recap.create({
                data: {
                    jobId: job.id, assignmentId: a.id, consumersAttended: 1, consumersSampled: 1,
                    reimbursement: recap.reimbursement ?? 0, status: recap.status,
                    submittedAt: new RealDate(recap.submittedAt ?? startUtc),
                    approvedAt: recap.approvedAt ? new RealDate(recap.approvedAt) : null,
                },
            });
        }
        return a;
    };

    // Minted per request: the fake clock jumps weeks ahead and a session token would expire.
    const req = async (url: string, method: string, body?: unknown) =>
        new NextRequest(`http://test${url}`, {
            method,
            headers: { Authorization: `Bearer ${await encrypt({ user: { id: admin.id } })}`, "Content-Type": "application/json", "x-timezone": "America/Chicago" },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
    const summary = async (start: string, end: string) => {
        const res = await report.GET(await req(`/api/admin/reports/payroll?startDate=${start}&endDate=${end}`, "GET"));
        const rows = await res.json();
        return rows.find((r: any) => r.id === hector.id);
    };
    const lock = async (start: string, end: string) =>
        paid.PUT(await req("/api/admin/reports/payroll/paid", "PUT", { startDate: start, endDate: end, paidAt: new RealDate(fakeNow).toISOString(), workers: [{ workerId: hector.id }] }));
    const unlock = async (start: string, end: string) =>
        paid.DELETE(await req("/api/admin/reports/payroll/paid", "DELETE", { startDate: start, endDate: end, workerIds: [hector.id] }));
    const changeRate = async (rate: number, effective: string) => {
        await prisma.payRateHistory.upsert({
            where: { workerId_effectiveFrom: { workerId: hector.id, effectiveFrom: new RealDate(`${effective}T00:00:00.000Z`) } },
            create: { workerId: hector.id, hourlyWage: rate, effectiveFrom: new RealDate(`${effective}T00:00:00.000Z`), createdAt: new RealDate(fakeNow) },
            update: { hourlyWage: rate, createdAt: new RealDate(fakeNow) },
        });
        await prisma.user.update({ where: { id: hector.id }, data: { hourlyWage: rate } });
    };

    // ── Spec example: Sep 16–30, 50.94 hrs at $30 + $84.36 reimbursement = $1,612.56 ──
    await shift("2026-09-17", "2026-09-17T15:00:00Z", 20, { status: "APPROVED", reimbursement: 84.36, approvedAt: "2026-09-18T15:00:00Z" });
    await shift("2026-09-22", "2026-09-22T15:00:00Z", 20, { status: "APPROVED", approvedAt: "2026-09-23T15:00:00Z" });
    const sep29 = await shift("2026-09-29", "2026-09-29T15:00:00Z", 10.94, { status: "APPROVED", approvedAt: "2026-09-30T15:00:00Z" });

    setNow("2026-09-30T20:00:00.000Z");
    check("can't lock Sep 16–30 before it ends", (await lock("2026-09-16", "2026-09-30")).status, 400);

    setNow("2026-10-01T19:17:00.000Z");
    check("lock Sep 16–30 (HTTP)", (await lock("2026-09-16", "2026-09-30")).status, 200);
    let sep = await summary("2026-09-16", "2026-09-30");
    check("Sep 16–30 locked at $1,612.56", sep.payForCycle, 1612.56);
    check("Sep 16–30 status", sep.lockStatus, "LOCKED");

    setNow("2026-10-01T20:00:00.000Z");
    await changeRate(35, "2026-09-16");
    check("rate-change notice mentions the paid cycle",
        (await payrollNoticeForRate(hector.id, new RealDate("2026-09-16T00:00:00.000Z")))?.includes("Sep 16–30, 2026"), true);
    sep = await summary("2026-09-16", "2026-09-30");
    check("Sep 16–30 unchanged after rate change", sep.payForCycle, 1612.56);
    let oct1 = await summary("2026-10-01", "2026-10-15");
    check("Oct 1–15 carries the $254.70 rate adjustment", oct1.adjWage, 254.7);

    // ── The user's scenario around the Oct 15/16 boundary ──
    await shift("2026-10-02", "2026-10-02T15:00:00Z", 8, { status: "APPROVED", reimbursement: 10, approvedAt: "2026-10-03T15:00:00Z" });
    const oct15NoRecap = await shift("2026-10-15", "2026-10-15T15:00:00Z", 6, null);
    // Overnight: starts 10pm Central on the 15th, ends 2am on the 16th → belongs to Oct 1–15.
    await shift("2026-10-15", "2026-10-16T03:00:00Z", 4, { status: "APPROVED", approvedAt: "2026-10-16T12:00:00Z" });
    // Worked on the 16th and recap filled the same morning, before the 1st–15th is paid.
    await shift("2026-10-16", "2026-10-16T13:00:00Z", 1, { status: "PENDING", submittedAt: "2026-10-16T14:30:00Z" });

    setNow("2026-10-16T01:00:00.000Z"); // 8pm Central, Oct 15 — server UTC already says the 16th
    check("can't lock Oct 1–15 at 8pm Central on the 15th", (await lock("2026-10-01", "2026-10-15")).status, 400);

    setNow("2026-10-16T15:00:00.000Z");
    oct1 = await summary("2026-10-01", "2026-10-15");
    check("Oct 1–15 withholds the no-recap shift on the 16th (12 hrs, not 18)", oct1.worked, 12);
    check("lock Oct 1–15 on the 16th (HTTP)", (await lock("2026-10-01", "2026-10-15")).status, 200);
    oct1 = await summary("2026-10-01", "2026-10-15");
    // 12 hrs × $35 + $10 reimb + $254.70 adjustment
    check("Oct 1–15 locked total", oct1.payForCycle, 12 * 35 + 10 + 254.7);
    check("Oct 1–15 taxable excludes reimbursements", oct1.taxablePay, 12 * 35 + 254.7);
    const oct1Lines = await prisma.payrollPaymentLine.findMany({ where: { payment: { workerId: hector.id, periodStart: "2026-10-01" } } });
    check("Oct 1–15 snapshot has no Oct 16 shift", oct1Lines.some((l) => l.shiftDate === "2026-10-16"), false);
    check("Oct 15 no-recap shift frozen at 0 hrs", oct1Lines.find((l) => l.assignmentId === oct15NoRecap.id)?.hours, 0);
    let oct2 = await summary("2026-10-16", "2026-10-31");
    check("Oct 16 shift paid in Oct 16–31 (1 hr)", oct2.worked, 1);
    check("Oct 16–31 has no adjustments yet", oct2.adjCount, 0);
    check("can't unlock Sep 16–30 under a later locked cycle", (await unlock("2026-09-16", "2026-09-30")).status, 400);

    // ── Changes after Oct 1–15 is locked ──
    setNow("2026-10-17T15:00:00.000Z");
    const late = await prisma.recap.create({
        data: { jobId: oct15NoRecap.jobId, assignmentId: oct15NoRecap.id, consumersAttended: 1, consumersSampled: 1, reimbursement: 20, status: "PENDING", submittedAt: new RealDate(fakeNow) },
    });
    check("shift notice for a paid cycle", !!(await payrollNoticeForShift(hector.id, oct15NoRecap.date)), true);
    let info = (await getCycleLockInfo([hector.id], { start: "2026-10-16", end: "2026-10-31" })).get(hector.id)!;
    check("late recap → LATE_RECAP", info.adjustments.map((a) => a.adjType).join(","), "LATE_RECAP");
    check("late recap pays 6 hrs at $35", info.adjustments[0]?.amount, 210);

    setNow("2026-10-18T15:00:00.000Z");
    await prisma.recap.update({ where: { id: late.id }, data: { status: "APPROVED", approvedAt: new RealDate(fakeNow) } });
    info = (await getCycleLockInfo([hector.id], { start: "2026-10-16", end: "2026-10-31" })).get(hector.id)!;
    check("late approval adds the $20 reimbursement", info.adjustments.find((a) => a.adjType === "LATE_APPROVAL")?.reimbursement, 20);

    await shift("2026-10-05", "2026-10-05T15:00:00Z", 3, { status: "APPROVED", approvedAt: "2026-10-18T15:00:00Z" }, "2026-10-18T15:00:00Z");
    await prisma.recap.update({ where: { assignmentId: sep29.id }, data: { status: "REJECTED" } });
    info = (await getCycleLockInfo([hector.id], { start: "2026-10-16", end: "2026-10-31" })).get(hector.id)!;
    check("manual shift added to Oct 1–15 → $105", info.adjustments.find((a) => a.adjType === "MANUAL_SHIFT")?.amount, 105);
    // Sep 29: paid 10.94 × $30, then +10.94 × $5 in Oct 1–15 → claw back 10.94 × $35
    check("recap rejected after lock → −$382.90", info.adjustments.find((a) => a.shiftDate === "2026-09-29")?.amount, -382.9);

    setNow("2026-11-20T15:00:00.000Z");
    check("can't skip Oct 16–31 to lock Nov 1–15", (await lock("2026-11-01", "2026-11-15")).status, 400);

    setNow("2026-11-01T15:00:00.000Z");
    oct2 = await summary("2026-10-16", "2026-10-31");
    const expectedAdj = 210 + 105 - 382.9;
    check("Oct 16–31 live adjustment wages", oct2.adjWage, expectedAdj);
    check("Oct 16–31 live adjustment reimbursements", oct2.adjReimb, 20);
    check("lock Oct 16–31 (HTTP)", (await lock("2026-10-16", "2026-10-31")).status, 200);
    oct2 = await summary("2026-10-16", "2026-10-31");
    check("Oct 16–31 locked total", oct2.payForCycle, 35 + expectedAdj + 20);
    let nov = await summary("2026-11-01", "2026-11-15");
    check("nothing carries twice into Nov 1–15", nov.adjCount, 0);

    // A second rate change re-prices only what's still unpaid at the new rate.
    setNow("2026-11-02T15:00:00.000Z");
    await changeRate(36, "2026-09-16");
    nov = await summary("2026-11-01", "2026-11-15");
    // Paid hours now: Sep 40 (Sep 29 clawed back) + Oct 1–15 12 + late 6 + manual 3 + Oct 16 1 = 62
    check("second rate change → 62 paid hrs × $1", nov.adjWage, 62);

    await prisma.$disconnect();
    console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});

export {};
