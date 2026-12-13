const ApiError = require('../../src/utils/ApiError');
const reservationsRepository = require('../../src/repositories/reservations.repository');
const reservationsService = require('../../src/services/reservations.service');

// The repository is replaced with a fake, so these tests never touch the database.
jest.mock('../../src/repositories/reservations.repository', () => ({
  withTransaction: jest.fn(),
  findAll: jest.fn(),
  findById: jest.fn(),
  findActiveByBookAndMember: jest.fn(),
  lockBook: jest.fn(),
  findBookAvailability: jest.fn(),
  findMemberById: jest.fn(),
  create: jest.fn(),
  markCancelled: jest.fn(),
}));

const member = { id: 7, role: 'member' };
const otherMember = { id: 8, role: 'member' };
const librarian = { id: 1, role: 'librarian' };

const waitingReservation = {
  id: 42,
  book_id: 12,
  member_id: 7,
  status: 'waiting',
  queue_position: 1,
};

// Stands in for the database connection that a real transaction would hand to the callback.
const fakeConnection = { name: 'fake-transaction-connection' };

async function expectApiError(promise, statusCode) {
  await expect(promise).rejects.toBeInstanceOf(ApiError);
  await expect(promise).rejects.toMatchObject({ statusCode });
}

describe('reservations.service', () => {
  beforeEach(() => {
    jest.resetAllMocks();

    // The fake transaction simply runs the steps it is given, with the fake connection.
    reservationsRepository.withTransaction.mockImplementation(async (work) =>
      work(fakeConnection)
    );
  });

  describe('listReservations', () => {
    it('limits a member to their own reservations and builds paging info', async () => {
      reservationsRepository.findAll.mockResolvedValue({ rows: [waitingReservation], total: 25 });

      const result = await reservationsService.listReservations(member, {
        status: 'waiting',
        page: 2,
        limit: 10,
      });

      expect(reservationsRepository.findAll).toHaveBeenCalledWith({
        memberId: 7,
        status: 'waiting',
        limit: 10,
        offset: 10,
      });
      expect(result).toEqual({
        data: [waitingReservation],
        meta: { page: 2, limit: 10, total: 25, total_pages: 3 },
      });
    });

    it('lets a librarian see everyone\'s reservations', async () => {
      reservationsRepository.findAll.mockResolvedValue({ rows: [], total: 0 });

      await reservationsService.listReservations(librarian, { page: 1, limit: 10 });

      expect(reservationsRepository.findAll).toHaveBeenCalledWith(
        expect.objectContaining({ memberId: null })
      );
    });
  });

  describe('getReservation', () => {
    it('returns the reservation to its owner', async () => {
      reservationsRepository.findById.mockResolvedValue(waitingReservation);

      await expect(reservationsService.getReservation(member, 42)).resolves.toEqual(
        waitingReservation
      );
    });

    it('lets a librarian see any reservation', async () => {
      reservationsRepository.findById.mockResolvedValue(waitingReservation);

      await expect(reservationsService.getReservation(librarian, 42)).resolves.toEqual(
        waitingReservation
      );
    });

    it('returns 404 when the reservation does not exist', async () => {
      reservationsRepository.findById.mockResolvedValue(null);

      await expectApiError(reservationsService.getReservation(member, 99), 404);
    });

    it('returns 403 when a member asks for someone else\'s reservation', async () => {
      reservationsRepository.findById.mockResolvedValue(waitingReservation);

      await expectApiError(reservationsService.getReservation(otherMember, 42), 403);
    });
  });

  describe('createReservation', () => {
    function givenAnActiveMemberAndAFullyBorrowedBook() {
      reservationsRepository.findMemberById.mockResolvedValue({ id: 7, is_active: true });
      reservationsRepository.lockBook.mockResolvedValue(true);
      reservationsRepository.findBookAvailability.mockResolvedValue({ id: 12, available_copies: 0 });
      reservationsRepository.findActiveByBookAndMember.mockResolvedValue(null);
      reservationsRepository.create.mockResolvedValue(42);
      reservationsRepository.findById.mockResolvedValue(waitingReservation);
    }

    it('creates a reservation for the logged-in member', async () => {
      givenAnActiveMemberAndAFullyBorrowedBook();

      const result = await reservationsService.createReservation(member, { book_id: 12 });

      expect(reservationsRepository.create).toHaveBeenCalledWith(
        { bookId: 12, memberId: 7 },
        fakeConnection
      );
      expect(result).toEqual(waitingReservation);
    });

    it('runs the checks and the insert in ONE transaction, on the same connection', async () => {
      givenAnActiveMemberAndAFullyBorrowedBook();

      await reservationsService.createReservation(member, { book_id: 12 });

      expect(reservationsRepository.withTransaction).toHaveBeenCalledTimes(1);
      expect(reservationsRepository.lockBook).toHaveBeenCalledWith(12, fakeConnection);
      expect(reservationsRepository.findBookAvailability).toHaveBeenCalledWith(12, fakeConnection);
      expect(reservationsRepository.findActiveByBookAndMember).toHaveBeenCalledWith(
        12,
        7,
        fakeConnection
      );
      expect(reservationsRepository.findById).toHaveBeenCalledWith(42, fakeConnection);
    });

    it('locks the book BEFORE it checks availability and duplicates', async () => {
      givenAnActiveMemberAndAFullyBorrowedBook();

      await reservationsService.createReservation(member, { book_id: 12 });

      const lockOrder = reservationsRepository.lockBook.mock.invocationCallOrder[0];
      const availabilityOrder = reservationsRepository.findBookAvailability.mock.invocationCallOrder[0];
      const duplicateOrder = reservationsRepository.findActiveByBookAndMember.mock.invocationCallOrder[0];
      const createOrder = reservationsRepository.create.mock.invocationCallOrder[0];

      expect(lockOrder).toBeLessThan(availabilityOrder);
      expect(availabilityOrder).toBeLessThan(duplicateOrder);
      expect(duplicateOrder).toBeLessThan(createOrder);
    });

    it('returns 401 when the logged-in member no longer exists', async () => {
      reservationsRepository.findMemberById.mockResolvedValue(null);

      await expectApiError(reservationsService.createReservation(member, { book_id: 12 }), 401);
      expect(reservationsRepository.withTransaction).not.toHaveBeenCalled();
      expect(reservationsRepository.create).not.toHaveBeenCalled();
    });

    it('returns 403 when the member is not active', async () => {
      reservationsRepository.findMemberById.mockResolvedValue({ id: 7, is_active: false });

      await expectApiError(reservationsService.createReservation(member, { book_id: 12 }), 403);
      expect(reservationsRepository.withTransaction).not.toHaveBeenCalled();
      expect(reservationsRepository.create).not.toHaveBeenCalled();
    });

    it('returns 404 when the book does not exist', async () => {
      reservationsRepository.findMemberById.mockResolvedValue({ id: 7, is_active: true });
      reservationsRepository.lockBook.mockResolvedValue(false);

      await expectApiError(reservationsService.createReservation(member, { book_id: 999 }), 404);
      expect(reservationsRepository.create).not.toHaveBeenCalled();
    });

    it('returns 422 when the book is available to borrow', async () => {
      givenAnActiveMemberAndAFullyBorrowedBook();
      reservationsRepository.findBookAvailability.mockResolvedValue({ id: 12, available_copies: 2 });

      await expectApiError(reservationsService.createReservation(member, { book_id: 12 }), 422);
      expect(reservationsRepository.create).not.toHaveBeenCalled();
    });

    it('returns 409 when the member already has a waiting reservation for the book', async () => {
      givenAnActiveMemberAndAFullyBorrowedBook();
      reservationsRepository.findActiveByBookAndMember.mockResolvedValue({ id: 42 });

      await expectApiError(reservationsService.createReservation(member, { book_id: 12 }), 409);
      expect(reservationsRepository.create).not.toHaveBeenCalled();
    });

    it('lets a database failure inside the transaction reach the caller', async () => {
      givenAnActiveMemberAndAFullyBorrowedBook();
      const databaseError = new Error('connection lost');
      reservationsRepository.create.mockRejectedValue(databaseError);

      await expect(reservationsService.createReservation(member, { book_id: 12 })).rejects.toBe(
        databaseError
      );
      expect(reservationsRepository.findById).not.toHaveBeenCalled();
    });
  });

  describe('cancelReservation', () => {
    it('cancels a waiting reservation owned by the member', async () => {
      reservationsRepository.findById.mockResolvedValue(waitingReservation);
      reservationsRepository.markCancelled.mockResolvedValue(true);

      await expect(reservationsService.cancelReservation(member, 42)).resolves.toBeUndefined();
      expect(reservationsRepository.markCancelled).toHaveBeenCalledTimes(1);
      expect(reservationsRepository.markCancelled).toHaveBeenCalledWith(42);
    });

    it('lets a librarian cancel any waiting reservation', async () => {
      reservationsRepository.findById.mockResolvedValue(waitingReservation);
      reservationsRepository.markCancelled.mockResolvedValue(true);

      await expect(reservationsService.cancelReservation(librarian, 42)).resolves.toBeUndefined();
    });

    it('returns 404 when the reservation does not exist', async () => {
      reservationsRepository.findById.mockResolvedValue(null);

      await expectApiError(reservationsService.cancelReservation(member, 99), 404);
    });

    it('returns 403 when a member cancels someone else\'s reservation', async () => {
      reservationsRepository.findById.mockResolvedValue(waitingReservation);

      await expectApiError(reservationsService.cancelReservation(otherMember, 42), 403);
      expect(reservationsRepository.markCancelled).not.toHaveBeenCalled();
    });

    it.each(['fulfilled', 'cancelled', 'expired'])(
      'returns 409 when the reservation is already %s',
      async (status) => {
        reservationsRepository.findById.mockResolvedValue({ ...waitingReservation, status });

        await expectApiError(reservationsService.cancelReservation(member, 42), 409);
        expect(reservationsRepository.markCancelled).not.toHaveBeenCalled();
      }
    );

    it('returns 409 when the status changed before the update ran (double cancel)', async () => {
      reservationsRepository.findById.mockResolvedValue(waitingReservation);
      reservationsRepository.markCancelled.mockResolvedValue(false);

      await expectApiError(reservationsService.cancelReservation(member, 42), 409);
    });
  });
});