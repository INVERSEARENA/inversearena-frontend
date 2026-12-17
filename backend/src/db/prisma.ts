import { PrismaClient } from '@prisma/client';
import { recordQueryExecution } from './queryBudget';

// #1525: Request-level database query instrumentation and budgeting.
// A query extension, because Prisma 6.14 removed the `$use` middleware API.
const instrumented = new PrismaClient().$extends({
  query: {
    async $allOperations({ model, operation, args, query }) {
      const started = process.hrtime.bigint();
      const record = (rowCount?: number) =>
        recordQueryExecution({
          datastore: "prisma",
          rawQueryOrModel: model ?? "raw",
          actionOrOp: operation,
          durationMs: Number(process.hrtime.bigint() - started) / 1_000_000,
          ...(rowCount !== undefined && { rowCount }),
        });
      try {
        const result: unknown = await query(args);
        record(Array.isArray(result) ? result.length : result ? 1 : 0);
        return result;
      } catch (err) {
        record();
        throw err;
      }
    },
  },
});

// The extension adds no members, so callers keep the plain client type.
export const prisma = instrumented as unknown as PrismaClient;
