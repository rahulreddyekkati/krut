import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAuth } from "@/lib/auth";
import { handleApiError, AppError } from "@/lib/apiError";
import { isCanonicalCycle } from "@/lib/cycles";
import {
    type Cycle,
    cycleKey,
    cycleLabel,
    cycleHasEnded,
    loadLockStates,
    computePendingAdjustments,
    priceOpenCycle,
    summarize,
} from "@/lib/payrollLock";

// Allow a little clock skew between the admin's browser and the server.
const FUTURE_GRACE_MS = 5 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_WORKERS = 1000;
// Turso round-trips add up; the default 5s interactive-transaction timeout is too tight.
const TX_OPTS = { timeout: 30000, maxWait: 10000 };

function parsePeriod(body: any) {
    const { startDate, endDate } = body || {};
    if (typeof startDate !== "string" || typeof endDate !== "string" || !DATE_RE.test(startDate) || !DATE_RE.test(endDate)) {
        throw new AppError("startDate and endDate must be YYYY-MM-DD", 400);
    }
    if (startDate > endDate) {
        throw new AppError("startDate must be on or before endDate", 400);
    }
    if (!isCanonicalCycle(startDate, endDate)) {
        throw new AppError("Payments can only be recorded for a full pay cycle (1st–15th or 16th–end of month)", 400);
    }
    return { periodStart: startDate, periodEnd: endDate };
}

function parseWorkerIds(ids: unknown): string[] {
    if (!Array.isArray(ids) || ids.length === 0) {
        throw new AppError("At least one worker is required", 400);
    }
    if (ids.length > MAX_WORKERS) {
        throw new AppError(`Too many workers in one request (max ${MAX_WORKERS})`, 400);
    }
    if (!ids.every((id) => typeof id === "string" && id)) {
        throw new AppError("Invalid worker id", 400);
    }
    const unique = new Set(ids as string[]);
    if (unique.size !== ids.length) {
        throw new AppError("Duplicate worker ids", 400);
    }
    return [...unique];
}

function serialize(p: any) {
    if (!p) return null;
    return {
        paidAt: p.paidAt,
        lockedAt: p.lockedAt ?? null,
        amountPaid: p.amountPaid,
        hoursPaid: p.hoursPaid,
        adjWage: p.adjWage ?? 0,
        adjReimb: p.adjReimb ?? 0,
        periodStart: p.periodStart,
        periodEnd: p.periodEnd,
    };
}

// PUT /api/admin/reports/payroll/paid — LOCK one cycle for a set of workers (or re-time the
// paid date of workers already locked for it).
// Body: { startDate, endDate, paidAt, workers: [{ workerId }] }
//
// Locking freezes the cycle: the amounts are computed here on the server (any client-sent
// amountPaid/hoursPaid is ignored) and written as a per-shift snapshot plus any prior-period
// adjustments carried into this cycle. See apps/web/src/lib/payrollLock.ts.
export async function PUT(request: NextRequest) {
    try {
        const admin = await requireAuth(request, ["ADMIN"]);
        const body = await request.json();
        const { periodStart, periodEnd } = parsePeriod(body);
        const cycle: Cycle = { start: periodStart, end: periodEnd };

        const paidAt = new Date(body.paidAt);
        if (!body.paidAt || isNaN(paidAt.getTime())) {
            throw new AppError("paidAt must be a valid date and time", 400);
        }
        if (paidAt.getTime() > Date.now() + FUTURE_GRACE_MS) {
            throw new AppError("Paid date and time cannot be in the future", 400);
        }

        const entries: any[] = Array.isArray(body.workers) ? body.workers : [];
        const workerIds = parseWorkerIds(entries.map((w) => w?.workerId));

        const workers = await prisma.user.findMany({ where: { id: { in: workerIds } }, select: { id: true, role: true, name: true, email: true } });
        if (workers.length !== workerIds.length) throw new AppError("One or more workers not found", 404);
        if (workers.some((w) => w.role !== "WORKER")) throw new AppError("Only workers can be marked as paid", 400);
        const nameOf = new Map(workers.map((w) => [w.id, w.name || w.email]));

        const states = await loadLockStates(workerIds);
        const key = cycleKey(cycle);
        const retime = workerIds.filter((id) => states.get(id)!.byKey.has(key));
        const toLock = workerIds.filter((id) => !states.get(id)!.byKey.has(key));

        if (toLock.length > 0 && !cycleHasEnded(cycle)) {
            throw new AppError(`${cycleLabel(cycle)} hasn't ended yet. It can be marked paid once the cycle is over.`, 400);
        }

        // Adjustments are carried into the cycle right after a worker's latest locked one.
        // Skipping past it would strand them (and that cycle's own shifts), so it has to be
        // locked first — unless there's nothing in it to pay.
        const pending = await computePendingAdjustments(
            new Map(toLock.map((id) => [id, states.get(id)!]))
        );
        const skippers = toLock.filter((id) => {
            const t = states.get(id)!.target;
            return t && t.start < cycle.start;
        });
        if (skippers.length > 0) {
            const blocked: string[] = [];
            for (const id of skippers) {
                const t = states.get(id)!.target!;
                const shifts = (await priceOpenCycle([id], t)).get(id) || [];
                const hasPay = shifts.some((s) => s.wage + s.bonus + s.reimbursement > 0);
                const hasWorked = await prisma.jobAssignment.count({
                    where: { workerId: id, clockIn: { not: null }, date: { gte: new Date(`${t.start}T00:00:00.000Z`), lte: new Date(`${t.end}T00:00:00.000Z`) } },
                });
                if (hasPay || hasWorked > 0 || (pending.get(id) || []).length > 0) {
                    blocked.push(`${nameOf.get(id)} (${cycleLabel(t)})`);
                }
            }
            if (blocked.length > 0) {
                throw new AppError(`Mark the earlier cycle paid first: ${blocked.join(", ")}`, 400);
            }
        }

        const current = await priceOpenCycle(toLock, cycle);
        const lockedAt = new Date();
        const newPayments = toLock.map((id) => {
            const t = states.get(id)!.target;
            const isTarget = !!t && cycleKey(t) === key;
            const adjustments = isTarget ? pending.get(id) || [] : [];
            const shifts = current.get(id) || [];
            const sum = summarize(shifts, adjustments);
            return {
                payment: {
                    workerId: id, periodStart, periodEnd, paidAt, lockedAt,
                    amountPaid: sum.totalPay, hoursPaid: sum.currentHours,
                    currentWage: sum.currentWage, currentBonus: sum.currentBonus, currentReimb: sum.currentReimb,
                    adjWage: sum.adjWage, adjReimb: sum.adjReimb, adjHours: sum.adjHours, taxablePay: sum.taxablePay,
                    markedById: admin.id,
                },
                lines: [
                    ...shifts.map((s) => ({
                        assignmentId: s.assignmentId, shiftDate: s.shiftDate,
                        sourcePeriodStart: periodStart, sourcePeriodEnd: periodEnd,
                        kind: "CURRENT", hours: s.hours, rate: s.rate,
                        wage: s.wage, bonus: s.bonus, reimbursement: s.reimbursement,
                    })),
                    ...adjustments.map((a) => ({
                        assignmentId: a.assignmentId, shiftDate: a.shiftDate,
                        sourcePeriodStart: a.sourcePeriodStart, sourcePeriodEnd: a.sourcePeriodEnd,
                        kind: "ADJUSTMENT", adjType: a.adjType, hours: a.hours, rate: a.rate, oldRate: a.oldRate,
                        wage: a.wage, bonus: a.bonus, reimbursement: a.reimbursement,
                        reason: a.reason, changedAt: a.changedAt,
                    })),
                ],
            };
        });

        const saved = await prisma.$transaction(async (tx) => {
            const audit: any[] = [];
            if (retime.length > 0) {
                const where = { workerId: { in: retime }, periodStart, periodEnd };
                const existing = await tx.payrollPayment.findMany({ where });
                // Re-timing never recomputes: a locked cycle's amounts are final.
                await tx.payrollPayment.updateMany({ where, data: { paidAt, markedById: admin.id } });
                existing.forEach((p) => audit.push({
                    actorId: admin.id, action: "PAYROLL_MARKED_PAID", entityType: "PayrollPayment", entityId: p.workerId,
                    oldValue: JSON.stringify(serialize(p)), newValue: JSON.stringify(serialize({ ...p, paidAt })),
                }));
            }
            for (const { payment, lines } of newPayments) {
                const p = await tx.payrollPayment.create({ data: payment });
                if (lines.length) await tx.payrollPaymentLine.createMany({ data: lines.map((l) => ({ ...l, paymentId: p.id })) });
                audit.push({
                    actorId: admin.id, action: "PAYROLL_MARKED_PAID", entityType: "PayrollPayment", entityId: payment.workerId,
                    oldValue: null, newValue: JSON.stringify(serialize(payment)),
                });
            }
            if (audit.length) await tx.auditLog.createMany({ data: audit });
            return tx.payrollPayment.findMany({ where: { workerId: { in: workerIds }, periodStart, periodEnd } });
        }, TX_OPTS);

        const payments: Record<string, any> = {};
        saved.forEach((p) => { payments[p.workerId] = serialize(p); });
        return NextResponse.json({ success: true, payments });
    } catch (error) {
        return handleApiError(error);
    }
}

// DELETE /api/admin/reports/payroll/paid — unlock one cycle for a set of workers. Its
// snapshot is discarded; any adjustments that were frozen into it go back to being live.
// Body: { startDate, endDate, workerIds: string[] }
export async function DELETE(request: NextRequest) {
    try {
        const admin = await requireAuth(request, ["ADMIN"]);
        const body = await request.json();
        const { periodStart, periodEnd } = parsePeriod(body);
        const workerIds = parseWorkerIds(body.workerIds);

        // A later locked cycle may already contain adjustments diffed against this cycle's
        // snapshot; unlocking underneath it would pay those amounts a second time.
        const later = await prisma.payrollPayment.findMany({
            where: { workerId: { in: workerIds }, periodStart: { gt: periodStart } },
            select: { worker: { select: { name: true, email: true } }, periodStart: true, periodEnd: true },
        });
        if (later.length > 0) {
            const who = [...new Set(later.map((p) => p.worker.name || p.worker.email))];
            throw new AppError(`Can't unmark this cycle: a later cycle is already paid for ${who.join(", ")}. Unmark the later cycle first.`, 400);
        }

        const removed = await prisma.$transaction(async (tx) => {
            const where = { workerId: { in: workerIds }, periodStart, periodEnd };
            const existing = await tx.payrollPayment.findMany({ where });
            if (existing.length === 0) return 0;
            await tx.payrollPayment.deleteMany({ where }); // lines cascade
            await tx.auditLog.createMany({
                data: existing.map((p) => ({
                    actorId: admin.id,
                    action: "PAYROLL_UNMARKED_PAID",
                    entityType: "PayrollPayment",
                    entityId: p.workerId,
                    oldValue: JSON.stringify(serialize(p)),
                    newValue: null,
                })),
            });
            return existing.length;
        }, TX_OPTS);

        return NextResponse.json(removed ? { success: true, removed } : { success: true, removed: 0, noop: true });
    } catch (error) {
        return handleApiError(error);
    }
}
