import {
  AppDatabaseState,
  calculateGroupFinancialSummary,
  formatDateDDMMYYYY,
  formatINR,
  getDailyCollectionDashboard,
  getMemberSavingsForDate,
} from '../domain/ledgerEngine';

export interface ReportSectionData {
  title: string;
  subtitle?: string;
  headers: string[];
  rows: (string | number)[][];
}

export interface MultiSectionReportPayload {
  filenameBase: string;
  title: string;
  subtitle: string;
  metrics: Array<{ label: string; value: string }>;
  sections: ReportSectionData[];
}

/**
 * Builds the complete Summary & Detailed Balance Sheet for all 7 friends
 * plus chronological money-received and loan ledger entries.
 */
export function buildFriendsBalanceSheetReport(
  state: AppDatabaseState
): MultiSectionReportPayload {
  const todayISO = state.settings.currentReferenceDate;
  const groupSummary = calculateGroupFinancialSummary(state);
  const todayDashboard = getDailyCollectionDashboard(state, todayISO);
  const todayCollected =
    todayDashboard.totalCashCollectedOnDate > 0
      ? todayDashboard.totalCashCollectedOnDate
      : todayDashboard.totalAllocatedForDate;

  let totalNetBalance = 0;

  const friendBalanceRows: (string | number)[][] = state.members.map((member) => {
    const bal = groupSummary.memberSavingsBalances.find(
      (b) => b.memberId === member.id
    );
    const todayStat = getMemberSavingsForDate(state, member.id, todayISO);
    const todayPaidAmt =
      todayStat.cashPaidOnDate > 0
        ? todayStat.cashPaidOnDate
        : todayStat.allocatedAmount;

    const totalSaved = bal?.totalSaved || 0;
    const totalLoansTaken = bal?.totalLoansTaken || 0;
    const totalLoanRepaid = bal?.totalLoanRepaid || 0;
    const remainingLoan = bal?.remainingLoanBalance || 0;
    const netBalance = totalSaved - remainingLoan;
    totalNetBalance += netBalance;

    return [
      member.name,
      formatINR(totalSaved),
      formatINR(totalLoansTaken),
      formatINR(totalLoanRepaid),
      formatINR(remainingLoan),
      formatINR(netBalance),
      todayPaidAmt > 0 ? `Paid ${formatINR(todayPaidAmt)}` : 'Not Paid',
    ];
  });

  // Append group TOTAL row at the bottom of the Friend-by-Friend Balance Sheet
  if (state.members.length > 0) {
    friendBalanceRows.push([
      `TOTAL (${state.members.length} MEMBERS)`,
      formatINR(groupSummary.totalSavingsCollected),
      formatINR(groupSummary.totalLoansIssued),
      formatINR(groupSummary.totalLoanPrincipalRepaid),
      formatINR(groupSummary.totalOutstandingLoanPrincipal),
      formatINR(totalNetBalance),
      `${todayDashboard.paidCount} / ${state.members.length} Paid`,
    ]);
  }

  // Section 2: Detailed Money Received & Loan Transactions (newest first)
  const sortedTransactions = [...state.transactions].sort((a, b) => {
    const dateCmp = b.transactionDate.localeCompare(a.transactionDate);
    if (dateCmp !== 0) return dateCmp;
    return b.createdAt.localeCompare(a.createdAt);
  });

  const detailedLedgerRows: (string | number)[][] = sortedTransactions.map((t) => {
    const member = state.members.find((m) => m.id === t.memberId);
    const typeLabel =
      t.category === 'Daily Savings'
        ? 'Money Sent (Savings)'
        : t.category === 'Loan Repayment'
        ? 'Loan Repaid'
        : t.category === 'Loan Disbursement'
        ? 'Loan Issued'
        : t.category;

    return [
      formatDateDDMMYYYY(t.transactionDate),
      member?.name || t.memberId,
      typeLabel,
      formatINR(t.amount),
      t.description || t.notes || '—',
    ];
  });

  return {
    filenameBase: `Friends_Balance_Sheet_${formatDateDDMMYYYY(todayISO)}`,
    title: `Friends Summary & Detailed Balance Sheet — ${formatDateDDMMYYYY(todayISO)}`,
    subtitle: `Current Group Savings: ${formatINR(
      groupSummary.totalSavingsCollected
    )} | Available Cash: ${formatINR(
      groupSummary.availableGroupCash
    )} | Outstanding Loans: ${formatINR(
      groupSummary.totalOutstandingLoanPrincipal
    )}`,
    metrics: [
      {
        label: 'Total Group Savings',
        value: formatINR(groupSummary.totalSavingsCollected),
      },
      {
        label: 'Available Cash',
        value: formatINR(groupSummary.availableGroupCash),
      },
      {
        label: 'Loans Issued',
        value: formatINR(groupSummary.totalLoansIssued),
      },
      {
        label: 'Loan Repaid',
        value: formatINR(groupSummary.totalLoanPrincipalRepaid),
      },
      {
        label: 'Outstanding Loans',
        value: formatINR(groupSummary.totalOutstandingLoanPrincipal),
      },
      {
        label: `Today (${formatDateDDMMYYYY(todayISO)})`,
        value: `${formatINR(todayCollected)} (${todayDashboard.paidCount}/${state.members.length} paid)`,
      },
    ],
    sections: [
      {
        title: '1. Summary Balance Sheet (Per Friend)',
        subtitle:
          'Current total savings, loans taken, repayments, and remaining loan balance for each friend',
        headers: [
          'Friend Name',
          'Total Saved',
          'Loans Taken',
          'Loan Repaid',
          'Loan Balance',
          'Net Balance',
          'Today Status',
        ],
        rows: friendBalanceRows,
      },
      {
        title: '2. Detailed Money Received & Loan Ledger',
        subtitle: `All ${sortedTransactions.length} recorded payments and loan transactions (latest first)`,
        headers: ['Date', 'Friend Name', 'Entry Type', 'Amount', 'Details'],
        rows: detailedLedgerRows,
      },
    ],
  };
}
