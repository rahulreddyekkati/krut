-- AlterTable
ALTER TABLE "PayrollPayment" ADD COLUMN "lockedAt" DATETIME;
ALTER TABLE "PayrollPayment" ADD COLUMN "currentWage" REAL;
ALTER TABLE "PayrollPayment" ADD COLUMN "currentBonus" REAL;
ALTER TABLE "PayrollPayment" ADD COLUMN "currentReimb" REAL;
ALTER TABLE "PayrollPayment" ADD COLUMN "adjWage" REAL;
ALTER TABLE "PayrollPayment" ADD COLUMN "adjReimb" REAL;
ALTER TABLE "PayrollPayment" ADD COLUMN "adjHours" REAL;
ALTER TABLE "PayrollPayment" ADD COLUMN "taxablePay" REAL;

-- CreateTable
CREATE TABLE "PayrollPaymentLine" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "paymentId" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "shiftDate" TEXT NOT NULL,
    "sourcePeriodStart" TEXT NOT NULL,
    "sourcePeriodEnd" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "adjType" TEXT,
    "hours" REAL NOT NULL,
    "rate" REAL NOT NULL,
    "oldRate" REAL,
    "wage" REAL NOT NULL,
    "bonus" REAL NOT NULL,
    "reimbursement" REAL NOT NULL,
    "reason" TEXT,
    "changedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PayrollPaymentLine_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "PayrollPayment" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "PayrollPaymentLine_paymentId_idx" ON "PayrollPaymentLine"("paymentId");

-- CreateIndex
CREATE INDEX "PayrollPaymentLine_assignmentId_idx" ON "PayrollPaymentLine"("assignmentId");
