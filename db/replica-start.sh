#!/bin/sh
# Clone the primary on first boot, then run as a hot standby.
set -e
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  until PGPASSWORD="$REPLICATION_PASSWORD" pg_basebackup -h catalog-primary -U replicator \
      -D "$PGDATA" -R -X stream; do
    echo "waiting for primary"; sleep 1
  done
  chown -R postgres:postgres "$PGDATA"; chmod 700 "$PGDATA"
fi
exec docker-entrypoint.sh postgres
