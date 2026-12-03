import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DAILY_CONTRIBUTION,
  createDefaultMembers,
  addMember,
  deleteMember,
  renameMember,
  generateTenWeeklyInstalments,
  getDailyCollectionDashboard,
  getMemberSavingsForDate,
  buildSavingsAllocations,
  recordDailySavingsTransaction,
  saveDailyCollectionBatch,
  editSavingsTransactionWithAudit,
  issueEmergencyLoan,
  recordLoanRepayment,
  deleteTransaction,
  deleteLoan,
  deleteMemberDailySavingsOnDate,
  calculateGroupFinancialSummary,
  formatDateDDMMYYYY,
  AppDatabaseState,
} from './ledgerEngine';
import { buildFriendsBalanceSheetReport } from '../utils/balanceSheetReport';

function createCleanTestState(withSampleMembers = true): AppDatabaseState {
  const base: AppDatabaseState = {
    version: 3,
    settings: {
      groupName: 'Friends Savings & Loan Manager',
      dailyContributionAmount: DEFAULT_DAILY_CONTRIBUTION,
      groupStartDate: '2026-11-01',
      currentReferenceDate: '2026-11-05',
      autoAllocateExtraPayments: false,
    },
    members: createDefaultMembers('2026-11-01'),
    transactions: [],
    loans: [],
    lastUpdated: '2026-11-05T10:00:00.000Z',
  };

  if (!withSampleMembers) {
    return base;
  }

  return {
    ...base,
    members: [
      'Sathish',
      'Kumar',
      'Santhosh',
      'Prakash',
      'Ranjth',
      'Basheer',
      'Mahalakshmi',
    ].map((name, idx) => ({
      id: `member-${idx + 1}`,
      name,
      joinedDate: '2026-11-01',
      nameHistory: [],
    })),
  };
}

test('1-3. Initial state has no preloaded names, allows adding and deleting members, and scales expected daily collection dynamically', () => {
  let emptyState = createCleanTestState(false);
  assert.equal(emptyState.members.length, 0);
  assert.equal(emptyState.settings.dailyContributionAmount, 100);

  // Add members dynamically
  emptyState = addMember(emptyState, 'Basheer', '2026-11-01');
  emptyState = addMember(emptyState, 'Sathish', '2026-11-01');
  assert.equal(emptyState.members.length, 2);
  assert.deepEqual(
    emptyState.members.map((m) => m.name),
    ['Basheer', 'Sathish']
  );

  // Duplicate member name is rejected
  assert.throws(() => addMember(emptyState, 'basheer'), /already exists/i);

  const dashboard2 = getDailyCollectionDashboard(emptyState, '2026-11-01');
  assert.equal(dashboard2.expectedCollection, 200);
  assert.equal(dashboard2.missedCount, 2);

  // Delete a member
  emptyState = deleteMember(emptyState, emptyState.members[0].id);
  assert.equal(emptyState.members.length, 1);
  assert.equal(emptyState.members[0].name, 'Sathish');
});

test('4-5. Simplified Daily Collection Register saves only selected members, prevents duplicates, and audits edits', () => {
  let state = createCleanTestState();

  // Save collection for 2026-11-05: Sathish pays ₹100, Kumar pays ₹50 (partial), Santhosh pays ₹250 (advance/custom), others unpaid
  const batch1 = saveDailyCollectionBatch(state, {
    paymentDateISO: '2026-11-05',
    entries: [
      { memberId: 'member-1', paid: true, amount: 100 },
      { memberId: 'member-2', paid: true, amount: 50 },
      { memberId: 'member-3', paid: true, amount: 250 },
      { memberId: 'member-4', paid: false, amount: 0 },
      { memberId: 'member-5', paid: false, amount: 0 },
      { memberId: 'member-6', paid: false, amount: 0 },
      { memberId: 'member-7', paid: false, amount: 0 },
    ],
  });

  state = batch1.nextState;
  assert.equal(batch1.savedCount, 3);
  assert.equal(state.transactions.length, 3);

  const dash = getDailyCollectionDashboard(state, '2026-11-05');
  assert.equal(dash.paidCount, 3);
  assert.equal(dash.missedCount, 4);
  assert.equal(dash.totalCashCollectedOnDate, 400);

  // Re-submitting the exact same values for 2026-11-05 must NOT create duplicate records
  const batchDuplicateCheck = saveDailyCollectionBatch(state, {
    paymentDateISO: '2026-11-05',
    entries: [
      { memberId: 'member-1', paid: true, amount: 100 },
      { memberId: 'member-2', paid: true, amount: 50 },
      { memberId: 'member-3', paid: true, amount: 250 },
      { memberId: 'member-4', paid: false, amount: 0 },
      { memberId: 'member-5', paid: false, amount: 0 },
      { memberId: 'member-6', paid: false, amount: 0 },
      { memberId: 'member-7', paid: false, amount: 0 },
    ],
  });
  assert.equal(batchDuplicateCheck.savedCount, 0);
  assert.equal(batchDuplicateCheck.updatedCount, 0);
  assert.equal(batchDuplicateCheck.nextState.transactions.length, 3);

  // Editing Kumar's amount from ₹50 to ₹100 updates existing transaction with audit trail
  const batchEdit = saveDailyCollectionBatch(state, {
    paymentDateISO: '2026-11-05',
    entries: [
      { memberId: 'member-1', paid: true, amount: 100 },
      {
        memberId: 'member-2',
        paid: true,
        amount: 100,
        correctionReason: 'Received remaining ₹50',
      },
      { memberId: 'member-3', paid: true, amount: 250 },
    ],
  });
  state = batchEdit.nextState;
  assert.equal(batchEdit.updatedCount, 1);
  assert.equal(state.transactions.length, 3);
  const kumarTxn = state.transactions.find((t) => t.memberId === 'member-2');
  assert.equal(kumarTxn?.amount, 100);
  assert.equal(kumarTxn?.auditTrail.length, 1);
  assert.equal(kumarTxn?.auditTrail[0].originalAmount, 50);
  assert.equal(kumarTxn?.auditTrail[0].correctedAmount, 100);
});

test('6-7. Loan calculations: ₹5,000 -> 10x₹500, ₹10,000 -> 10x₹1,000, ₹15,000 -> 10x₹1,500, ₹7,500 -> 10x₹750, and uneven remainder distribution', () => {
  const inst5k = generateTenWeeklyInstalments(5000, '2026-11-08', '2026-11-05');
  assert.equal(inst5k.length, 10);
  assert.ok(inst5k.every((i) => i.expectedAmount === 500));
  assert.equal(
    inst5k.reduce((s, i) => s + i.expectedAmount, 0),
    5000
  );

  const inst10k = generateTenWeeklyInstalments(10000, '2026-11-08', '2026-11-05');
  assert.equal(inst10k.length, 10);
  assert.ok(inst10k.every((i) => i.expectedAmount === 1000));

  const inst15k = generateTenWeeklyInstalments(15000, '2026-11-08', '2026-11-05');
  assert.equal(inst15k.length, 10);
  assert.ok(inst15k.every((i) => i.expectedAmount === 1500));

  const inst7500 = generateTenWeeklyInstalments(7500, '2026-11-08', '2026-11-05');
  assert.equal(inst7500.length, 10);
  assert.ok(inst7500.every((i) => i.expectedAmount === 750));

  const instUneven = generateTenWeeklyInstalments(5003, '2026-11-08', '2026-11-05');
  assert.equal(
    instUneven.reduce((s, i) => s + i.expectedAmount, 0),
    5003
  );
  assert.equal(instUneven[0].expectedAmount, 501);
  assert.equal(instUneven[2].expectedAmount, 501);
  assert.equal(instUneven[3].expectedAmount, 500);
});

test('8-11. Automatic loan repayment allocation, partial repayments, overdue detection, outstanding principal & available group cash formula', () => {
  let state = createCleanTestState();

  state = recordDailySavingsTransaction(state, {
    memberId: state.members[0].id,
    amount: 6000,
    transactionDate: '2026-11-01',
    nowTimestamp: '2026-11-01T10:00:00.000Z',
  });
  state = recordDailySavingsTransaction(state, {
    memberId: state.members[1].id,
    amount: 6000,
    transactionDate: '2026-11-01',
    nowTimestamp: '2026-11-01T10:05:00.000Z',
  });

  state = issueEmergencyLoan(state, {
    borrowerId: state.members[1].id,
    principalAmount: 5000,
    issueDateISO: '2026-10-26',
    firstInstalmentDateISO: '2026-11-02',
    repaymentDurationWeeks: 10,
    nowTimestamp: '2026-10-26T12:00:00.000Z',
  });

  const loanId = state.loans[0].id;
  assert.equal(state.loans[0].instalments[0].status, 'Overdue');
  assert.equal(state.loans[0].instalments[1].status, 'Upcoming');

  let summary = calculateGroupFinancialSummary(state);
  assert.equal(summary.totalSavingsCollected, 12000);
  assert.equal(summary.totalLoansIssued, 5000);
  assert.equal(summary.totalLoanPrincipalRepaid, 0);
  assert.equal(summary.totalOutstandingLoanPrincipal, 5000);
  assert.equal(summary.availableGroupCash, 7000);

  // Borrower pays ₹1,250 -> automatically allocates ₹500 to Week 1 (Paid), ₹500 to Week 2 (Paid), ₹250 to Week 3 (Partially Paid)
  state = recordLoanRepayment(state, {
    loanId,
    paymentAmount: 1250,
    paymentDateISO: '2026-11-05',
    nowTimestamp: '2026-11-05T11:00:00.000Z',
  });

  assert.equal(state.loans[0].instalments[0].status, 'Paid');
  assert.equal(state.loans[0].instalments[1].status, 'Paid');
  assert.equal(state.loans[0].instalments[2].status, 'Partially Paid');
  assert.equal(state.loans[0].instalments[2].amountPaid, 250);
  assert.equal(state.loans[0].instalments[2].remainingBalance, 250);

  summary = calculateGroupFinancialSummary(state);
  assert.equal(summary.totalSavingsCollected, 12000);
  assert.equal(summary.totalLoanPrincipalRepaid, 1250);
  assert.equal(summary.totalOutstandingLoanPrincipal, 3750);
  assert.equal(summary.availableGroupCash, 8250);
});

test('12. Editing member name never deletes historical financial transactions, and corrections keep audit trail', () => {
  let state = createCleanTestState();
  const ranjthId = state.members[4].id;

  state = recordDailySavingsTransaction(state, {
    memberId: ranjthId,
    amount: 100,
    transactionDate: '2026-11-01',
    nowTimestamp: '2026-11-01T08:00:00.000Z',
  });

  const txnId = state.transactions[0].id;

  state = renameMember(state, ranjthId, 'Ranjith Kumar', '2026-11-05');
  assert.equal(state.members[4].name, 'Ranjith Kumar');
  assert.equal(state.transactions.length, 1);
  assert.equal(state.transactions[0].memberId, ranjthId);

  const dayStat = getMemberSavingsForDate(state, ranjthId, '2026-11-01');
  assert.equal(dayStat.memberName, 'Ranjith Kumar');
  assert.equal(dayStat.allocatedAmount, 100);

  const allocations = buildSavingsAllocations(
    state,
    ranjthId,
    200,
    '2026-11-03',
    'cover-missed-then-current'
  );
  assert.equal(allocations.length, 2);

  state = editSavingsTransactionWithAudit(state, {
    transactionId: txnId,
    correctedAmount: 200,
    correctedAllocations: [
      { targetDate: '2026-11-01', amount: 100 },
      { targetDate: '2026-11-02', amount: 100 },
    ],
    reason: 'Member actually gave ₹200',
    correctionDateISO: '2026-11-05',
  });

  assert.equal(state.transactions[0].amount, 200);
  assert.equal(state.transactions[0].auditTrail.length, 1);
  assert.equal(formatDateDDMMYYYY('2026-11-05'), '05-11-2026');
});

test('13. Deleting any payment (savings contribution, loan repayment, or loan issuance) recalculates all balances accurately', () => {
  let state = createCleanTestState();

  // Record two savings payments on 2026-11-05
  state = saveDailyCollectionBatch(state, {
    paymentDateISO: '2026-11-05',
    entries: [
      { memberId: 'member-1', paid: true, amount: 3000 },
      { memberId: 'member-2', paid: true, amount: 3000 },
    ],
  }).nextState;

  assert.equal(calculateGroupFinancialSummary(state).totalSavingsCollected, 6000);

  // Issue a ₹2,000 loan to member-3 and record a ₹500 repayment
  state = issueEmergencyLoan(state, {
    borrowerId: 'member-3',
    principalAmount: 2000,
    issueDateISO: '2026-11-05',
    firstInstalmentDateISO: '2026-11-12',
    repaymentDurationWeeks: 10,
  });
  const loanId = state.loans[0].id;
  state = recordLoanRepayment(state, {
    loanId,
    paymentAmount: 500,
    paymentDateISO: '2026-11-05',
  });

  let summary = calculateGroupFinancialSummary(state);
  assert.equal(summary.totalOutstandingLoanPrincipal, 1500);
  assert.equal(summary.availableGroupCash, 4500);

  // Delete the ₹500 loan repayment -> loan outstanding returns to ₹2,000 and available cash to ₹4,000
  const repTxn = state.transactions.find((t) => t.category === 'Loan Repayment')!;
  state = deleteTransaction(state, repTxn.id);
  summary = calculateGroupFinancialSummary(state);
  assert.equal(summary.totalOutstandingLoanPrincipal, 2000);
  assert.equal(summary.availableGroupCash, 4000);
  assert.equal(state.loans[0].instalments[0].amountPaid, 0);

  // Delete the ₹2,000 loan -> available cash returns to ₹6,000 and loans count is 0
  state = deleteLoan(state, loanId);
  summary = calculateGroupFinancialSummary(state);
  assert.equal(state.loans.length, 0);
  assert.equal(summary.totalLoansIssued, 0);
  assert.equal(summary.availableGroupCash, 6000);

  // Delete member-2's daily savings on 2026-11-05 -> total savings becomes ₹3,000
  state = deleteMemberDailySavingsOnDate(state, 'member-2', '2026-11-05');
  summary = calculateGroupFinancialSummary(state);
  assert.equal(summary.totalSavingsCollected, 3000);
  assert.equal(summary.availableGroupCash, 3000);
});

test('14. Friends Summary & Detailed Balance Sheet builds accurate 7-friend totals, net balances, and chronological ledger', () => {
  let state = createCleanTestState();

  state = saveDailyCollectionBatch(state, {
    paymentDateISO: '2026-11-05',
    entries: [
      { memberId: 'member-1', paid: true, amount: 500 },
      { memberId: 'member-2', paid: true, amount: 1500 },
      { memberId: 'member-3', paid: true, amount: 100 },
    ],
  }).nextState;

  state = issueEmergencyLoan(state, {
    borrowerId: 'member-2',
    principalAmount: 1000,
    issueDateISO: '2026-11-05',
    firstInstalmentDateISO: '2026-11-12',
    repaymentDurationWeeks: 10,
  });

  state = recordLoanRepayment(state, {
    loanId: state.loans[0].id,
    paymentAmount: 200,
    paymentDateISO: '2026-11-05',
  });

  const report = buildFriendsBalanceSheetReport(state);
  assert.equal(report.sections.length, 2);

  // Section 1: 7 members + 1 TOTAL row = 8 rows
  const summarySection = report.sections[0];
  assert.equal(summarySection.rows.length, 8);
  assert.equal(summarySection.rows[0][0], 'Sathish');
  assert.equal(summarySection.rows[0][1], '₹500');
  assert.equal(summarySection.rows[0][5], '₹500');

  // Kumar saved ₹1,500, took ₹1,000 loan, repaid ₹200 -> remaining ₹800, net balance ₹700
  assert.equal(summarySection.rows[1][0], 'Kumar');
  assert.equal(summarySection.rows[1][1], '₹1,500');
  assert.equal(summarySection.rows[1][2], '₹1,000');
  assert.equal(summarySection.rows[1][3], '₹200');
  assert.equal(summarySection.rows[1][4], '₹800');
  assert.equal(summarySection.rows[1][5], '₹700');

  // TOTAL row: Total Saved ₹2,100, Loans Taken ₹1,000, Repaid ₹200, Balance ₹800, Net ₹1,300
  const totalRow = summarySection.rows[7];
  assert.equal(totalRow[0], 'TOTAL (7 MEMBERS)');
  assert.equal(totalRow[1], '₹2,100');
  assert.equal(totalRow[2], '₹1,000');
  assert.equal(totalRow[3], '₹200');
  assert.equal(totalRow[4], '₹800');
  assert.equal(totalRow[5], '₹1,300');
  assert.equal(totalRow[6], '3 / 7 Paid');

  // Section 2: Detailed ledger includes all 5 transactions (3 savings + 1 loan issued + 1 loan repaid)
  const detailedSection = report.sections[1];
  assert.equal(detailedSection.rows.length, 5);
});


