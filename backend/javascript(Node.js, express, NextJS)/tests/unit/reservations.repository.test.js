const pool = require('../../src/config/database');
const reservationsRepository = require('../../src/repositories/reservations.repository');

// The shared pool is replaced with a fake, so these tests never touch a real database.
jest.mock('../../src/config/database', () => ({
  getConnection: jest.fn(),
  query: jest.fn(),
}));

function buildFakeConnection() {
  return {
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
    query: jest.fn(),
  };
}

describe('reservations.repository', () => {
  let connection;

  beforeEach(() => {
    jest.resetAllMocks();
    connection = buildFakeConnection();
    pool.getConnection.mockResolvedValue(connection);
  });

  describe('withTransaction', () => {
    it('commits and returns the result when the work succeeds', async () => {
      const work = jest.fn().mockResolvedValue('done');

      const result = await reservationsRepository.withTransaction(work);

      expect(result).toBe('done');
      expect(work).toHaveBeenCalledWith(connection);
      expect(connection.commit).toHaveBeenCalledTimes(1);
      expect(connection.rollback).not.toHaveBeenCalled();
    });

    it('starts the transaction before the work and commits after it', async () => {
      const work = jest.fn().mockResolvedValue('done');

      await reservationsRepository.withTransaction(work);

      const begin = connection.beginTransaction.mock.invocationCallOrder[0];
      const run = work.mock.invocationCallOrder[0];
      const commit = connection.commit.mock.invocationCallOrder[0];
      expect(begin).toBeLessThan(run);
      expect(run).toBeLessThan(commit);
    });

    it('rolls back and rethrows the error when the work fails', async () => {
      const failure = new Error('insert failed');
      const work = jest.fn().mockRejectedValue(failure);

      await expect(reservationsRepository.withTransaction(work)).rejects.toBe(failure);

      expect(connection.rollback).toHaveBeenCalledTimes(1);
      expect(connection.commit).not.toHaveBeenCalled();
    });

    it('always gives the connection back, on success', async () => {
      await reservationsRepository.withTransaction(jest.fn().mockResolvedValue('done'));

      expect(connection.release).toHaveBeenCalledTimes(1);
    });

    it('always gives the connection back, on failure', async () => {
      const work = jest.fn().mockRejectedValue(new Error('boom'));

      await expect(reservationsRepository.withTransaction(work)).rejects.toThrow('boom');

      expect(connection.release).toHaveBeenCalledTimes(1);
    });
  });

  describe('lockBook', () => {
    it('locks the book row with FOR UPDATE on the given connection', async () => {
      connection.query.mockResolvedValue([[{ id: 12 }]]);

      const exists = await reservationsRepository.lockBook(12, connection);

      expect(exists).toBe(true);
      expect(connection.query).toHaveBeenCalledTimes(1);
      const [sql, values] = connection.query.mock.calls[0];
      expect(sql).toMatch(/FROM books WHERE id = \? FOR UPDATE/);
      expect(values).toEqual([12]);
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('returns false when the book does not exist', async () => {
      connection.query.mockResolvedValue([[]]);

      await expect(reservationsRepository.lockBook(999, connection)).resolves.toBe(false);
    });
  });

  describe('findBookAvailability', () => {
    it('works out free copies as a number', async () => {
      pool.query.mockResolvedValue([[{ id: 12, available_copies: '3' }]]);

      await expect(reservationsRepository.findBookAvailability(12)).resolves.toEqual({
        id: 12,
        available_copies: 3,
      });
    });

    it('returns null when the book does not exist', async () => {
      pool.query.mockResolvedValue([[]]);

      await expect(reservationsRepository.findBookAvailability(999)).resolves.toBeNull();
    });

    it('uses the transaction connection when one is given', async () => {
      connection.query.mockResolvedValue([[{ id: 12, available_copies: 0 }]]);

      await reservationsRepository.findBookAvailability(12, connection);

      expect(connection.query).toHaveBeenCalledTimes(1);
      expect(pool.query).not.toHaveBeenCalled();
    });
  });

  describe('findMemberById', () => {
    it('turns the database 1 into true', async () => {
      pool.query.mockResolvedValue([[{ id: 7, is_active: 1 }]]);

      await expect(reservationsRepository.findMemberById(7)).resolves.toEqual({
        id: 7,
        is_active: true,
      });
    });

    it('turns the database 0 into false', async () => {
      pool.query.mockResolvedValue([[{ id: 7, is_active: 0 }]]);

      await expect(reservationsRepository.findMemberById(7)).resolves.toEqual({
        id: 7,
        is_active: false,
      });
    });

    it('returns null when the member does not exist', async () => {
      pool.query.mockResolvedValue([[]]);

      await expect(reservationsRepository.findMemberById(999)).resolves.toBeNull();
    });
  });

  describe('findActiveByBookAndMember', () => {
    it('only looks at waiting reservations of this member for this book', async () => {
      pool.query.mockResolvedValue([[{ id: 42 }]]);

      const found = await reservationsRepository.findActiveByBookAndMember(12, 7);

      expect(found).toEqual({ id: 42 });
      const [sql, values] = pool.query.mock.calls[0];
      expect(sql).toMatch(/status = 'waiting'/);
      expect(values).toEqual([12, 7]);
    });

    it('returns null when there is none', async () => {
      pool.query.mockResolvedValue([[]]);

      await expect(reservationsRepository.findActiveByBookAndMember(12, 7)).resolves.toBeNull();
    });
  });

  describe('create', () => {
    it('inserts a waiting reservation with a UTC timestamp and returns the new id', async () => {
      connection.query.mockResolvedValue([{ insertId: 42 }]);

      const id = await reservationsRepository.create({ bookId: 12, memberId: 7 }, connection);

      expect(id).toBe(42);
      const [sql, values] = connection.query.mock.calls[0];
      expect(sql).toMatch(/INSERT INTO reservations/);
      expect(sql).toMatch(/'waiting'/);
      expect(sql).toMatch(/UTC_TIMESTAMP\(3\)/);
      expect(values).toEqual([12, 7]);
    });
  });

  describe('markCancelled', () => {
    it('only changes a reservation that is still waiting', async () => {
      pool.query.mockResolvedValue([{ affectedRows: 1 }]);

      const changed = await reservationsRepository.markCancelled(42);

      expect(changed).toBe(true);
      const [sql, values] = pool.query.mock.calls[0];
      expect(sql).toMatch(/SET status = 'cancelled'/);
      expect(sql).toMatch(/status = 'waiting'/);
      expect(values).toEqual([42]);
    });

    it('returns false when nothing was changed (already cancelled or not waiting)', async () => {
      pool.query.mockResolvedValue([{ affectedRows: 0 }]);

      await expect(reservationsRepository.markCancelled(42)).resolves.toBe(false);
    });
  });

  describe('findById and queue order', () => {
    it('counts the waiting reservations ahead, oldest first with the id as tie-breaker', async () => {
      pool.query.mockResolvedValue([[{ id: 42, queue_position: 2 }]]);

      const found = await reservationsRepository.findById(42);

      expect(found).toEqual({ id: 42, queue_position: 2 });
      const [sql, values] = pool.query.mock.calls[0];
      expect(sql).toMatch(/q\.status = 'waiting'/);
      expect(sql).toMatch(/q\.reserved_at < r\.reserved_at/);
      expect(sql).toMatch(/q\.reserved_at = r\.reserved_at AND q\.id <= r\.id/);
      expect(values).toEqual([42]);
    });

    it('returns null when the reservation does not exist', async () => {
      pool.query.mockResolvedValue([[]]);

      await expect(reservationsRepository.findById(99)).resolves.toBeNull();
    });
  });

  describe('findAll', () => {
    it('filters by member and status, pages the rows and returns the total as a number', async () => {
      pool.query
        .mockResolvedValueOnce([[{ id: 42 }]])
        .mockResolvedValueOnce([[{ total: '25' }]]);

      const result = await reservationsRepository.findAll({
        memberId: 7,
        status: 'waiting',
        limit: 10,
        offset: 10,
      });

      expect(result).toEqual({ rows: [{ id: 42 }], total: 25 });
      const [listSql, listValues] = pool.query.mock.calls[0];
      expect(listSql).toMatch(/r\.member_id = \? AND r\.status = \?/);
      expect(listSql).toMatch(/LIMIT \? OFFSET \?/);
      expect(listValues).toEqual([7, 'waiting', 10, 10]);
      const [, countValues] = pool.query.mock.calls[1];
      expect(countValues).toEqual([7, 'waiting']);
    });

    it('adds no filters when none are given (librarian view)', async () => {
      pool.query
        .mockResolvedValueOnce([[]])
        .mockResolvedValueOnce([[{ total: 0 }]]);

      await reservationsRepository.findAll({ memberId: null, status: undefined, limit: 10, offset: 0 });

      const [listSql, listValues] = pool.query.mock.calls[0];
          expect(listSql).not.toMatch(/r\.member_id = \?/);
      expect(listSql).not.toMatch(/r\.status = \?/);
      expect(listValues).toEqual([10, 0]);
    });
  });
});