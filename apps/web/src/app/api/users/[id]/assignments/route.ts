import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { unassignableWorkerError } from "@/lib/userDeactivation";
import { getSession } from "@/lib/auth";
import { getCurrentCycleDates, getPreviousCycleDates, getNextCycleDates, getDatesForWeekdays } from "@/lib/cycles";
import { ensureCurrentCycleAssignments, ensureNextCyclePreview } from "@/lib/recurringShifts";
import { sendPushToUser } from "@/lib/notifications";
import { sendShiftAssignedEmail, sendShiftTimeChangedEmail } from "@/lib/mailer";
import { resolveTimezone, toLocalDateStr, parseDateMarker } from "@/lib/timezone";
import { assignerId } from "@/lib/assignedBy";
import { payrollNoticeForShift } from "@/lib/payrollLock";
import { jobBrandDefault } from "@/lib/brand";

// GET /api/users/[id]/assignments - Fetch shifts for a worker
export async function GET(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const session = await getSession();
        if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

        const { id } = await context.params;

        if (
            session.user.role !== "ADMIN" &&
            session.user.role !== "MARKET_MANAGER" &&
            session.user.id !== id
        ) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }

        // Auto-rollover: create current cycle assignments from previous cycle patterns if needed
        await ensureCurrentCycleAssignments(id);
        // Next cycle too, so the admin sees the same two cycles the worker does. Non-blocking,
        // same as in jobs/my-shifts — a preview failure shouldn't break this listing.
        try { await ensureNextCyclePreview(id); } catch (e) {
            console.error("ensureNextCyclePreview error:", e);
        }

        const assignments = await prisma.jobAssignment.findMany({
            where: { workerId: id },
            include: {
                job: {
                    include: { store: { select: { name: true } } }
                }
            }
        });

        return NextResponse.json(assignments);
    } catch (error: any) {
        console.error("Fetch assignments error:", error);
        return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }
}

// POST /api/users/[id]/assignments - Assign a job to a worker
export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const session = await getSession();
        if (!session || (session.user.role !== "ADMIN" && session.user.role !== "MARKET_MANAGER")) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { id } = await context.params;
        const body = await request.json();
        // weekdays: array of day numbers (0=Sun…6=Sat) for cycle-based assignment
        // date: single date string for one-off assignment
        // bonus: optional one-time bonus applied to each shift created by this request
        // brandAllocation: optional "KRUTO" | "MULUK" | "BOTH" tag applied to each shift created
        const { jobId, weekdays, date, bonus, brandAllocation } = body;
        const bonusValue = bonus !== undefined && bonus !== null && bonus !== "" ? parseFloat(bonus) : undefined;

        const ALLOWED_BRAND_ALLOCATIONS = ["KRUTO", "MULUK", "BOTH"];
        if (brandAllocation !== undefined && brandAllocation !== null && brandAllocation !== "" && !ALLOWED_BRAND_ALLOCATIONS.includes(brandAllocation)) {
            return NextResponse.json({ error: "Invalid brandAllocation" }, { status: 400 });
        }
        const assignedById = assignerId(session.user);

        if (!jobId) {
            return NextResponse.json({ error: "Missing jobId" }, { status: 400 });
        }
        const workerError = await unassignableWorkerError(id);
        if (workerError) return NextResponse.json({ error: workerError }, { status: 400 });
        // No brand picked → the shift is for whatever brand its job is for.
        const brandAllocationValue = brandAllocation || (await jobBrandDefault(prisma, jobId)) || undefined;

        const created: any[] = [];
        const skipped: { date: string; reason: string }[] = [];

        if (weekdays && Array.isArray(weekdays) && weekdays.length > 0) {
            // Cycle-based: create one dated assignment per matching weekday in the current AND
            // next cycle, but never for a date that's already passed — otherwise assigning a
            // recurring pattern mid-cycle backfills already-past days as bogus unclocked
            // "Missed" shifts.
            //
            // Roll the worker's existing patterns into both cycles first. The rollover
            // functions treat "this cycle already has a recurring row" as "fully generated",
            // so if this new pattern's rows landed in a cycle before the existing patterns
            // did, they'd mask them and those patterns would silently never be generated.
            await ensureCurrentCycleAssignments(id);
            await ensureNextCyclePreview(id);

            const cycle = getCurrentCycleDates();
            const nextCycle = getNextCycleDates();
            const tz = resolveTimezone(request);
            const todayStr = toLocalDateStr(new Date(), tz);
            const todayUTCMidnight = new Date(todayStr + "T00:00:00.000Z");
            const rangeStart = todayUTCMidnight > cycle.start ? todayUTCMidnight : cycle.start;
            const dates = getDatesForWeekdays(weekdays, rangeStart, nextCycle.end);
            const dayKey = (d: Date) => d.toISOString().split('T')[0];

            // All-or-nothing, so a failure partway can't leave the pattern half-created.
            // Two attempts: if a concurrent request for the same pattern wins the race, the
            // @@unique constraint on (workerId, jobId, date) rolls this batch back with a
            // P2002 — re-read what exists and report those dates as already assigned.
            for (let attempt = 0; attempt < 2; attempt++) {
                const existing = dates.length === 0 ? [] : await prisma.jobAssignment.findMany({
                    where: { workerId: id, jobId, date: { gte: rangeStart, lte: nextCycle.end } },
                    select: { date: true }
                });
                const existingDays = new Set(existing.filter(a => a.date).map(a => dayKey(new Date(a.date!))));
                const missing = dates.filter(d => !existingDays.has(dayKey(d)));

                skipped.length = 0;
                for (const d of dates) {
                    if (existingDays.has(dayKey(d))) skipped.push({ date: dayKey(d), reason: "Already assigned" });
                }
                if (missing.length === 0) break;

                try {
                    const rows = await prisma.$transaction(async (tx) => {
                        const out: any[] = [];
                        for (const d of missing) {
                            out.push(await tx.jobAssignment.create({
                                data: { workerId: id, jobId, date: d, isRecurring: true, dayOfWeek: d.getUTCDay(), bonus: bonusValue, brandAllocation: brandAllocationValue, assignedById }
                            }));
                        }
                        return out;
                    });
                    created.push(...rows);
                    break;
                } catch (e: any) {
                    if (e.code !== "P2002" || attempt === 1) throw e;
                }
            }

            if (created.length > 0) {
                const [worker, job] = await Promise.all([
                    prisma.user.findUnique({ where: { id }, select: { email: true } }),
                    prisma.job.findUnique({ where: { id: jobId }, include: { store: { select: { name: true } } } })
                ]);
                if (job) {
                    const dateLabel = created[0].date
                        ? new Date(created[0].date).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })
                        : "Recurring";
                    const pushMsg = `You have been assigned a shift at ${job.store.name} on ${dateLabel}.`;
                    sendPushToUser(id, "New Shift Assigned", pushMsg).catch(() => {});
                    if (worker?.email) {
                        sendShiftAssignedEmail(worker.email, job.store.name, dateLabel, job.startTimeStr, job.endTimeStr).catch(() => {});
                    }
                }
            }

            return NextResponse.json({
                success: true,
                created,
                skipped,
                cycle: { start: cycle.start.toISOString(), end: cycle.end.toISOString() }
            });
        }

        if (date) {
            // Single date one-off
            const dateObj = parseDateMarker(date);
            const dayStart = new Date(dateObj); dayStart.setUTCHours(0, 0, 0, 0);
            const dayEnd = new Date(dateObj); dayEnd.setUTCHours(23, 59, 59, 999);
            const existing = await prisma.jobAssignment.findFirst({
                where: { workerId: id, jobId, date: { gte: dayStart, lte: dayEnd } }
            });
            if (existing) {
                return NextResponse.json({ error: "Worker is already assigned to this job on that date" }, { status: 409 });
            }
            const assignment = await prisma.jobAssignment.create({
                data: { workerId: id, jobId, date: dateObj, isRecurring: false, bonus: bonusValue, brandAllocation: brandAllocationValue, assignedById }
            });
            const [worker, job] = await Promise.all([
                prisma.user.findUnique({ where: { id }, select: { email: true } }),
                prisma.job.findUnique({ where: { id: jobId }, include: { store: { select: { name: true } } } })
            ]);
            if (job) {
                const dateLabel = dateObj.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
                const pushMsg = `You have been assigned a shift at ${job.store.name} on ${dateLabel}.`;
                sendPushToUser(id, "New Shift Assigned", pushMsg).catch(() => {});
                if (worker?.email) {
                    sendShiftAssignedEmail(worker.email, job.store.name, dateLabel, job.startTimeStr, job.endTimeStr).catch(() => {});
                }
            }
            return NextResponse.json({ success: true, count: 1, created: [assignment], skipped: [], payrollNotice: await payrollNoticeForShift(id, dateObj) });
        }

        return NextResponse.json({ error: "Provide weekdays (array) for cycle assignment or a specific date" }, { status: 400 });
    } catch (error: any) {
        console.error("Create assignment error:", error);
        return NextResponse.json({ error: error.message || "Internal server error" }, { status: 500 });
    }
}

// PATCH /api/users/[id]/assignments - Override start/end time for a specific assignment (N4)
export async function PATCH(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const session = await getSession();
        if (!session || (session.user.role !== "ADMIN" && session.user.role !== "MARKET_MANAGER")) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { id: targetWorkerId } = await context.params;
        const body = await request.json();
        const { assignmentId, customStartTimeStr, customEndTimeStr, directAssign, newWorkerId, brandAllocation } = body;

        if (!assignmentId) {
            return NextResponse.json({ error: "Missing assignmentId" }, { status: 400 });
        }

        // Admin direct-assign: transfer AVAILABLE assignment to a different worker
        if (directAssign && newWorkerId) {
            const workerError = await unassignableWorkerError(newWorkerId);
            if (workerError) return NextResponse.json({ error: workerError }, { status: 400 });
            const ALLOWED_BRAND_ALLOCATIONS = ["KRUTO", "MULUK", "BOTH"];
            if (brandAllocation !== undefined && brandAllocation !== null && brandAllocation !== "" && !ALLOWED_BRAND_ALLOCATIONS.includes(brandAllocation)) {
                return NextResponse.json({ error: "Invalid brandAllocation" }, { status: 400 });
            }

            const assignedById = assignerId(session.user);
            // One transaction: the worker change, its audit row, and the request cleanup
            // either all land or none do.
            const updated = await prisma.$transaction(async (tx) => {
                const assignment = await tx.jobAssignment.findUnique({ where: { id: assignmentId } });
                if (!assignment || assignment.status !== "AVAILABLE") return null;

                const row = await tx.jobAssignment.update({
                    where: { id: assignmentId },
                    data: {
                        workerId: newWorkerId,
                        status: "ASSIGNED",
                        releasedByWorkerId: null,
                        requestedWorkerId: null,
                        brandAllocation: brandAllocation || undefined,
                        assignedById
                    }
                });
                await tx.auditLog.create({
                    data: {
                        actorId: session.user.id,
                        action: "SHIFT_REASSIGNED",
                        entityType: "JobAssignment",
                        entityId: assignmentId,
                        oldValue: JSON.stringify({ workerId: assignment.workerId, assignedById: assignment.assignedById, status: assignment.status }),
                        newValue: JSON.stringify({ workerId: newWorkerId, assignedById, status: "ASSIGNED" }),
                    }
                });
                // Deny any pending ShiftRequests for this assignment
                await tx.shiftRequest.updateMany({
                    where: { assignmentId, status: "PENDING" },
                    data: { status: "DENIED" }
                });
                // Cancel any pending ReleaseRequest for this assignment too -- it's
                // being reassigned directly, so a stale release request left PENDING
                // would otherwise point at an assignment that's moved to a different
                // worker and permanently fail to approve.
                await tx.releaseRequest.updateMany({
                    where: { assignmentId, status: "PENDING" },
                    data: { status: "CANCELLED" }
                });
                return row;
            });
            if (!updated) {
                return NextResponse.json({ error: "Assignment not available for direct assignment" }, { status: 400 });
            }
            return NextResponse.json({ success: true, assignment: updated });
        }

        const old = await prisma.jobAssignment.findUnique({
            where: { id: assignmentId },
            select: { customStartTimeStr: true, customEndTimeStr: true }
        });

        const [updated] = await prisma.$transaction([
            prisma.jobAssignment.update({
                where: { id: assignmentId },
                data: { customStartTimeStr: customStartTimeStr ?? null, customEndTimeStr: customEndTimeStr ?? null }
            }),
            prisma.auditLog.create({
                data: {
                    actorId: session.user.id,
                    action: "SHIFT_TIME_EDIT",
                    entityType: "JobAssignment",
                    entityId: assignmentId,
                    oldValue: JSON.stringify({ customStartTimeStr: old?.customStartTimeStr, customEndTimeStr: old?.customEndTimeStr }),
                    newValue: JSON.stringify({ customStartTimeStr, customEndTimeStr }),
                }
            })
        ]);

        const assignmentWithDetails = await prisma.jobAssignment.findUnique({
            where: { id: assignmentId },
            include: {
                worker: { select: { email: true } },
                job: { include: { store: { select: { name: true } } } }
            }
        });
        if (assignmentWithDetails?.worker?.email && customStartTimeStr && customEndTimeStr) {
            const dateLabel = assignmentWithDetails.date
                ? new Date(assignmentWithDetails.date).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })
                : "Recurring";
            sendShiftTimeChangedEmail(
                assignmentWithDetails.worker.email,
                assignmentWithDetails.job.store.name,
                dateLabel,
                customStartTimeStr,
                customEndTimeStr
            ).catch(() => {});
        }

        return NextResponse.json({ success: true, assignment: updated });
    } catch (error: any) {
        console.error("Patch assignment error:", error);
        return NextResponse.json({ error: error.message || "Internal server error" }, { status: 500 });
    }
}

// DELETE /api/users/[id]/assignments - Remove an assignment or recurring pattern
export async function DELETE(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const session = await getSession();
        if (!session || (session.user.role !== "ADMIN" && session.user.role !== "MARKET_MANAGER")) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { id } = await context.params;
        const { searchParams } = new URL(request.url);
        const assignmentId = searchParams.get("id");
        const jobId = searchParams.get("jobId");
        const weekdayParam = searchParams.get("weekday");

        // ── Pattern bulk-delete: remove all future / unworked recurring shifts ──────
        if (jobId && weekdayParam !== null) {
            const weekday = parseInt(weekdayParam, 10);

            // Find all matching assignments that are still in ASSIGNED status (meaning they are either
            // in the future or are past unworked shifts). Deleting these is safe and removes the pattern.
            // A shift with clock-in data or a sample request is worked history even if its status
            // says ASSIGNED -- it is detached below instead of deleted (SampleRequest is
            // onDelete: Restrict, so one such row would otherwise fail the whole deleteMany).
            const candidates = await prisma.jobAssignment.findMany({
                where: {
                    workerId: id,
                    jobId,
                    status: "ASSIGNED",
                    clockIn: null,
                    sampleRequests: { none: {} }
                },
                select: { id: true, date: true }
            });
            const toDeleteIds = candidates
                .filter(a => a.date && new Date(a.date).getUTCDay() === weekday)
                .map(a => a.id);

            // Find any other matching recurring assignments (e.g. past worked shifts) in any cycle,
            // and mark them as non-recurring (isRecurring: false) so the pattern does not roll over.
            const recurringCandidates = await prisma.jobAssignment.findMany({
                where: {
                    workerId: id,
                    jobId,
                    isRecurring: true
                },
                select: { id: true, date: true }
            });
            const toUpdateIds = recurringCandidates
                .filter(a => a.date && new Date(a.date).getUTCDay() === weekday)
                .map(a => a.id)
                .filter(id => !toDeleteIds.includes(id));

            // Cancel any pending ReleaseRequests pointing at assignments we're about
            // to delete -- otherwise they'd be left PENDING forever, referencing an
            // assignment that no longer exists (see api/jobs/[id]/route.ts, which
            // does the same cleanup on full Job delete).
            if (toDeleteIds.length > 0) {
                await prisma.releaseRequest.updateMany({
                    where: { assignmentId: { in: toDeleteIds }, status: "PENDING" },
                    data: { status: "CANCELLED" }
                });
            }

            await prisma.jobAssignment.deleteMany({ where: { id: { in: toDeleteIds } } });
            if (toUpdateIds.length > 0) {
                await prisma.jobAssignment.updateMany({
                    where: { id: { in: toUpdateIds } },
                    data: { isRecurring: false }
                });
            }

            return NextResponse.json({ success: true, deleted: toDeleteIds.length, updated: toUpdateIds.length });
        }

        // ── Single delete (one-off / special shifts) ──────────────────────────────
        if (!assignmentId) {
            return NextResponse.json({ error: "Missing assignment id or jobId+weekday" }, { status: 400 });
        }

        // Refuse to delete a shift that's already been clocked into — unlike the
        // pattern-delete path above (which detaches worked shifts instead of deleting
        // them), a one-off shift has no "detach" equivalent, so the only safe option
        // is to block the delete outright. Confirmed this exact gap caused real
        // payroll data loss for multiple workers.
        const existing = await prisma.jobAssignment.findUnique({
            where: { id: assignmentId },
            select: { clockIn: true, _count: { select: { sampleRequests: true } } }
        });
        if (existing?.clockIn || existing?._count.sampleRequests) {
            return NextResponse.json(
                { error: "This shift has already been worked (has clock-in data) and can't be deleted." },
                { status: 409 }
            );
        }

        // Cancel any pending ReleaseRequest for this assignment before it's gone,
        // same reasoning as the pattern bulk-delete path above.
        await prisma.releaseRequest.updateMany({
            where: { assignmentId, status: "PENDING" },
            data: { status: "CANCELLED" }
        });

        await prisma.jobAssignment.delete({
            where: { id: assignmentId }
        });

        return NextResponse.json({ success: true });
    } catch (error: any) {
        console.error("Delete assignment error:", error);
        return NextResponse.json({
            error: error.message || "Internal server error",
            stack: error.stack
        }, { status: 500 });
    }
}
