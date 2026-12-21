CREATE TABLE workspaces (
  viewer TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  variant TEXT NOT NULL CHECK (variant IN ('oldest','latest'))
);
--> statement-breakpoint
CREATE TABLE reviews (
  viewer TEXT NOT NULL,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  revision TEXT NOT NULL,
  completed TEXT NOT NULL,
  PRIMARY KEY (viewer,repo,number)
);
