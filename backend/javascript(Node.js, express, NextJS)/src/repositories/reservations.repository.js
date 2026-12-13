const pool = require('../config/database');

// Data access for the reservations module. All SQL for reservations lives in this file.
//
// Based on database/schema.sql:
//   reservations(id, book_id, member_id, reserved_at, expires_at, status)
//   status is one of: waiting, fulfilled, cancelled, expired
//   books(id, total_copies) - there is NO available_copies column, so availability is
//   worked out as total_copies minus the loans that have not been returned yet.
//   members(id, is_active)
//
// Every function takes an optional last argument, db. By default it is the shared pool.
// Inside withTransaction() the service passes the transaction's connection instead, so
// several calls run as one unit.

// A reservation plus its place in the waiting line for that book.
// queue_position is only filled in for reservations that are still waiting.
// The line is first come, first served: oldest reserved_at first, then lowest id.
const SELECT_RESERVATION = `
  SELECT
    r.id,
    r.book_id,
    r.member_id,
    r.status,
    r.reserved_at,
    r.expires_at,
    CASE WHEN r.status = 'waiting' THEN (
      SELECT COUNT(*)
      FROM reservations q
      WHERE q.book_id = r.book_id
        AND q.status = 'waiting'
        AND (q.reserved_at < r.reserved_at
             OR (q.reserved_at = r.reserved_at AND q.id <= r.id))
    ) ELSE NULL END AS queue_position
  FROM reservations r
`;

// Runs work(connection) as one transaction: everything is saved together, or nothing is.
// It borrows a connection from the shared pool and always gives it back.
async function withTransaction(work) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

// Lists reservations. memberId limits the result to one member (null = everyone).
async function findAll({ memberId, status, limit, offset }, db = pool) {
  const conditions = [];
  const values = [];

  if (memberId) {
    conditions.push('r.member_id = ?');
    values.push(memberId);
  }
  if (status) {
    conditions.push('r.status = ?');
    values.push(status);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const [rows] = await db.query(
    `${SELECT_RESERVATION} ${where} ORDER BY r.reserved_at DESC, r.id DESC LIMIT ? OFFSET ?`,
    [...values, limit, offset]
  );
  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM reservations r ${where}`,
    values
  );

  return { rows, total: Number(total) };
}

async function findById(id, db = pool) {
  const [rows] = await db.query(`${SELECT_RESERVATION} WHERE r.id = ?`, [id]);
  return rows[0] || null;
}

// Returns the member's reservation for this book that is still waiting, if any.
async function findActiveByBookAndMember(bookId, memberId, db = pool) {
  const [rows] = await db.query(
    `SELECT id FROM reservations
     WHERE book_id = ? AND member_id = ? AND status = 'waiting'
     LIMIT 1`,
    [bookId, memberId]
  );
  return rows[0] || null;
}

// Locks the book's row until the transaction ends. Anyone else trying to reserve the same
// book waits here, so the checks and the insert that follow cannot interleave with theirs.
// Must be called inside withTransaction(). Returns false if the book does not exist.
async function lockBook(bookId, db) {
  const [rows] = await db.query('SELECT id FROM books WHERE id = ? FOR UPDATE', [bookId]);
  return rows.length > 0;
}

// Checks that a book exists and works out how many copies can be borrowed right now.
// CAST(... AS SIGNED) stops MySQL raising an error if the subtraction goes below zero.
async function findBookAvailability(bookId, db = pool) {
  const [rows] = await db.query(
    `SELECT
       b.id,
       CAST(b.total_copies AS SIGNED) - (
         SELECT COUNT(*) FROM loans l
         WHERE l.book_id = b.id AND l.returned_at IS NULL
       ) AS available_copies
     FROM books b
     WHERE b.id = ?`,
    [bookId]
  );
  if (!rows[0]) {
    return null;
  }
  return { id: rows[0].id, available_copies: Number(rows[0].available_copies) };
}

// Used to check that the logged-in member still exists and is active.
async function findMemberById(memberId, db = pool) {
  const [rows] = await db.query('SELECT id, is_active FROM members WHERE id = ?', [memberId]);
  if (!rows[0]) {
    return null;
  }
  return { id: rows[0].id, is_active: Boolean(rows[0].is_active) };
}

// Timestamps are stored in UTC, set by the backend (see the schema header).
async function create({ bookId, memberId }, db = pool) {
  const [result] = await db.query(
    `INSERT INTO reservations (book_id, member_id, status, reserved_at)
     VALUES (?, ?, 'waiting', UTC_TIMESTAMP(3))`,
    [bookId, memberId]
  );
  return result.insertId;
}

async function markCancelled(id, db = pool) {
  const [result] = await db.query(
    `UPDATE reservations SET status = 'cancelled'
     WHERE id = ? AND status = 'waiting'`,
    [id]
  );
  return result.affectedRows > 0;
}

module.exports = {
  withTransaction,
  findAll,
  findById,
  findActiveByBookAndMember,
  lockBook,
  findBookAvailability,
  findMemberById,
  create,
  markCancelled,
};