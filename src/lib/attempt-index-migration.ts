export interface MigrationCollectionAdapter {
  countMissingIsArchived: () => Promise<number>;
  backfillIsArchivedFalse: () => Promise<number>;
  findDuplicateActiveAttempts: () => Promise<Array<{ quiz: string; student: string; count: number }>>;
  listIndexes: () => Promise<Array<{ name?: string; key: Record<string, any>; unique?: boolean; partialFilterExpression?: any }>>;
  dropIndex: (name: string) => Promise<void>;
  createIndex: (key: Record<string, any>, options: Record<string, any>) => Promise<void>;
}

export interface MigrationResult {
  mode: 'dry-run' | 'apply' | 'rollback';
  missingIsArchivedCount: number;
  backfilledCount: number;
  duplicates: Array<{ quiz: string; student: string; count: number }>;
  droppedIndexes: string[];
  createdIndexes: string[];
}

export const PARTIAL_ATTEMPT_INDEX_NAME = 'quiz_1_student_1_active';
export const LEGACY_ATTEMPT_INDEX_NAME = 'quiz_1_student_1';

export async function migrateAttemptIndex(
  adapter: MigrationCollectionAdapter,
  options: { apply?: boolean; rollback?: boolean } = {}
): Promise<MigrationResult> {
  const apply = Boolean(options.apply);
  const rollback = Boolean(options.rollback);

  if (apply && rollback) {
    throw new Error('Cannot specify both apply and rollback.');
  }

  const missingIsArchivedCount = await adapter.countMissingIsArchived();
  const duplicates = await adapter.findDuplicateActiveAttempts();
  const existingIndexes = await adapter.listIndexes();

  const droppedIndexes: string[] = [];
  const createdIndexes: string[] = [];
  let backfilledCount = 0;

  if (rollback) {
    const partial = existingIndexes.find((i) => i.name === PARTIAL_ATTEMPT_INDEX_NAME);
    if (apply === false && !rollback) {
      // unreachable
    }
    if (partial?.name) {
      await adapter.dropIndex(partial.name);
      droppedIndexes.push(partial.name);
    }
    await adapter.createIndex(
      { quiz: 1, student: 1 },
      { unique: true, name: LEGACY_ATTEMPT_INDEX_NAME }
    );
    createdIndexes.push(LEGACY_ATTEMPT_INDEX_NAME);

    return {
      mode: 'rollback',
      missingIsArchivedCount,
      backfilledCount: 0,
      duplicates,
      droppedIndexes,
      createdIndexes,
    };
  }

  if (!apply) {
    return {
      mode: 'dry-run',
      missingIsArchivedCount,
      backfilledCount: 0,
      duplicates,
      droppedIndexes,
      createdIndexes,
    };
  }

  if (duplicates.length > 0) {
    throw new Error(
      `Cannot apply migration: found ${duplicates.length} duplicate active (quiz, student) attempt pair(s).`
    );
  }

  if (missingIsArchivedCount > 0) {
    backfilledCount = await adapter.backfillIsArchivedFalse();
  }

  const legacyNonPartial = existingIndexes.find(
    (i) =>
      i.key?.quiz === 1 &&
      i.key?.student === 1 &&
      !i.partialFilterExpression &&
      i.name &&
      i.name !== '_id_'
  );

  if (legacyNonPartial?.name) {
    await adapter.dropIndex(legacyNonPartial.name);
    droppedIndexes.push(legacyNonPartial.name);
  }

  const alreadyHasPartial = existingIndexes.some(
    (i) =>
      i.key?.quiz === 1 &&
      i.key?.student === 1 &&
      i.unique === true &&
      i.partialFilterExpression?.isArchived === false
  );

  if (!alreadyHasPartial) {
    await adapter.createIndex(
      { quiz: 1, student: 1 },
      {
        unique: true,
        partialFilterExpression: { isArchived: false },
        name: PARTIAL_ATTEMPT_INDEX_NAME,
      }
    );
    createdIndexes.push(PARTIAL_ATTEMPT_INDEX_NAME);
  }

  return {
    mode: 'apply',
    missingIsArchivedCount,
    backfilledCount,
    duplicates,
    droppedIndexes,
    createdIndexes,
  };
}

