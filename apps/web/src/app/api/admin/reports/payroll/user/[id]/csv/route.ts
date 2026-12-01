import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { resolveStoreTimezone, localTimeToUTC } from "@/lib/timezone";
import {
    buildDateMarkerRange,
    buildCycleAssignmentWhere,
    assignmentBelongsToCyclePreciseCheck,
    computeAssignedHours,
    computeWorkedHours,
    computeBonus,
    hasWithheldHours,
} from "@/lib/payroll";
import { buildRateResolver, getWorkerRate } from "@/lib/payRate";
import { isCanonicalCycle } from "@/lib/cycles";
import {
    getCycleLockInfo,
    groupAdjustmentsForDisplay,
    storedSummary,
    sumAdjustments,
    cycleLabel,
    fmtInstantDay,
    ADJ_TYPE_LABEL,
} from "@/lib/payrollLock";

export async function GET(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const session = await getSession();
        if (!session || !["ADMIN", "MARKET_MANAGER"].includes(session.user.role)) {
            return new NextResponse("Unauthorized", { status: 401 });
        }

        const resolvedParams = await context.params;
        const userId = resolvedParams.id;

        const { searchParams } = new URL(request.url);
        const startDate = searchParams.get("startDate");
        const endDate = searchParams.get("endDate");

        if (!startDate || !endDate) return new NextResponse("Missing date parameters", { status: 400 });

        // See apps/web/src/lib/payroll.ts for the full explanation of the date-marker vs
        // real-time boundary distinction.
        const dateMarkerRange = buildDateMarkerRange(startDate, endDate);
        const DEFAULT_TZ = "America/Chicago";
        const PAD_MS = 3 * 60 * 60 * 1000;
        const paddedRealStart = new Date(localTimeToUTC(startDate, "00:00", DEFAULT_TZ).getTime() - PAD_MS);
        const paddedRealEnd = new Date(localTimeToUTC(endDate, "23:59", DEFAULT_TZ).getTime() + PAD_MS);

        const user: any = await prisma.user.findUnique({
            where: { id: userId },
            include: {
                market: true,
                jobs: {
                    where: buildCycleAssignmentWhere(dateMarkerRange, paddedRealStart, paddedRealEnd),
                    include: {
                        job: { include: { store: true } },
                        recap: { omit: { receiptUrl: true } } as any,
                        breaks: { select: { startTime: true, endTime: true } }
                    },
                    orderBy: { date: "asc" }
                }
            } as any
        } as any);

        if (!user) return new NextResponse("User not found", { status: 404 });

        const marketTz = resolveStoreTimezone(null, user.market);
        const preciseStart = localTimeToUTC(startDate, "00:00", marketTz);
        const preciseEnd = localTimeToUTC(endDate, "23:59", marketTz);
        const relevantAssignments = (user.jobs as any[]).filter((a) =>
            assignmentBelongsToCyclePreciseCheck(a, preciseStart, preciseEnd)
        );

        const hourlyWage = user.hourlyWage || 0;
        // Batched once for this report, not per-shift — see payRate.ts.
        const rateHistoryMap = await buildRateResolver([userId]);

        // Locked → frozen snapshot; open → live (incomplete recaps withheld) + carried-in
        // adjustments. Same rules as the on-screen report; see apps/web/src/lib/payrollLock.ts.
        const cycle = { start: startDate, end: endDate };
        const lock = isCanonicalCycle(startDate, endDate) ? (await getCycleLockInfo([userId], cycle)).get(userId) : undefined;
        const withholdOpts = lock?.status === "OPEN" ? { withholdIncomplete: true } : undefined;
        const snapshot = lock?.status === "LOCKED"
            ? new Map(lock.payment!.lines.filter((l) => l.kind === "CURRENT").map((l) => [l.assignmentId, l]))
            : null;

        let csvContent = "";
        csvContent += `Pay Report for ${user.name}\n`;
        csvContent += `Pay Cycle: ${startDate} to ${endDate}\n`;
        csvContent += `Current Hourly Wage: $${hourlyWage.toFixed(2)}/hr\n`;
        if (lock?.status === "LOCKED") {
            csvContent += `Locked: ${(lock.payment!.lockedAt ?? lock.payment!.createdAt).toISOString()} (fixed snapshot)\n`;
        }
        csvContent += `\n`;
        csvContent += `Date,Store,Clock In,Clock Out,Break (min),Assigned Hours,Hours Worked,Rate/hr,Reimbursement,Bonus,Shift Pay,Total Shift Pay,Taxable Pay,Hours Status\n`;

        // Runs server-side — must pass timeZone explicitly or this defaults to the server's
        // system timezone (UTC on Vercel), not the store's actual local time. Each shift is
        // shown in its own store's zone, not one fixed zone.
        const formatClockTime = (dt: any, timeZone?: string) =>
            dt ? new Date(dt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZone: timeZone || DEFAULT_TZ }) : "--";

        let sumAssigned = 0;
        let sumWorked = 0;
        let sumReimb = 0;
        let sumBonus = 0;
        let sumShiftPay = 0;

        const reportAssignments = snapshot
            ? relevantAssignments.filter((a: any) => snapshot.has(a.id))
            : relevantAssignments;

        for (const assignment of reportAssignments) {
            const frozen = snapshot?.get(assignment.id);
            const worked = frozen ? frozen.hours : computeWorkedHours(assignment, withholdOpts);
            // Reimbursement only counts once the recap is approved — matches the other
            // payroll views; a submitted-but-unreviewed amount isn't confirmed pay yet.
            const reimb = frozen ? frozen.reimbursement : assignment.recap?.status === "APPROVED" ? (assignment.recap.reimbursement || 0) : 0;
            const bonus = frozen ? frozen.bonus : computeBonus(assignment);
            // Price this shift at the rate in effect on its own date, not always today's
            // current rate — see apps/web/src/lib/payRate.ts.
            const rate = frozen ? frozen.rate : getWorkerRate(rateHistoryMap, userId, assignment.date, hourlyWage);
            const shiftPay = frozen ? frozen.wage : worked * rate;
            const totalPay = shiftPay + reimb + bonus;
            // Everything except reimbursement — wages and bonus are taxable, reimbursement isn't.
            const taxablePay = shiftPay + bonus;

            const assignedH = computeAssignedHours(assignment);

            sumAssigned += assignedH;
            sumWorked += worked;
            sumReimb += reimb;
            sumBonus += bonus;
            sumShiftPay += shiftPay;

            const dateLabel = assignment.date ? assignment.date.toLocaleDateString(undefined, { timeZone: "UTC" }) : "--";
            const storeLabel = assignment.job.store.name.replace(/"/g, '""');
            const breakMins = Math.round(assignment.breakTimeMinutes || 0);
            // Trailing column, appended rather than inserted mid-row, so any downstream
            // positional import of the existing columns isn't broken by this addition.
            const hoursStatus = !frozen && hasWithheldHours(assignment, withholdOpts) ? "Awaiting Recap" : "";
            csvContent += `${dateLabel},"${storeLabel}",${formatClockTime(assignment.clockIn, assignment.job.store.timezone)},${formatClockTime(assignment.clockOut, assignment.job.store.timezone)},${breakMins},${assignedH.toFixed(2)},${worked.toFixed(2)},${rate.toFixed(2)},${reimb.toFixed(2)},${bonus.toFixed(2)},${shiftPay.toFixed(2)},${totalPay.toFixed(2)},${taxablePay.toFixed(2)},${hoursStatus}\n`;
        }

        csvContent += `\nTotal,,,,,${sumAssigned.toFixed(2)},${sumWorked.toFixed(2)},,${sumReimb.toFixed(2)},${sumBonus.toFixed(2)},${sumShiftPay.toFixed(2)},${(sumShiftPay + sumReimb + sumBonus).toFixed(2)},${(sumShiftPay + sumBonus).toFixed(2)},\n`;

        const q = (v: string) => `"${v.replace(/"/g, '""')}"`;
        const adjustments = lock ? groupAdjustmentsForDisplay(lock.adjustments) : [];
        if (adjustments.length > 0) {
            csvContent += `\nPrior-Period Adjustments\n`;
            csvContent += `Shift Date,Original Cycle,Type,Reason,Hours,Old Rate,New Rate,Reimbursement,Amount,Changed On\n`;
            for (const a of adjustments) {
                const dates = a.shiftDateEnd !== a.shiftDate ? `${a.shiftDate} to ${a.shiftDateEnd}` : a.shiftDate;
                csvContent += [
                    dates,
                    q(cycleLabel({ start: a.sourcePeriodStart, end: a.sourcePeriodEnd })),
                    ADJ_TYPE_LABEL[a.adjType],
                    q(a.reason),
                    a.hours.toFixed(2),
                    a.oldRate !== null ? a.oldRate.toFixed(2) : "",
                    a.rate.toFixed(2),
                    a.reimbursement.toFixed(2),
                    a.amount.toFixed(2),
                    a.changedAt ? fmtInstantDay(new Date(a.changedAt)) : "",
                ].join(",") + "\n";
            }
        }

        let adjWage = 0, adjReimb = 0;
        let totalPay = sumShiftPay + sumReimb + sumBonus;
        let taxable = sumShiftPay + sumBonus;
        if (lock?.status === "LOCKED") {
            const s = storedSummary(lock.payment!);
            ({ adjWage, adjReimb } = s);
            totalPay = s.totalPay;
            taxable = s.taxablePay;
        } else if (lock && lock.adjustments.length > 0) {
            const adj = sumAdjustments(lock.adjustments);
            adjWage = adj.wage;
            adjReimb = adj.reimb;
            totalPay += adjWage + adjReimb;
            taxable += adjWage;
        }
        csvContent += `\nSummary\n`;
        csvContent += `Current Cycle Wages,${sumShiftPay.toFixed(2)}\n`;
        csvContent += `Bonus,${sumBonus.toFixed(2)}\n`;
        csvContent += `Prior-Period Wage Adjustments,${adjWage.toFixed(2)}\n`;
        csvContent += `Current Reimbursements,${sumReimb.toFixed(2)}\n`;
        csvContent += `Prior-Period Reimbursements,${adjReimb.toFixed(2)}\n`;
        csvContent += `Total Pay for Cycle,${totalPay.toFixed(2)}\n`;
        csvContent += `Taxable Pay,${taxable.toFixed(2)}\n`;

        const filename = `Payroll_Report_${user.name.replace(/\s+/g, '_')}_${startDate}_to_${endDate}.csv`;

        return new NextResponse(csvContent, {
            status: 200,
            headers: {
                "Content-Type": "text/csv",
                "Content-Disposition": `attachment; filename="${filename}"`
            }
        });
    } catch (error) {
        console.error("CSV generation error:", error);
        return new NextResponse("Internal Server Error", { status: 500 });
    }
}
