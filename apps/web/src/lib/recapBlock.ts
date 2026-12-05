import prisma from "@/lib/prisma";
import { AppError } from "@/lib/apiError";

// Block clock-in if the worker has any unsubmitted (or rejected) recap. Shared by every
// worker-facing clock-in route — the mobile app and the web dashboard use different ones.
export async function assertNoPendingRecap(workerId: string, assignmentId: string) {
    const pendingRecap = await prisma.jobAssignment.findFirst({
        where: {
            workerId,
            status: "RECAP_PENDING",
            id: { not: assignmentId },
            OR: [
                { recap: { is: null } },
                { recap: { status: "REJECTED" } }
            ]
        },
        include: { job: { include: { store: { select: { name: true } } } } }
    });
    if (pendingRecap) {
        const storeName = pendingRecap.job?.store?.name || "a previous shift";
        throw new AppError(
            `You have an unsubmitted recap for ${storeName}. Please complete it before clocking in to your next shift.`,
            403
        );
    }
}
