import {
  AppDatabaseState,
  createDefaultMembers,
  DEFAULT_DAILY_CONTRIBUTION,
  getTodayISO,
  recomputeLoanState,
} from './ledgerEngine';

const STORAGE_KEY = 'friends_savings_loan_db_v1';
const IDB_NAME = 'FriendsSavingsOfflineRoomDB';
const IDB_STORE = 'ledger_state';

/**
 * Creates a clean initial database state with zero preloaded members and zero fabricated transactions.
 * Users add their own members directly in the app.
 */
export function createSeedDatabaseState(): AppDatabaseState {
  const today = getTodayISO();

  return {
    version: 3,
    settings: {
      groupName: 'Friends Savings & Loan Manager',
      dailyContributionAmount: DEFAULT_DAILY_CONTRIBUTION,
      groupStartDate: today,
      currentReferenceDate: today,
      autoAllocateExtraPayments: false,
    },
    members: createDefaultMembers(today),
    transactions: [],
    loans: [],
    lastUpdated: new Date().toISOString(),
  };
}

const LEGACY_PRELOADED_NAMES = new Set([
  'sathish',
  'kumar',
  'santhosh',
  'prakash',
  'ranjth',
  'basheer',
  'mahalakshmi',
]);

/**
 * Loads existing database state from localStorage without deleting user-recorded transactions.
 * If an older v1/v2 database only contains the 7 untouched preloaded default names with zero transactions and zero loans,
 * it clears those preloaded names so the user can add their own members cleanly.
 */
export function loadDatabaseState(): AppDatabaseState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const initial = createSeedDatabaseState();
      saveDatabaseState(initial);
      return initial;
    }
    const parsed = JSON.parse(raw) as AppDatabaseState;
    if (
      !parsed ||
      !Array.isArray(parsed.members) ||
      !Array.isArray(parsed.transactions)
    ) {
      const initial = createSeedDatabaseState();
      saveDatabaseState(initial);
      return initial;
    }

    const isSyntheticTxn = (id: string) =>
      id.startsWith('TXN-SAV-member-') ||
      id.startsWith('TXN-SAV-M') ||
      id === 'TXN-LOAN-DISB-1' ||
      id === 'TXN-LOAN-DISB-2' ||
      id === 'TXN-LOAN-REP-1A' ||
      id === 'TXN-LOAN-REP-1B';

    const isSyntheticLoan = (id: string) =>
      id === 'LOAN-5000-KUMAR' || id === 'LOAN-7500-PRAKASH';

    const today = getTodayISO();
    const migratedTransactions =
      parsed.version === 1
        ? parsed.transactions.filter((t) => !isSyntheticTxn(t.id))
        : parsed.transactions;

    const migratedLoans = (
      parsed.version === 1
        ? (parsed.loans || []).filter((l) => !isSyntheticLoan(l.id))
        : parsed.loans || []
    ).map((l) =>
      recomputeLoanState(
        l,
        migratedTransactions,
        parsed.settings?.currentReferenceDate || today
      )
    );

    // Strip preloaded default names that have no transactions or loans when upgrading from v1/v2 to v3
    let migratedMembers = parsed.members;
    if ((parsed.version || 1) < 3) {
      const usedMemberIds = new Set<string>();
      for (const t of migratedTransactions) {
        usedMemberIds.add(t.memberId);
      }
      for (const l of migratedLoans) {
        usedMemberIds.add(l.borrowerId);
      }
      migratedMembers = parsed.members.filter((m) => {
        const isLegacyId = /^member-[1-7]$/.test(m.id);
        const isLegacyName = LEGACY_PRELOADED_NAMES.has(
          (m.name || '').trim().toLowerCase()
        );
        if (isLegacyId && isLegacyName && !usedMemberIds.has(m.id)) {
          return false;
        }
        return true;
      });
    }

    const migratedState: AppDatabaseState = {
      ...parsed,
      version: 3,
      settings: {
        ...parsed.settings,
        currentReferenceDate: today,
      },
      members: migratedMembers,
      transactions: migratedTransactions,
      loans: migratedLoans,
    };

    if ((parsed.version || 1) < 3) {
      saveDatabaseState(migratedState);
    }

    return migratedState;
  } catch {
    return createSeedDatabaseState();
  }
}

export function saveDatabaseState(state: AppDatabaseState): void {
  try {
    const serialized = JSON.stringify(state);
    window.localStorage.setItem(STORAGE_KEY, serialized);
  } catch (e) {
    console.error('Failed saving to localStorage:', e);
  }

  try {
    if (typeof window !== 'undefined' && 'indexedDB' in window) {
      const req = window.indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(state, 'primary');
      };
    }
  } catch {
    // Ignore IDB errors in restricted contexts
  }
}

export function validateAndParseBackup(jsonString: string): AppDatabaseState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch {
    throw new Error('Invalid JSON file. Please select a valid backup file.');
  }

  const candidate = parsed as Partial<AppDatabaseState>;
  if (
    !candidate ||
    !candidate.settings ||
    typeof candidate.settings.dailyContributionAmount !== 'number' ||
    !Array.isArray(candidate.members) ||
    !Array.isArray(candidate.transactions) ||
    !Array.isArray(candidate.loans)
  ) {
    throw new Error(
      'Backup file is missing required ledger tables (settings, members, transactions, or loans).'
    );
  }

  const recomputedLoans = candidate.loans.map((l) =>
    recomputeLoanState(
      l,
      candidate.transactions!,
      candidate.settings!.currentReferenceDate
    )
  );

  return {
    version: 3,
    settings: candidate.settings,
    members: candidate.members,
    transactions: candidate.transactions,
    loans: recomputedLoans,
    lastUpdated: new Date().toISOString(),
  };
}
