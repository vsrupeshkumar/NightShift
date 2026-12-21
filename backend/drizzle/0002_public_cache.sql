CREATE TABLE public_pull_cache (
 repo TEXT PRIMARY KEY,
 fetched INTEGER NOT NULL,
 payload TEXT NOT NULL
);
