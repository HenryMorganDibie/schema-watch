CREATE TABLE "ConsumerRepo" (
    "id" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ConsumerRepo_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ConsumerIndexSnapshot" (
    "id" TEXT NOT NULL,
    "repoId" TEXT NOT NULL,
    "commit" TEXT,
    "generatedAt" TIMESTAMP(3) NOT NULL,
    "fileCount" INTEGER NOT NULL,
    "referenceCount" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ConsumerIndexSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ConsumerRepo_teamId_name_key" ON "ConsumerRepo"("teamId", "name");
CREATE UNIQUE INDEX "ConsumerIndexSnapshot_repoId_key" ON "ConsumerIndexSnapshot"("repoId");

ALTER TABLE "ConsumerRepo" ADD CONSTRAINT "ConsumerRepo_teamId_fkey"
  FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ConsumerIndexSnapshot" ADD CONSTRAINT "ConsumerIndexSnapshot_repoId_fkey"
  FOREIGN KEY ("repoId") REFERENCES "ConsumerRepo"("id") ON DELETE CASCADE ON UPDATE CASCADE;
