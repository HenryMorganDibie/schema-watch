import type { Prisma } from "@prisma/client";
import type { ConsumerIndex } from "@schema-watch/core";
import { summarize, type ConsumerStore } from "./consumers.js";
import { prisma } from "./prisma.js";

/** Prisma-backed store. One row per repository holds its latest index. */
export const prismaConsumerStore: ConsumerStore = {
  async list(teamId) {
    const repos = await prisma.consumerRepo.findMany({
      where: { teamId },
      orderBy: { name: "asc" },
      include: { index: { select: { commit: true, generatedAt: true, uploadedAt: true, fileCount: true, referenceCount: true } } },
    });
    return repos.map((r) => ({
      name: r.name,
      commit: r.index?.commit ?? null,
      generatedAt: (r.index?.generatedAt ?? r.createdAt).toISOString(),
      uploadedAt: (r.index?.uploadedAt ?? r.createdAt).toISOString(),
      files: r.index?.fileCount ?? 0,
      references: r.index?.referenceCount ?? 0,
    }));
  },

  async exists(teamId, name) {
    return (await prisma.consumerRepo.count({ where: { teamId, name } })) > 0;
  },

  async save(teamId, name, index: ConsumerIndex) {
    const { files, references } = summarize(index);
    const fields = {
      commit: index.commit ?? null,
      generatedAt: new Date(index.generatedAt),
      fileCount: files,
      referenceCount: references,
      data: index as unknown as Prisma.InputJsonValue,
      uploadedAt: new Date(),
    };
    const repo = await prisma.consumerRepo.upsert({
      where: { teamId_name: { teamId, name } },
      create: { teamId, name },
      update: {},
      select: { id: true },
    });
    await prisma.consumerIndexSnapshot.upsert({
      where: { repoId: repo.id },
      create: { repoId: repo.id, ...fields },
      update: fields,
    });
  },

  async remove(teamId, name) {
    const { count } = await prisma.consumerRepo.deleteMany({ where: { teamId, name } });
    return count > 0;
  },

  async loadAll(teamId) {
    const rows = await prisma.consumerIndexSnapshot.findMany({
      where: { repo: { teamId } },
      select: { data: true, repo: { select: { name: true } } },
    });
    return rows.map((r) => ({ name: r.repo.name, data: r.data }));
  },
};
