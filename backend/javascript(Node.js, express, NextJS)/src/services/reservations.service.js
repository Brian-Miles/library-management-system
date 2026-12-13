const ApiError = require('../utils/ApiError');
const reservationsRepository = require('../repositories/reservations.repository');

// Business rules for the reservations module.
// Every function receives currentUser ({ id, role }), which the controller takes from the
// verified JWT. Identity is never read from the request body.
//
// ASSUMPTION: role is 'member' or 'librarian' (as in the OpenAPI spec). Confirm with the auth team.

function isLibrarian(currentUser) {
  return currentUser.role === 'librarian';
}

// A member may only touch their own reservations. A librarian may touch any.
function assertCanAccess(reservation, currentUser) {
  if (!isLibrarian(currentUser) && reservation.member_id !== currentUser.id) {
    throw new ApiError(403, 'You are not allowed to access this reservation');
  }
}

// The logged-in person must still exist in the members table and be active.
async function assertActiveMember(currentUser) {
  const member = await reservationsRepository.findMemberById(currentUser.id);
  if (!member) {
    throw new ApiError(401, 'Your account no longer exists');
  }
  if (!member.is_active) {
    throw new ApiError(403, 'Your membership is not active');
  }
}

// GET /reservations
async function listReservations(currentUser, { status, page, limit }) {
  const offset = (page - 1) * limit;

  const { rows, total } = await reservationsRepository.findAll({
    memberId: isLibrarian(currentUser) ? null : currentUser.id,
    status,
    limit,
    offset,
  });

  return {
    data: rows,
    meta: {
      page,
      limit,
      total,
      total_pages: Math.ceil(total / limit),
    },
  };
}

// GET /reservations/{reservation_id}
async function getReservation(currentUser, reservationId) {
  const reservation = await reservationsRepository.findById(reservationId);
  if (!reservation) {
    throw new ApiError(404, 'Reservation not found');
  }
  assertCanAccess(reservation, currentUser);
  return reservation;
}

// POST /reservations
//
// The member check happens first, outside the transaction, so a bad account never locks a book.
// The rest runs as ONE transaction with the book's row locked. Two people reserving the same
// book at the same moment therefore take turns: the second one waits, then sees the first
// one's reservation and is refused if it is a duplicate. If anything fails, nothing is saved.
async function createReservation(currentUser, { book_id: bookId }) {
  await assertActiveMember(currentUser);

  return reservationsRepository.withTransaction(async (connection) => {
    const bookExists = await reservationsRepository.lockBook(bookId, connection);
    if (!bookExists) {
      throw new ApiError(404, 'Book not found');
    }

    // A book with a free copy should be borrowed, not reserved.
    const book = await reservationsRepository.findBookAvailability(bookId, connection);
    if (book.available_copies > 0) {
      throw new ApiError(422, 'This book is available now, so it can be borrowed instead of reserved');
    }

    const existing = await reservationsRepository.findActiveByBookAndMember(
      bookId,
      currentUser.id,
      connection
    );
    if (existing) {
      throw new ApiError(409, 'You already have an active reservation for this book');
    }

    const newId = await reservationsRepository.create(
      { bookId, memberId: currentUser.id },
      connection
    );
    return reservationsRepository.findById(newId, connection);
  });
}

// DELETE /reservations/{reservation_id}
async function cancelReservation(currentUser, reservationId) {
  const reservation = await reservationsRepository.findById(reservationId);
  if (!reservation) {
    throw new ApiError(404, 'Reservation not found');
  }
  assertCanAccess(reservation, currentUser);

  if (reservation.status !== 'waiting') {
    throw new ApiError(409, `A ${reservation.status} reservation cannot be cancelled`);
  }

  // The update only changes a row that is still waiting, so a double click or a second
  // request cannot cancel it twice. The people behind it move up because queue_position
  // is counted from the waiting rows each time it is read.
  const changed = await reservationsRepository.markCancelled(reservationId);
  if (!changed) {
    throw new ApiError(409, 'The reservation could not be cancelled because its status changed');
  }
}

module.exports = {
  listReservations,
  getReservation,
  createReservation,
  cancelReservation,
};