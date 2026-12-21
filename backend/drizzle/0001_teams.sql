CREATE TABLE team_members (
 team TEXT NOT NULL,
 title TEXT NOT NULL,
 member TEXT NOT NULL,
 viewer TEXT NOT NULL,
 nickname TEXT NOT NULL COLLATE NOCASE,
 role TEXT NOT NULL CHECK(role IN ('owner','member')),
 invitation TEXT UNIQUE,
 PRIMARY KEY(team,viewer),
 UNIQUE(team,nickname),
 UNIQUE(team,member)
);
--> statement-breakpoint
CREATE INDEX my_teams ON team_members(viewer);
--> statement-breakpoint
CREATE TABLE team_invites (
 code TEXT PRIMARY KEY,
 team TEXT NOT NULL,
 expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX invites_by_team ON team_invites(team);
--> statement-breakpoint
CREATE TABLE team_projects (
 team TEXT NOT NULL,
 repo TEXT NOT NULL,
 PRIMARY KEY(team,repo)
);
--> statement-breakpoint
CREATE TABLE team_queue (
 team TEXT NOT NULL,
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 revision TEXT NOT NULL,
 reviewer TEXT NOT NULL,
 done INTEGER NOT NULL,
 PRIMARY KEY(team,repo,number)
);
