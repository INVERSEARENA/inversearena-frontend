import { randomBytes } from "crypto";

const PREFIX_PATTERN = /^[a-z][a-z0-9]{1,15}$/;
const UUID_V7_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UUID_V7 = new RegExp(`^${UUID_V7_PATTERN}$`);
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const SEQ_MAX = 0xfff; // 12-bit counter held in the rand_a field

let lastMs = 0;
let seq = 0;

/**
 * UUIDv7 (RFC 9562 §5.7): 48-bit unix-ms timestamp, then a 12-bit counter
 * (§6.2 method 1) that keeps ids from one process strictly increasing inside a
 * millisecond, then 62 CSPRNG bits. If the counter overflows or the clock steps
 * back, the timestamp is advanced instead, so ordering never regresses.
 * O(1) time and space; one 10-byte `randomBytes` draw per id.
 */
export function uuidv7(now: number = Date.now()): string {
  const random = randomBytes(10);
  if (now > lastMs) {
    lastMs = now;
    seq = ((random[8] << 8) | random[9]) & 0x7ff; // start low so the counter has headroom
  } else if (++seq > SEQ_MAX) {
    lastMs += 1;
    seq = 0;
  }

  const bytes = Buffer.alloc(16);
  bytes.writeUIntBE(lastMs, 0, 6);
  bytes[6] = 0x70 | (seq >> 8);
  bytes[7] = seq & 0xff;
  random.copy(bytes, 8, 0, 8);
  bytes[8] = 0x80 | (bytes[8] & 0x3f);

  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A prefixed, time-ordered, CSPRNG-backed id: `<prefix>_<uuidv7>`. */
export function newId(prefix: string): string {
  if (!PREFIX_PATTERN.test(prefix)) {
    throw new Error(`Invalid id prefix: ${prefix}`);
  }
  return `${prefix}_${uuidv7()}`;
}

export function isUuidV7(value: string): boolean {
  return UUID_V7.test(value);
}

/** True when `value` was produced by `newId(prefix)`. */
export function isId(value: string, prefix: string): boolean {
  return PREFIX_PATTERN.test(prefix) && new RegExp(`^${prefix}_${UUID_V7_PATTERN}$`).test(value);
}

/** An inbound `x-request-id` is only trusted when it is short and log-safe. */
export function isValidRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID.test(value);
}
