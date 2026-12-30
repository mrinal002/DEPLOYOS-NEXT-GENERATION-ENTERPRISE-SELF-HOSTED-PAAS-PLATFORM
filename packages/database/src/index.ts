import { Prisma, PrismaClient } from '@prisma/client';
export * from '@prisma/client';
export type Tx = Prisma.TransactionClient;
export const createPrisma = (url?: string) => new PrismaClient(url ? { datasourceUrl: url } : undefined);
export const isUniqueViolation = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
