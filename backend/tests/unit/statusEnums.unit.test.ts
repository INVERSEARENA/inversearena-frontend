/**
 * Status columns are Prisma/Postgres enums (#1974). Wire values must not change,
 * and the migration must create exactly the enums the schema declares.
 */
import { readFileSync } from "fs";
import { join } from "path";
import {
  ArenaMessageStatus,
  ArenaMessageType,
  ArenaProjectionCheckpointStatus,
  HostWhitelistApplicationStatus,
  IdempotentCommandStatus,
  JackpotAwardStatus,
  NotificationDeliveryStatus,
  StatusIncidentComponent,
  StatusIncidentStatus,
} from "@prisma/client";

const WIRE_VALUES = {
  NotificationDeliveryStatus: [NotificationDeliveryStatus, ["pending", "sent", "delivered", "failed"]],
  HostWhitelistApplicationStatus: [HostWhitelistApplicationStatus, ["PENDING", "APPROVED", "REJECTED", "CONFIRMED"]],
  ArenaProjectionCheckpointStatus: [ArenaProjectionCheckpointStatus, ["idle", "replaying", "caught_up", "failed"]],
  IdempotentCommandStatus: [IdempotentCommandStatus, ["in_progress", "completed", "failed"]],
  StatusIncidentComponent: [StatusIncidentComponent, ["api", "stream", "keeper", "rpc", "oracle", "database", "redis"]],
  StatusIncidentStatus: [StatusIncidentStatus, ["degraded", "partial_outage", "major_outage", "maintenance"]],
  JackpotAwardStatus: [JackpotAwardStatus, ["pending", "processing", "paid", "failed"]],
  ArenaMessageType: [ArenaMessageType, ["chat", "reaction"]],
  ArenaMessageStatus: [ArenaMessageStatus, ["active", "muted", "deleted"]],
} as const;

describe("status enums (#1974)", () => {
  it.each(Object.entries(WIRE_VALUES))("%s keeps its wire values", (_name, [generated, expected]) => {
    expect(Object.values(generated)).toEqual(expected);
  });

  it("rejects an unknown status at compile time", () => {
    // @ts-expect-error "sent_" is not a NotificationDeliveryStatus
    const typo: NotificationDeliveryStatus = "sent_";
    expect(typo).toBe("sent_");
  });

  it("the migration creates the enums the schema declares, with the same members", () => {
    const schema = readFileSync(join(__dirname, "../../prisma/schema.prisma"), "utf8");
    const migration = readFileSync(
      join(__dirname, "../../prisma/migrations/20261218000000_status_columns_to_enums/migration.sql"),
      "utf8",
    );
    for (const [name, [, values]] of Object.entries(WIRE_VALUES)) {
      const block = new RegExp(`enum ${name} \\{([^}]*)\\}`).exec(schema)?.[1] ?? "";
      expect(block.split(/\s+/).filter(Boolean)).toEqual([...values]);
      expect(migration).toContain(
        `CREATE TYPE "${name}" AS ENUM (${values.map((v) => `'${v}'`).join(", ")});`,
      );
    }
  });
});
