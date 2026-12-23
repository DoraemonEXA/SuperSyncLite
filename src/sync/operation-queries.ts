// Start with the requested keys. The entities PK ends in seq, so a reverse
// seek can stop at the newest retained operation even for a long edit history.
// Group the JSON array positions before fetching potentially large batch metadata.
// CROSS JOIN keeps SQLite from scanning the user's operations as the outer loop.
export const latestEntityOpsSql = `
  WITH latest AS (
    SELECT w.key AS position, (
      SELECT seq FROM entities
      WHERE user_id=?1 AND entity_type=json_extract(w.value,'$[0]')
        AND entity_id=json_extract(w.value,'$[1]')
      ORDER BY seq DESC LIMIT 1
    ) AS seq
    FROM json_each(?2) AS w
  ), grouped AS (
    SELECT seq, json_group_array(position) AS positions FROM latest
    GROUP BY seq
  )
  SELECT o.meta, grouped.positions
  FROM grouped CROSS JOIN operations AS o
  WHERE o.user_id=?1 AND o.seq=grouped.seq`;

// Separate aggregates let SQLite seek to both ends of the same retained
// sequence range. users.last_seq survives dataset deletion and is not its upper bound.
export const retainedBoundsSql = `
  SELECT (SELECT min(seq) FROM operations WHERE user_id=?1) AS lo,
         (SELECT max(seq) FROM operations WHERE user_id=?1) AS hi`;

export const storageUsageSql = 'SELECT storage_used_bytes AS bytes FROM users WHERE id=?';
