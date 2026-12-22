import type { PrismaClient } from "@prisma/client";
import { prisma } from "../db/prisma";

type WithoutClient<P extends unknown[]> = P extends [unknown, ...infer Rest] ? Rest : never;

/**
 * Composition root for route modules (#1976): builds a service, or any
 * constructor taking the Prisma client first, with the shared client. Routes
 * import this instead of `db/prisma`, so no route can reach the client itself.
 */
export function withPrisma<C extends new (client: PrismaClient, ...args: never[]) => unknown>(Service: C) {
  return (...args: WithoutClient<ConstructorParameters<C>>): InstanceType<C> =>
    new Service(prisma, ...(args as never[])) as InstanceType<C>;
}

/** `withPrisma` for factory functions that take the client first, such as router builders. */
export function bindPrisma<A extends unknown[], R>(factory: (client: PrismaClient, ...args: A) => R) {
  return (...args: A): R => factory(prisma, ...args);
}
