import { DataSourceError } from '@alien-worlds/aw-core';
import { MongoDB } from '@alien-worlds/aw-storage-mongodb';

import { archive, insertIntoArchive } from './archive-leaderboard';

type Row = { _id: string; wallet_id: string; rankings?: unknown };

// In-memory stand-ins for the three data sources `archive` builds internally.
const mockState = {
  snapshot: [] as Row[],
  archived: [] as Row[],
  insertImpl: undefined as undefined | ((documents: Row[]) => Promise<void>),
  removeFilters: [] as unknown[],
};

jest.mock('@alien-worlds/aw-api-common-leaderboard', () => ({
  ...jest.requireActual('@alien-worlds/aw-api-common-leaderboard'),
  LeaderboardRankingsRedisSource: jest.fn().mockImplementation(() => ({
    count: async () => mockState.snapshot.length,
    getRankings: async (wallets: string[]) =>
      Object.fromEntries(wallets.map(wallet => [wallet, { tlm_gains_total: 1 }])),
  })),
  LeaderboardSnapshotMongoSource: jest.fn().mockImplementation(() => ({
    find: async ({ options }: { options: { skip: number; limit: number } }) =>
      mockState.snapshot.slice(options.skip, options.skip + options.limit),
    remove: async ({ filter }: { filter: { _id: unknown } }) => {
      mockState.removeFilters.push(filter);
      const ids = (filter._id as { $in?: string[] })?.$in;
      // MongoDB compares a plain array with _id as a whole value: it matches nothing.
      // Only $in removes the rows, which is what the real MongoDB does too.
      if (!Array.isArray(ids)) return { deletedCount: 0 };
      mockState.snapshot = mockState.snapshot.filter(row => !ids.includes(row._id));
      return { deletedCount: ids.length };
    },
  })),
  LeaderboardArchiveMongoSource: jest.fn().mockImplementation(() => ({
    insert: async (query: { documents: Row[] } | Row[]) => {
      const documents = Array.isArray(query) ? query : query.documents;
      if (mockState.insertImpl) return mockState.insertImpl(documents);
      mockState.archived.push(...documents);
    },
  })),
}));

const rows = (count: number): Row[] =>
  Array.from({ length: count }, (_, i) => ({ _id: `id${i}`, wallet_id: `w${i}` }));

const duplicateError = (writeErrorCodes: number[]) => {
  const mongoError = new MongoDB.MongoError('E11000 duplicate key error');
  (mongoError as unknown as { code: number }).code = 11000;
  (mongoError as unknown as { writeErrors: { code: number }[] }).writeErrors =
    writeErrorCodes.map(code => ({ code }));
  return DataSourceError.createDuplicateError(mongoError, {});
};

const run = (batchSize = 10, maxAttempts = 3) =>
  archive({} as never, {} as never, 'daily', '01122026', batchSize, maxAttempts);

beforeEach(() => {
  mockState.snapshot = [];
  mockState.archived = [];
  mockState.insertImpl = undefined;
  mockState.removeFilters = [];
});

describe('archive', () => {
  it('archives every snapshot row and empties the snapshot', async () => {
    mockState.snapshot = rows(35);

    const result = await run(10);

    expect(result.isFailure).toBe(false);
    expect(mockState.archived).toHaveLength(35);
    expect(mockState.snapshot).toHaveLength(0);
  });

  it('removes archived rows with $in, not with a plain array', async () => {
    mockState.snapshot = rows(20);

    await run(10);

    expect(mockState.removeFilters).toHaveLength(2);
    for (const filter of mockState.removeFilters as { _id: { $in: string[] } }[]) {
      expect(Array.isArray(filter._id)).toBe(false);
      expect(filter._id.$in).toHaveLength(10);
    }
  });

  it('does not reprocess the same rows, so no batch fails with duplicates', async () => {
    mockState.snapshot = rows(1050);

    const result = await run(100);

    expect(result.isFailure).toBe(false);
    expect(new Set(mockState.archived.map(row => row._id)).size).toBe(1050);
    expect(mockState.archived).toHaveLength(1050);
  });

  it('attaches the rankings to each archived row', async () => {
    mockState.snapshot = rows(3);

    await run(10);

    expect(mockState.archived.every(row => row.rankings !== undefined)).toBe(true);
  });

  it('still archives and removes a batch when some of its rows are already archived', async () => {
    mockState.snapshot = rows(10);
    mockState.insertImpl = async documents => {
      // unordered insert: the new rows go in, the already archived ones are rejected
      mockState.archived.push(
        ...documents.filter(row => Number(row._id.slice(2)) % 2 === 1)
      );
      throw duplicateError([11000, 11000, 11000, 11000, 11000]);
    };

    const result = await run(10);

    expect(result.isFailure).toBe(false);
    expect(mockState.snapshot).toHaveLength(0);
    expect(mockState.archived).toHaveLength(5);
  });

  it('retries a batch on a real error, then reports it as failed without removing it', async () => {
    mockState.snapshot = rows(10);
    let attempts = 0;
    mockState.insertImpl = async () => {
      attempts++;
      throw new Error('connection lost');
    };
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await run(10, 3);
    consoleError.mockRestore();

    expect(attempts).toBe(3);
    expect(result.isFailure).toBe(true);
    expect(result.failure.error.message).toBe('1 out of 1 failed to process.');
    expect(mockState.snapshot).toHaveLength(10);
  });
});

describe('insertIntoArchive', () => {
  const source = (insert: jest.Mock) => ({ insert } as never);

  it('inserts unordered, so one duplicate cannot stop the rest of the batch', async () => {
    const insert = jest.fn().mockResolvedValue([]);

    await insertIntoArchive(source(insert), rows(2));

    expect(insert).toHaveBeenCalledWith({
      documents: rows(2),
      options: { ordered: false },
    });
  });

  it('swallows an error that is only duplicate keys', async () => {
    const insert = jest.fn().mockRejectedValue(duplicateError([11000, 11000]));

    await expect(insertIntoArchive(source(insert), rows(2))).resolves.toBeUndefined();
  });

  it('rethrows when a duplicate error also carries another kind of write error', async () => {
    const insert = jest.fn().mockRejectedValue(duplicateError([11000, 121]));

    await expect(insertIntoArchive(source(insert), rows(2))).rejects.toBeInstanceOf(
      DataSourceError
    );
  });

  it('rethrows errors that are not duplicates', async () => {
    const insert = jest.fn().mockRejectedValue(new Error('connection lost'));

    await expect(insertIntoArchive(source(insert), rows(2))).rejects.toThrow(
      'connection lost'
    );
  });
});
