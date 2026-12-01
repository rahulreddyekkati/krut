import React, { Suspense } from "react";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import Link from "next/link";
import PrintButton from "./PrintButton";
import { computeAssignedHours, computeWorkedHours, computeBonus, hasWithheldHours, buildDateMarkerRange, buildCycleAssignmentWhere, assignmentBelongsToCyclePreciseCheck } from "@/lib/payroll";
import { resolveStoreTimezone, localTimeToUTC } from "@/lib/timezone";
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
import { COMPANY_TZ } from "@/lib/timezone";

export default async function UserPayrollDetailsPage(props: {
    params: Promise<{ id: string }>,
    searchParams: Promise<{ startDate?: string, endDate?: string }>
}) {
    const session = await getSession();
    if (!session || !["ADMIN", "MARKET_MANAGER", "STORE_MANAGER"].includes(session.user.role)) {
        redirect("/login");
    }

    const { id } = await props.params;
    const { startDate, endDate } = await props.searchParams;

    if (!startDate || !endDate) {
        return <div className="p-8">Please provide a valid start and end date.</div>;
    }

    // See apps/web/src/lib/payroll.ts for the full explanation of the date-marker vs
    // real-time boundary distinction, and why a fixed `date` marker must be the single
    // source of truth for cycle membership.
    const dateMarkerRange = buildDateMarkerRange(startDate, endDate);
    const DEFAULT_TZ = "America/Chicago";
    const PAD_MS = 3 * 60 * 60 * 1000;
    const paddedRealStart = new Date(localTimeToUTC(startDate, "00:00", DEFAULT_TZ).getTime() - PAD_MS);
    const paddedRealEnd = new Date(localTimeToUTC(endDate, "23:59", DEFAULT_TZ).getTime() + PAD_MS);

    const user: any = await prisma.user.findUnique({
        where: { id },
        include: {
            market: true,
            jobs: {
                // No longer requires clockIn to be set -- a worker's own detail report should
                // include the same scheduled-but-unworked/no-show shifts the summary table and
                // print view do, rather than silently dropping them from this page alone.
                where: buildCycleAssignmentWhere(dateMarkerRange, paddedRealStart, paddedRealEnd),
                include: {
                    job: {
                        include: { store: { include: { market: true } } }
                    },
                    recap: { omit: { receiptUrl: true } },
                    breaks: { select: { startTime: true, endTime: true } }
                },
                orderBy: { date: "asc" }
            }
        } as any
    });

    if (!user) {
        return <div className="p-8">User not found.</div>;
    }

    const hourlyWage = user.hourlyWage || 0;
    let totalWorkedHours = 0;
    let totalAssignedHours = 0;
    let totalReimb = 0;
    let totalBonus = 0;
    let totalWage = 0;

    const marketTz = resolveStoreTimezone(null, user.market);
    const preciseStart = localTimeToUTC(startDate, "00:00", marketTz);
    const preciseEnd = localTimeToUTC(endDate, "23:59", marketTz);
    const relevantAssignments = (user.jobs as any[]).filter((a) =>
        assignmentBelongsToCyclePreciseCheck(a, preciseStart, preciseEnd)
    );

    // Batched once for this report, not per-shift — see payRate.ts.
    const rateHistoryMap = await buildRateResolver([id]);

    // Locked cycle → frozen snapshot. Open cycle → live values (every incomplete-recap shift
    // withheld) plus prior-period adjustments carried in. See apps/web/src/lib/payrollLock.ts.
    const cycle = { start: startDate, end: endDate };
    const lock = isCanonicalCycle(startDate, endDate) ? (await getCycleLockInfo([id], cycle)).get(id) : undefined;
    const withholdOpts = lock?.status === "OPEN" ? { withholdIncomplete: true } : undefined;
    const snapshot = lock?.status === "LOCKED"
        ? new Map(lock.payment!.lines.filter((l) => l.kind === "CURRENT").map((l) => [l.assignmentId, l]))
        : null;

    // This runs server-side, where the JS runtime's default timezone (UTC on Vercel) is
    // not the store's actual local time — must pass timeZone explicitly, same as every
    // other timestamp display in this app. Each shift is shown in its own store's zone:
    // a single fixed zone shows Eastern/Mountain stores an hour off their schedule.
    const formatClockTime = (dt: any, timeZone?: string) =>
        dt ? new Date(dt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZone: timeZone || DEFAULT_TZ }) : "--";

    const formatBreak = (mins: number) =>
        mins > 0 ? `${Math.round(mins)} min` : "--";

    // A locked report shows exactly the shifts that were frozen into it; a shift added to
    // the cycle afterwards is paid as an adjustment in a later cycle instead.
    const reportAssignments = snapshot
        ? relevantAssignments.filter((a: any) => snapshot.has(a.id))
        : relevantAssignments;

    const shiftRows = reportAssignments.map((assignment: any) => {
        const frozen = snapshot?.get(assignment.id);
        const workedH = frozen ? frozen.hours : computeWorkedHours(assignment, withholdOpts);
        // Reimbursement only counts once the recap is approved — a submitted-but-unreviewed
        // (or rejected) amount isn't confirmed yet and shouldn't show up as real pay.
        const recapStatus = assignment.recap?.status;
        const rawReimb = assignment.recap?.reimbursement || 0;
        const reimb = frozen ? frozen.reimbursement : recapStatus === "APPROVED" ? rawReimb : 0;
        const reimbPendingApproval = !frozen && recapStatus && recapStatus !== "APPROVED" && rawReimb > 0;
        const hoursPending = !frozen && hasWithheldHours(assignment, withholdOpts);
        const bonus = frozen ? frozen.bonus : computeBonus(assignment);
        // Price this shift at the rate in effect on its own date, not always today's
        // current rate — see apps/web/src/lib/payRate.ts.
        const rate = frozen ? frozen.rate : getWorkerRate(rateHistoryMap, id, assignment.date, hourlyWage);
        const shiftPay = frozen ? frozen.wage : workedH * rate;
        const totalPay = shiftPay + reimb + bonus;
        // Everything except reimbursement — wages and bonus are taxable, reimbursement isn't.
        const taxablePay = shiftPay + bonus;

        const assignedH = computeAssignedHours(assignment);

        totalWorkedHours += workedH;
        totalAssignedHours += assignedH;
        totalReimb += reimb;
        totalBonus += bonus;
        totalWage += shiftPay;

        return {
            id: assignment.id,
            date: assignment.date ? assignment.date.toLocaleDateString(undefined, { timeZone: "UTC" }) : "--",
            store: assignment.job.store.name,
            market: assignment.job.store.market?.name || "--",
            hours: workedH.toFixed(2),
            hoursPending,
            assignedHours: assignedH.toFixed(2),
            clockIn: formatClockTime(assignment.clockIn, assignment.job.store.timezone),
            clockOut: formatClockTime(assignment.clockOut, assignment.job.store.timezone),
            breakTime: formatBreak(assignment.breakTimeMinutes || 0),
            rate: rate.toFixed(2),
            reimb: reimb.toFixed(2),
            reimbPendingApproval,
            bonus: bonus.toFixed(2),
            shiftPay: shiftPay.toFixed(2),
            totalPay: totalPay.toFixed(2),
            taxablePay: taxablePay.toFixed(2)
        };
    });

    const adjustments = lock ? groupAdjustmentsForDisplay(lock.adjustments) : [];
    let adjWage = 0, adjReimb = 0;
    let totalCyclePay = totalWage + totalReimb + totalBonus;
    // Everything except reimbursement — wages and bonus are taxable, reimbursement isn't.
    let totalTaxablePay = totalCyclePay - totalReimb;
    if (lock?.status === "LOCKED") {
        const s = storedSummary(lock.payment!);
        ({ adjWage, adjReimb } = s);
        totalCyclePay = s.totalPay;
        totalTaxablePay = s.taxablePay;
    } else if (lock && lock.adjustments.length > 0) {
        const adj = sumAdjustments(lock.adjustments);
        adjWage = adj.wage;
        adjReimb = adj.reimb;
        totalCyclePay += adjWage + adjReimb;
        totalTaxablePay += adjWage;
    }

    const fmtDay = (day: string) => {
        const [y, m, d] = day.split("-").map(Number);
        return `${m}/${d}/${y}`;
    };
    const fmtMoney = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toFixed(2)}`;
    const fmtStamp = (dt: Date) =>
        new Date(dt).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: COMPANY_TZ });

    return (
        <div className="report-page" style={{ backgroundColor: "white", minHeight: "100vh", padding: "2rem" }}>
            <style dangerouslySetInnerHTML={{ __html: `
                @media print {
                    .no-print { display: none !important; }
                    body { padding: 0 !important; }
                    div { box-shadow: none !important; }
                    /* The shift breakdown has 12 columns — at screen sizing it runs off the
                       right edge of the paper and the saved PDF loses Bonus/Shift Pay/Total/
                       Taxable. Print landscape and tighten the table so every column fits. */
                    @page { size: landscape; margin: 0.4in; }
                    .report-page { padding: 0 !important; min-height: 0 !important; }
                    .report-body { max-width: none !important; }
                    .shift-breakdown { table-layout: auto; font-size: 10px !important; }
                    .shift-breakdown th, .shift-breakdown td {
                        padding: 4px 5px !important;
                        font-size: 10px !important;
                    }
                    .shift-breakdown td:not(:nth-child(2)), .shift-breakdown th { white-space: nowrap; }
                    .shift-breakdown td div { font-size: 10px !important; }
                    .shift-breakdown thead { display: table-header-group; }
                    .shift-breakdown tr { break-inside: avoid; page-break-inside: avoid; }
                }
            `}} />

            <div className="report-body" style={{ maxWidth: "1000px", margin: "0 auto" }}>
                
                {/* Report Header */}
                <div style={{ marginBottom: "2.5rem" }}>
                    <h1 style={{ fontSize: "2.5rem", fontWeight: 700, color: "#111827", margin: 0 }}>
                        Payroll Report
                    </h1>
                    <p style={{ color: "#4b5563", fontSize: "1.125rem", marginTop: "0.25rem" }}>
                        Generated on: {new Date().toLocaleDateString()}
                    </p>
                    <p style={{ color: "#6b7280", fontStyle: "italic", fontSize: "0.875rem" }}>
                        Pay Cycle: {startDate} to {endDate}
                    </p>
                    {lock?.status === "LOCKED" && (
                        <p style={{ marginTop: "0.75rem", padding: "0.625rem 0.875rem", background: "#eef2ff", border: "1px solid #c7d2fe", borderRadius: "6px", color: "#3730a3", fontSize: "0.875rem" }}>
                            🔒 {cycleLabel(cycle)} locked on {fmtStamp(lock.payment!.lockedAt ?? lock.payment!.createdAt)} (paid {fmtStamp(lock.payment!.paidAt)}).
                            This report is a fixed snapshot; later changes are carried into the next pay cycle as adjustments.
                        </p>
                    )}
                    {lock?.status === "LEGACY_PAID" && (
                        <p style={{ marginTop: "0.75rem", padding: "0.625rem 0.875rem", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", color: "#92400e", fontSize: "0.875rem" }}>
                            Marked paid on {fmtStamp(lock.payment!.paidAt)} for {fmtMoney(lock.payment!.amountPaid)}, before pay snapshots existed. Values below are live.
                        </p>
                    )}
                </div>

                {/* Employee Information Section */}
                <div style={{ marginBottom: "2.5rem" }}>
                    <h2 style={{ fontSize: "1.5rem", fontWeight: 600, color: "#1f2937", marginBottom: "1rem" }}>
                        Employee Information
                    </h2>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "1rem", backgroundColor: "#fff" }}>
                        <thead>
                            <tr style={{ backgroundColor: "#3f51b5", color: "white" }}>
                                <th style={{ padding: "0.875rem 1rem", textAlign: "left", width: "30%" }}>Field</th>
                                <th style={{ padding: "0.875rem 1rem", textAlign: "left" }}>Details</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr style={{ borderBottom: "1px solid #e5e7eb", backgroundColor: "#f9fafb" }}>
                                <td style={{ padding: "0.875rem 1rem", fontWeight: 600 }}>Name</td>
                                <td style={{ padding: "0.875rem 1rem" }}>{user.name}</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb" }}>
                                <td style={{ padding: "0.875rem 1rem", fontWeight: 600 }}>Email</td>
                                <td style={{ padding: "0.875rem 1rem" }}>{user.email}</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb", backgroundColor: "#f9fafb" }}>
                                <td style={{ padding: "0.875rem 1rem", fontWeight: 600 }}>Role</td>
                                <td style={{ padding: "0.875rem 1rem" }}>{user.role}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>

                {/* Payroll Summary Section */}
                <div style={{ marginBottom: "2.5rem" }}>
                    <h2 style={{ fontSize: "1.5rem", fontWeight: 600, color: "#1f2937", marginBottom: "1rem" }}>
                        Payroll Summary
                    </h2>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "1rem" }}>
                        <thead>
                            <tr style={{ backgroundColor: "#2e7d32", color: "white" }}>
                                <th style={{ padding: "0.875rem 1rem", textAlign: "left" }}>Description</th>
                                <th style={{ padding: "0.875rem 1rem", textAlign: "right", width: "25%" }}>Amount / Value</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr style={{ borderBottom: "1px solid #e5e7eb" }}>
                                <td style={{ padding: "0.875rem 1rem" }}>Assigned Hours</td>
                                <td style={{ padding: "0.875rem 1rem", textAlign: "right", fontWeight: 700 }}>{totalAssignedHours.toFixed(2)}h</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb", backgroundColor: "#f9fafb" }}>
                                <td style={{ padding: "0.875rem 1rem" }}>Worked Hours</td>
                                <td style={{ padding: "0.875rem 1rem", textAlign: "right", fontWeight: 700 }}>{totalWorkedHours.toFixed(2)}h</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb" }}>
                                <td style={{ padding: "0.875rem 1rem" }}>Current Pay Rate</td>
                                <td style={{ padding: "0.875rem 1rem", textAlign: "right", fontWeight: 700 }}>${hourlyWage.toFixed(2)}/hr</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb", backgroundColor: "#f9fafb" }}>
                                <td style={{ padding: "0.875rem 1rem" }}>Current Reimbursements</td>
                                <td style={{ padding: "0.875rem 1rem", textAlign: "right", fontWeight: 700 }}>${totalReimb.toFixed(2)}</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb", backgroundColor: "#f9fafb" }}>
                                <td style={{ padding: "0.875rem 1rem" }}>Prior-Period Reimbursements</td>
                                <td style={{ padding: "0.875rem 1rem", textAlign: "right", fontWeight: 700 }}>{fmtMoney(adjReimb)}</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb" }}>
                                <td style={{ padding: "0.875rem 1rem" }}>Bonus</td>
                                <td style={{ padding: "0.875rem 1rem", textAlign: "right", fontWeight: 700 }}>${totalBonus.toFixed(2)}</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb", backgroundColor: "#f9fafb" }}>
                                {/* Not simply Hours * Rate — each shift below is priced at whatever rate
                                    was in effect on its own date, so this can differ from that flat math
                                    if the rate changed mid-cycle. See the per-shift Rate/hr column below. */}
                                <td style={{ padding: "0.875rem 1rem" }}>Current Cycle Wages</td>
                                <td style={{ padding: "0.875rem 1rem", textAlign: "right", fontWeight: 700 }}>${totalWage.toFixed(2)}</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb" }}>
                                <td style={{ padding: "0.875rem 1rem" }}>Prior-Period Wage Adjustments</td>
                                <td style={{ padding: "0.875rem 1rem", textAlign: "right", fontWeight: 700 }}>{fmtMoney(adjWage)}</td>
                            </tr>
                            <tr style={{ backgroundColor: "#e8f5e9", color: "#2e7d32", fontWeight: 800, fontSize: "1.1rem" }}>
                                <td style={{ padding: "1rem" }}>TOTAL PAY FOR CYCLE</td>
                                <td style={{ padding: "1rem", textAlign: "right" }}>
                                {user.role === "WORKER" ? fmtMoney(totalCyclePay) : 'N/A'}
                            </td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e5e7eb" }} title="Pay for Cycle minus Reimbursement — what should be reported as taxable income">
                                <td style={{ padding: "0.875rem 1rem" }}>Taxable Pay (wages + bonus + wage adjustments, excludes all reimbursements)</td>
                                <td style={{ padding: "0.875rem 1rem", textAlign: "right", fontWeight: 700 }}>
                                {user.role === "WORKER" ? fmtMoney(totalTaxablePay) : 'N/A'}
                            </td>
                            </tr>
                        </tbody>
                    </table>
                </div>

                {/* Prior-Period Adjustments: changes to already-paid cycles, carried into this one */}
                {adjustments.length > 0 && (
                    <div style={{ marginBottom: "2.5rem" }}>
                        <h2 style={{ fontSize: "1.5rem", fontWeight: 600, color: "#1f2937", marginBottom: "0.25rem" }}>
                            Prior-Period Adjustments
                        </h2>
                        <p style={{ color: "#6b7280", fontSize: "0.875rem", marginBottom: "1rem" }}>
                            {lock?.status === "LOCKED"
                                ? "Changes to earlier, already-paid cycles that were paid in this cycle."
                                : "Changes to earlier, already-paid cycles. They are paid in this cycle and frozen when it is marked paid."}
                        </p>
                        <table className="shift-breakdown" style={{ width: "100%", borderCollapse: "collapse", textAlign: "left" }}>
                            <thead style={{ background: "#f9fafb", borderBottom: "2px solid #e5e7eb" }}>
                                <tr>
                                    <th style={{ padding: "0.75rem", fontSize: "0.8rem", fontWeight: 600 }}>Shift Date</th>
                                    <th style={{ padding: "0.75rem", fontSize: "0.8rem", fontWeight: 600 }}>Original Cycle</th>
                                    <th style={{ padding: "0.75rem", fontSize: "0.8rem", fontWeight: 600 }}>Type / Reason</th>
                                    <th style={{ padding: "0.75rem", fontSize: "0.8rem", fontWeight: 600, textAlign: "right" }}>Hours</th>
                                    <th style={{ padding: "0.75rem", fontSize: "0.8rem", fontWeight: 600, textAlign: "right" }}>Old Rate</th>
                                    <th style={{ padding: "0.75rem", fontSize: "0.8rem", fontWeight: 600, textAlign: "right" }}>New Rate</th>
                                    <th style={{ padding: "0.75rem", fontSize: "0.8rem", fontWeight: 600, textAlign: "right" }}>Reimb.</th>
                                    <th style={{ padding: "0.75rem", fontSize: "0.8rem", fontWeight: 600, textAlign: "right" }}>Amount</th>
                                    <th style={{ padding: "0.75rem", fontSize: "0.8rem", fontWeight: 600 }}>Changed On</th>
                                </tr>
                            </thead>
                            <tbody>
                                {adjustments.map((a, i) => (
                                    <tr key={i} style={{ borderBottom: "1px solid #e5e7eb", verticalAlign: "top" }}>
                                        <td style={{ padding: "0.75rem" }}>
                                            {fmtDay(a.shiftDate)}{a.shiftDateEnd !== a.shiftDate ? ` – ${fmtDay(a.shiftDateEnd)}` : ""}
                                        </td>
                                        <td style={{ padding: "0.75rem" }}>{cycleLabel({ start: a.sourcePeriodStart, end: a.sourcePeriodEnd })}</td>
                                        <td style={{ padding: "0.75rem" }}>
                                            <div style={{ fontWeight: 600 }}>{ADJ_TYPE_LABEL[a.adjType]}</div>
                                            <div style={{ fontSize: "0.8rem", color: "#4b5563" }}>{a.reason}</div>
                                        </td>
                                        <td style={{ padding: "0.75rem", textAlign: "right" }}>{a.hours !== 0 ? a.hours.toFixed(2) : "--"}</td>
                                        <td style={{ padding: "0.75rem", textAlign: "right" }}>{a.oldRate !== null ? `$${a.oldRate.toFixed(2)}` : "--"}</td>
                                        <td style={{ padding: "0.75rem", textAlign: "right" }}>{a.hours !== 0 || a.oldRate !== null ? `$${a.rate.toFixed(2)}` : "--"}</td>
                                        <td style={{ padding: "0.75rem", textAlign: "right" }}>{a.reimbursement !== 0 ? fmtMoney(a.reimbursement) : "--"}</td>
                                        <td style={{ padding: "0.75rem", textAlign: "right", fontWeight: 600, color: a.amount < 0 ? "#b91c1c" : "#111827" }}>{fmtMoney(a.amount)}</td>
                                        <td style={{ padding: "0.75rem" }}>{a.changedAt ? fmtInstantDay(new Date(a.changedAt)) : "--"}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}

                {/* Shift Breakdown Section (Always good to have the raw data below) */}
                <div style={{ marginBottom: "2.5rem" }}>
                    <h2 style={{ fontSize: "1.5rem", fontWeight: 600, color: "#1f2937", marginBottom: "1rem" }}>
                        Detailed Shift Breakdown
                    </h2>
                    {shiftRows.length === 0 ? (
                        <div style={{ padding: "2rem", border: "1px solid #e5e7eb", borderRadius: "8px", textAlign: "center", color: "#6b7280" }}>
                            No worked shifts found for this pay cycle.
                        </div>
                    ) : (
                        <table className="shift-breakdown" style={{ width: "100%", borderCollapse: "collapse", textAlign: "left" }}>
                            <thead style={{ background: "#f9fafb", borderBottom: "2px solid #e5e7eb" }}>
                                <tr>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600 }}>Date</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600 }}>Location</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600 }}>Clock In</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600 }}>Clock Out</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600 }}>Break</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600 }}>Hours</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600, textAlign: "right" }}>Rate/hr</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600, textAlign: "right" }}>Reimb.</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600, textAlign: "right" }}>Bonus</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600, textAlign: "right" }}>Shift Pay</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600, textAlign: "right" }}>Total</th>
                                    <th style={{ padding: "1rem", fontSize: "0.875rem", fontWeight: 600, textAlign: "right" }} title="Total minus Reimbursement">Taxable</th>
                                </tr>
                            </thead>
                            <tbody>
                                {shiftRows.map((row: any) => (
                                    <tr key={row.id} style={{ borderBottom: "1px solid #e5e7eb" }}>
                                        <td style={{ padding: "1rem" }}>{row.date}</td>
                                        <td style={{ padding: "1rem" }}>
                                            <div style={{ fontWeight: 500 }}>{row.store}</div>
                                            <div style={{ fontSize: "0.75rem", color: "#6b7280" }}>{row.market}</div>
                                        </td>
                                        <td style={{ padding: "1rem" }}>{row.clockIn}</td>
                                        <td style={{ padding: "1rem" }}>{row.clockOut}</td>
                                        <td style={{ padding: "1rem" }}>{row.breakTime}</td>
                                        <td style={{ padding: "1rem", ...(row.hoursPending ? { color: "#b45309", fontStyle: "italic" } : {}) }}>
                                            {row.hoursPending ? "Recap needed" : `${row.hours}h`}
                                        </td>
                                        <td style={{ padding: "1rem", textAlign: "right" }}>${row.rate}</td>
                                        <td style={{ padding: "1rem", textAlign: "right", ...(row.reimbPendingApproval ? { color: "#b45309", fontStyle: "italic" } : {}) }}>
                                            {row.reimbPendingApproval ? "Not approved" : `$${row.reimb}`}
                                        </td>
                                        <td style={{ padding: "1rem", textAlign: "right" }}>${row.bonus}</td>
                                        <td style={{ padding: "1rem", textAlign: "right" }}>${row.shiftPay}</td>
                                        <td style={{ padding: "1rem", textAlign: "right", fontWeight: 600 }}>${row.totalPay}</td>
                                        <td style={{ padding: "1rem", textAlign: "right", fontWeight: 600 }}>${row.taxablePay}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                </div>

                <div className="no-print">
                    <Suspense fallback={null}>
                        <PrintButton />
                    </Suspense>
                </div>

            </div>
        </div>
    );
}
